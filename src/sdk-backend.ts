import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionUIContext
} from '@earendil-works/pi-coding-agent';
import {EventEmitter} from 'node:events';
import {existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import type {
  SessionBackend,
  AgentEvent,
  SessionQueue,
  SessionState,
  QueuedInputDisposition
} from './sessions.js';
import type {AgentTemplateSnapshot} from './agent-templates.js';
import type {TimelineSource} from './session-feed.js';
import type {TimelineEntry} from './timeline.js';
import {PERFORMANCE_ENTRY, SessionPerformanceTracker} from './session-performance.js';
import {SafePause} from './safe-pause.js';

import {
  CROSS_AGENT_TOOL_NAMES,
  createCrossAgentExtension,
  type CrossAgentToolBridge
} from './cross-agent/pi-extension.js';

export type BackendOptions = {
  /** An existing session to open; without it (or before its file is written) a new one is created. */
  sessionFile?: string;
  /** The id of the session: a session whose file was never written is created again under it. */
  sessionId?: string;
  /** System prompt template copied onto the session at creation time. */
  template?: AgentTemplateSnapshot;
  /** Ignore SYSTEM.md / APPEND_SYSTEM.md and templates: Pi's built-in prompt, used for previews only. */
  piDefaultPrompt?: boolean;
  /** Whether the model is offered the cross-agent (`pi2web_*`) tools; see setCrossAgent(). */
  crossAgent?: boolean;
  /** In-process bridge behind the cross-agent tools. Without it they are not registered at all. */
  crossAgentBridge?: CrossAgentToolBridge;
};
/** The cross-agent switch of one session, read by its tools and changed by setCrossAgent(). */
export type CrossAgentSwitch = {enabled: boolean};

/** Older Pi builds resolved steer()/followUp() with undefined; treat anything but an explicit `handled` as queued. */
const normalizeDisposition = (value: unknown): QueuedInputDisposition =>
  value === 'handled' ? 'handled' : 'queued';

/** Real in-process Pi SDK backend with session/model/extension controls exposed to remote clients. */
export class SdkBackend implements SessionBackend {
  private disposed = false;
  private events = new EventEmitter();
  private readonly safePause: SafePause;
  private pendingUi = new Map<
    string,
    {resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout>}
  >();
  private constructor(
    private readonly session: AgentSession,
    private readonly cwd: string,
    private readonly crossAgent?: CrossAgentSwitch
  ) {
    const performance = new SessionPerformanceTracker(run =>
      this.session.sessionManager.appendCustomEntry(PERFORMANCE_ENTRY, run)
    );
    this.session.subscribe(event => performance.apply(event as AgentEvent));
    this.safePause = new SafePause(session, state => this.events.emit('event', {type: 'safe_pause', state}));
  }
  /** Ask the running turn to stop before its next model request (see SafePause). */
  requestPause() {
    return this.safePause.request();
  }
  cancelPause() {
    return this.safePause.cancel();
  }
  static async create(cwd: string, options: BackendOptions = {}): Promise<SdkBackend> {
    const {sessionFile, sessionId, template, piDefaultPrompt, crossAgentBridge} = options;
    // Pi writes a session file with its first message. Before that, opening the path would start a
    // session with a new id, so an empty session is created again under the id it already has.
    const sessionManager =
      sessionFile && existsSync(sessionFile)
        ? SessionManager.open(sessionFile)
        : SessionManager.create(cwd, undefined, sessionId ? {id: sessionId} : undefined);
    const callerId = sessionManager.getSessionId();
    // Inline instead of auto-discovered, so Pi outside pi2web never has these tools. They are registered
    // inactive and reach the model only while the session's switch is on.
    const crossAgent = crossAgentBridge ? {enabled: options.crossAgent === true} : undefined;
    const extensionFactories = crossAgent
      ? [
          {
            name: 'pi2web-cross-agent',
            factory: createCrossAgentExtension(callerId, crossAgentBridge!, () => crossAgent.enabled)
          }
        ]
      : [];
    // A template behaves like Pi's own prompt files: `replace` stands in for SYSTEM.md, `append` follows
    // APPEND_SYSTEM.md. `piDefaultPrompt` ignores both files to show what Pi itself would send.
    const systemPromptOverride = piDefaultPrompt
      ? () => undefined
      : template?.mode === 'replace'
        ? () => template.systemPrompt
        : undefined;
    const appendSystemPromptOverride = piDefaultPrompt
      ? () => []
      : template?.mode === 'append'
        ? (base: string[]) => [...base, template.systemPrompt]
        : undefined;
    // Like Pi's own default loader, ours shares the session's settings instead of reading a second copy.
    const settingsManager =
      extensionFactories.length || systemPromptOverride || appendSystemPromptOverride
        ? SettingsManager.create(cwd, getAgentDir())
        : undefined;
    const resourceLoader = settingsManager
      ? new DefaultResourceLoader({
          cwd,
          agentDir: getAgentDir(),
          settingsManager,
          extensionFactories,
          systemPromptOverride,
          appendSystemPromptOverride
        })
      : undefined;
    if (resourceLoader) await resourceLoader.reload();
    const {session, modelFallbackMessage} = await createAgentSession({
      cwd,
      sessionManager,
      resourceLoader,
      ...(settingsManager ? {settingsManager} : {})
    });
    if (modelFallbackMessage && !session.state.model) {
      session.dispose();
      throw Object.assign(new Error(modelFallbackMessage), {code: 'PI_MODEL_UNAVAILABLE'});
    }
    return SdkBackend.fromSession(session, cwd, crossAgent);
  }
  /**
   * Wrap an existing Pi session; tests use it to drive a real session with a scripted model.
   * `crossAgent` is the switch the session's cross-agent extension reads, when it has one.
   */
  static async fromSession(session: AgentSession, cwd: string, crossAgent?: CrossAgentSwitch) {
    const backend = new SdkBackend(session, cwd, crossAgent);
    await session.bindExtensions({uiContext: backend.extensionUi()});
    backend.applyCrossAgent();
    return backend;
  }
  /**
   * Show or hide the cross-agent tools, also in the middle of a run: Pi declares the change to the model
   * before its next request, and records it in the transcript.
   */
  async setCrossAgent(enabled: boolean) {
    if (!this.crossAgent) return;
    this.crossAgent.enabled = enabled;
    this.applyCrossAgent();
  }
  /**
   * Make the active tools match the switch. Pi restores the tools a transcript declared when it opens a
   * session or moves in its tree, which may predate a change made while the session was unloaded.
   */
  private applyCrossAgent() {
    if (!this.crossAgent) return;
    const active = this.session.getActiveToolNames(),
      others = active.filter(name => !CROSS_AGENT_TOOL_NAMES.has(name)),
      tools = this.session
        .getAllTools()
        .map(tool => tool.name)
        .filter(name => CROSS_AGENT_TOOL_NAMES.has(name)),
      wanted = this.crossAgent.enabled ? [...others, ...tools] : others;
    if (wanted.length === active.length && wanted.every(name => active.includes(name))) return;
    this.session.setActiveToolsByName(wanted);
  }
  // Slash commands, skills and prompt templates are expanded by prompt() itself (expandPromptTemplates defaults to true),
  // so `/name args` typed in the web composer behaves exactly like the Pi TUI.
  prompt(message: string, onAccepted?: () => void) {
    return this.session.prompt(message, {preflightResult: onAccepted});
  }
  // Since pi 0.99 steer()/followUp() report whether the message reached the running turn (`handled`)
  // or waits for it (`queued`); the web composer shows that difference instead of guessing.
  async steer(message: string): Promise<QueuedInputDisposition> {
    return normalizeDisposition(await this.session.steer(message));
  }
  async followUp(message: string): Promise<QueuedInputDisposition> {
    return normalizeDisposition(await this.session.followUp(message));
  }
  async getQueue(): Promise<SessionQueue> {
    return {
      steering: [...this.session.getSteeringMessages()],
      followUp: [...this.session.getFollowUpMessages()]
    };
  }
  /** Drop queued steering and follow-up messages and hand them back so a client can restore them to its composer. */
  async clearQueue(): Promise<SessionQueue> {
    const cleared = this.session.clearQueue();
    return {steering: [...cleared.steering], followUp: [...cleared.followUp]};
  }
  async moveQueue(from: keyof SessionQueue, index: number, expected: string): Promise<SessionQueue> {
    const before = {
      steering: [...this.session.getSteeringMessages()],
      followUp: [...this.session.getFollowUpMessages()]
    };
    if (!this.session.isStreaming || before[from][index] !== expected)
      throw Object.assign(new Error('Queued message has changed or already been consumed'), {
        code: 'QUEUE_CHANGED'
      });
    const to = from === 'steering' ? 'followUp' : 'steering';
    before[from].splice(index, 1);
    before[to].push(expected);
    if ([...before.steering, ...before.followUp].some(text => text.startsWith('/')))
      throw Object.assign(new Error('Slash commands cannot be moved safely'), {code: 'QUEUE_CHANGED'});
    // Pi exposes clearQueue(), but no per-message move. Clear and requeue in the same JS turn:
    // steer()/followUp() enqueue synchronously before their promises settle. No model callback can
    // drain the half-updated queue between these calls. Never replace a stale queue by index alone.
    this.session.clearQueue();
    const pending = [
      ...before.steering.map(text => this.session.steer(text)),
      ...before.followUp.map(text => this.session.followUp(text))
    ];
    await Promise.all(pending);
    return this.getQueue();
  }
  abort() {
    return this.session.abort();
  }
  async getState(): Promise<SessionState> {
    return {
      sessionId: this.session.sessionId,
      sessionFile: this.session.sessionFile,
      sessionName: this.session.sessionName,
      cwd: this.cwd,
      status: this.disposed ? 'stopped' : this.session.isStreaming ? 'streaming' : 'idle'
    };
  }
  timeline(): TimelineSource {
    const manager = this.session.sessionManager;
    return {
      sessionId: this.session.sessionId,
      leafId: manager.getLeafId(),
      entries: () => manager.getBranch() as unknown as TimelineEntry[]
    };
  }
  /** The effective system prompt Pi will send next, plus the prompt files that contributed to it. */
  async getSystemPrompt() {
    const loader = this.session.resourceLoader;
    return {
      systemPrompt: this.session.systemPrompt,
      systemFile: loader.getSystemPromptSource()?.path,
      appendFiles: loader.getAppendSystemPromptSources().map(source => source.path),
      contextFiles: loader.getAgentsFiles().agentsFiles.map(file => file.path)
    };
  }
  async getCapabilities() {
    const current = this.session.model as any;
    // ModelRuntime.getAvailable() is async since 0.80.8 and may consult provider auth; the snapshot keeps
    // an unauthenticated or offline call from blocking the capabilities endpoint.
    const available = await this.session.modelRuntime
      .getAvailable()
      .catch(() => this.session.modelRuntime.getAvailableSnapshot());
    return {
      model: current ? this.modelInfo(current) : null,
      models: available.map((model: any) => this.modelInfo(model)),
      thinkingLevel: this.session.thinkingLevel,
      thinkingLevels: this.session.getAvailableThinkingLevels(),
      supportsThinking: this.session.supportsThinking()
    };
  }
  /** Slash commands the composer can offer: file-based prompt templates and skills discovered for this cwd. */
  async listCommands() {
    const loader = this.session.resourceLoader;
    const prompts = loader.getPrompts().prompts.map(prompt => ({
      name: prompt.name,
      description: prompt.description,
      argumentHint: prompt.argumentHint,
      source: 'prompt' as const
    }));
    const skills = loader.getSkills().skills.map(skill => ({
      name: `skill:${skill.name}`,
      description: skill.description,
      source: 'skill' as const
    }));
    return [...prompts, ...skills].sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Run a command inside the session so its output is recorded in the transcript (`!!` keeps it out of the model context). */
  async runBash(command: string, excludeFromContext = false) {
    const id = randomUUID();
    this.events.emit('event', {type: 'bash_execution_start', id, command});
    try {
      const result = await this.session.executeBash(command, undefined, {excludeFromContext, id});
      this.events.emit('event', {type: 'bash_execution_end', id, command, ...result});
      return {id, ...result};
    } catch (error) {
      this.events.emit('event', {
        type: 'bash_execution_end',
        id,
        command,
        isError: true,
        errorMessage: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }
  abortBash() {
    this.session.abortBash();
  }
  async getSession() {
    // No getTree(): it nests one level per entry, so JSON.stringify overflows the stack on a long session.
    // Clients rebuild the tree from the entries' parentId.
    return {
      ...(await this.getSessionInfo()),
      leafId: this.session.sessionManager.getLeafId(),
      entries: this.session.sessionManager.getEntries(),
      userMessages: this.session.getUserMessagesForForking()
    };
  }
  async getSessionInfo() {
    return {
      sessionId: this.session.sessionId,
      sessionFile: this.session.sessionFile,
      sessionName: this.session.sessionName,
      stats: this.session.getSessionStats(),
      contextUsage: this.session.getContextUsage()
    };
  }
  compact(instructions?: string) {
    return this.session.compact(instructions);
  }
  /**
   * `persist` also makes the model Pi's global default, so the next new session starts with it.
   * Since pi 0.84.3 setModel() is session-scoped unless asked to persist (the TUI's Ctrl+S).
   */
  async setModel(provider: string, modelId: string, persist = false) {
    const model = this.session.modelRuntime.getModel(provider, modelId);
    if (!model) throw Object.assign(new Error('Model not found'), {code: 'MODEL_NOT_FOUND'});
    await this.session.setModel(model, {persist});
    // The settings write is queued; finish it before a new session reads the default.
    if (persist) await this.session.settingsManager.flush();
  }
  async setThinkingLevel(level: string) {
    if (level !== 'off' && !this.session.getAvailableThinkingLevels().includes(level as any))
      throw Object.assign(new Error('Invalid thinking level'), {code: 'INVALID_THINKING_LEVEL'});
    this.session.setThinkingLevel(level as any);
  }
  async setSessionName(name: string) {
    const value = name.trim();
    if (!value || value.length > 200)
      throw Object.assign(new Error('Session name must be 1-200 characters'), {code: 'INVALID_SESSION_NAME'});
    this.session.setSessionName(value);
  }
  async navigate(entryId: string) {
    const result = await this.session.navigateTree(entryId);
    this.applyCrossAgent();
    return result;
  }
  /**
   * A new session file with the branch before the user message `entryId`. The source session is left
   * as is: like Pi's own fork, the branch is cut on a separate manager opened on the file, because
   * createBranchedSession() switches the manager it runs on over to the new file.
   */
  async fork(entryId: string) {
    const manager = this.session.sessionManager;
    const entry: any = manager.getEntry(entryId);
    if (!entry || entry.type !== 'message' || entry.message?.role !== 'user')
      throw Object.assign(new Error('A user message entry is required'), {code: 'SESSION_ENTRY_NOT_FOUND'});
    const content = entry.message.content;
    const selectedText =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter((part: any) => part.type === 'text')
              .map((part: any) => part.text)
              .join('\n')
          : '';
    const current = this.session.sessionFile;
    if (!manager.isPersisted() || !current)
      throw Object.assign(new Error('Session persistence is disabled'), {code: 'SESSION_NOT_PERSISTED'});
    const sessionDir = manager.getSessionDir();
    // A session file exists once it holds a user message, so the opened copy has every entry of the branch.
    const sessionFile = entry.parentId
      ? SessionManager.open(current, sessionDir, manager.getCwd()).createBranchedSession(entry.parentId)
      : SessionManager.create(this.cwd, sessionDir, {parentSession: current}).getSessionFile();
    return {sessionFile, selectedText};
  }
  async extensionResponse(requestId: string, value: unknown) {
    if (!this.resolveUiRequest(requestId, value))
      throw Object.assign(new Error('Extension UI request not found'), {code: 'EXTENSION_REQUEST_NOT_FOUND'});
  }
  subscribe(listener: (event: AgentEvent) => void) {
    // A paused run settles like a finished one; notifications must not report it as completed.
    const fromSession = (event: unknown) =>
      listener(
        (event as AgentEvent).type === 'agent_settled' && this.safePause.pausedRunSettled
          ? {...(event as AgentEvent), paused: true}
          : (event as AgentEvent)
      );
    const unsubscribe = this.session.subscribe(fromSession);
    this.events.on('event', listener);
    return () => {
      unsubscribe();
      this.events.off('event', listener);
    };
  }
  async dispose() {
    if (this.disposed) return;
    for (const requestId of this.pendingUi.keys()) this.resolveUiRequest(requestId, undefined);
    await this.session.abort();
    this.session.dispose();
    this.disposed = true;
  }
  private modelInfo(model: any) {
    return {
      provider: model.provider,
      id: model.id,
      name: model.name,
      reasoning: !!model.reasoning,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens
    };
  }
  private resolveUiRequest(requestId: string, value: unknown) {
    const pending = this.pendingUi.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingUi.delete(requestId);
    // Publish before resuming the extension: every client sees the same order,
    // including requests answered elsewhere, timed out, or closed during disposal.
    this.events.emit('event', {type: 'extension_ui_response', requestId});
    pending.resolve(value);
    return true;
  }
  private request(kind: string, payload: Record<string, unknown>): Promise<unknown> {
    const requestId = randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => this.resolveUiRequest(requestId, undefined), 5 * 60_000);
      this.pendingUi.set(requestId, {resolve, timer});
      this.events.emit('event', {type: 'extension_ui_request', requestId, kind, ...payload});
    });
  }
  private extensionUi(): ExtensionUIContext {
    return {
      select: async (title: string, options: string[], opts: unknown) =>
        (await this.request('select', {title, options, opts})) as string | undefined,
      confirm: async (title: string, message: string, opts: unknown) =>
        Boolean(await this.request('confirm', {title, message, opts})),
      input: async (title: string, placeholder: string | undefined, opts: unknown) =>
        (await this.request('input', {title, placeholder, opts})) as string | undefined,
      editor: async (title: string, prefill: string | undefined) =>
        (await this.request('editor', {title, prefill})) as string | undefined,
      notify: (message: string, type: string | undefined) =>
        this.events.emit('event', {type: 'extension_ui_notify', message, notificationType: type ?? 'info'}),
      setStatus: (key: string, text: string | undefined) =>
        this.events.emit('event', {type: 'extension_ui_status', key, text}),
      setWidget: (key: string, content: unknown, options: unknown) =>
        this.events.emit('event', {
          type: 'extension_ui_widget',
          key,
          content: Array.isArray(content) ? content : undefined,
          options
        }),
      setTitle: (title: string) => this.events.emit('event', {type: 'extension_ui_title', title}),
      setWorkingMessage: (message: string | undefined) =>
        this.events.emit('event', {type: 'extension_ui_working_message', message}),
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      onTerminalInput: () => () => {},
      setFooter: () => {},
      setHeader: () => {},
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => '',
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      custom: async () => {
        throw Object.assign(new Error('Custom extension components are unsupported'), {
          code: 'EXTENSION_CUSTOM_UI_UNSUPPORTED'
        });
      }
    } as unknown as ExtensionUIContext;
  }
}
export const createSdkBackend = (cwd: string, options: BackendOptions = {}) =>
  SdkBackend.create(cwd, options);
