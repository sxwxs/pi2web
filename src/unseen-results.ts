import {EventEmitter} from 'node:events';
import type Database from 'better-sqlite3';
import {assistantText, prepareSummaryInput} from './voice.js';

/**
 * Results nobody has looked at yet: a session finished a run (or failed it) and no client has shown its
 * session since. Shared by every browser of the backend and kept across restarts, so a result read on
 * the phone is not shown as new on the computer, and one finished overnight is still flagged tomorrow.
 *
 * A new run replaces the result it would have shown, so it clears the flag; so do the user cancelling
 * or pausing the run (the user was there) and archiving the session.
 */
export type UnseenResult = {
  /** When the run settled, epoch milliseconds. */
  settledAt: number;
  outcome: 'completed' | 'error';
  /** The start of the final reply, or the error, as plain text for a list. */
  preview: string;
};

const PREVIEW_CHARS = 280;

function previewOf(text: string) {
  const plain = prepareSummaryInput(text, 4000).replace(/\s+/g, ' ').trim();
  return plain.length > PREVIEW_CHARS ? `${plain.slice(0, PREVIEW_CHARS - 1)}…` : plain;
}

export class UnseenResults {
  private emitter = new EventEmitter();
  private items = new Map<string, UnseenResult>();
  private lastReply = new Map<string, {text: string; failed: boolean}>();
  private db?: Database.Database;

  /** Load what was unseen before a restart. Sessions that are no longer open are forgotten. */
  init(db: Database.Database, knownSessions: Iterable<string>) {
    this.db = db;
    // agent_id: the session id; the column keeps the name it had before pi2web merged agents into sessions.
    db.exec(`CREATE TABLE IF NOT EXISTS unseen_results (
      agent_id TEXT PRIMARY KEY,
      settled_at INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      preview TEXT NOT NULL
    )`);
    const known = new Set(knownSessions);
    for (const row of db.prepare('SELECT * FROM unseen_results').all() as any[]) {
      if (!known.has(row.agent_id)) {
        db.prepare('DELETE FROM unseen_results WHERE agent_id=?').run(row.agent_id);
        continue;
      }
      this.items.set(row.agent_id, {
        settledAt: Number(row.settled_at),
        outcome: row.outcome === 'error' ? 'error' : 'completed',
        preview: String(row.preview)
      });
    }
  }
  subscribe(listener: (sessionId: string, result: UnseenResult | null) => void) {
    this.emitter.on('change', listener);
    return () => this.emitter.off('change', listener);
  }
  all() {
    return [...this.items.entries()];
  }
  get(sessionId: string) {
    return this.items.get(sessionId);
  }
  handleAgentEvent(sessionId: string, event: {type: string; [key: string]: unknown}) {
    if (event.type === 'agent_start') {
      this.lastReply.delete(sessionId);
      this.clear(sessionId);
      return;
    }
    if (event.type === 'message_end') {
      const message = event.message as any;
      if (message?.role !== 'assistant') return;
      const failed = message.stopReason === 'error' || message.stopReason === 'aborted';
      this.lastReply.set(sessionId, {
        text: assistantText(message) ?? (failed ? String(message.errorMessage ?? '') : ''),
        failed
      });
      return;
    }
    if (event.type !== 'agent_settled') return;
    const reply = this.lastReply.get(sessionId);
    this.lastReply.delete(sessionId);
    if (event.aborted === true || event.paused === true || !reply?.text.trim()) return;
    this.set(sessionId, {
      settledAt: Date.now(),
      outcome: reply.failed ? 'error' : 'completed',
      preview: previewOf(reply.text)
    });
  }
  /**
   * A client showed the session, or a call reported it. With `settledAt`, only that result: a newer
   * one is still unseen. Returns whether anything was cleared.
   */
  markSeen(sessionId: string, settledAt?: number) {
    if (settledAt !== undefined && this.items.get(sessionId)?.settledAt !== settledAt) return false;
    return this.clear(sessionId);
  }
  /** The session was archived or removed. */
  forget(sessionId: string) {
    this.lastReply.delete(sessionId);
    this.clear(sessionId);
  }
  private set(sessionId: string, result: UnseenResult) {
    this.items.set(sessionId, result);
    this.db
      ?.prepare(
        'INSERT INTO unseen_results(agent_id,settled_at,outcome,preview) VALUES(?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET settled_at=excluded.settled_at,outcome=excluded.outcome,preview=excluded.preview'
      )
      .run(sessionId, result.settledAt, result.outcome, result.preview);
    this.emitter.emit('change', sessionId, result);
  }
  private clear(sessionId: string) {
    if (!this.items.delete(sessionId)) return false;
    this.db?.prepare('DELETE FROM unseen_results WHERE agent_id=?').run(sessionId);
    this.emitter.emit('change', sessionId, null);
    return true;
  }
  close() {
    this.emitter.removeAllListeners();
    this.db = undefined;
  }
}
