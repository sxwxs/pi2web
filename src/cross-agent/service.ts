import {existsSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import type {Sessions, SessionRecord} from '../sessions.js';
import type {AgentTemplateStore} from '../agent-templates.js';
import type {MetadataStore, SessionFileRow} from '../metadata-store.js';
import type {Workspace, WorkspaceStore} from '../workspaces.js';
import type {FollowUpAdvisor} from '../follow-up-advisor.js';
import type {ScheduleManager, ScheduleTaskInput, ScheduledTask} from '../schedules.js';
import {buildTimeline, contentText, itemBody, pageTimeline, type TimelineEntry} from '../timeline.js';
import {clipSummaryField} from '../voice.js';
import type {WatchHub, WatchView} from './watch-hub.js';

export type CrossAgentServiceDeps = {
  sessions: Sessions;
  workspaces: WorkspaceStore;
  metadata: MetadataStore;
  templates: AgentTemplateStore;
  watchHub: WatchHub;
  schedules: ScheduleManager;
  followUp?: FollowUpAdvisor;
  ensureSessionIndex: (workspace: Workspace, cwd: string, force?: boolean) => Promise<void>;
  indexOpenSession: (sessionId: string) => Promise<void>;
  recordUserPrompt?: (sessionId: string, text: string) => void;
  /** Server-wide cleanup for an archived session (watches, unseen result, calls). */
  onSessionRemoved: (sessionId: string) => void;
};

export type CreateSessionInput = {
  workspaceId?: string;
  relativeCwd?: string;
  /** Absolute directory inside a configured Workspace; automatically matches the deepest Workspace. */
  cwd?: string;
  model?: {provider: string; modelId: string};
  thinkingLevel?: string;
  templateId?: string;
  sessionName?: string;
  initialPrompt?: string;
  notifyOnComplete?: boolean;
  notifyGroup?: string;
  notifyLabel?: string;
};

export type SendMessageInput = {
  sessionId: string;
  message: string;
  mode?: 'prompt' | 'follow-up' | 'steer';
  notifyOnComplete?: boolean;
  notifyGroup?: string;
  notifyLabel?: string;
};

export type ControlSessionAction =
  | 'rename'
  | 'set_model'
  | 'set_thinking'
  | 'pause'
  | 'cancel_pause'
  | 'abort'
  | 'stop'
  | 'archive';

export type ControlSessionInput = {
  sessionId: string;
  action: ControlSessionAction;
  sessionName?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
};

export type ReadSessionInput = {
  sessionId: string;
  limit?: number;
  before?: string;
  itemId?: string;
  offset?: number;
  maxChars?: number;
  includeToolArgs?: boolean;
  includeThinking?: boolean;
};

export type ListSessionsInput = {
  query?: string;
  workspaceId?: string;
  cwd?: string;
  /** Only sessions open in pi2web (true), or only session files that are not (false). */
  open?: boolean;
  /** Open sessions in this state. */
  status?: string;
  /** Open sessions with cross-agent communication on (true) or off (false). */
  crossAgent?: boolean;
  includeContent?: boolean;
  includeSelf?: boolean;
  limit?: number;
};

const invalid = (message: string) => Object.assign(new Error(message), {code: 'INVALID_REQUEST'});
/**
 * Sessions with cross-agent communication on do not message, control or watch each other, so two of them
 * cannot keep waking each other up. Every session they create has it off.
 */
export function assertReachable(target: SessionRecord, action: 'message' | 'control' | 'watch') {
  if (target.crossAgent)
    throw invalid(
      `Cannot ${action} session ${target.sessionId}: it has cross-agent communication on. Ask the user to do it instead.`
    );
}
const MAX_ITEM_BODY_CHARS = 16_000;
const MAX_READ_TEXT_CHARS = 4_000;

export class CrossAgentService {
  constructor(private readonly deps: CrossAgentServiceDeps) {}

  listWorkspaces() {
    return this.deps.workspaces.list();
  }

  async listModels(callerId: string, input: {workspaceId?: string; relativeCwd?: string; cwd?: string} = {}) {
    if (input.workspaceId) {
      return this.deps.sessions.capabilityPreview(input.workspaceId, input.relativeCwd ?? '.');
    }
    if (input.cwd) {
      const matched = await this.deps.workspaces.matchDirectory(input.cwd);
      if (matched)
        return this.deps.sessions.capabilityPreview(
          matched.workspace.id,
          path.relative(matched.workspace.rootPath, matched.cwd) || '.'
        );
    }
    return this.deps.sessions.capabilityPreviewAt(this.deps.sessions.get(callerId).record.cwd);
  }

  listTemplates() {
    return this.deps.templates.list().templates.map(({id, name, description, mode}) => ({
      id,
      name,
      description,
      mode
    }));
  }

  /**
   * One list of the sessions an agent can work with: those open in pi2web, with their live state, and
   * the Pi session files of the Workspaces that are not open (sending a message to one opens it).
   * `query` matches name, directory and id; with `includeContent` it also searches recent messages.
   */
  async listSessions(callerId: string, input: ListSessionsInput = {}) {
    const query = input.query?.trim().toLowerCase() || '';
    const limit = Math.min(50, Math.max(1, Math.trunc(input.limit ?? 20) || 20));
    const cwd = await this.scope(input);
    const watches = new Map<string, WatchView>();
    for (const watch of this.deps.watchHub.listFor(callerId)) watches.set(watch.targetId, watch);
    const matches = (...values: Array<string | undefined>) =>
      !query || values.some(value => (value ?? '').toLowerCase().includes(query));

    const openRecords = this.deps.sessions.list().filter(record => {
      if (!input.includeSelf && record.sessionId === callerId) return false;
      if (input.workspaceId && record.workspaceId !== input.workspaceId) return false;
      return !cwd || record.cwd.toLowerCase().startsWith(cwd.toLowerCase());
    });
    // Open sessions are listed from memory, with live state. The index has their files too (the caller's
    // among them), so it is asked only for the others, before its limit applies.
    const openIds = new Set(this.deps.sessions.list().map(record => record.sessionId));
    const isListed = (record: SessionRecord) =>
      input.open !== false &&
      (!input.status || record.status === input.status) &&
      (input.crossAgent === undefined || record.crossAgent === input.crossAgent);
    // Not open: only what the index knows, so no live state; cross-agent communication is off for them.
    const listsFiles = input.open !== true && !input.status && input.crossAgent !== true;

    const results = new Map<string, Record<string, unknown>>();
    for (const record of openRecords)
      if (isListed(record) && matches(record.sessionName, record.cwd, record.sessionId))
        results.set(record.sessionId, this.openView(record, watches.get(record.sessionId)));
    if (listsFiles)
      for (const file of this.deps.metadata.searchSessionFiles({
        query: query || undefined,
        workspaceId: input.workspaceId,
        cwd,
        limit,
        excludeIds: openIds
      }))
        results.set(file.id, this.fileView(file));

    if (input.includeContent && query) {
      // A bounded scan of the most recent sessions in scope, yielding between files so large JSONL
      // files do not starve other clients.
      const candidates = [
        ...openRecords
          .filter(record => isListed(record) && record.sessionFile)
          .map(record => ({
            id: record.sessionId,
            path: record.sessionFile!,
            view: () => this.openView(record)
          })),
        ...(listsFiles
          ? this.deps.metadata
              .searchSessionFiles({workspaceId: input.workspaceId, cwd, limit: 60, excludeIds: openIds})
              .map(file => ({id: file.id, path: file.path, view: () => this.fileView(file)}))
          : [])
      ];
      let found = 0;
      for (const candidate of candidates.slice(0, 40)) {
        if (found >= limit) break;
        const snippet = scanSessionFileForText(candidate.path, query);
        if (snippet) {
          found++;
          const view = results.get(candidate.id) ?? candidate.view();
          results.set(candidate.id, {...view, snippet});
        }
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
    const sessions = [...results.values()]
      .sort((a, b) => Date.parse(String(b.lastActiveAt)) - Date.parse(String(a.lastActiveAt)))
      .slice(0, limit);
    return {sessions};
  }

  /** The cwd filter of a listing: workspace-relative or absolute, refreshing the index of what it names. */
  private async scope(input: {workspaceId?: string; cwd?: string}) {
    if (input.workspaceId) {
      const ws = this.deps.workspaces.get(input.workspaceId);
      if (!ws) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
      if (!input.cwd) {
        await this.deps.ensureSessionIndex(ws, ws.rootPath).catch(() => {});
        return undefined;
      }
      const resolved = await this.deps.workspaces.resolve(ws, input.cwd).catch(() => undefined);
      if (resolved) {
        await this.deps.ensureSessionIndex(ws, resolved).catch(() => {});
        return resolved;
      }
      // A prefix that is not a directory itself still narrows the listing.
      return path.isAbsolute(input.cwd) ? path.resolve(input.cwd) : path.resolve(ws.rootPath, input.cwd);
    }
    if (input.cwd) {
      const matched = await this.deps.workspaces.matchDirectory(input.cwd).catch(() => undefined);
      if (!matched) return canonicalIfExists(input.cwd);
      await this.deps.ensureSessionIndex(matched.workspace, matched.cwd).catch(() => {});
      return matched.cwd;
    }
    await Promise.allSettled(
      this.deps.workspaces.list().map(ws => this.deps.ensureSessionIndex(ws, ws.rootPath))
    );
    return undefined;
  }

  private openView(record: SessionRecord, watch?: WatchView) {
    const snapshot = this.deps.sessions.snapshotState(record.sessionId);
    const advice = this.deps.followUp?.current(record.sessionId);
    return {
      sessionId: record.sessionId,
      open: true,
      sessionName: record.sessionName,
      workspaceId: record.workspaceId,
      workspaceLabel: record.workspaceId ? this.deps.workspaces.get(record.workspaceId)?.label : undefined,
      cwd: record.cwd,
      status: snapshot.status,
      crossAgent: record.crossAgent,
      template: record.template ? {id: record.template.id, name: record.template.name} : undefined,
      createdAt: record.createdAt,
      lastActiveAt: record.lastActiveAt,
      phase: snapshot.activity.phase.kind,
      queue: snapshot.activity.queue,
      pendingDialogs: snapshot.activity.dialogs.length,
      ...(advice && advice.state === 'ready'
        ? {followUpOutcome: advice.outcome, followUpComplete: advice.complete}
        : {}),
      ...(watch
        ? {watched: {watchId: watch.id, group: watch.group, label: watch.label, settled: watch.settled}}
        : {})
    };
  }

  private fileView(file: SessionFileRow) {
    return {
      sessionId: file.id,
      open: false,
      sessionName: file.name,
      workspaceId: file.workspaceId,
      cwd: file.cwd,
      lastActiveAt: file.modified,
      messageCount: file.messageCount,
      firstMessage: clipSummaryField(file.firstMessage, 300)
    };
  }

  /** The id of an open session, opening a session file pi2web knows (from its index) if needed. */
  private async ensureOpen(sessionId: string) {
    if (this.deps.sessions.find(sessionId)) return sessionId;
    const file = this.deps.metadata.findSessionFile(sessionId);
    if (!file || !existsSync(file.path))
      throw Object.assign(new Error(`Session not found: ${sessionId}`), {code: 'SESSION_NOT_FOUND'});
    const matched = await this.deps.workspaces.matchDirectory(file.cwd).catch(() => undefined);
    const record = matched
      ? await this.deps.sessions.create(
          matched.workspace.id,
          path.relative(matched.workspace.rootPath, matched.cwd) || '.',
          file.path
        )
      : await this.deps.sessions.createStandalone(file.cwd, {sessionFile: file.path});
    this.deps.metadata.saveSession(this.deps.sessions.get(record.sessionId).record);
    return record.sessionId;
  }

  /** The transcript of a session, open or not, a page at a time; `itemId` reads one item's full body. */
  async readSession(input: ReadSessionInput) {
    if (!input.sessionId) throw invalid('sessionId is required');

    let entries: TimelineEntry[];
    let sessionId: string;
    let sessionName: string | undefined;
    let cwd: string | undefined;
    let status: string | undefined;

    const open = (() => {
      try {
        return this.deps.sessions.get(input.sessionId).record;
      } catch {
        return undefined;
      }
    })();
    if (open) {
      sessionId = open.sessionId;
      sessionName = open.sessionName;
      cwd = open.cwd;
      status = open.status;
      entries = (await this.deps.sessions.branchEntries(sessionId)) as TimelineEntry[];
    } else {
      const file = this.deps.metadata.findSessionFile(input.sessionId);
      if (!file || !existsSync(file.path))
        throw Object.assign(new Error(`Session not found: ${input.sessionId}`), {code: 'SESSION_NOT_FOUND'});
      const manager = SessionManager.open(file.path);
      sessionId = manager.getSessionId();
      sessionName = manager.getSessionName();
      cwd = manager.getCwd();
      status = 'not open';
      entries = manager.getBranch() as unknown as TimelineEntry[];
    }

    const timeline = buildTimeline(entries);

    if (input.itemId) {
      const body = itemBody(timeline, input.itemId);
      if (body === undefined)
        throw Object.assign(new Error('Timeline item not found'), {code: 'TIMELINE_ITEM_NOT_FOUND'});
      const offset = Math.max(0, Math.trunc(input.offset ?? 0) || 0);
      const maxChars = Math.min(
        64_000,
        Math.max(100, Math.trunc(input.maxChars ?? MAX_ITEM_BODY_CHARS) || MAX_ITEM_BODY_CHARS)
      );
      const slice = body.slice(offset, offset + maxChars);
      const nextOffset = offset + slice.length;
      return {
        sessionId,
        sessionName,
        cwd,
        status,
        itemId: input.itemId,
        offset,
        totalLength: body.length,
        hasMore: nextOffset < body.length,
        ...(nextOffset < body.length ? {nextOffset} : {}),
        body: slice
      };
    }

    const limit = Math.min(80, Math.max(1, Math.trunc(input.limit ?? 30) || 30));
    const page = pageTimeline(timeline, limit, input.before);
    if (!page) throw Object.assign(new Error('Timeline item not found'), {code: 'TIMELINE_ITEM_NOT_FOUND'});

    const items = page.items
      .filter(item => input.includeThinking || item.kind !== 'thinking')
      .map(item => {
        const record: Record<string, unknown> = {
          id: item.id,
          kind: item.kind,
          ...(item.timestamp ? {timestamp: new Date(item.timestamp).toISOString()} : {}),
          ...(item.title ? {title: item.title} : {}),
          ...(item.status ? {status: item.status} : {}),
          ...(item.durationMs !== undefined ? {durationMs: item.durationMs} : {}),
          ...(item.toolCallId ? {toolCallId: item.toolCallId} : {}),
          size: item.size
        };
        if (
          item.kind === 'user' ||
          item.kind === 'assistant' ||
          item.kind === 'error' ||
          item.kind === 'compaction'
        ) {
          const text = item.body ?? itemBody(timeline, item.id) ?? '';
          record.text = clipSummaryField(text, MAX_READ_TEXT_CHARS);
          if (text.length > MAX_READ_TEXT_CHARS) record.truncated = true;
        } else if (item.kind === 'tool_call' && input.includeToolArgs) {
          record.summary = item.summary;
          record.args = clipSummaryField(item.body ?? itemBody(timeline, item.id) ?? '', 1500);
        } else {
          if (item.summary) record.summary = item.summary;
          else if (item.body && item.body.length <= 256) record.summary = item.body;
        }
        return record;
      });

    return {
      sessionId,
      sessionName,
      cwd,
      status,
      total: page.total,
      start: page.start,
      hasMore: page.hasMore,
      nextBefore: page.hasMore ? page.items[0]?.id : undefined,
      items
    };
  }

  async createSession(
    callerId: string,
    input: CreateSessionInput
  ): Promise<{session: SessionRecord; watch?: WatchView}> {
    let workspace: Workspace | undefined;
    let relativeCwd = input.relativeCwd ?? '.';

    if (input.workspaceId) {
      workspace = this.deps.workspaces.get(input.workspaceId);
      if (!workspace) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
    } else if (input.cwd) {
      const matched = await this.deps.workspaces.matchDirectory(input.cwd);
      if (!matched)
        throw Object.assign(
          new Error(
            `Directory is not inside any configured Workspace: ${input.cwd}. Call pi2web_list_workspaces first.`
          ),
          {code: 'WORKSPACE_PATH_OUTSIDE_ROOT'}
        );
      workspace = matched.workspace;
      relativeCwd = path.relative(workspace.rootPath, matched.cwd) || '.';
    } else {
      throw invalid('Either workspaceId or cwd is required to create a session');
    }

    const template = input.templateId ? this.deps.templates.snapshot(input.templateId) : undefined;
    const created = await this.deps.sessions.create(
      workspace.id,
      relativeCwd,
      undefined,
      // Off: a worker cannot create or message sessions in turn (see assertReachable).
      {template, crossAgent: false}
    );
    try {
      if (input.model) {
        if (typeof input.model.provider !== 'string' || typeof input.model.modelId !== 'string')
          throw invalid('model.provider and model.modelId are required');
        // Sessions created by another one must not overwrite the user's global default model.
        await this.deps.sessions.setModel(
          created.sessionId,
          input.model.provider,
          input.model.modelId,
          false
        );
      }
      if (input.thinkingLevel) {
        await this.deps.sessions.setThinkingLevel(created.sessionId, input.thinkingLevel);
      }
      if (input.sessionName) {
        await this.deps.sessions.setSessionName(created.sessionId, input.sessionName);
      }
      const record = this.deps.sessions.get(created.sessionId).record;
      this.deps.metadata.saveSession(record);

      let watch: WatchView | undefined;
      if (input.initialPrompt?.trim()) {
        if (input.notifyOnComplete) {
          watch = this.deps.watchHub.watch(callerId, record.sessionId, {
            group: input.notifyGroup,
            label: input.notifyLabel ?? input.sessionName
          });
        }
        try {
          this.deps.recordUserPrompt?.(record.sessionId, input.initialPrompt);
          await this.deps.sessions.submitCommand(record.sessionId, 'prompt', input.initialPrompt);
          this.deps.metadata.scheduleSession(this.deps.sessions.get(record.sessionId).record);
          void this.deps.indexOpenSession(record.sessionId);
        } catch (error) {
          if (watch) this.deps.watchHub.unwatch(callerId, watch.id);
          throw error;
        }
      }
      return {session: {...this.deps.sessions.get(record.sessionId).record}, ...(watch ? {watch} : {})};
    } catch (error) {
      let failedRecord = created;
      try {
        failedRecord = {...this.deps.sessions.get(created.sessionId).record, status: 'unloaded'};
      } catch {}
      await this.deps.sessions.remove(created.sessionId).catch(() => {});
      this.deps.metadata.archiveSession(failedRecord);
      throw error;
    }
  }

  async sendMessage(callerId: string, request: SendMessageInput) {
    if (!request.sessionId) throw invalid('sessionId is required');
    if (request.sessionId === callerId) throw invalid('A session cannot send messages to itself');
    const message = typeof request.message === 'string' ? request.message : '';
    if (!message.trim()) throw invalid('message is required');
    const mode = request.mode ?? 'prompt';
    if (!['prompt', 'follow-up', 'steer'].includes(mode))
      throw invalid('mode must be prompt, follow-up, or steer');
    // A session that is not open is opened, like a person opening it to type.
    const input = {...request, sessionId: await this.ensureOpen(request.sessionId)};
    assertReachable(this.deps.sessions.get(input.sessionId).record, 'message');

    let watch: WatchView | undefined;
    if (input.notifyOnComplete) {
      watch = this.deps.watchHub.watch(callerId, input.sessionId, {
        group: input.notifyGroup,
        label: input.notifyLabel
      });
    }
    try {
      this.deps.recordUserPrompt?.(input.sessionId, message);
      const disposition = await this.deps.sessions.submitCommand(input.sessionId, mode, message);
      this.deps.metadata.scheduleSession(this.deps.sessions.get(input.sessionId).record);
      if (mode === 'prompt') void this.deps.indexOpenSession(input.sessionId);
      return {
        sessionId: input.sessionId,
        mode,
        disposition: disposition ?? 'accepted',
        status: this.deps.sessions.get(input.sessionId).record.status,
        ...(watch ? {watch} : {})
      };
    } catch (error) {
      if (watch) this.deps.watchHub.unwatch(callerId, watch.id);
      throw error;
    }
  }

  watchSessions(
    callerId: string,
    input: {
      action: 'list' | 'watch' | 'unwatch';
      sessionId?: string;
      group?: string;
      label?: string;
      watchId?: string;
    }
  ) {
    if (input.action === 'list') return {watches: this.deps.watchHub.listFor(callerId)};
    if (input.action === 'watch') {
      if (!input.sessionId) throw invalid('sessionId is required for watch');
      const target = this.deps.sessions.get(input.sessionId).record;
      assertReachable(target, 'watch');
      if (!['starting', 'streaming', 'waiting_for_user', 'stopping'].includes(target.status)) {
        throw invalid(
          `Session ${input.sessionId} is currently ${target.status} (no active run to watch). Use pi2web_read_session to inspect its latest output or pi2web_send_message with notifyOnComplete=true.`
        );
      }
      const watch = this.deps.watchHub.watch(callerId, input.sessionId, {
        group: input.group,
        label: input.label
      });
      return {watch, watches: this.deps.watchHub.listFor(callerId)};
    }
    if (input.action === 'unwatch') {
      const target = (input.watchId ?? input.sessionId ?? '').trim();
      if (!target) throw invalid('watchId or sessionId is required for unwatch');
      const removed = this.deps.watchHub.unwatch(callerId, target);
      return {removed, watches: this.deps.watchHub.listFor(callerId)};
    }
    throw invalid('action must be list, watch, or unwatch');
  }

  async controlSession(callerId: string, input: ControlSessionInput) {
    if (!input.sessionId) throw invalid('sessionId is required');
    if (input.sessionId === callerId) throw invalid('A session cannot control itself with this tool');
    assertReachable(this.deps.sessions.get(input.sessionId).record, 'control');
    switch (input.action) {
      case 'rename': {
        if (!input.sessionName?.trim()) throw invalid('sessionName is required for rename');
        await this.deps.sessions.setSessionName(input.sessionId, input.sessionName);
        const summary = await this.deps.sessions.sessionInfo(input.sessionId);
        const record = this.deps.sessions.get(input.sessionId).record;
        this.deps.metadata.saveSession(record);
        this.deps.metadata.upsertSessionFile(record, summary);
        return {sessionId: input.sessionId, sessionName: record.sessionName};
      }
      case 'set_model': {
        if (!input.provider || !input.modelId) throw invalid('provider and modelId are required');
        await this.deps.sessions.setModel(input.sessionId, input.provider, input.modelId, false);
        return {sessionId: input.sessionId, model: {provider: input.provider, modelId: input.modelId}};
      }
      case 'set_thinking': {
        if (!input.thinkingLevel) throw invalid('thinkingLevel is required');
        await this.deps.sessions.setThinkingLevel(input.sessionId, input.thinkingLevel);
        return {sessionId: input.sessionId, thinkingLevel: input.thinkingLevel};
      }
      case 'pause':
        await this.deps.sessions.requestPause(input.sessionId);
        return {sessionId: input.sessionId, pauseRequested: true};
      case 'cancel_pause':
        await this.deps.sessions.cancelPause(input.sessionId);
        return {sessionId: input.sessionId, pauseRequested: false};
      case 'abort':
        await this.deps.sessions.command(input.sessionId, 'abort');
        await this.deps.sessions.abortBash(input.sessionId);
        return {sessionId: input.sessionId, aborted: true};
      case 'stop':
        await this.deps.sessions.dispose(input.sessionId);
        this.deps.metadata.saveSession(this.deps.sessions.get(input.sessionId).record);
        return {sessionId: input.sessionId, stopped: true};
      case 'archive': {
        const record = await this.deps.sessions.archive(input.sessionId);
        this.deps.metadata.archiveSession(record);
        this.deps.onSessionRemoved(input.sessionId);
        return {sessionId: input.sessionId, archived: true};
      }
      default:
        throw invalid(`Unsupported control action: ${String(input.action)}`);
    }
  }

  // ---- Scheduled tasks ----

  listSchedules() {
    return this.deps.schedules.listTasks();
  }

  listScheduleRuns(taskId?: string, limit?: number) {
    return this.deps.schedules.listRuns(taskId, limit);
  }

  async createSchedule(callerId: string, input: ScheduleTaskInput & {cwd?: string}): Promise<ScheduledTask> {
    let workspaceId = input.workspaceId;
    let relativeCwd = input.relativeCwd;
    if (!workspaceId && input.cwd) {
      const matched = await this.deps.workspaces.matchDirectory(input.cwd);
      if (!matched)
        throw Object.assign(new Error(`Directory is not inside any configured Workspace: ${input.cwd}`), {
          code: 'WORKSPACE_PATH_OUTSIDE_ROOT'
        });
      workspaceId = matched.workspace.id;
      relativeCwd = path.relative(matched.workspace.rootPath, matched.cwd) || '.';
    }
    const notifyMode = input.notifyMode ?? 'none';
    const notifySessionId = notifyMode === 'session' ? input.notifySessionId || callerId : undefined;
    return this.deps.schedules.createTask({
      ...input,
      workspaceId,
      relativeCwd,
      notifyMode,
      notifySessionId
    });
  }

  async updateSchedule(
    callerId: string,
    id: string,
    patch: Partial<ScheduleTaskInput> & {cwd?: string}
  ): Promise<ScheduledTask> {
    const resolved: Partial<ScheduleTaskInput> = {...patch};
    if (!patch.workspaceId && patch.cwd) {
      const matched = await this.deps.workspaces.matchDirectory(patch.cwd);
      if (!matched)
        throw Object.assign(new Error(`Directory is not inside any configured Workspace: ${patch.cwd}`), {
          code: 'WORKSPACE_PATH_OUTSIDE_ROOT'
        });
      resolved.workspaceId = matched.workspace.id;
      resolved.relativeCwd = path.relative(matched.workspace.rootPath, matched.cwd) || '.';
    }
    if (resolved.notifyMode === 'session' && !resolved.notifySessionId) resolved.notifySessionId = callerId;
    return this.deps.schedules.updateTask(id, resolved);
  }

  deleteSchedule(id: string) {
    this.deps.schedules.deleteTask(id);
    return {deleted: true, id};
  }

  runScheduleNow(id: string) {
    return this.deps.schedules.runNow(id);
  }
}

function canonicalIfExists(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function scanSessionFileForText(sessionFile: string, needleLower: string): string | undefined {
  if (!existsSync(sessionFile)) return undefined;
  try {
    const manager = SessionManager.open(sessionFile);
    const branch = manager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry: any = branch[i];
      if (entry.type !== 'message') continue;
      const role = entry.message?.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const text = contentText(entry.message?.content);
      const index = text.toLowerCase().indexOf(needleLower);
      if (index < 0) continue;
      const start = Math.max(0, index - 80);
      const end = Math.min(text.length, index + needleLower.length + 140);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < text.length ? '…' : '';
      return `[${role}] ${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
