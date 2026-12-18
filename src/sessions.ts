import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {closeSync, mkdirSync, openSync, readSync} from 'node:fs';
import {realpath, stat} from 'node:fs/promises';
import path, {relative as pathRelative} from 'node:path';
import type {WorkspaceStore} from './workspaces.js';
import {createSdkBackend, type BackendOptions} from './sdk-backend.js';
import type {AgentTemplateSnapshot} from './agent-templates.js';
import {ActivityTracker, type Activity} from './activity.js';
import {SessionFeed, type DetailMessage, type TimelineSource} from './session-feed.js';
import {buildTimeline, forkPoints, itemBody, pageTimeline, type TimelineEntry} from './timeline.js';
import {voiceCorrectionContext} from './voice-correction-context.js';
import {sessionPerformance} from './session-performance.js';
export type SessionState = {
  status:
    | 'unloaded'
    | 'starting'
    | 'idle'
    | 'streaming'
    | 'waiting_for_user'
    | 'error'
    | 'stopping'
    | 'stopped';
  /** Pi's session id, from the session file's header: the one id of a session in pi2web. */
  sessionId: string;
  sessionFile?: string;
  sessionName?: string;
  cwd: string;
};
export type AgentEvent = {type: string; [key: string]: unknown};

/**
 * Reduce a Pi SDK event to the fields server-side consumers and clients use, or drop it.
 * Heavy SDK events are whitelisted field by field (Pi attaches whole messages to many of
 * them) so new SDK fields never leak into memory or onto the wire; pi2web's own events pass through.
 */
export function slimEvent(event: AgentEvent): AgentEvent | undefined {
  const e = event as any;
  switch (event.type) {
    // Streamed text and running tool output reach viewing clients through SessionFeed, not as events.
    case 'message_update':
    case 'tool_execution_update':
      return undefined;
    case 'message_start':
      return {type: 'message_start', role: e.message?.role ?? e.role};
    case 'turn_start':
    case 'turn_end':
      return {type: event.type};
    case 'message_end':
      return {type: 'message_end', message: e.message};
    case 'agent_end':
      return {type: 'agent_end', willRetry: e.willRetry, aborted: e.aborted};
    case 'tool_execution_start':
      return {
        type: event.type,
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        args: e.args,
        parentToolCallId: e.parentToolCallId
      };
    case 'tool_execution_end':
      return {
        type: event.type,
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        parentToolCallId: e.parentToolCallId,
        result: e.result,
        isError: e.isError,
        durationMs: e.durationMs
      };
    default:
      return event;
  }
}
/** Whether a steered or follow-up message reached the running turn or is waiting for it. */
export type QueuedInputDisposition = 'handled' | 'queued';
export type SessionQueue = {steering: string[]; followUp: string[]};
/** Live activity plus what clients need to rebuild dialog controls and the queue bar. */
export type SessionActivity = Activity & {
  dialogRequests: AgentEvent[];
  queue: SessionQueue;
};
export type SessionSnapshot = SessionState & {activity: SessionActivity};
export type SlashCommandSummary = {
  name: string;
  description?: string;
  argumentHint?: string;
  source: 'prompt' | 'skill';
};
export type SystemPromptInfo = {
  systemPrompt: string;
  /** SYSTEM.md that replaced Pi's base prompt, if any (a `replace` template hides it). */
  systemFile?: string;
  appendFiles?: string[];
  contextFiles?: string[];
};
export type BashRunResult = {
  id: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
};
export interface SessionBackend {
  /** Resolves when the run finishes; onAccepted fires after validation, before running it. */
  prompt(message: string, onAccepted?: () => void): Promise<void>;
  steer(message: string): Promise<QueuedInputDisposition>;
  followUp(message: string): Promise<QueuedInputDisposition>;
  getQueue(): Promise<SessionQueue>;
  clearQueue(): Promise<SessionQueue>;
  moveQueue(from: keyof SessionQueue, index: number, expected: string): Promise<SessionQueue>;
  abort(): Promise<void>;
  /**
   * Safe pause: end the running turn after its tool results are recorded and before the next model
   * request. Progress is published as `safe_pause` events (see SafePauseState).
   */
  requestPause(): Promise<void>;
  cancelPause(): Promise<void>;
  getState(): Promise<SessionState>;
  /** The session's current branch, for the timeline. Must be cheap when the leaf has not moved. */
  timeline(): TimelineSource;
  getSystemPrompt(): Promise<SystemPromptInfo>;
  getCapabilities(): Promise<Record<string, unknown>>;
  getSession(): Promise<Record<string, unknown>>;
  getSessionInfo(): Promise<Record<string, unknown>>;
  compact(instructions?: string): Promise<unknown>;
  setModel(provider: string, modelId: string, persist?: boolean): Promise<void>;
  setThinkingLevel(level: string): Promise<void>;
  setSessionName(name: string): Promise<void>;
  navigate(entryId: string): Promise<unknown>;
  fork(entryId: string): Promise<{sessionFile?: string; selectedText?: string}>;
  extensionResponse(requestId: string, value: unknown): Promise<void>;
  listCommands(): Promise<SlashCommandSummary[]>;
  runBash(command: string, excludeFromContext?: boolean): Promise<BashRunResult>;
  abortBash(): void;
  /** Show or hide the cross-agent tools; a running turn sees the change from its next model request. */
  setCrossAgent(enabled: boolean): Promise<void>;
  subscribe(listener: (e: AgentEvent) => void): () => void;
  dispose(): Promise<void>;
}
/** Deterministic backend used by the server and tests. The SDK adapter can implement the same contract. */
export class MockBackend implements SessionBackend {
  private emitter = new EventEmitter();
  private state: SessionState;
  private entries: TimelineEntry[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private queue: SessionQueue = {steering: [], followUp: []};
  private pauseRequested = false;
  /** Whether the cross-agent tools are shown; tests read it. */
  crossAgent: boolean;
  /** Without a known id, a mock session is named after its file (a test's stand-in for the header). */
  constructor(
    cwd: string,
    private readonly options: BackendOptions = {}
  ) {
    const {sessionFile} = options;
    this.state = {
      sessionId: options.sessionId ?? sessionFile ?? randomUUID(),
      ...(sessionFile ? {sessionFile} : {}),
      cwd,
      status: 'idle'
    };
    this.crossAgent = options.crossAgent === true;
  }
  /** Tests key their backends by it. */
  get sessionId() {
    return this.state.sessionId;
  }
  private emit(e: AgentEvent) {
    this.emitter.emit('event', e);
  }
  /** Persist like Pi: append a session entry after listeners have seen the message. */
  protected append(message: Record<string, unknown>) {
    const id = randomUUID().slice(0, 8);
    this.entries.push({
      type: 'message',
      id,
      parentId: this.entries.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      message: {timestamp: Date.now(), ...message}
    });
    return id;
  }
  /** The body of a turn. Tests override it to keep a run streaming while they inspect queued input. */
  protected runTurn() {
    return new Promise<void>(r => {
      this.timer = setTimeout(r, 0);
    });
  }
  async prompt(message: string, onAccepted?: () => void) {
    if (this.state.status === 'streaming')
      throw Object.assign(new Error('Session is busy'), {code: 'SESSION_RUNNING'});
    this.state.status = 'streaming';
    this.emit({type: 'agent_start', message});
    onAccepted?.();
    await this.runTurn();
    const user = {role: 'user', content: message};
    this.emit({type: 'message_end', message: user});
    this.append(user);
    const text = `Mock response: ${message}`,
      assistant = {role: 'assistant', content: [{type: 'text', text}]};
    this.emit({type: 'message_start', message: {role: 'assistant', content: []}});
    this.emit({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: text}});
    this.emit({type: 'message_end', message: assistant});
    this.append(assistant);
    this.state.status = 'idle';
    this.emit({type: 'agent_end'});
    // A mock run is a single final answer, so a pending pause never finds a safe point.
    if (this.pauseRequested) {
      this.pauseRequested = false;
      this.emit({type: 'safe_pause', state: 'finished'});
    }
  }
  async requestPause() {
    if (this.state.status !== 'streaming')
      throw Object.assign(new Error('Session is not running'), {code: 'SESSION_NOT_RUNNING'});
    if (this.pauseRequested) return;
    this.pauseRequested = true;
    this.emit({type: 'safe_pause', state: 'requested'});
  }
  async cancelPause() {
    if (!this.pauseRequested) return;
    this.pauseRequested = false;
    this.emit({type: 'safe_pause', state: 'cancelled'});
  }
  async steer(message: string): Promise<QueuedInputDisposition> {
    const queued = this.state.status === 'streaming';
    if (queued) this.queue.steering.push(message);
    this.emit({type: 'steer', message});
    if (queued) this.emitQueue();
    return queued ? 'queued' : 'handled';
  }
  async followUp(message: string): Promise<QueuedInputDisposition> {
    const queued = this.state.status === 'streaming';
    if (queued) this.queue.followUp.push(message);
    this.emit({type: 'follow_up', message});
    if (queued) this.emitQueue();
    return queued ? 'queued' : 'handled';
  }
  async getQueue() {
    return {steering: [...this.queue.steering], followUp: [...this.queue.followUp]};
  }
  async clearQueue() {
    const cleared = await this.getQueue();
    this.queue = {steering: [], followUp: []};
    this.emitQueue();
    return cleared;
  }
  async moveQueue(from: keyof SessionQueue, index: number, expected: string) {
    if (this.state.status !== 'streaming' || this.queue[from][index] !== expected)
      throw Object.assign(new Error('Queued message has changed or already been consumed'), {
        code: 'QUEUE_CHANGED'
      });
    const to = from === 'steering' ? 'followUp' : 'steering';
    this.queue[from].splice(index, 1);
    this.queue[to].push(expected);
    this.emitQueue();
    return this.getQueue();
  }
  private emitQueue() {
    this.emit({type: 'queue_update', steering: [...this.queue.steering], followUp: [...this.queue.followUp]});
  }
  async abort() {
    if (this.state.status === 'streaming') {
      if (this.timer) clearTimeout(this.timer);
      this.state.status = 'idle';
      this.emit({type: 'agent_end', aborted: true});
      if (this.pauseRequested) {
        this.pauseRequested = false;
        this.emit({type: 'safe_pause', state: 'finished'});
      }
    }
  }
  async getState() {
    return {...this.state};
  }
  timeline(): TimelineSource {
    return {
      sessionId: this.state.sessionId,
      leafId: this.entries.at(-1)?.id ?? null,
      entries: () => [...this.entries]
    };
  }
  async getSystemPrompt(): Promise<SystemPromptInfo> {
    const template = this.options.piDefaultPrompt ? undefined : this.options.template;
    const base = template?.mode === 'replace' ? template.systemPrompt : 'Mock Pi system prompt';
    return {
      systemPrompt: [
        base,
        template?.mode === 'append' ? template.systemPrompt : '',
        this.crossAgent ? 'Mock cross-agent tools: pi2web_*' : '',
        `cwd: ${this.state.cwd}`
      ]
        .filter(Boolean)
        .join('\n\n'),
      appendFiles: [],
      contextFiles: []
    };
  }
  async getCapabilities() {
    return {model: null, models: [], thinkingLevel: 'off', thinkingLevels: ['off'], supportsThinking: false};
  }
  async getSession() {
    return {...(await this.getSessionInfo()), entries: [...this.entries]};
  }
  async getSessionInfo() {
    return {
      sessionId: this.state.sessionId,
      sessionName: this.state.sessionName,
      stats: {totalMessages: this.entries.length, tokens: {total: 0}, cost: 0},
      contextUsage: {tokens: null, contextWindow: 0, percent: null}
    };
  }
  async compact() {
    return {summary: 'mock'};
  }
  async setModel(_provider: string, _modelId: string) {}
  async setThinkingLevel(_level: string) {}
  async setSessionName(name: string) {
    this.state.sessionName = name;
    this.emit({type: 'session_info_changed', name});
  }
  /** Move the leaf back to an earlier entry, like rewinding a Pi session. */
  async navigate(entryId: string) {
    const index = this.entries.findIndex(entry => entry.id === entryId);
    if (index >= 0) this.entries = this.entries.slice(0, index + 1);
    return {cancelled: false};
  }
  async fork(_entryId: string): Promise<{sessionFile?: string; selectedText?: string}> {
    return {};
  }
  async extensionResponse(_requestId: string, _value: unknown) {}
  async listCommands() {
    return [{name: 'mock', description: 'Mock prompt template', source: 'prompt' as const}];
  }
  async runBash(command: string, excludeFromContext = false) {
    const id = randomUUID(),
      output = `Mock bash: ${command}`;
    this.emit({type: 'bash_execution_start', id, command});
    this.emit({type: 'bash_execution_update', id, delta: `${output}\n`});
    const result = {id, output, exitCode: 0, cancelled: false, truncated: false};
    this.append({
      role: 'bashExecution',
      command,
      output,
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext
    });
    this.emit({type: 'bash_execution_end', command, ...result});
    return result;
  }
  abortBash() {}
  async setCrossAgent(enabled: boolean) {
    this.crossAgent = enabled;
  }
  subscribe(listener: (e: AgentEvent) => void) {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
  async dispose() {
    await this.abort();
    this.state.status = 'stopped';
    this.emitter.removeAllListeners();
  }
}
export type SessionRecord = SessionState & {
  /** Absent for sessions outside every Workspace: standalone scheduled runs, and former orchestrators. */
  workspaceId?: string;
  /** Cross-agent communication: whether the model sees the `pi2web_*` tools. Can change at any time. */
  crossAgent: boolean;
  /** System prompt snapshot. Editable only before the first conversation message; inherited by forks. */
  template?: AgentTemplateSnapshot;
  createdAt: string;
  /** Creation or the start of the last run; orders the session list. */
  lastActiveAt: string;
};
export type SessionCreateOptions = {template?: AgentTemplateSnapshot; crossAgent?: boolean};
/** What a backend of this session is created with. */
const backendOptions = (
  record: SessionCreateOptions & {sessionId?: string; sessionFile?: string}
): BackendOptions => ({
  ...(record.sessionId ? {sessionId: record.sessionId} : {}),
  ...(record.sessionFile ? {sessionFile: record.sessionFile} : {}),
  ...(record.template ? {template: record.template} : {}),
  crossAgent: record.crossAgent === true
});
/** Pi's id of a session file, from its header line, without reading the rest of the file. */
export function readSessionId(sessionFile: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, 'r');
    const buffer = Buffer.alloc(4096),
      read = readSync(fd, buffer, 0, buffer.length, 0),
      header = JSON.parse(buffer.subarray(0, read).toString('utf8').split('\n')[0]);
    return header?.type === 'session' && typeof header.id === 'string' ? header.id : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/** What pi2web keeps about sessions it does not hold in memory: archived ones. */
export type SessionStore = {
  /** The saved state of an archived session, so opening it again keeps its settings. */
  archived(sessionId: string): SessionRecord | undefined;
  /** The session is open again: later saves must not be dropped as writes to an archived one. */
  reopened(sessionId: string): void;
};
/** An event as server-side consumers and the overview stream receive it. */
export type PublishedEvent = {timestamp: number; status: SessionState['status']; event: AgentEvent};
type SessionEntry = {
  record: SessionRecord;
  backend?: SessionBackend;
  loading?: Promise<SessionBackend>;
  unloading?: Promise<void>;
  /** Admitted session writes prevent replacement, but do not serialize prompts, steering or abort. */
  writes: number;
  /** Detail stream of the loaded backend: streamed text, timeline changes, tool output. */
  feed?: SessionFeed;
  activity: ActivityTracker;
  dialogRequests: Map<string, AgentEvent>;
  queue: SessionQueue;
  streaming?: boolean;
  promptPending?: boolean;
  templateChanging?: boolean;
};
const toStringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
const emptyQueue = (): SessionQueue => ({steering: [], followUp: []});
/** A pending dialog blocks the run until a human answers it, which is a different wait than streaming. */
const runStatus = (entry: SessionEntry, streaming: boolean): SessionState['status'] =>
  entry.dialogRequests.size ? 'waiting_for_user' : streaming ? 'streaming' : 'idle';
/**
 * The sessions open in pi2web, keyed by Pi's session id. A session has at most one backend: opening a
 * session file that is already open returns that session.
 */
export class Sessions {
  private sessions = new Map<string, SessionEntry>();
  private detailListeners = new Map<string, Set<(message: DetailMessage) => void>>();
  private globalListeners = new Set<(sessionId: string, e: PublishedEvent) => void>();
  private store?: SessionStore;
  constructor(
    private workspaces: WorkspaceStore,
    private factory: (cwd: string, options?: BackendOptions) => SessionBackend | Promise<SessionBackend> = (
      cwd,
      options
    ) => createSdkBackend(cwd, options)
  ) {}
  /** Archived sessions and former ids live in the metadata store, which is ready only after startup. */
  useStore(store: SessionStore) {
    this.store = store;
  }
  private async resolveCwd(workspaceId: string, relativeCwd = '.') {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
    const cwd = await this.workspaces.resolve(ws, relativeCwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error('cwd is not a directory');
    return cwd;
  }
  private async ensureDirectory(dir: string) {
    mkdirSync(dir, {recursive: true});
    const actual = await realpath(path.resolve(dir));
    if (!(await stat(actual)).isDirectory()) throw new Error('cwd is not a directory');
    return actual;
  }
  async create(
    workspaceId: string,
    relativeCwd = '.',
    sessionFile?: string,
    options: SessionCreateOptions = {}
  ) {
    const cwd = await this.resolveCwd(workspaceId, relativeCwd);
    return this.createAt(cwd, {...options, workspaceId, sessionFile});
  }
  /** Create a workspace-independent session (a standalone scheduled run) in a server-managed directory. */
  async createStandalone(cwd: string, options: SessionCreateOptions & {sessionFile?: string} = {}) {
    const actual = await this.ensureDirectory(cwd);
    return this.createAt(actual, options);
  }
  /**
   * A new session, or with `sessionFile` an existing one. A session that is already open is returned as
   * it is; an archived one opens again with the settings it had (`options` apply to new ones only).
   */
  private async createAt(
    cwd: string,
    options: SessionCreateOptions & {workspaceId?: string; sessionFile?: string}
  ) {
    const {workspaceId, sessionFile} = options,
      knownId = sessionFile ? readSessionId(sessionFile) : undefined,
      open = this.find(knownId, sessionFile);
    if (open) return {...open.record};
    const archived = knownId ? this.store?.archived(knownId) : undefined,
      template = archived ? archived.template : options.template,
      crossAgent = archived ? archived.crossAgent : options.crossAgent === true;
    const backend = await this.factory(
        cwd,
        backendOptions({sessionId: knownId, sessionFile, template, crossAgent})
      ),
      state = await backend.getState(),
      now = new Date().toISOString();
    // Opened meanwhile, or a file without a readable header that turned out to be open.
    const raced = this.sessions.get(state.sessionId);
    if (raced) {
      await backend.dispose();
      return {...raced.record};
    }
    const record: SessionRecord = {
      ...state,
      ...(workspaceId ? {workspaceId} : {}),
      crossAgent,
      ...(template ? {template: {...template}} : {}),
      createdAt: archived?.createdAt ?? now,
      lastActiveAt: now
    };
    if (archived) this.store?.reopened(record.sessionId);
    this.attach(record, backend);
    return {...record};
  }
  /** The open session with this id or file. */
  find(sessionId?: string, sessionFile?: string) {
    if (sessionId && this.sessions.has(sessionId)) return this.sessions.get(sessionId);
    if (!sessionFile) return undefined;
    for (const entry of this.sessions.values()) if (entry.record.sessionFile === sessionFile) return entry;
    return undefined;
  }
  /** Build a disposable session so the UI sees the models actually available for this project and its extensions. */
  async capabilityPreview(workspaceId: string, relativeCwd = '.') {
    const cwd = await this.resolveCwd(workspaceId, relativeCwd);
    return this.capabilityPreviewAt(cwd);
  }
  /** Disposable model catalog for any directory, such as a session's own cwd outside every Workspace. */
  async capabilityPreviewAt(cwd: string) {
    const actual = await this.ensureDirectory(cwd),
      backend = await this.factory(actual);
    try {
      return await backend.getCapabilities();
    } finally {
      await backend.dispose();
    }
  }
  /**
   * The system prompt a session created here would start with. `template` previews a template;
   * `piDefaultPrompt` ignores SYSTEM.md / APPEND_SYSTEM.md to show Pi's built-in prompt.
   */
  async systemPromptPreview(workspaceId: string, relativeCwd = '.', options: BackendOptions = {}) {
    const cwd = await this.resolveCwd(workspaceId, relativeCwd);
    return this.systemPromptPreviewAt(cwd, options);
  }
  async systemPromptPreviewAt(cwd: string, options: BackendOptions = {}) {
    const actual = await this.ensureDirectory(cwd),
      backend = await this.factory(actual, options);
    try {
      return {...(await backend.getSystemPrompt()), cwd: actual};
    } finally {
      await backend.dispose();
    }
  }
  private connect(entry: SessionEntry, backend: SessionBackend) {
    entry.backend = backend;
    entry.feed?.close();
    const sessionId = entry.record.sessionId,
      feed = new SessionFeed(
        () => backend.timeline(),
        message => {
          for (const listener of this.detailListeners.get(sessionId) ?? []) listener(message);
        }
      );
    entry.feed = feed;
    backend.subscribe(event => {
      if (entry.backend !== backend) return;
      const record = entry.record,
        type = event.type;
      if (type === 'agent_start' || type === 'auto_retry_start') entry.streaming = true;
      else if (type === 'agent_end') entry.streaming = event.willRetry === true;
      else if (type === 'agent_settled') entry.streaming = false;
      if (type === 'queue_update')
        entry.queue = {steering: toStringList(event.steering), followUp: toStringList(event.followUp)};
      const activityChanged = entry.activity.apply(event);
      // Keep dialog payloads so reconnecting clients can rebuild their controls.
      if (typeof event.requestId === 'string') {
        if (type === 'extension_ui_request') entry.dialogRequests.set(event.requestId, event);
        else if (type === 'extension_ui_response') entry.dialogRequests.delete(event.requestId);
      }
      record.status = runStatus(entry, entry.streaming === true);
      if (type === 'session_info_changed')
        record.sessionName =
          typeof event.name === 'string' && event.name.trim() ? event.name.trim() : undefined;
      feed.handle(event);
      const slim = slimEvent(event);
      if (slim) this.publish(entry, slim);
      if (activityChanged) this.publishActivity(entry);
    });
  }
  private publishActivity(entry: SessionEntry) {
    this.publish(entry, {type: 'activity_changed', activity: entry.activity.snapshot()});
  }
  /**
   * `lastActiveAt` orders the session list, and only the start of a run moves a session up: nothing
   * during or after the run, and not loading or viewing it, changes the order.
   */
  private publish(entry: SessionEntry, event: AgentEvent) {
    const record = entry.record,
      timestamp = Date.now();
    if (event.type === 'agent_start') record.lastActiveAt = new Date(timestamp).toISOString();
    // Every event carries the authoritative status, so clients never have to derive it from event types.
    const item = {timestamp, status: record.status, event};
    for (const listener of this.globalListeners) listener(record.sessionId, item);
  }
  private attach(record: SessionRecord, backend: SessionBackend) {
    const entry: SessionEntry = {
      record,
      backend,
      writes: 0,
      activity: new ActivityTracker(),
      dialogRequests: new Map(),
      queue: emptyQueue()
    };
    this.connect(entry, backend);
    this.sessions.set(record.sessionId, entry);
  }
  async restore(records: SessionRecord[]) {
    for (const saved of records) {
      try {
        let cwd: string;
        if (saved.workspaceId) {
          const ws = this.workspaces.get(saved.workspaceId);
          if (!ws) continue;
          cwd = await this.workspaces.resolve(ws, pathRelative(ws.rootPath, saved.cwd));
        } else {
          cwd = await this.ensureDirectory(saved.cwd);
        }
        const record = {...saved, crossAgent: saved.crossAgent === true, cwd, status: 'unloaded' as const};
        this.sessions.set(saved.sessionId, {
          record,
          writes: 0,
          activity: new ActivityTracker(),
          dialogRequests: new Map(),
          queue: emptyQueue()
        });
      } catch {
        /* Keep server startup resilient to deleted workspaces. */
      }
    }
  }
  get(id: string) {
    const x = this.sessions.get(id);
    if (!x) throw Object.assign(new Error('Session not found'), {code: 'SESSION_NOT_FOUND'});
    return x;
  }
  list() {
    return [...this.sessions.values()].map(x => ({...x.record}));
  }
  isLoaded(id: string) {
    return !!this.get(id).backend;
  }
  private assertCurrent(entry: SessionEntry, backend?: SessionBackend) {
    if (
      entry.unloading ||
      this.sessions.get(entry.record.sessionId) !== entry ||
      (backend && entry.backend !== backend)
    )
      throw Object.assign(new Error('Session changed; retry the command'), {code: 'SESSION_BUSY'});
  }
  /** All session mutations share admission. Replacement is exclusive; ordinary writes remain concurrent. */
  private async writeSession<T>(
    id: string,
    action: (backend: SessionBackend, entry: SessionEntry) => Promise<T>
  ) {
    const entry = this.get(id);
    this.assertCurrent(entry);
    if (entry.templateChanging)
      throw Object.assign(new Error('System Prompt is being changed'), {code: 'SESSION_BUSY'});
    entry.writes++;
    try {
      const backend = await this.ensureLoaded(id);
      this.assertCurrent(entry, backend);
      return await action(backend, entry);
    } finally {
      entry.writes--;
    }
  }
  private async ensureLoaded(id: string) {
    const entry = this.get(id);
    this.assertCurrent(entry);
    if (entry.backend) return entry.backend;
    if (entry.record.status === 'stopped')
      throw Object.assign(new Error('Session is not running'), {code: 'SESSION_NOT_RUNNING'});
    if (entry.loading) return entry.loading;
    entry.record.status = 'starting';
    entry.loading = (async () => {
      try {
        const backend = await this.factory(entry.record.cwd, backendOptions(entry.record));
        let state: SessionState;
        try {
          state = await backend.getState();
          this.assertCurrent(entry);
        } catch (error) {
          await backend.dispose();
          throw error;
        }
        entry.record = {
          ...entry.record,
          ...state,
          sessionName: state.sessionName?.trim() || entry.record.sessionName,
          status: state.status === 'stopped' ? 'idle' : state.status
        };
        this.connect(entry, backend);
        // The status moved from unloaded to idle without a Pi event; tell clients.
        this.publish(entry, {type: 'session_loaded'});
        return backend;
      } catch (error) {
        if (!entry.unloading) entry.record.status = 'error';
        throw error;
      } finally {
        entry.loading = undefined;
      }
    })();
    return entry.loading;
  }
  /** Transport acknowledgement: an accepted prompt keeps running under the normal write admission. */
  submitCommand(id: string, kind: 'prompt' | 'steer' | 'follow-up' | 'abort', message = '') {
    return new Promise<void | QueuedInputDisposition>((resolve, reject) => {
      let accepted = false;
      void this.command(id, kind, message, () => {
        accepted = true;
        resolve();
      }).then(resolve, error => {
        if (!accepted) return reject(error);
        // The sender already has its acknowledgement. Report execution errors through the existing
        // event stream rather than turning a delivered prompt into a failed send.
        const entry = this.sessions.get(id);
        if (entry) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          this.publish(entry, {
            type: 'extension_ui_notify',
            notificationType: 'error',
            message: errorMessage
          });
          this.publish(entry, {type: 'command_error', message: errorMessage});
        }
      });
    });
  }
  /** Publish a server-side notice onto a session's event stream (never throws if the session is gone). */
  notify(id: string, message: string, notificationType: 'info' | 'warning' | 'error' = 'info') {
    const entry = this.sessions.get(id);
    if (entry) this.publish(entry, {type: 'extension_ui_notify', notificationType, message});
  }
  async command(
    id: string,
    kind: 'prompt' | 'steer' | 'follow-up' | 'abort',
    message = '',
    onAccepted?: () => void
  ) {
    if (kind === 'abort') {
      const entry = this.get(id);
      if (!entry.backend) return;
      if (entry.activity.stopping()) this.publishActivity(entry);
      return entry.backend.abort();
    }
    return this.writeSession(id, async (backend, entry) => {
      const state = await backend.getState();
      this.assertCurrent(entry, backend);
      // Read and reserve without yielding: simultaneous idle inputs start exactly one turn.
      const busy = entry.promptPending || entry.streaming || state.status === 'streaming';
      const effective = busy ? (kind === 'prompt' ? 'follow-up' : kind) : 'prompt';
      if (effective === 'prompt') entry.promptPending = true;
      try {
        return effective === 'prompt'
          ? await backend.prompt(message, onAccepted)
          : await backend[effective === 'follow-up' ? 'followUp' : 'steer'](message);
      } finally {
        if (effective === 'prompt' && entry.backend === backend) entry.promptPending = false;
      }
    });
  }
  /** Queued steering and follow-up messages waiting for the running turn. */
  // Both read through to the backend and leave the cache to `queue_update`, which stays correct when a
  // message is queued while these run.
  async queue(id: string) {
    const entry = this.get(id);
    return entry.backend
      ? entry.backend.getQueue()
      : {steering: [...entry.queue.steering], followUp: [...entry.queue.followUp]};
  }
  /** Drop queued messages and return them so the caller can restore them to its composer. */
  async clearQueue(id: string) {
    const entry = this.get(id);
    return entry.backend ? this.writeSession(id, backend => backend.clearQueue()) : emptyQueue();
  }
  async moveQueue(id: string, from: keyof SessionQueue, index: number, expected: string) {
    return this.writeSession(id, backend => backend.moveQueue(from, index, expected));
  }
  snapshotState(id: string): SessionSnapshot {
    const a = this.get(id);
    return {
      ...a.record,
      activity: {
        ...a.activity.snapshot(),
        dialogRequests: [...a.dialogRequests.values()],
        queue: {steering: [...a.queue.steering], followUp: [...a.queue.followUp]}
      }
    };
  }
  /**
   * Start viewing a session in detail: load it, then subscribe and take a snapshot together, with
   * nothing in between, so every message the listener gets is newer than the snapshot.
   */
  async focus(id: string, listener: (message: DetailMessage) => void, limit?: number) {
    await this.ensureLoaded(id);
    const entry = this.get(id);
    // Snapshot first: it publishes pending changes, which it includes, before this listener exists.
    const snapshot = {
      ...entry.feed!.snapshot(limit),
      // Dialog controls live in the transcript, which a viewer replaces when it starts viewing.
      dialogRequests: [...entry.dialogRequests.values()]
    };
    if (!this.detailListeners.has(id)) this.detailListeners.set(id, new Set());
    this.detailListeners.get(id)!.add(listener);
    return {unsubscribe: () => this.detailListeners.get(id)?.delete(listener), snapshot};
  }
  toolOutput(id: string, toolCallId: string) {
    return this.get(id).feed?.output(toolCallId);
  }
  /** Events of every session: server-side consumers and the overview stream. */
  subscribeAll(listener: (sessionId: string, e: PublishedEvent) => void) {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }
  dispose(id: string) {
    const entry = this.get(id);
    if (entry.unloading) return entry.unloading;
    // Reserve Stop synchronously. In-flight loads/replacements must validate before attaching.
    entry.unloading = Promise.resolve()
      .then(async () => {
        if (entry.loading) await entry.loading.catch(() => {});
        const backend = entry.backend;
        entry.backend = undefined;
        entry.feed?.close();
        entry.feed = undefined;
        try {
          await backend?.dispose();
        } finally {
          entry.record.status = 'unloaded';
          entry.streaming = false;
          entry.promptPending = false;
          entry.dialogRequests.clear();
          entry.activity.reset();
          entry.queue = emptyQueue();
          this.publish(entry, {type: 'session_unloaded'});
        }
      })
      .finally(() => {
        entry.unloading = undefined;
      });
    return entry.unloading;
  }
  async remove(id: string) {
    await this.dispose(id);
    this.sessions.delete(id);
    this.detailListeners.delete(id);
  }
  async archive(id: string) {
    const current = this.get(id).record;
    if (['starting', 'streaming', 'waiting_for_user', 'stopping'].includes(current.status))
      throw Object.assign(new Error('A running session cannot be archived'), {code: 'SESSION_ACTIVE'});
    const record = {...current, status: 'unloaded' as const};
    await this.remove(id);
    return record;
  }
  // The record status, not the backend's, is authoritative: it also knows about pending dialogs.
  async state(id: string) {
    const state = await (await this.ensureLoaded(id)).getState(),
      record = this.get(id).record;
    return {...state, status: record.status, sessionName: state.sessionName?.trim() || record.sessionName};
  }
  /** Older history: the page before item `before` (or the newest one). Live viewers get it from focus(). */
  async timeline(id: string, limit?: number, before?: string) {
    const source = (await this.ensureLoaded(id)).timeline(),
      page = pageTimeline(buildTimeline(source.entries()), limit, before);
    if (!page) throw Object.assign(new Error('Timeline item not found'), {code: 'TIMELINE_ITEM_NOT_FOUND'});
    return {sessionId: source.sessionId, ...page};
  }
  /** The current branch, root to leaf, for server-side readers such as call briefings. */
  async branchEntries(id: string) {
    return (await this.ensureLoaded(id)).timeline().entries();
  }
  /** Only bounded user/assistant text from the current branch, never the full session tree. */
  async voiceCorrectionContext(id: string) {
    const source = (await this.ensureLoaded(id)).timeline();
    return {sessionId: source.sessionId, context: voiceCorrectionContext(source.entries())};
  }
  /** Where fork() can cut the current branch, with short previews instead of the whole session. */
  async forkPoints(id: string) {
    return forkPoints((await this.ensureLoaded(id)).timeline().entries());
  }
  /** All timing records of the current branch; older sessions only have partial tool timings. */
  async performance(id: string) {
    const source = (await this.ensureLoaded(id)).timeline();
    return {sessionId: source.sessionId, ...sessionPerformance(source.entries())};
  }
  /** The full body of one timeline item. It never changes. */
  async item(id: string, itemId: string) {
    const source = (await this.ensureLoaded(id)).timeline(),
      body = itemBody(buildTimeline(source.entries()), itemId);
    if (body === undefined)
      throw Object.assign(new Error('Timeline item not found'), {code: 'TIMELINE_ITEM_NOT_FOUND'});
    return {id: itemId, body};
  }
  async systemPrompt(id: string) {
    const info = await (await this.ensureLoaded(id)).getSystemPrompt();
    return {...info, template: this.get(id).record.template ?? null};
  }
  /** Prepare → persist → activate under the template lock. A failed save leaves the old session intact. */
  async setTemplate(
    id: string,
    template: AgentTemplateSnapshot | undefined,
    persist: (record: SessionRecord) => void
  ) {
    const entry = this.get(id);
    this.assertCurrent(entry);
    if (entry.record.status === 'stopped' || entry.streaming || entry.writes)
      throw Object.assign(new Error('System Prompt can only change before the first turn'), {
        code: 'SESSION_STARTED'
      });
    if (entry.templateChanging)
      throw Object.assign(new Error('System Prompt is being changed'), {code: 'SESSION_BUSY'});
    entry.templateChanging = true;
    try {
      const old = await this.ensureLoaded(id);
      this.assertCurrent(entry, old);
      const session = await old.getSession();
      if ((session.entries as any[]).some(x => x.type === 'message'))
        throw Object.assign(new Error('This session already has messages'), {code: 'SESSION_STARTED'});
      const capabilities = await old.getCapabilities();
      this.assertCurrent(entry, old);
      // The same session: before its first message it has no file yet, so it is recreated under its id.
      const replacement = await this.factory(
        entry.record.cwd,
        backendOptions({...entry.record, template, crossAgent: entry.record.crossAgent})
      );
      try {
        const model = capabilities.model as {provider?: string; id?: string} | undefined;
        if (model?.provider && model?.id) await replacement.setModel(model.provider, model.id);
        if (typeof capabilities.thinkingLevel === 'string')
          await replacement.setThinkingLevel(capabilities.thinkingLevel);
        if (entry.record.sessionName) await replacement.setSessionName(entry.record.sessionName);
        const state = await replacement.getState();
        this.assertCurrent(entry, old);
        const record = {...entry.record, ...state, template};
        // Persistence is synchronous: no command can observe a choice that has not been committed.
        persist(record);
        entry.record = record;
        this.connect(entry, replacement);
        this.publish(entry, {type: 'session_loaded'});
        await old.dispose().catch(() => {});
        return record;
      } catch (error) {
        await replacement.dispose();
        throw error;
      }
    } finally {
      entry.templateChanging = false;
    }
  }
  /**
   * Turn cross-agent communication on or off, also while the session runs: the model sees the change from
   * its next request. An unloaded session gets it when it loads.
   */
  async setCrossAgent(id: string, enabled: boolean) {
    const entry = this.get(id);
    this.assertCurrent(entry);
    if (entry.templateChanging)
      throw Object.assign(new Error('System Prompt is being changed'), {code: 'SESSION_BUSY'});
    if (entry.record.crossAgent === enabled && !entry.loading) return {...entry.record};
    entry.record.crossAgent = enabled;
    // A backend that is still loading was created with the earlier value.
    if (entry.loading) await entry.loading.catch(() => undefined);
    await entry.backend?.setCrossAgent(entry.record.crossAgent);
    this.publish(entry, {type: 'cross_agent_changed', enabled: entry.record.crossAgent});
    return {...entry.record};
  }
  async capabilities(id: string) {
    return (await this.ensureLoaded(id)).getCapabilities();
  }
  /** The whole session tree, every branch, for clients that show or navigate it. */
  async tree(id: string) {
    const info = await (await this.ensureLoaded(id)).getSession(),
      name =
        typeof info.sessionName === 'string' && info.sessionName.trim()
          ? info.sessionName
          : this.get(id).record.sessionName;
    return {...info, sessionName: name};
  }
  async sessionInfo(id: string) {
    const info = await (await this.ensureLoaded(id)).getSessionInfo(),
      name =
        typeof info.sessionName === 'string' && info.sessionName.trim()
          ? info.sessionName
          : this.get(id).record.sessionName;
    return {...info, sessionName: name};
  }
  async compact(id: string, instructions?: string) {
    return this.writeSession(id, backend => backend.compact(instructions));
  }
  /** `persist`: the user picked this model, so it becomes the default for new sessions. */
  async setModel(id: string, provider: string, modelId: string, persist = false) {
    return this.writeSession(id, backend => backend.setModel(provider, modelId, persist));
  }
  async setThinkingLevel(id: string, level: string) {
    return this.writeSession(id, backend => backend.setThinkingLevel(level));
  }
  async setSessionName(id: string, name: string) {
    return this.writeSession(id, async (backend, entry) => {
      await backend.setSessionName(name);
      this.assertCurrent(entry, backend);
      entry.record.sessionName = name.trim();
    });
  }
  async navigate(id: string, entryId: string) {
    return this.writeSession(id, async (backend, entry) => {
      const result = await backend.navigate(entryId);
      this.assertCurrent(entry, backend);
      entry.feed?.sync(); // Moving the leaf back is no event; tell viewers to reload.
      return result;
    });
  }
  async fork(id: string, entryId: string) {
    return this.writeSession(id, async (backend, source) => {
      const result = await backend.fork(entryId);
      this.assertCurrent(source, backend);
      if (!result.sessionFile)
        throw Object.assign(new Error('Session persistence is disabled'), {code: 'SESSION_NOT_PERSISTED'});
      if (source.record.workspaceId) {
        const ws = this.workspaces.get(source.record.workspaceId)!;
        const session = await this.create(
          source.record.workspaceId,
          pathRelative(ws.rootPath, source.record.cwd),
          result.sessionFile,
          {template: source.record.template, crossAgent: source.record.crossAgent}
        );
        return {session, selectedText: result.selectedText};
      }
      const session = await this.createStandalone(source.record.cwd, {
        sessionFile: result.sessionFile,
        template: source.record.template,
        crossAgent: source.record.crossAgent
      });
      return {session, selectedText: result.selectedText};
    });
  }
  async extensionResponse(id: string, requestId: string, value: unknown) {
    return this.writeSession(id, backend => backend.extensionResponse(requestId, value));
  }
  async listCommands(id: string) {
    return (await this.ensureLoaded(id)).listCommands();
  }
  /** Session-scoped bash. Output is streamed as `bash_execution_update` events and recorded in the Session. */
  async runBash(id: string, command: string, excludeFromContext = false) {
    return this.writeSession(id, backend => backend.runBash(command, excludeFromContext));
  }
  /** Stop the running turn at its next safe point: after its tools, before the next model request. */
  async requestPause(id: string) {
    const entry = this.get(id);
    if (!entry.backend)
      throw Object.assign(new Error('Session is not running'), {code: 'SESSION_NOT_RUNNING'});
    return entry.backend.requestPause();
  }
  async cancelPause(id: string) {
    return this.get(id).backend?.cancelPause();
  }
  async abortBash(id: string) {
    const entry = this.get(id);
    if (entry.loading) await entry.loading;
    entry.backend?.abortBash();
  }
}
