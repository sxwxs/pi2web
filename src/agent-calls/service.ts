import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import type Database from 'better-sqlite3';
import type {Sessions} from '../sessions.js';
import type {MetadataStore} from '../metadata-store.js';
import type {UnseenResult, UnseenResults} from '../unseen-results.js';
import type {ReadSessionInput} from '../cross-agent/service.js';
import {buildCallBriefing} from './briefing.js';
import {
  createPiCallConversation,
  type CallConversation,
  type CallOutcome,
  type ConversationEvent,
  type ConversationFactory
} from './conversation.js';

/**
 * "Agent 来电": a finished Agent reports its result by phone, in the Web UI.
 *
 * A call is queued when a result becomes unseen (and calls are enabled), after a short grace period
 * so a result the user is already looking at never rings. It stays queued until answered or declined,
 * and is withdrawn when the result is seen some other way or the session starts a new run. Nothing is
 * said before the user answers: answering starts a separate Pi session (the model chosen in the
 * settings) with a briefing of the reported session; the reported session itself is never touched,
 * except for a message the user confirmed on the phone, which is sent like a typed prompt.
 *
 * One call is connected at a time, owned by the client (socket) that answered it. The service deals
 * in text only; the browser turns speech into text and text into speech through the local Sotto.
 */
export type AgentCallSettings = {
  /** Queue a call when a session finishes. Calls can always be started by hand. */
  enabled: boolean;
  /** A model from Pi's model list; null uses Pi's default model. */
  model: {provider: string; modelId: string} | null;
  thinkingLevel: string;
};
export const DEFAULT_AGENT_CALL_SETTINGS: AgentCallSettings = {
  enabled: false,
  model: null,
  thinkingLevel: 'off'
};
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];
/** A result seen within this time after it appeared never rings (the user was looking at it). */
const RING_DELAY_MS = 3000;
const MAX_UTTERANCE_CHARS = 4000;

export type CallState = 'queued' | 'connecting' | 'active';
export type CallEndOutcome = CallOutcome | 'hangup' | 'failed';
export type CallEvent =
  | ConversationEvent
  | {type: 'connected'; model?: string}
  | {type: 'user'; text: string}
  | {type: 'sent'; message: string; disposition: string}
  | {type: 'ended'; outcome: CallEndOutcome; summary?: string; reason?: string};
export type CallView = {
  id: string;
  sessionId: string;
  state: CallState;
  queuedAt: number;
  startedAt?: number;
  sessionName?: string;
  cwd?: string;
  result?: UnseenResult;
  model?: string;
  /** Whether the client receiving this view owns the call. */
  mine: boolean;
};
export type CallRecord = {
  id: string;
  sessionId: string;
  sessionName?: string;
  sessionFile?: string;
  model?: string;
  startedAt: number;
  endedAt: number;
  outcome: CallEndOutcome;
  summary?: string;
  sent: string[];
};
export type CallChange = {type: 'queue'} | {type: 'event'; callId: string; owner: string; event: CallEvent};

type Call = {
  id: string;
  sessionId: string;
  queuedAt: number;
  state: CallState;
  manual: boolean;
  owner?: string;
  startedAt?: number;
  conversation?: CallConversation;
  unsubscribe?: () => void;
  end?: {outcome: CallOutcome; summary: string};
  sent: string[];
  model?: string;
  sessionName?: string;
  /** `settledAt` of the unseen result the call reports, if there was one when it was answered. */
  reported?: number;
};

export type AgentCallDeps = {
  sessions: Sessions;
  unseen: UnseenResults;
  metadata: MetadataStore;
  callsDir: string;
  readSession: (input: ReadSessionInput) => Promise<unknown>;
  /** Send a confirmed message to the reported session like a typed prompt (follow-up while it runs). */
  sendToSession: (sessionId: string, message: string) => Promise<string>;
  createConversation?: ConversationFactory;
  ringDelayMs?: number;
  log?: (message: string) => void;
};

const fail = (message: string, code: string) => Object.assign(new Error(message), {code});
const invalid = (message: string) => fail(message, 'INVALID_AGENT_CALL_SETTINGS');

export function mergeAgentCallSettings(current: AgentCallSettings, patch: Record<string, unknown>) {
  const next: AgentCallSettings = {...current};
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') throw invalid('enabled must be a boolean');
    next.enabled = patch.enabled;
  }
  if ('model' in patch) {
    const model = patch.model as any;
    if (model === null) next.model = null;
    else {
      const provider = typeof model?.provider === 'string' ? model.provider.trim() : '',
        modelId = typeof model?.modelId === 'string' ? model.modelId.trim() : '';
      if (!provider || !modelId || provider.length > 200 || modelId.length > 200)
        throw invalid('model must be null or {provider, modelId}');
      next.model = {provider, modelId};
    }
  }
  if ('thinkingLevel' in patch) {
    if (!THINKING_LEVELS.includes(patch.thinkingLevel as string))
      throw invalid(`thinkingLevel must be one of ${THINKING_LEVELS.join(', ')}`);
    next.thinkingLevel = patch.thinkingLevel as string;
  }
  return next;
}

export class AgentCallService {
  private calls: Call[] = [];
  private emitter = new EventEmitter();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private settings: AgentCallSettings = {...DEFAULT_AGENT_CALL_SETTINGS};
  private unsubscribeUnseen?: () => void;
  private db?: Database.Database;
  private closed = false;
  constructor(private readonly deps: AgentCallDeps) {}

  init() {
    const saved = this.deps.metadata.getSetting<Record<string, unknown>>('agentCalls');
    if (saved)
      try {
        this.settings = mergeAgentCallSettings(DEFAULT_AGENT_CALL_SETTINGS, saved);
      } catch (error) {
        this.deps.log?.(`Ignoring invalid stored call settings: ${(error as Error).message}`);
      }
    this.db = this.deps.metadata.connection;
    // agent_id: the session id; the column keeps the name it had before pi2web merged agents into sessions.
    this.db.exec(`CREATE TABLE IF NOT EXISTS agent_calls (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      session_name TEXT,
      session_file TEXT,
      model TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      summary TEXT,
      sent TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS agent_calls_recent ON agent_calls(started_at DESC);`);
    this.unsubscribeUnseen = this.deps.unseen.subscribe((sessionId, result) =>
      result ? this.ring(sessionId) : this.withdraw(sessionId)
    );
  }
  getSettings(): AgentCallSettings {
    return {...this.settings, model: this.settings.model ? {...this.settings.model} : null};
  }
  updateSettings(patch: unknown) {
    if (!patch || typeof patch !== 'object') throw invalid('settings must be an object');
    const next = mergeAgentCallSettings(this.settings, patch as Record<string, unknown>);
    this.deps.metadata.setSetting('agentCalls', next);
    this.settings = next;
    if (!next.enabled) {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      const before = this.calls.length;
      this.calls = this.calls.filter(call => call.state !== 'queued' || call.manual);
      if (this.calls.length !== before) this.changed();
    }
    return this.getSettings();
  }
  subscribe(listener: (change: CallChange) => void) {
    this.emitter.on('change', listener);
    return () => this.emitter.off('change', listener);
  }
  /** Queued and connected calls, oldest first, as seen by `owner`. */
  views(owner?: string): CallView[] {
    return this.calls.flatMap(call => {
      let record;
      try {
        record = this.deps.sessions.get(call.sessionId).record;
      } catch {
        return [];
      }
      const result = this.deps.unseen.get(call.sessionId);
      return [
        {
          id: call.id,
          sessionId: call.sessionId,
          state: call.state,
          queuedAt: call.queuedAt,
          ...(call.startedAt ? {startedAt: call.startedAt} : {}),
          ...(record.sessionName ? {sessionName: record.sessionName} : {}),
          cwd: record.cwd,
          ...(result ? {result} : {}),
          ...(call.model ? {model: call.model} : {}),
          mine: !!owner && call.owner === owner
        }
      ];
    });
  }
  history(limit = 20): CallRecord[] {
    const rows = (this.db
      ?.prepare('SELECT * FROM agent_calls ORDER BY started_at DESC,rowid DESC LIMIT ?')
      .all(Math.min(200, Math.max(1, Math.trunc(limit) || 20))) ?? []) as any[];
    return rows.map(row => ({
      id: row.id,
      sessionId: row.agent_id,
      ...(row.session_name ? {sessionName: row.session_name} : {}),
      ...(row.session_file ? {sessionFile: row.session_file} : {}),
      ...(row.model ? {model: row.model} : {}),
      startedAt: row.started_at,
      endedAt: row.ended_at,
      outcome: row.outcome,
      ...(row.summary ? {summary: row.summary} : {}),
      sent: JSON.parse(row.sent || '[]')
    }));
  }

  /** A result became unseen: ring after the grace period unless it was seen meanwhile. */
  private ring(sessionId: string) {
    if (!this.settings.enabled || this.closed || this.calls.some(call => call.sessionId === sessionId))
      return;
    clearTimeout(this.timers.get(sessionId));
    this.timers.set(
      sessionId,
      setTimeout(() => {
        this.timers.delete(sessionId);
        if (!this.settings.enabled || !this.deps.unseen.get(sessionId)) return;
        if (this.calls.some(call => call.sessionId === sessionId)) return;
        this.calls.push(this.newCall(sessionId, false));
        this.changed();
      }, this.deps.ringDelayMs ?? RING_DELAY_MS)
    );
  }
  /** The result was seen, or a new run started: a call nobody answered has nothing left to report. */
  private withdraw(sessionId: string) {
    clearTimeout(this.timers.get(sessionId));
    this.timers.delete(sessionId);
    const before = this.calls.length;
    this.calls = this.calls.filter(call => call.sessionId !== sessionId || call.state !== 'queued');
    if (this.calls.length !== before) this.changed();
  }
  private newCall(sessionId: string, manual: boolean): Call {
    return {id: `call-${randomUUID()}`, sessionId, queuedAt: Date.now(), state: 'queued', manual, sent: []};
  }
  private changed() {
    this.emitter.emit('change', {type: 'queue'} satisfies CallChange);
  }
  private emit(call: Call, event: CallEvent) {
    if (call.owner)
      this.emitter.emit('change', {
        type: 'event',
        callId: call.id,
        owner: call.owner,
        event
      } satisfies CallChange);
  }
  private find(callId: string) {
    const call = this.calls.find(item => item.id === callId);
    if (!call) throw fail('Call not found or already ended', 'CALL_NOT_FOUND');
    return call;
  }
  private owned(callId: string, owner: string) {
    const call = this.find(callId);
    if (call.owner !== owner) throw fail('This call is connected on another client', 'CALL_NOT_OWNER');
    return call;
  }

  /**
   * Call me about this session now: answers its queued call, or starts one for any session. The reply is how
   * the client learns which call is its own (events that arrive before it may belong to an earlier one).
   */
  async request(sessionId: string, owner: string) {
    this.deps.sessions.get(sessionId);
    const call =
      this.calls.find(item => item.sessionId === sessionId && item.state === 'queued') ??
      this.newCall(sessionId, true);
    if (!this.calls.includes(call)) {
      if (this.calls.some(item => item.state !== 'queued'))
        throw fail('Another call is in progress', 'CALL_BUSY');
      this.calls.unshift(call);
    }
    await this.answer(call.id, owner);
    return {callId: call.id, ...(call.model ? {model: call.model} : {})};
  }
  async answer(callId: string, owner: string) {
    const call = this.find(callId);
    if (call.state !== 'queued') throw fail('This call has already been answered', 'CALL_BUSY');
    if (this.calls.some(item => item.state !== 'queued'))
      throw fail('Another call is in progress', 'CALL_BUSY');
    call.state = 'connecting';
    call.owner = owner;
    call.startedAt = Date.now();
    this.changed();
    let conversation: CallConversation | undefined;
    try {
      const record = this.deps.sessions.get(call.sessionId).record,
        result = this.deps.unseen.get(call.sessionId);
      call.sessionName = record.sessionName;
      call.reported = result?.settledAt;
      const briefing = buildCallBriefing({
        entries: await this.deps.sessions.branchEntries(call.sessionId),
        sessionName: record.sessionName,
        cwd: record.cwd,
        outcome: result?.outcome,
        settledAt: result?.settledAt
      });
      conversation = await (this.deps.createConversation ?? createPiCallConversation)({
        cwd: record.cwd,
        sessionDir: this.deps.callsDir,
        sessionName: `来电汇报 · ${record.sessionName?.trim() || record.cwd}`,
        model: this.settings.model,
        thinkingLevel: this.settings.thinkingLevel,
        tools: {
          readSession: input => this.deps.readSession({...input, sessionId: call.sessionId}),
          sendToSession: async message => {
            const disposition = await this.deps.sendToSession(call.sessionId, message);
            call.sent.push(message);
            this.emit(call, {type: 'sent', message, disposition});
            return disposition;
          },
          endCall: (outcome, summary) => {
            call.end = {outcome, summary};
          }
        }
      });
      // Hung up while connecting.
      if (!this.calls.includes(call) || this.closed) {
        await conversation.dispose();
        return;
      }
      call.conversation = conversation;
      call.model = conversation.model;
      call.unsubscribe = conversation.subscribe(event => this.onConversationEvent(call, event));
      // Connected once Pi has accepted the first turn (model and login checked). A turn it refuses is a
      // failed connection, reported in the reply, which reaches the client before anything is said.
      await conversation.send(briefing.text);
      if (!this.calls.includes(call)) return;
      call.state = 'active';
      this.changed();
      this.emit(call, {type: 'connected', model: call.model});
    } catch (error) {
      if (call.conversation === conversation) {
        call.unsubscribe?.();
        call.unsubscribe = undefined;
        call.conversation = undefined;
      }
      await conversation?.dispose().catch(() => {});
      if (this.calls.includes(call)) {
        this.emit(call, {type: 'ended', outcome: 'failed', reason: (error as Error).message});
        // An automatic call goes back to the queue so it can be answered again.
        if (call.manual) this.calls = this.calls.filter(item => item !== call);
        else Object.assign(call, {state: 'queued', owner: undefined, startedAt: undefined, model: undefined});
        this.changed();
      }
      throw error;
    }
  }
  private onConversationEvent(call: Call, event: ConversationEvent) {
    if (call.conversation === undefined) return;
    // Models sometimes add "挂断了" after end_call; the goodbye before it is the last thing said.
    if (call.end && (event.type === 'assistant_delta' || event.type === 'assistant_done')) return;
    this.emit(call, event);
    if (event.type === 'turn_end' && call.end) void this.finish(call, call.end.outcome, call.end.summary);
  }
  /** Not now: the call leaves the queue, the result stays unseen. */
  decline(callId: string) {
    const call = this.find(callId);
    if (call.state !== 'queued') throw fail('Hang up a connected call instead', 'CALL_BUSY');
    this.calls = this.calls.filter(item => item !== call);
    this.changed();
  }
  /** Without `callId`: the client's own call, whose id it may not know yet while it connects. */
  async hangup(callId: string, owner: string) {
    const call = callId
      ? this.find(callId)
      : this.calls.find(item => item.owner === owner && item.state !== 'queued');
    if (!call) return;
    if (call.state === 'queued') return this.decline(callId);
    if (call.owner !== owner) throw fail('This call is connected on another client', 'CALL_NOT_OWNER');
    await this.finish(call, 'hangup');
  }
  async say(callId: string, owner: string, text: string) {
    const call = this.owned(callId, owner),
      value = String(text ?? '').trim();
    if (!value) throw fail('text is required', 'INVALID_REQUEST');
    if (value.length > MAX_UTTERANCE_CHARS) throw fail('text is too long', 'REQUEST_TOO_LARGE');
    if (!call.conversation) throw fail('The call is still connecting', 'CALL_BUSY');
    this.emit(call, {type: 'user', text: value});
    await call.conversation.send(value);
  }
  async interrupt(callId: string, owner: string) {
    const call = this.owned(callId, owner);
    await call.conversation?.interrupt();
  }
  /** The client that answered went away: its call cannot be heard any more. */
  ownerGone(owner: string) {
    for (const call of [...this.calls])
      if (call.owner === owner && call.state !== 'queued')
        void this.finish(call, 'hangup', undefined, 'disconnected');
  }
  handleSessionRemoved(sessionId: string) {
    clearTimeout(this.timers.get(sessionId));
    this.timers.delete(sessionId);
    for (const call of [...this.calls].filter(item => item.sessionId === sessionId))
      if (call.state === 'queued') {
        this.calls = this.calls.filter(item => item !== call);
        this.changed();
      } else void this.finish(call, 'hangup', undefined, 'Session 已被归档');
  }
  private async finish(call: Call, outcome: CallEndOutcome, summary?: string, reason?: string) {
    if (!this.calls.includes(call)) return;
    this.calls = this.calls.filter(item => item !== call);
    call.unsubscribe?.();
    const conversation = call.conversation;
    call.conversation = undefined;
    // Only the result that was reported: one that finished during the call is new, and rings in turn.
    if (outcome === 'done' && call.reported !== undefined)
      this.deps.unseen.markSeen(call.sessionId, call.reported);
    const newer = this.deps.unseen.get(call.sessionId);
    if (newer && newer.settledAt !== call.reported) this.ring(call.sessionId);
    this.emit(call, {
      type: 'ended',
      outcome,
      ...(summary ? {summary} : {}),
      ...(reason ? {reason} : {})
    });
    this.changed();
    if (call.startedAt)
      try {
        this.db
          ?.prepare(
            'INSERT INTO agent_calls(id,agent_id,session_name,session_file,model,started_at,ended_at,outcome,summary,sent) VALUES(?,?,?,?,?,?,?,?,?,?)'
          )
          .run(
            call.id,
            call.sessionId,
            call.sessionName ?? null,
            conversation?.sessionFile ?? null,
            call.model ?? null,
            call.startedAt,
            Date.now(),
            outcome,
            summary ?? reason ?? null,
            JSON.stringify(call.sent)
          );
      } catch (error) {
        this.deps.log?.(`Unable to record call: ${(error as Error).message}`);
      }
    await conversation?.dispose().catch(() => {});
  }
  async close() {
    this.closed = true;
    this.unsubscribeUnseen?.();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled(
      [...this.calls].map(call => this.finish(call, 'hangup', undefined, 'server stopped'))
    );
    this.emitter.removeAllListeners();
  }
}
