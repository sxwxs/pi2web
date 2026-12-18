import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import type {AgentEvent, Sessions, SessionRecord} from '../sessions.js';
import {assistantText, clipSummaryField} from '../voice.js';

/**
 * One-shot completion watches registered by a session with cross-agent communication on when it creates, prompts, or
 * explicitly watches a worker session.
 *
 * A watch fires once when the watched session settles (`agent_settled`), enters `waiting_for_user`
 * (an extension dialog needs human input), errors out, or is unloaded/archived. Multiple watches
 * sharing a `group` wait until every member of that group reaches a terminal outcome before waking
 * the watching session once with all results together; an urgent `waiting_for_user` dialog interrupts
 * immediately without consuming the rest of the group so the watching session can alert the user.
 */
export type WatchOutcome = 'completed' | 'aborted' | 'paused' | 'error' | 'waiting_for_user' | 'stopped';

export type CompletionWatch = {
  id: string;
  watcherId: string;
  targetId: string;
  group?: string;
  label?: string;
  createdAt: number;
  /** Latest terminal result recorded for a grouped watch waiting on siblings. */
  settled?: WatchResult;
  /** Whether a `waiting_for_user` notice has already been sent for the current dialog wait. */
  notifiedDialog?: boolean;
};

export type WatchResult = {
  watchId: string;
  targetId: string;
  targetName?: string;
  cwd: string;
  outcome: WatchOutcome;
  group?: string;
  label?: string;
  summary?: string;
  error?: string;
  finishedAt: number;
};

export type WatchView = {
  id: string;
  watcherId: string;
  targetId: string;
  targetName?: string;
  targetStatus?: string;
  targetCwd?: string;
  group?: string;
  label?: string;
  createdAt: number;
  settled?: {outcome: WatchOutcome; finishedAt: number};
};

export type WatchHubOptions = {
  sessions: Sessions;
  /** Coalescing delay for ungrouped completions so nearly simultaneous workers wake the watching session once. */
  debounceMs?: number;
  /** Fallback flush delay when a watched session was already idle or finished without a follow-up event. */
  log?: (message: string) => void;
};

const BUSY_STATUSES = new Set(['starting', 'streaming', 'waiting_for_user', 'stopping']);
const SUMMARY_MAX_CHARS = 3000;

export class WatchHub {
  private emitter = new EventEmitter();
  private watches = new Map<string, CompletionWatch>();
  /** Latest assistant output and error for currently watched sessions during their active run. */
  private lastReply = new Map<string, {text: string; error?: string}>();
  /** Pending results waiting for debounce or for the watching session to become idle. */
  private pending = new Map<string, WatchResult[]>();
  private deliveryRetries = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private delivering = new Map<string, Promise<void>>();
  private unsubscribe?: () => void;
  private closed = false;
  private readonly debounceMs: number;
  constructor(private readonly options: WatchHubOptions) {
    this.debounceMs = options.debounceMs ?? 1200;
  }

  start() {
    if (this.unsubscribe || this.closed) return;
    this.unsubscribe = this.options.sessions.subscribeAll((sessionId, published) =>
      this.onAgentEvent(sessionId, published.status, published.event)
    );
  }

  async stop() {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.delivering.values()]);
    this.watches.clear();
    this.pending.clear();
    this.deliveryRetries.clear();
    this.lastReply.clear();
    this.emitter.removeAllListeners();
  }

  /** Wait until scheduled notifications have been delivered (used in tests). */
  async drain() {
    for (let guard = 0; guard < 50 && (this.timers.size || this.delivering.size); guard++) {
      await Promise.allSettled([...this.delivering.values()]);
      if (this.timers.size) await new Promise(resolve => setTimeout(resolve, this.debounceMs + 20));
    }
    await Promise.allSettled([...this.delivering.values()]);
  }

  subscribe(listener: (watcherId: string, watches: WatchView[]) => void) {
    this.emitter.on('watches', listener);
    return () => this.emitter.off('watches', listener);
  }

  /** Every active watch grouped by watching session, for WebSocket initial sync. */
  all(): Array<[string, WatchView[]]> {
    const byWatcher = new Map<string, WatchView[]>();
    for (const watch of this.watches.values()) {
      const list = byWatcher.get(watch.watcherId) ?? [];
      list.push(this.viewOf(watch));
      byWatcher.set(watch.watcherId, list);
    }
    return [...byWatcher.entries()];
  }

  listFor(watcherId: string): WatchView[] {
    const items: WatchView[] = [];
    for (const watch of this.watches.values())
      if (watch.watcherId === watcherId) items.push(this.viewOf(watch));
    return items.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Register (or update) a one-shot watch for `targetId` owned by `watcherId`. */
  watch(watcherId: string, targetId: string, options: {group?: string; label?: string} = {}): WatchView {
    if (watcherId === targetId)
      throw Object.assign(new Error('An agent cannot watch itself'), {code: 'INVALID_REQUEST'});
    const watcher = this.options.sessions.get(watcherId).record;
    if (!watcher.crossAgent)
      throw Object.assign(
        new Error('Only sessions with cross-agent communication on can watch other sessions'),
        {
          code: 'INVALID_REQUEST'
        }
      );
    this.options.sessions.get(targetId); // Validates target exists.
    const group = options.group?.trim() || undefined;
    const label = options.label?.trim() || undefined;
    // Deduplicate an existing unsettled watch for the same (watcher, target) pair.
    for (const existing of this.watches.values()) {
      if (existing.watcherId === watcherId && existing.targetId === targetId && !existing.settled) {
        existing.group = group ?? existing.group;
        existing.label = label ?? existing.label;
        existing.notifiedDialog = false;
        this.emitWatches(watcherId);
        return this.viewOf(existing);
      }
    }
    const watch: CompletionWatch = {
      id: randomUUID(),
      watcherId,
      targetId,
      group,
      label,
      createdAt: Date.now()
    };
    this.watches.set(watch.id, watch);
    this.notifyExistingDialogs(watch);
    this.emitWatches(watcherId);
    return this.viewOf(watch);
  }

  /** If the target already entered `waiting_for_user` before the watch was added, surface that dialog now. */
  private notifyExistingDialogs(watch: CompletionWatch) {
    try {
      const snapshot = this.options.sessions.snapshotState(watch.targetId);
      const pendingDialog = snapshot.activity.dialogs[0];
      if (snapshot.status === 'waiting_for_user' && pendingDialog && !watch.notifiedDialog) {
        watch.notifiedDialog = true;
        this.enqueueResult(
          watch.watcherId,
          this.buildResult(watch, 'waiting_for_user', undefined, pendingDialog.title)
        );
      }
    } catch {}
  }

  /** Cancel one watch (by watchId or targetId) or all watches of a watching session. */
  unwatch(watcherId: string, targetOrWatchId?: string): number {
    let removed = 0;
    const removedWatchIds = new Set<string>();
    const removedTargets = new Set<string>();
    for (const [id, watch] of [...this.watches.entries()]) {
      if (watch.watcherId !== watcherId) continue;
      if (targetOrWatchId && id !== targetOrWatchId && watch.targetId !== targetOrWatchId) continue;
      this.watches.delete(id);
      removedWatchIds.add(id);
      removedTargets.add(watch.targetId);
      removed++;
    }
    if (!targetOrWatchId) {
      this.pending.delete(watcherId);
      this.deliveryRetries.delete(watcherId);
      const timer = this.timers.get(watcherId);
      if (timer) clearTimeout(timer);
      this.timers.delete(watcherId);
    } else {
      const queued = this.pending.get(watcherId);
      if (queued?.length) {
        const remaining = queued.filter(
          item =>
            !removedWatchIds.has(item.watchId) &&
            item.watchId !== targetOrWatchId &&
            !removedTargets.has(item.targetId) &&
            item.targetId !== targetOrWatchId
        );
        if (remaining.length) this.pending.set(watcherId, remaining);
        else this.pending.delete(watcherId);
      }
      // Removing a member of a group may unblock the rest of the group if everyone left is already settled.
      this.flushReadyGroups(watcherId);
    }
    if (removed) this.emitWatches(watcherId);
    return removed;
  }

  /** Clean up watches when a session is stopped or archived. */
  handleSessionRemoved(sessionId: string) {
    // 1. If the removed session was watching others, drop everything it was watching.
    this.unwatch(sessionId);
    // 2. If it was being watched, report it as stopped.
    const affected = new Set<string>();
    for (const watch of [...this.watches.values()]) {
      if (watch.targetId !== sessionId || watch.settled) continue;
      affected.add(watch.watcherId);
      this.recordOutcome(watch, 'stopped', undefined, 'Session was archived or removed');
    }
    for (const watcherId of affected) this.emitWatches(watcherId);
  }

  private viewOf(watch: CompletionWatch): WatchView {
    const target = this.safeRecord(watch.targetId);
    return {
      id: watch.id,
      watcherId: watch.watcherId,
      targetId: watch.targetId,
      targetName: target?.sessionName,
      targetStatus: target?.status ?? 'removed',
      targetCwd: target?.cwd,
      group: watch.group,
      label: watch.label,
      createdAt: watch.createdAt,
      ...(watch.settled
        ? {settled: {outcome: watch.settled.outcome, finishedAt: watch.settled.finishedAt}}
        : {})
    };
  }

  private safeRecord(sessionId: string): SessionRecord | undefined {
    try {
      return this.options.sessions.get(sessionId).record;
    } catch {
      return undefined;
    }
  }

  private emitWatches(watcherId: string) {
    if (!this.closed) this.emitter.emit('watches', watcherId, this.listFor(watcherId));
  }

  private onAgentEvent(sessionId: string, status: string, event: AgentEvent) {
    if (this.closed) return;

    // When a watching session finishes its own turn, its dispatch loop is closed: evaluate any grouped
    // barriers that settled while it was still creating siblings, and deliver queued notices.
    if (event.type === 'agent_settled') {
      const record = this.safeRecord(sessionId);
      if (record?.crossAgent) {
        this.flushReadyGroups(sessionId);
        if (this.pending.get(sessionId)?.length) this.scheduleDelivery(sessionId, 200);
      }
    }

    // If a watching session was unloaded, clear its active watches so background workers don't silently restart it.
    if (event.type === 'session_unloaded') {
      const record = this.safeRecord(sessionId);
      if (record?.crossAgent) this.unwatch(sessionId);
    }

    // Check if any active watch targets this session. Never cache replies for unwatched sessions so
    // completed runs never accumulate in memory.
    const matching = [...this.watches.values()].filter(w => w.targetId === sessionId && !w.settled);
    if (
      (event.type === 'agent_settled' ||
        event.type === 'session_unloaded' ||
        event.type === 'command_error') &&
      !matching.length
    ) {
      this.lastReply.delete(sessionId);
      return;
    }
    if (!matching.length) {
      if (event.type === 'agent_start') this.lastReply.delete(sessionId);
      return;
    }

    if (event.type === 'agent_start') {
      this.lastReply.delete(sessionId);
      return;
    }
    if (event.type === 'message_end') {
      const msg = event.message as any;
      if (msg?.role === 'assistant') {
        const text = assistantText(msg) ?? '';
        const error =
          msg.stopReason === 'error'
            ? String(msg.errorMessage || 'LLM request failed')
            : msg.errorMessage
              ? String(msg.errorMessage)
              : undefined;
        this.lastReply.set(sessionId, {text, error});
      }
      return;
    }

    if (event.type === 'extension_ui_request') {
      const title = typeof event.title === 'string' ? event.title : String(event.kind ?? 'input required');
      for (const watch of matching) {
        if (watch.notifiedDialog) continue;
        watch.notifiedDialog = true;
        this.enqueueResult(watch.watcherId, this.buildResult(watch, 'waiting_for_user', undefined, title));
      }
      return;
    }
    if (event.type === 'extension_ui_response') {
      for (const watch of matching) watch.notifiedDialog = false;
      return;
    }

    if (event.type === 'agent_settled') {
      this.settleWatched(sessionId, {aborted: event.aborted === true, paused: event.paused === true});
      return;
    }

    if (event.type === 'session_unloaded') {
      this.lastReply.delete(sessionId);
      this.completeWatches(matching, 'stopped', undefined, 'Session was stopped/unloaded');
      return;
    }
    if (event.type === 'command_error') {
      const msg = typeof event.message === 'string' ? event.message : 'Session execution error';
      this.lastReply.delete(sessionId);
      this.completeWatches(matching, 'error', undefined, msg);
    }
  }

  private settleWatched(sessionId: string, flags: {aborted: boolean; paused: boolean}) {
    const matching = [...this.watches.values()].filter(w => w.targetId === sessionId && !w.settled);
    const reply = this.lastReply.get(sessionId);
    this.lastReply.delete(sessionId);
    if (!matching.length) return;
    const outcome: WatchOutcome = flags.paused
      ? 'paused'
      : flags.aborted
        ? 'aborted'
        : reply?.error
          ? 'error'
          : 'completed';
    this.completeWatches(matching, outcome, reply?.text, reply?.error);
  }

  private completeWatches(
    matching: CompletionWatch[],
    outcome: WatchOutcome,
    summary?: string,
    error?: string
  ) {
    const affected = new Set<string>();
    for (const watch of matching) {
      affected.add(watch.watcherId);
      this.recordOutcome(watch, outcome, summary, error);
    }
    for (const watcherId of affected) this.emitWatches(watcherId);
  }

  private buildResult(
    watch: CompletionWatch,
    outcome: WatchOutcome,
    summary?: string,
    error?: string
  ): WatchResult {
    const target = this.safeRecord(watch.targetId);
    return {
      watchId: watch.id,
      targetId: watch.targetId,
      targetName: target?.sessionName,
      cwd: target?.cwd ?? '',
      outcome,
      group: watch.group,
      label: watch.label,
      summary: summary ? clipSummaryField(summary, SUMMARY_MAX_CHARS) : undefined,
      error,
      finishedAt: Date.now()
    };
  }

  private recordOutcome(watch: CompletionWatch, outcome: WatchOutcome, summary?: string, error?: string) {
    const result = this.buildResult(watch, outcome, summary, error);
    if (!watch.group) {
      this.watches.delete(watch.id);
      this.enqueueResult(watch.watcherId, result);
      return;
    }
    watch.settled = result;
    this.flushReadyGroups(watch.watcherId);
  }

  private flushReadyGroups(watcherId: string) {
    // Keep group membership open while the watching session is still streaming its own turn so a fast
    // worker (e.g. an immediate API error) cannot close the group before sibling watches are added.
    const watcher = this.safeRecord(watcherId);
    if (watcher && BUSY_STATUSES.has(watcher.status)) return;
    const groups = new Map<string, CompletionWatch[]>();
    for (const watch of this.watches.values()) {
      if (watch.watcherId !== watcherId || !watch.group) continue;
      const list = groups.get(watch.group) ?? [];
      list.push(watch);
      groups.set(watch.group, list);
    }
    let flushed = false;
    for (const members of groups.values()) {
      if (!members.every(member => member.settled)) continue;
      for (const member of members) {
        this.watches.delete(member.id);
        this.enqueueResult(watcherId, member.settled!);
        flushed = true;
      }
    }
    if (flushed) this.emitWatches(watcherId);
  }

  private enqueueResult(watcherId: string, result: WatchResult) {
    const queue = this.pending.get(watcherId) ?? [];
    queue.push(result);
    this.pending.set(watcherId, queue);
    this.scheduleDelivery(watcherId, this.debounceMs);
  }

  private scheduleDelivery(watcherId: string, delayMs: number) {
    if (this.closed) return;
    const existing = this.timers.get(watcherId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(watcherId);
      void this.enqueueDelivery(watcherId);
    }, delayMs);
    timer.unref?.();
    this.timers.set(watcherId, timer);
  }

  private enqueueDelivery(watcherId: string) {
    const previous = this.delivering.get(watcherId) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(() => this.deliver(watcherId));
    const tracked = job.finally(() => {
      if (this.delivering.get(watcherId) === tracked) this.delivering.delete(watcherId);
    });
    this.delivering.set(watcherId, tracked);
    return tracked;
  }

  private async deliver(watcherId: string) {
    if (this.closed) return;
    const items = this.pending.get(watcherId);
    if (!items?.length) return;
    const watcher = this.safeRecord(watcherId);
    if (!watcher || watcher.status === 'stopped' || watcher.status === 'unloaded') {
      this.pending.delete(watcherId);
      return;
    }
    // Wait until the watching session finishes its own current turn rather than racing with its active tool loop.
    if (BUSY_STATUSES.has(watcher.status)) {
      return;
    }
    const batch = items.splice(0);
    if (!items.length) this.pending.delete(watcherId);
    const remaining = this.listFor(watcherId);
    const message = formatNotification(batch, remaining);
    try {
      await this.options.sessions.submitCommand(watcherId, 'prompt', message);
      this.deliveryRetries.delete(watcherId);
    } catch (error) {
      const code = (error as {code?: string}).code;
      const errMsg = error instanceof Error ? error.message : String(error);
      const retries = this.deliveryRetries.get(watcherId) ?? 0;
      if ((code === 'SESSION_BUSY' || code === 'SESSION_RUNNING') && retries < 3) {
        this.deliveryRetries.set(watcherId, retries + 1);
        const current = this.pending.get(watcherId) ?? [];
        this.pending.set(watcherId, [...batch, ...current]);
        this.scheduleDelivery(watcherId, Math.max(this.debounceMs, 500));
        return;
      }
      this.deliveryRetries.delete(watcherId);
      this.options.log?.(`Completion notification delivery to ${watcherId} failed: ${errMsg}`);
      this.options.sessions.notify(
        watcherId,
        `子 Session 完成通知未能自动送达（${batch.map(b => b.targetName || b.targetId).join(', ')}）：${errMsg}`,
        'error'
      );
    }
  }
}

function formatNotification(results: WatchResult[], remaining: WatchView[]): string {
  const lines: string[] = [
    '[pi2web completion notification]',
    `The following watched agent(s) reached a reportable state (${results.length}):`
  ];
  for (const item of results) {
    const title = [item.targetName || item.targetId, item.label ? `(${item.label})` : '']
      .filter(Boolean)
      .join(' ');
    const groupPart = item.group ? ` | group: ${item.group}` : '';
    lines.push(
      '',
      `### ${title}`,
      `- sessionId: ${item.targetId}`,
      `- outcome: ${item.outcome}${groupPart}`,
      ...(item.cwd ? [`- cwd: ${item.cwd}`] : []),
      ...(item.error ? [`- detail: ${item.error}`] : [])
    );
    if (item.summary) {
      lines.push(
        '- final reply (truncated if long; use pi2web_read_session for full details):',
        '```',
        item.summary,
        '```'
      );
    } else if (item.outcome === 'completed') {
      lines.push('- final reply: (no text output; use pi2web_read_session to inspect tool activity)');
    }
  }
  if (remaining.length) {
    lines.push('', `Still watched (${remaining.length}):`);
    for (const watch of remaining) {
      const state = watch.settled
        ? `settled:${watch.settled.outcome} (waiting for group ${watch.group})`
        : watch.targetStatus || 'unknown';
      lines.push(
        `- ${watch.targetName || watch.targetId} [${watch.targetId}] · ${state}${watch.group ? ` · group=${watch.group}` : ''}`
      );
    }
  } else {
    lines.push('', 'No other watched sessions remain.');
  }
  return lines.join('\n');
}
