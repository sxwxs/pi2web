import http from 'node:http';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {WebSocketServer, WebSocket} from 'ws';
import {AuthStore} from './auth.js';
import {WorkspaceStore, type Workspace} from './workspaces.js';
import {AgentManager} from './agents.js';
import {createSdkBackend} from './sdk-backend.js';
import {TerminalManager} from './terminals.js';
import {MetadataStore} from './metadata-store.js';
import {VoiceManager} from './voice.js';
import {SottoSttService} from './sotto-stt.js';
import {VoiceCorrectionService} from './voice-correction.js';
import {SessionNamer} from './session-namer.js';
import {MailNotifier, type MailNotificationSettings} from './mail-notifier.js';
import {DraftHub} from './drafts.js';
import {AGENT_TEMPLATES_DIR, CALLS_DIR, ORCHESTRATOR_DIR, SCHEDULES_DIR, defaultDataDir} from './paths.js';
import {AgentTemplateStore} from './agent-templates.js';
import {PromptTemplateStore} from './prompt-templates.js';
import {FollowUpAdvisor, type FollowUpSettings} from './follow-up-advisor.js';
import {UnseenResults} from './unseen-results.js';
import {AgentCallService} from './agent-calls/service.js';
import type {ConversationFactory} from './agent-calls/conversation.js';
import {OrchestratorHub} from './orchestrator/hub.js';
import {OrchestratorService} from './orchestrator/service.js';
import type {OrchestratorToolBridge} from './orchestrator/pi-extension.js';
import {ScheduleManager} from './schedules.js';
import {handleScheduleAndOrchestratorRoutes} from './http/schedule-routes.js';
import {SessionManager, VERSION as PI_VERSION} from '@earendil-works/pi-coding-agent';
import pkg from '../package.json' with {type: 'json'};
import {
  LOOPBACK_HOSTS,
  errorStatus,
  isLoopbackHost,
  json,
  readBinaryBody,
  readJsonBody
} from './http/utils.js';
import {serveWebAsset} from './http/web-assets.js';
import {LoginLimiter} from './http/login-limiter.js';
import {handleAgentSocket, PROTOCOL_VERSION} from './ws/agent-socket.js';
import {handleTerminalSocket} from './ws/terminal-socket.js';
import {handleAgentRoutes} from './http/agent-routes.js';
import {handleMailSettingsRoutes} from './http/mail-settings-routes.js';
import {handleWorkspaceRoutes} from './http/workspace-routes.js';
import {handleSystemPromptRoutes} from './http/system-prompt-routes.js';
import {handlePromptLibraryRoutes} from './http/prompt-library-routes.js';
export type ServerOptions = {
  host?: string;
  port?: number;
  noAuth?: boolean;
  allowInsecureNoAuth?: boolean;
  dataDir?: string;
  workspaces?: WorkspaceStore;
  agents?: AgentManager;
  terminals?: TerminalManager;
  voice?: VoiceManager;
  sessionNamer?: SessionNamer;
  mailNotifier?: MailNotifier;
  /** Pi's global prompt templates; tests point it at a temporary directory. */
  promptTemplates?: PromptTemplateStore;
  /** Bearer key for the follow-up decision and draft models; settings themselves live in the database. */
  followUpApiKey?: string;
  /** Tests replace the follow-up model endpoints. */
  followUpFetcher?: typeof fetch;
  voiceCorrectionApiKey?: string;
  voiceCorrectionFetcher?: typeof fetch;
  /** Override orchestrator completion notification debounce (ms). */
  orchestratorDebounceMs?: number;
  /** Override scheduler polling tick interval (ms). */
  schedulerTickMs?: number;
  /** Tests replace the Pi session behind Agent calls, and the grace period before one rings. */
  callConversationFactory?: ConversationFactory;
  callRingDelayMs?: number;
};
export {LOOPBACK_HOSTS};
export class RemotePiServer {
  server: http.Server;
  wss: WebSocketServer;
  auth: AuthStore;
  workspaces: WorkspaceStore;
  agents: AgentManager;
  terminals: TerminalManager;
  metadata: MetadataStore;
  templates: AgentTemplateStore;
  promptTemplates: PromptTemplateStore;
  readonly followUp: FollowUpAdvisor;
  readonly unseen = new UnseenResults();
  readonly calls: AgentCallService;
  orchestratorHub!: OrchestratorHub;
  orchestratorService!: OrchestratorService;
  schedules!: ScheduleManager;
  private readonly orchestratorDir: string;
  private opts: Required<Pick<ServerOptions, 'host' | 'port'>>;
  private readonly noAuth: boolean;
  private readonly allowInsecureNoAuth: boolean;
  private dataDir: string;
  private clients = new Set<WebSocket>();
  drafts = new DraftHub();
  private unsubscribeMetadata?: () => void;
  private sessionIndexTimes = new Map<string, number>();
  private sessionIndexJobs = new Map<string, Promise<void>>();
  private agentIndexJobs = new Map<string, Promise<void>>();
  private voice?: VoiceManager;
  readonly sottoStt: SottoSttService;
  readonly voiceCorrection: VoiceCorrectionService;
  private sessionNamer?: SessionNamer;
  private mailNotifier?: MailNotifier;
  private loginLimiter = new LoginLimiter();
  constructor(options: ServerOptions = {}) {
    this.opts = {host: options.host ?? '127.0.0.1', port: options.port ?? 11318};
    this.noAuth = options.noAuth ?? false;
    this.allowInsecureNoAuth = options.allowInsecureNoAuth ?? false;
    this.dataDir = options.dataDir ?? defaultDataDir();
    this.orchestratorDir = path.join(this.dataDir, ORCHESTRATOR_DIR);
    this.auth = new AuthStore(this.dataDir);
    this.metadata = new MetadataStore(this.dataDir);
    this.sottoStt = new SottoSttService(this.metadata);
    this.voiceCorrection = new VoiceCorrectionService(this.metadata, {
      apiKey: options.voiceCorrectionApiKey,
      fetcher: options.voiceCorrectionFetcher
    });
    this.templates = new AgentTemplateStore(path.join(this.dataDir, AGENT_TEMPLATES_DIR));
    this.promptTemplates = options.promptTemplates ?? new PromptTemplateStore();
    this.followUp = new FollowUpAdvisor({
      templates: () => this.promptTemplates.list().templates,
      apiKey: options.followUpApiKey,
      fetcher: options.followUpFetcher
    });
    this.workspaces = options.workspaces ?? new WorkspaceStore();
    this.voice = options.voice;
    this.sessionNamer = options.sessionNamer;
    this.mailNotifier = options.mailNotifier;
    this.agents =
      options.agents ??
      new AgentManager(this.workspaces, (agentId, cwd, sessionFile, profile, backendOptions) =>
        createSdkBackend(
          agentId,
          cwd,
          sessionFile,
          profile,
          profile === 'orchestrator'
            ? {...backendOptions, orchestratorBridge: this.orchestratorToolBridge()}
            : backendOptions
        )
      );
    this.orchestratorHub = new OrchestratorHub({
      agents: this.agents,
      debounceMs: options.orchestratorDebounceMs,
      log: message => console.error(message)
    });
    this.schedules = new ScheduleManager({
      connection: () => this.metadata.connection,
      schedulesDir: path.join(this.dataDir, SCHEDULES_DIR),
      agents: this.agents,
      workspaces: this.workspaces,
      metadata: this.metadata,
      templates: this.templates,
      mailNotifier: this.mailNotifier,
      onAgentRemoved: agentId => this.agentRemoved(agentId),
      tickMs: options.schedulerTickMs,
      log: message => console.error(message)
    });
    this.orchestratorService = new OrchestratorService({
      agents: this.agents,
      workspaces: this.workspaces,
      metadata: this.metadata,
      templates: this.templates,
      orchestratorHub: this.orchestratorHub,
      schedules: this.schedules,
      orchestratorDir: this.orchestratorDir,
      followUp: this.followUp,
      ensureSessionIndex: (workspace, cwd, force) => this.ensureSessionIndex(workspace, cwd, force),
      indexAgentSession: agentId => this.indexAgentSession(agentId),
      recordUserPrompt: (agentId, text) => {
        this.voice?.recordUserPrompt(agentId, text);
        this.sessionNamer?.recordUserPrompt(agentId, text);
      },
      onAgentRemoved: agentId => this.agentRemoved(agentId)
    });
    this.calls = new AgentCallService({
      agents: this.agents,
      unseen: this.unseen,
      metadata: this.metadata,
      callsDir: path.join(this.dataDir, CALLS_DIR),
      readSession: input => this.orchestratorService.readSession(input),
      sendToAgent: (agentId, message) => this.sendPrompt(agentId, message),
      createConversation: options.callConversationFactory,
      ringDelayMs: options.callRingDelayMs,
      log: message => console.error(message)
    });
    this.terminals = options.terminals ?? new TerminalManager(this.workspaces);
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.wss = new WebSocketServer({noServer: true, maxPayload: 2 * 1024 * 1024});
    this.server.on('upgrade', (req, socket, head) => void this.upgrade(req, socket, head));
    this.wss.on('connection', (ws, req) => {
      const match = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname.match(
        /^\/api\/v1\/terminals\/([^/]+)\/ws$/
      );
      if (match)
        handleTerminalSocket(
          {terminals: this.terminals, clients: this.clients},
          ws,
          decodeURIComponent(match[1])
        );
      else
        handleAgentSocket(
          {
            agents: this.agents,
            drafts: this.drafts,
            orchestratorHub: this.orchestratorHub,
            schedules: this.schedules,
            voice: this.voice,
            sessionNamer: this.sessionNamer,
            recordPrompt: text => this.recordPrompt(text),
            followUp: this.followUp,
            unseen: this.unseen,
            calls: this.calls,
            clients: this.clients
          },
          ws
        );
    });
  }
  async start() {
    if (this.allowInsecureNoAuth && !this.noAuth)
      throw Object.assign(
        new Error('allowInsecureNoAuth requires noAuth (--allow-insecure-no-auth requires --no-auth)'),
        {code: 'INVALID_OPTIONS'}
      );
    if (this.noAuth && !this.allowInsecureNoAuth && !LOOPBACK_HOSTS.includes(this.opts.host))
      throw Object.assign(
        new Error(
          'noAuth requires a loopback host (127.0.0.1, ::1 or localhost); use --allow-insecure-no-auth (allowInsecureNoAuth: true) to explicitly allow remote access without authentication'
        ),
        {code: 'INVALID_BIND_ADDRESS'}
      );
    if (this.allowInsecureNoAuth)
      console.warn(
        'WARNING: --allow-insecure-no-auth disables loopback bind and Host/Origin restrictions. Anyone who can reach this server, including through a web page, can access workspaces and control agents and terminals without a pairing code. Use only on a trusted, access-controlled network.'
      );
    const first: {token?: string} = this.noAuth ? {} : await this.auth.init();
    this.metadata.init();
    this.schedules.init();
    this.sottoStt.load();
    this.voiceCorrection.load();
    if (this.mailNotifier) {
      const settings = this.metadata.getSetting<Partial<MailNotificationSettings>>('mailNotifications');
      if (settings)
        try {
          this.mailNotifier.updateSettings(settings);
        } catch (error) {
          console.error(`Ignoring invalid stored mail notification settings: ${(error as Error).message}`);
        }
    }
    const followUpSettings = this.metadata.getSetting<Partial<FollowUpSettings>>('followUpAdvisor');
    if (followUpSettings)
      try {
        this.followUp.updateSettings(followUpSettings);
      } catch (error) {
        console.error(`Ignoring invalid stored follow-up settings: ${(error as Error).message}`);
      }
    await this.loadMetadata();
    this.unseen.init(
      this.metadata.connection,
      this.agents.list().map(agent => agent.agentId)
    );
    this.calls.init();
    this.orchestratorHub.start();
    this.schedules.start();
    this.unsubscribeMetadata = this.agents.subscribeAll((agentId, event) => {
      const record = this.agents.get(agentId).record;
      const applyName = async (name: string) => {
        if (this.agents.get(agentId).record.sessionName?.trim()) return;
        await this.agents.setSessionName(agentId, name);
        this.metadata.saveAgent(this.agents.get(agentId).record);
      };
      // The namer owns naming whenever it is enabled, so the voice summary never races it for the same name.
      this.sessionNamer?.handleAgentEvent(agentId, event.event, {
        sessionName: record.sessionName,
        setSessionName: applyName
      });
      if (!this.schedules.isScheduledAgent(agentId)) {
        this.voice?.handleAgentEvent(agentId, event.event, {
          sessionName: record.sessionName,
          ...(this.sessionNamer ? {} : {setSessionName: applyName})
        });
        this.mailNotifier?.handleAgentEvent(agentId, event.event, {
          sessionName: record.sessionName,
          workspaceLabel: record.workspaceId ? this.workspaces.get(record.workspaceId)?.label : undefined,
          cwd: record.cwd
        });
        this.followUp.handleAgentEvent(agentId, event.event);
        this.unseen.handleAgentEvent(agentId, event.event);
      }
      if (
        ['message_end', 'agent_end', 'agent_settled', 'session_info_changed'].includes(
          String(event.event.type)
        )
      ) {
        const record = this.agents.get(agentId).record;
        this.metadata.scheduleAgent(record);
        if (['agent_end', 'agent_settled', 'session_info_changed'].includes(String(event.event.type)))
          void this.indexAgentSession(agentId);
      }
    });
    if (first.token) console.log(`Remote Pi pairing code (shown once; save it securely): ${first.token}`);
    await new Promise<void>(r => this.server.listen(this.opts.port, this.opts.host, r));
    return this.address();
  }
  address() {
    const a = this.server.address();
    return typeof a === 'object' && a ? {host: this.opts.host, port: a.port} : undefined;
  }
  /** History is a convenience: failing to record it must never fail sending the message itself. */
  private recordPrompt(text: string) {
    try {
      this.metadata.recordPrompt(text);
    } catch (error) {
      console.error(`Unable to record prompt history: ${(error as Error).message}`);
    }
  }
  /** Every way an Agent is archived (Web UI, orchestrator, scheduler) ends what refers to it. */
  private agentRemoved(agentId: string) {
    this.orchestratorHub.handleAgentRemoved(agentId);
    this.unseen.forget(agentId);
    this.calls.handleAgentRemoved(agentId);
  }
  /** A message the user confirmed on a call: sent like a typed prompt, queued while the Agent runs. */
  private async sendPrompt(agentId: string, message: string) {
    this.recordPrompt(message);
    this.voice?.recordUserPrompt(agentId, message);
    this.sessionNamer?.recordUserPrompt(agentId, message);
    return (await this.agents.submitCommand(agentId, 'prompt', message)) ?? 'handled';
  }
  /** In-process bridge for `profile=orchestrator` Agents. Reuses server services directly without HTTP/tokens. */
  orchestratorToolBridge(): OrchestratorToolBridge {
    return {
      listWorkspaces: () => this.orchestratorService.listWorkspaces(),
      listModels: input => this.orchestratorService.listModels(input),
      listTemplates: () => this.orchestratorService.listTemplates(),
      listAgents: (callerId, filter) => this.orchestratorService.listAgents(callerId, filter),
      searchSessions: (callerId, input) => this.orchestratorService.searchSessions(callerId, input),
      readSession: input => this.orchestratorService.readSession(input),
      createWorker: (callerId, input) => this.orchestratorService.createWorker(callerId, input),
      sendMessage: (callerId, input) => this.orchestratorService.sendMessage(callerId, input),
      watchAgents: (callerId, input) => this.orchestratorService.watchAgents(callerId, input),
      controlAgent: (callerId, input) => this.orchestratorService.controlAgent(callerId, input),
      listSchedules: () => this.orchestratorService.listSchedules(),
      listScheduleRuns: (taskId, limit) => this.orchestratorService.listScheduleRuns(taskId, limit),
      createSchedule: (callerId, input) => this.orchestratorService.createSchedule(callerId, input),
      updateSchedule: (callerId, id, patch) => this.orchestratorService.updateSchedule(callerId, id, patch),
      deleteSchedule: id => this.orchestratorService.deleteSchedule(id),
      runScheduleNow: id => this.orchestratorService.runScheduleNow(id)
    };
  }
  async stop() {
    await this.calls.close();
    await this.schedules.stop();
    await this.orchestratorHub.stop();
    this.unsubscribeMetadata?.();
    this.unsubscribeMetadata = undefined;
    this.voice?.close();
    this.voiceCorrection.close();
    this.sessionNamer?.close();
    this.followUp.close();
    this.unseen.close();
    await this.mailNotifier?.close();
    await Promise.allSettled([...this.sessionIndexJobs.values(), ...this.agentIndexJobs.values()]);
    this.metadata.flush();
    for (const c of this.clients) c.close();
    for (const a of this.agents.list()) await this.agents.dispose(a.agentId).catch(() => {});
    this.terminals.closeAll();
    this.wss.close();
    await new Promise<void>(r => this.server.close(() => r()));
    this.metadata.close();
  }
  private async upgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) {
    const protocol = req.headers['sec-websocket-protocol'];
    const wsToken = Array.isArray(protocol)
      ? protocol.find(x => x.startsWith('access-token.'))?.slice(13)
      : protocol
          ?.split(',')
          .map(x => x.trim())
          .find(x => x.startsWith('access-token.'))
          ?.slice(13);
    const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname,
      voiceMatch = pathname.match(/^\/api\/v1\/agents\/([^/]+)\/transcribe\/ws$/),
      isTranscription = pathname === '/api/v1/transcribe/ws',
      isSocket =
        pathname === '/api/v1/ws' ||
        /^\/api\/v1\/terminals\/[^/]+\/ws$/.test(pathname) ||
        !!voiceMatch ||
        isTranscription;
    if (!isSocket) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (this.noAuth && !this.allowInsecureNoAuth && !this.localRequest(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = this.clientKey(req),
      retryAfter = this.loginLimiter.retryAfterMs(key);
    if (retryAfter > 0) {
      socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${Math.ceil(retryAfter / 1000)}\r\n\r\n`);
      socket.destroy();
      return;
    }
    const role =
      (await this.authRole(req.headers.authorization)) ??
      (wsToken ? await this.auth.role(wsToken) : undefined);
    if (!role) {
      this.loginLimiter.recordFailure(key);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (role === 'voice') {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    this.loginLimiter.clear(key);
    if (voiceMatch || isTranscription) {
      try {
        if (voiceMatch) this.agents.get(decodeURIComponent(voiceMatch[1]));
        this.sottoStt.streamUrl();
      } catch {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, ws => {
        this.clients.add(ws);
        ws.on('close', () => this.clients.delete(ws));
        this.sottoStt.stream(ws);
      });
      return;
    }
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req));
  }
  private clientKey(req: http.IncomingMessage) {
    return req.socket.remoteAddress ?? 'unknown';
  }
  private async loadMetadata() {
    let workspaces = this.metadata.listWorkspaces();
    if (!workspaces.length) {
      for (const workspace of this.workspaces.list()) this.metadata.saveWorkspace(workspace);
      workspaces = this.metadata.listWorkspaces();
    }
    this.workspaces.replace(workspaces);
    let agents = this.metadata.listAgents();
    if (!agents.length) {
      for (const agent of this.agents.list()) this.metadata.saveAgent(agent);
      agents = this.metadata.listAgents();
    }
    await this.agents.restore(agents);
  }
  private async ensureSessionIndex(workspace: Workspace, cwd: string, force = false) {
    const key = `${workspace.id}:${cwd}`,
      last = this.sessionIndexTimes.get(key) ?? 0;
    if (!force && Date.now() - last < 30000) return;
    const existing = this.sessionIndexJobs.get(key);
    if (existing) return existing;
    const job = (async () => {
      const sessions = await SessionManager.list(cwd);
      this.metadata.syncSessions(workspace.id, cwd, sessions);
      this.sessionIndexTimes.set(key, Date.now());
    })().finally(() => this.sessionIndexJobs.delete(key));
    this.sessionIndexJobs.set(key, job);
    return job;
  }
  private async indexAgentSession(agentId: string) {
    const existing = this.agentIndexJobs.get(agentId);
    if (existing) return existing;
    const job = (async () => {
      try {
        const record = this.agents.get(agentId).record,
          summary = await this.agents.sessionInfo(agentId);
        this.metadata.upsertSessionFromAgent(record, summary);
        this.metadata.scheduleAgent(record);
      } catch {
        /* Session files may not exist until the first assistant response is persisted. */
      }
    })().finally(() => this.agentIndexJobs.delete(agentId));
    this.agentIndexJobs.set(agentId, job);
    return job;
  }
  /** Without a pairing code the only boundary left is the browser's: loopback Host and, if sent, a loopback Origin. */
  private localRequest(req: http.IncomingMessage) {
    if (!isLoopbackHost(String(req.headers.host ?? ''))) return false;
    const origin = String(req.headers.origin ?? '');
    if (!origin) return true;
    try {
      return isLoopbackHost(new URL(origin).host);
    } catch {
      return false;
    }
  }
  private async authRole(value?: string) {
    if (this.noAuth) return 'full' as const;
    return value?.startsWith('Bearer ') ? this.auth.role(value.slice(7)) : undefined;
  }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    if (this.noAuth) {
      if (!this.allowInsecureNoAuth && !this.localRequest(req))
        return json(res, 403, {
          error: {
            code: 'FORBIDDEN',
            message: 'Without authentication only loopback requests are served',
            requestId
          }
        });
      if (req.headers.origin) res.setHeader('access-control-allow-origin', String(req.headers.origin));
    } else res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'Authorization,Content-Type,X-Audio-Filename');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
    try {
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
      }
      const u = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (req.method === 'GET' && (await serveWebAsset(u.pathname, req, res, {noAuth: this.noAuth}))) return;
      if (req.method === 'GET' && u.pathname === '/health')
        return json(res, 200, {data: {status: 'ok', authRequired: !this.noAuth}});
      const parts = u.pathname.split('/').filter(Boolean);
      if (req.method === 'POST' && u.pathname === '/api/v1/auth/login') {
        const key = this.clientKey(req),
          retryAfter = this.loginLimiter.retryAfterMs(key);
        if (retryAfter > 0) {
          res.setHeader('retry-after', String(Math.ceil(retryAfter / 1000)));
          return json(res, 429, {
            error: {
              code: 'TOO_MANY_ATTEMPTS',
              message: `Too many failed pairing attempts. Retry in ${Math.ceil(retryAfter / 1000)} seconds`,
              requestId
            }
          });
        }
        const b = await readJsonBody(req);
        if (await this.auth.verify(String(b.token ?? ''))) {
          this.loginLimiter.clear(key);
          return json(res, 200, {data: {authenticated: true}});
        }
        const lockedFor = this.loginLimiter.recordFailure(key);
        if (lockedFor > 0) res.setHeader('retry-after', String(Math.ceil(lockedFor / 1000)));
        return json(res, 401, {error: {code: 'UNAUTHORIZED', message: 'Invalid token', requestId}});
      }
      const role = await this.authRole(req.headers.authorization);
      if (!role)
        return json(res, 401, {error: {code: 'UNAUTHORIZED', message: 'Authentication required', requestId}});
      if (
        role === 'voice' &&
        !(
          (req.method === 'POST' && u.pathname === '/api/v1/draft') ||
          (req.method === 'GET' && u.pathname === '/api/v1/system/status')
        )
      )
        return json(res, 403, {
          error: {code: 'FORBIDDEN', message: 'This token cannot access this endpoint', requestId}
        });
      if (req.method === 'POST' && u.pathname === '/api/v1/draft') {
        const b = await readJsonBody(req),
          text = typeof b?.text === 'string' ? b.text : '';
        if (!text.trim())
          return json(res, 400, {error: {code: 'INVALID_REQUEST', message: 'text is required', requestId}});
        if (text.length > 20000)
          return json(res, 413, {error: {code: 'REQUEST_TOO_LARGE', message: 'text is too long', requestId}});
        if (b.agentId !== undefined || b.target !== undefined)
          return json(res, 400, {
            error: {code: 'INVALID_REQUEST', message: 'draft targets are not supported', requestId}
          });
        if (b.mode !== undefined && b.mode !== 'append' && b.mode !== 'replace')
          return json(res, 400, {
            error: {code: 'INVALID_REQUEST', message: 'mode must be append or replace', requestId}
          });
        const {draft, delivered} = this.drafts.add({
          text,
          mode: b.mode ?? 'append',
          source: typeof b.source === 'string' ? b.source.slice(0, 32) : undefined
        });
        return json(res, 200, {data: {id: draft.id, mode: draft.mode, delivered, queued: true}});
      }
      if (req.method === 'GET' && u.pathname === '/api/v1/system/status')
        return json(res, 200, {
          data: {
            version: pkg.version,
            protocolVersion: PROTOCOL_VERSION,
            authRequired: !this.noAuth,
            piVersion: PI_VERSION,
            nodeVersion: process.version,
            uptimeSeconds: Math.floor(process.uptime()),
            agentCount: this.agents.list().length,
            terminalCount: this.terminals.list().length,
            webSocketConnections: this.clients.size,
            voiceEnabled: !!this.voice,
            voiceCapabilities: {
              tts: this.voice?.capabilities().tts ?? false,
              stt: (this.voice?.capabilities().stt ?? false) || this.sottoStt.getSettings().enabled
            },
            sottoStt: this.sottoStt.getSettings(),
            voiceCorrection: this.voiceCorrection.getSettings(),
            sessionNamingEnabled: !!this.sessionNamer,
            followUpAdviceEnabled: this.followUp.getSettings().enabled,
            agentCallsEnabled: this.calls.getSettings().enabled,
            mailNotificationsConfigured: !!this.mailNotifier,
            mailNotificationsEnabled: this.mailNotifier?.getSettings().enabled ?? false
          }
        });
      if (u.pathname === '/api/v1/voice-correction') {
        if (req.method === 'GET')
          return json(res, 200, {
            data: {
              settings: this.voiceCorrection.getSettings(),
              apiKeyConfigured: this.voiceCorrection.apiKeyConfigured
            }
          });
        if (req.method === 'PUT')
          return json(res, 200, {
            data: {
              settings: this.voiceCorrection.update(await readJsonBody(req)),
              apiKeyConfigured: this.voiceCorrection.apiKeyConfigured
            }
          });
        if (req.method === 'POST') {
          const body = await readJsonBody(req),
            controller = new AbortController();
          const cancel = () => controller.abort();
          res.once('close', cancel);
          try {
            return json(res, 200, {data: await this.voiceCorrection.correct(body, controller.signal)});
          } finally {
            res.off('close', cancel);
          }
        }
      }
      if (u.pathname === '/api/v1/agent-calls') {
        if (req.method === 'GET')
          return json(res, 200, {data: {settings: this.calls.getSettings(), calls: this.calls.views()}});
        if (req.method === 'PUT')
          return json(res, 200, {data: {settings: this.calls.updateSettings(await readJsonBody(req))}});
      }
      // Pi's model list, as for a new Agent, for choosing the model that makes the calls.
      if (req.method === 'GET' && u.pathname === '/api/v1/agent-calls/models')
        return json(res, 200, {
          data: await this.agents.capabilityPreviewAt(path.join(this.dataDir, CALLS_DIR))
        });
      if (req.method === 'GET' && u.pathname === '/api/v1/agent-calls/history')
        return json(res, 200, {data: this.calls.history(Number(u.searchParams.get('limit') ?? 20))});
      if (req.method === 'GET' && u.pathname === '/api/v1/speech/voices')
        return json(res, 200, {data: await this.sottoStt.voices()});
      if (req.method === 'POST' && u.pathname === '/api/v1/speech') {
        const body = await readJsonBody(req),
          controller = new AbortController();
        res.once('close', () => controller.abort());
        const audio = await this.sottoStt.speech(body?.text, body?.voice, controller.signal);
        res.writeHead(200, {'content-type': 'audio/pcm;rate=24000', 'cache-control': 'no-store'});
        try {
          for await (const chunk of audio as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
        } catch {
          /* The browser stopped listening (barge-in), or Sotto went away mid-sentence. */
        }
        return res.end();
      }
      if (u.pathname === '/api/v1/sotto-stt') {
        if (req.method === 'GET') return json(res, 200, {data: this.sottoStt.getSettings()});
        if (req.method === 'PUT')
          return json(res, 200, {data: await this.sottoStt.update(await readJsonBody(req))});
      }
      if (req.method === 'POST' && u.pathname === '/api/v1/transcribe') {
        const mime = String(req.headers['content-type'] ?? 'audio/webm').split(';')[0];
        if (this.sottoStt.getSettings().enabled) {
          if (mime !== 'application/octet-stream')
            throw Object.assign(new Error('Sotto requires 16 kHz float32 PCM'), {code: 'INVALID_REQUEST'});
          return json(res, 200, {data: await this.sottoStt.transcribe(await readBinaryBody(req))});
        }
        if (!this.voice)
          throw Object.assign(new Error('Voice service is disabled'), {code: 'VOICE_DISABLED'});
        const filename = String(req.headers['x-audio-filename'] ?? 'recording.webm');
        return json(res, 200, {
          data: await this.voice.transcribe(await readBinaryBody(req), mime, filename)
        });
      }
      if (
        await handleMailSettingsRoutes(
          {mailNotifier: this.mailNotifier, metadata: this.metadata},
          req,
          res,
          u
        )
      )
        return;
      const workspaceContext = {
        workspaces: this.workspaces,
        terminals: this.terminals,
        metadata: this.metadata,
        ensureSessionIndex: (workspace: Workspace, cwd: string, force?: boolean) =>
          this.ensureSessionIndex(workspace, cwd, force)
      };
      if (await handleWorkspaceRoutes(workspaceContext, req, res, u, parts, requestId)) return;
      if (
        await handlePromptLibraryRoutes(
          {
            metadata: this.metadata,
            promptTemplates: this.promptTemplates,
            followUp: this.followUp,
            agents: this.agents,
            body: () => readJsonBody(req)
          },
          req,
          res,
          u,
          parts
        )
      )
        return;
      if (
        await handleSystemPromptRoutes(
          {
            agents: this.agents,
            templates: this.templates,
            orchestratorDir: this.orchestratorDir,
            body: () => readJsonBody(req)
          },
          req,
          res,
          u,
          parts
        )
      )
        return;
      if (
        await handleScheduleAndOrchestratorRoutes(
          {
            schedules: this.schedules,
            orchestratorHub: this.orchestratorHub,
            body: () => readJsonBody(req)
          },
          req,
          res,
          u,
          parts
        )
      )
        return;
      const agentContext = {
        agents: this.agents,
        templates: this.templates,
        metadata: this.metadata,
        workspaces: this.workspaces,
        orchestratorDir: this.orchestratorDir,
        onAgentRemoved: (agentId: string) => this.agentRemoved(agentId),
        voice: this.voice,
        sottoStt: this.sottoStt,
        sessionNamer: this.sessionNamer,
        ensureSessionIndex: (workspace: Workspace, cwd: string, force?: boolean) =>
          this.ensureSessionIndex(workspace, cwd, force),
        indexAgentSession: (agentId: string) => this.indexAgentSession(agentId),
        recordPrompt: (text: string) => this.recordPrompt(text),
        body: () => readJsonBody(req),
        binaryBody: () => readBinaryBody(req)
      };
      if (await handleAgentRoutes(agentContext, req, res, u, parts)) return;
      return json(res, 404, {error: {code: 'NOT_FOUND', message: 'Not found', requestId}});
    } catch (e) {
      const x = e as any;
      return json(res, errorStatus(x.code), {
        error: {code: x.code ?? 'BAD_REQUEST', message: x.message ?? 'Request failed', requestId}
      });
    }
  }
}
