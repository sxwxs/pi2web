import type http from 'node:http';
import {listMcpServers, setMcpServerEnabled} from '../mcp.js';
import {readSessionId, type Sessions} from '../sessions.js';
import type {MetadataStore} from '../metadata-store.js';
import type {AgentTemplateStore} from '../agent-templates.js';
import type {Workspace, WorkspaceStore} from '../workspaces.js';
import type {VoiceManager} from '../voice.js';
import type {SottoSttService} from '../sotto-stt.js';
import type {SessionNamer} from '../session-namer.js';
import {json} from './utils.js';

export type SessionRouteContext = {
  sessions: Sessions;
  metadata: MetadataStore;
  templates: AgentTemplateStore;
  workspaces: WorkspaceStore;
  onSessionRemoved?: (sessionId: string) => void;
  /** Cross-agent communication was turned off: the session's completion watches end. */
  onCrossAgentDisabled?: (sessionId: string) => void;
  voice?: VoiceManager;
  sottoStt: SottoSttService;
  sessionNamer?: SessionNamer;
  ensureSessionIndex(workspace: Workspace, cwd: string, force?: boolean): Promise<void>;
  indexOpenSession(sessionId: string): Promise<void>;
  /** Adds what a person typed to the shared composer history. Never throws. */
  recordPrompt?(text: string): void;
  body(): Promise<any>;
  binaryBody(): Promise<Buffer>;
};

/** Handles `/api/v1/models` and `/api/v1/sessions/**`. Returns false for any other route. */
export async function handleSessionRoutes(
  ctx: SessionRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  u: URL,
  parts: string[]
): Promise<boolean> {
  const send = (status: number, data: unknown) => {
    json(res, status, data);
    return true;
  };
  if (req.method === 'GET' && u.pathname === '/api/v1/models') {
    const workspaceId = u.searchParams.get('workspaceId') ?? '',
      relativeCwd = u.searchParams.get('relativeCwd') ?? '.';
    return send(200, {data: await ctx.sessions.capabilityPreview(workspaceId, relativeCwd)});
  }
  // The list carries which template a session uses but not its text; GET /sessions/:id/system-prompt has the full prompt.
  if (req.method === 'GET' && u.pathname === '/api/v1/sessions')
    return send(200, {
      data: ctx.sessions
        .list()
        .map(({template, ...record}) =>
          template
            ? {...record, template: {id: template.id, name: template.name, mode: template.mode}}
            : record
        )
    });
  if (req.method === 'POST' && u.pathname === '/api/v1/sessions') {
    const b = await ctx.body();
    if (b.crossAgent !== undefined && typeof b.crossAgent !== 'boolean')
      throw Object.assign(new Error('crossAgent must be a boolean'), {code: 'INVALID_REQUEST'});
    let sessionFile: string | undefined;
    if (b.sessionFile) {
      const workspace = ctx.workspaces.get(b.workspaceId);
      if (!workspace) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
      const cwd = await ctx.workspaces.resolve(workspace, b.relativeCwd ?? '.');
      await ctx.ensureSessionIndex(workspace, cwd);
      if (!ctx.metadata.hasSessionFile(cwd, b.sessionFile))
        throw Object.assign(new Error('Session is not valid for cwd'), {code: 'SESSION_NOT_FOUND'});
      sessionFile = b.sessionFile;
      // Already open: the same session, unchanged.
      const open = ctx.sessions.find(readSessionId(b.sessionFile), b.sessionFile);
      if (open) return send(200, {data: {...open.record}});
    }
    if (b.templateId !== undefined && b.templateId !== null && typeof b.templateId !== 'string')
      throw Object.assign(new Error('templateId must be a string'), {code: 'INVALID_REQUEST'});
    // The template is copied now; later edits to the template file do not affect this session.
    const template = b.templateId ? ctx.templates.snapshot(b.templateId) : undefined;
    const session = await ctx.sessions.create(b.workspaceId, b.relativeCwd ?? '.', sessionFile, {
      template,
      crossAgent: b.crossAgent === true
    });
    try {
      if (b.model !== undefined) {
        if (!b.model || typeof b.model.provider !== 'string' || typeof b.model.modelId !== 'string')
          throw Object.assign(new Error('model.provider and model.modelId are required'), {
            code: 'INVALID_REQUEST'
          });
        await ctx.sessions.setModel(session.sessionId, b.model.provider, b.model.modelId, true);
      }
      if (b.sessionName !== undefined) {
        if (typeof b.sessionName !== 'string')
          throw Object.assign(new Error('sessionName must be a string'), {code: 'INVALID_REQUEST'});
        await ctx.sessions.setSessionName(session.sessionId, b.sessionName);
      }
      const configured = ctx.sessions.get(session.sessionId).record;
      ctx.metadata.saveSession(configured);
      return send(201, {data: {...configured}});
    } catch (error) {
      await ctx.sessions.remove(session.sessionId).catch(() => {});
      throw error;
    }
  }
  if (parts[2] === 'sessions' && parts.length >= 4) {
    const id = decodeURIComponent(parts[3]);
    if (req.method === 'GET' && parts.length === 4) return send(200, {data: ctx.sessions.get(id).record});
    if (req.method === 'DELETE' && parts.length === 4) {
      await ctx.sessions.dispose(id);
      ctx.metadata.saveSession(ctx.sessions.get(id).record);
      return send(200, {data: {stopped: true}});
    }
    if (req.method === 'POST' && parts[4] === 'archive') {
      const record = await ctx.sessions.archive(id);
      ctx.metadata.archiveSession(record);
      ctx.onSessionRemoved?.(id);
      return send(200, {data: {archived: true}});
    }
    if (req.method === 'GET' && parts[4] === 'state') return send(200, {data: await ctx.sessions.state(id)});
    if (req.method === 'GET' && parts[4] === 'timeline' && parts.length === 5)
      return send(200, {
        data: await ctx.sessions.timeline(
          id,
          Number(u.searchParams.get('limit') ?? 50),
          u.searchParams.get('before') ?? undefined
        )
      });
    if (req.method === 'GET' && parts[4] === 'voice-correction-context' && parts.length === 5)
      return send(200, {data: await ctx.sessions.voiceCorrectionContext(id)});
    if (req.method === 'GET' && parts[4] === 'fork-points' && parts.length === 5)
      return send(200, {data: await ctx.sessions.forkPoints(id)});
    if (req.method === 'GET' && parts[4] === 'performance' && parts.length === 5)
      return send(200, {data: await ctx.sessions.performance(id)});
    // /sessions/:id/items/:itemId — items of a session never change: let the browser keep them for good.
    if (req.method === 'GET' && parts[4] === 'items' && parts.length === 6) {
      const detail = await ctx.sessions.item(id, decodeURIComponent(parts[5]));
      res.setHeader('cache-control', 'private, max-age=31536000, immutable');
      return send(200, {data: detail});
    }
    if (req.method === 'GET' && parts[4] === 'system-prompt')
      return send(200, {data: await ctx.sessions.systemPrompt(id)});
    if (req.method === 'POST' && parts[4] === 'system-prompt') {
      const b = await ctx.body();
      if (b.templateId !== undefined && typeof b.templateId !== 'string')
        throw Object.assign(new Error('templateId must be a string'), {code: 'INVALID_REQUEST'});
      const template = b.templateId ? ctx.templates.snapshot(b.templateId) : undefined;
      const record = await ctx.sessions.setTemplate(id, template, candidate =>
        ctx.metadata.commitSessionTemplate(candidate)
      );
      return send(200, {data: {template: record.template ?? null}});
    }
    // Cross-agent communication can change at any time, also during a run (from the next model request).
    if (req.method === 'POST' && parts[4] === 'cross-agent' && parts.length === 5) {
      const b = await ctx.body();
      if (typeof b.enabled !== 'boolean')
        throw Object.assign(new Error('enabled must be a boolean'), {code: 'INVALID_REQUEST'});
      const record = await ctx.sessions.setCrossAgent(id, b.enabled);
      ctx.metadata.saveSession(record);
      if (!record.crossAgent) ctx.onCrossAgentDisabled?.(id);
      return send(200, {data: {crossAgent: record.crossAgent}});
    }
    if (req.method === 'GET' && parts[4] === 'capabilities')
      return send(200, {data: await ctx.sessions.capabilities(id)});
    // The whole tree (every branch) of the session, and a summary: name, file, stats, context usage.
    if (req.method === 'GET' && parts[4] === 'tree' && parts.length === 5)
      return send(200, {data: await ctx.sessions.tree(id)});
    if (req.method === 'GET' && parts[4] === 'info' && parts.length === 5)
      return send(200, {data: await ctx.sessions.sessionInfo(id)});
    if (req.method === 'POST' && parts[4] === 'compact') {
      const b = await ctx.body();
      return send(200, {data: await ctx.sessions.compact(id, b.instructions)});
    }
    if (req.method === 'POST' && parts[4] === 'model') {
      const b = await ctx.body();
      // A model the user picks becomes the default of the next new session.
      await ctx.sessions.setModel(id, b.provider, b.modelId, true);
      return send(200, {data: await ctx.sessions.capabilities(id)});
    }
    if (req.method === 'POST' && parts[4] === 'thinking') {
      const b = await ctx.body();
      await ctx.sessions.setThinkingLevel(id, b.level);
      return send(200, {data: await ctx.sessions.capabilities(id)});
    }
    if (req.method === 'POST' && parts[4] === 'name') {
      const b = await ctx.body();
      await ctx.sessions.setSessionName(id, b.name);
      const summary = await ctx.sessions.sessionInfo(id),
        record = ctx.sessions.get(id).record;
      ctx.metadata.saveSession(record);
      ctx.metadata.upsertSessionFile(record, summary);
      return send(200, {data: summary});
    }
    if (req.method === 'POST' && parts[4] === 'navigate') {
      const b = await ctx.body();
      return send(200, {data: await ctx.sessions.navigate(id, b.entryId)});
    }
    if (req.method === 'POST' && parts[4] === 'fork') {
      const b = await ctx.body();
      const fork = await ctx.sessions.fork(id, b.entryId);
      ctx.metadata.saveSession(fork.session);
      return send(201, {data: fork});
    }
    if (req.method === 'GET' && parts[4] === 'commands')
      return send(200, {data: await ctx.sessions.listCommands(id)});
    if (req.method === 'POST' && parts[4] === 'bash') {
      const b = await ctx.body();
      if (typeof b.command !== 'string')
        throw Object.assign(new Error('command must be a string'), {code: 'INVALID_REQUEST'});
      const command = b.command.trim();
      if (!command) throw Object.assign(new Error('command is required'), {code: 'INVALID_REQUEST'});
      if (command.length > 8000)
        throw Object.assign(new Error('command is too long'), {code: 'INVALID_REQUEST'});
      ctx.recordPrompt?.(`${b.excludeFromContext === true ? '!!' : '!'}${command}`);
      const result = await ctx.sessions.runBash(id, command, b.excludeFromContext === true);
      ctx.metadata.scheduleSession(ctx.sessions.get(id).record);
      return send(200, {data: result});
    }
    // Safe pause: POST asks the running turn to stop before its next model request; DELETE withdraws that.
    if (parts[4] === 'pause' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (req.method === 'POST') await ctx.sessions.requestPause(id);
      else await ctx.sessions.cancelPause(id);
      return send(200, {data: {success: true}});
    }
    if (req.method === 'POST' && parts[4] === 'bash-abort') {
      await ctx.sessions.abortBash(id);
      return send(200, {data: {aborted: true}});
    }
    if (parts[4] === 'queue') {
      if (req.method === 'GET') return send(200, {data: await ctx.sessions.queue(id)});
      if (req.method === 'DELETE') return send(200, {data: await ctx.sessions.clearQueue(id)});
      if (req.method === 'POST' && parts[5] === 'move') {
        const {from, index, expected} = await ctx.body();
        if (
          (from !== 'steering' && from !== 'followUp') ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          typeof expected !== 'string'
        )
          throw Object.assign(new Error('from, index and expected are required'), {code: 'INVALID_REQUEST'});
        return send(200, {data: await ctx.sessions.moveQueue(id, from, index, expected)});
      }
    }
    if (parts[4] === 'mcp') {
      const cwd = ctx.sessions.get(id).record.cwd;
      if (req.method === 'GET') return send(200, {data: listMcpServers(cwd)});
      if (req.method === 'POST') {
        const b = await ctx.body();
        if (typeof b.name !== 'string' || typeof b.enabled !== 'boolean')
          throw Object.assign(new Error('name and enabled are required'), {code: 'INVALID_MCP_REQUEST'});
        return send(200, {data: setMcpServerEnabled(cwd, b.name, b.enabled)});
      }
    }
    if (req.method === 'POST' && parts[4] === 'extension-response') {
      const b = await ctx.body();
      await ctx.sessions.extensionResponse(id, b.requestId, b.value);
      return send(200, {data: {success: true}});
    }
    if (req.method === 'POST' && parts[4] === 'transcribe') {
      ctx.sessions.get(id);
      const mime = String(req.headers['content-type'] ?? 'audio/webm').split(';')[0];
      if (ctx.sottoStt.getSettings().enabled) {
        if (mime !== 'application/octet-stream')
          throw Object.assign(new Error('Sotto requires 16 kHz float32 PCM'), {code: 'INVALID_REQUEST'});
        const audio = await ctx.binaryBody();
        return send(200, {data: await ctx.sottoStt.transcribe(audio)});
      }
      if (!ctx.voice) throw Object.assign(new Error('Voice service is disabled'), {code: 'VOICE_DISABLED'});
      const audio = await ctx.binaryBody(),
        filename = String(req.headers['x-audio-filename'] ?? 'recording.webm');
      return send(200, {data: await ctx.voice.transcribe(audio, mime, filename)});
    }
    if (req.method === 'POST' && ['prompt', 'steer', 'follow-up', 'abort'].includes(parts[4])) {
      const b = await ctx.body();
      if (parts[4] !== 'abort') {
        ctx.recordPrompt?.(String(b.message ?? ''));
        ctx.voice?.recordUserPrompt(id, String(b.message ?? ''));
        ctx.sessionNamer?.recordUserPrompt(id, String(b.message ?? ''));
      }
      const disposition = await ctx.sessions.submitCommand(id, parts[4] as any, b.message ?? '');
      const record = ctx.sessions.get(id).record;
      ctx.metadata.scheduleSession(record);
      if (parts[4] === 'prompt') void ctx.indexOpenSession(id);
      return send(200, {data: {success: true, disposition}});
    }
  }
  return false;
}
