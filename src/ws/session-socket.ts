import {WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';
import type {Sessions} from '../sessions.js';
import type {DetailMessage} from '../session-feed.js';
import type {DraftHub} from '../drafts.js';
import type {SessionNamer} from '../session-namer.js';
import type {VoiceManager} from '../voice.js';
import type {FollowUpAdvisor} from '../follow-up-advisor.js';
import type {WatchHub} from '../cross-agent/watch-hub.js';
import type {ScheduleManager} from '../schedules.js';
import type {UnseenResults} from '../unseen-results.js';
import type {AgentCallService} from '../agent-calls/service.js';

export type SessionSocketContext = {
  sessions: Sessions;
  drafts: DraftHub;
  watchHub?: WatchHub;
  schedules?: ScheduleManager;
  voice?: VoiceManager;
  sessionNamer?: SessionNamer;
  /** Adds what a person typed to the shared composer history. Never throws. */
  recordPrompt?: (text: string) => void;
  followUp?: FollowUpAdvisor;
  unseen?: UnseenResults;
  calls?: AgentCallService;
  /** Every open socket, so the server can count and close them. */
  clients: Set<WebSocket>;
};

export const PROTOCOL_VERSION = 4;

/**
 * Events every client sees for every session: what it is doing, not what it produced.
 * Transcript content reaches only clients viewing the session (`focus`), as timeline items.
 */
const OVERVIEW_EVENTS = new Set([
  'agent_start',
  'agent_end',
  'agent_settled',
  'activity_changed',
  'queue_update',
  'safe_pause',
  'session_info_changed',
  'session_unloaded',
  'session_loaded',
  'cross_agent_changed',
  'auto_retry_start',
  'auto_retry_end',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
  'extension_ui_request',
  'extension_ui_response',
  'extension_ui_notify',
  'extension_ui_status',
  'extension_ui_widget',
  'extension_ui_title',
  'extension_ui_working_message'
]);

/** Delay before sending streamed text or tool output, so one frame carries many updates. */
const BATCH_WINDOW_MS = 100;

/**
 * Serves `/api/v1/ws`.
 * - `subscribe_all`: the state of every session, then their overview events.
 * - `focus {sessionId, limit}`: a snapshot of the session being viewed (newest timeline page, streamed
 *   text, dialogs), then in order on this socket: streamed text, appended items, user shell output.
 * - `watch`/`unwatch {toolCallId}`: output of a running tool the client has expanded.
 * Nothing is replayed: on (re)connect a client gets current state again. HTTP serves only what
 * never changes: older timeline pages and item bodies.
 */
export function handleSessionSocket(ctx: SessionSocketContext, ws: WebSocket) {
  ctx.clients.add(ws);
  /** Owner identity for the call this socket answers. */
  const socketId = randomUUID();
  const subscriptions = new Map<string, () => void>();
  let focused: string | undefined;
  /** Running tools whose card this client has expanded. */
  const watched = new Set<string>();
  // Providers emit one delta per token, and tools report their whole output so far on every update.
  // Both wait for a short window: adjacent deltas merge, and only a tool's latest output is sent.
  let pendingDelta: {type: 'delta'; sessionId: string; kind: string; delta: string} | undefined,
    batchTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingOutputs = new Map<string, {sessionId: string; output: string}>();
  const sendNow = (message: unknown) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) {
      ws.close(1013, 'Client is too slow');
      return;
    }
    ws.send(JSON.stringify(message));
  };
  const flushBatch = () => {
    if (batchTimer) clearTimeout(batchTimer);
    batchTimer = undefined;
    if (pendingDelta) {
      const message = pendingDelta;
      pendingDelta = undefined;
      sendNow(message);
    }
    for (const [toolCallId, {sessionId, output}] of pendingOutputs)
      if (watched.has(toolCallId)) sendNow({type: 'tool_output', sessionId, toolCallId, output});
    pendingOutputs.clear();
  };
  const scheduleBatch = () => {
    if (!batchTimer) batchTimer = setTimeout(flushBatch, BATCH_WINDOW_MS);
  };
  /** Everything goes through here so a held delta or output is never overtaken by a later message. */
  const send = (message: any) => {
    if (message?.type !== 'delta') {
      flushBatch();
      sendNow(message);
      return;
    }
    if (pendingDelta && pendingDelta.sessionId === message.sessionId && pendingDelta.kind === message.kind)
      pendingDelta.delta += message.delta;
    else {
      flushBatch();
      pendingDelta = {...message};
    }
    scheduleBatch();
  };
  const forwardDetail = (sessionId: string, message: DetailMessage) => {
    if (message.type === 'tool_output') {
      if (!watched.has(message.toolCallId)) return;
      pendingOutputs.set(message.toolCallId, {sessionId, output: message.output});
      scheduleBatch();
    } else if (message.type === 'event')
      send({
        type: 'session_event',
        sessionId,
        timestamp: Date.now(),
        status: ctx.sessions.get(sessionId).record.status,
        event: message.event
      });
    else send({...message, sessionId});
  };
  let focusRequest = 0;
  const unfocus = () => {
    focusRequest++;
    subscriptions.get('focus')?.();
    subscriptions.delete('focus');
    focused = undefined;
    watched.clear();
    pendingOutputs.clear();
  };
  const unsubscribeVoice = ctx.voice?.subscribe((sessionId, event) => {
    if (subscriptions.has('*')) send({type: 'voice_event', sessionId, event});
  });
  const unsubscribeNamer = ctx.sessionNamer?.subscribe((sessionId, event) => {
    if (subscriptions.has('*')) send({type: 'session_namer_event', sessionId, event});
  });
  const unsubscribeFollowUp = ctx.followUp?.subscribe((sessionId, advice) => {
    if (subscriptions.has('*')) send({type: 'follow_up_advice', sessionId, advice});
  });
  const unsubscribeUnseen = ctx.unseen?.subscribe((sessionId, result) => {
    if (subscriptions.has('*')) send({type: 'result_unseen', sessionId, result});
  });
  const unsubscribeCalls = ctx.calls?.subscribe(change => {
    if (change.type === 'queue') {
      if (subscriptions.has('*')) send({type: 'call_queue', calls: ctx.calls!.views(socketId)});
    } else if (change.owner === socketId)
      send({type: 'call_event', callId: change.callId, event: change.event});
  });
  const unsubscribeWatches = ctx.watchHub?.subscribe((sessionId, watches) => {
    if (subscriptions.has('*')) send({type: 'session_watches', sessionId, watches});
  });
  const unsubscribeSchedules = ctx.schedules?.subscribe(event => {
    if (subscriptions.has('*')) send({type: 'schedule_event', event});
  });
  ws.on('close', () => {
    focusRequest++; // A focus still loading is for a socket that no longer exists.
    if (batchTimer) clearTimeout(batchTimer);
    pendingDelta = undefined;
    pendingOutputs.clear();
    ctx.clients.delete(ws);
    unsubscribeVoice?.();
    unsubscribeNamer?.();
    unsubscribeFollowUp?.();
    unsubscribeUnseen?.();
    unsubscribeCalls?.();
    ctx.calls?.ownerGone(socketId);
    unsubscribeWatches?.();
    unsubscribeSchedules?.();
    for (const unsubscribe of subscriptions.values()) unsubscribe();
  });
  ws.on('message', raw => {
    void (async () => {
      let m: any;
      try {
        m = JSON.parse(raw.toString());
        if (m.type === 'subscribe_drafts') {
          subscriptions.get('drafts')?.();
          send({type: 'subscribed_drafts', protocolVersion: 1});
          subscriptions.set(
            'drafts',
            ctx.drafts.subscribe((draft, replay) => send({type: 'draft_event', draft, replay}))
          );
          return;
        }
        if (m.type === 'draft_ack') {
          ctx.drafts.ack(String(m.id ?? ''));
          return;
        }
        // The client showed the session: the result it showed (settledAt) is no longer new on any device.
        // A newer one that finished while this message was under way stays unseen.
        if (m.type === 'mark_seen') {
          ctx.unseen?.markSeen(
            String(m.sessionId ?? ''),
            Number.isFinite(m.settledAt) ? Number(m.settledAt) : undefined
          );
          return;
        }
        if (m.type === 'subscribe_all') {
          subscriptions.get('*')?.();
          // State first: events that follow are then always newer than what the client holds.
          const sessions = ctx.sessions.list();
          for (const session of sessions)
            send({
              type: 'session_state',
              sessionId: session.sessionId,
              state: ctx.sessions.snapshotState(session.sessionId)
            });
          // After every session_state, which makes a client drop advice it held for that session.
          const known = new Set(sessions.map(session => session.sessionId));
          for (const [sessionId, advice] of ctx.followUp?.all() ?? [])
            if (known.has(sessionId)) send({type: 'follow_up_advice', sessionId, advice});
          for (const [sessionId, result] of ctx.unseen?.all() ?? [])
            if (known.has(sessionId)) send({type: 'result_unseen', sessionId, result});
          // `replay`: calls that were already waiting, which a client should not announce again.
          if (ctx.calls) send({type: 'call_queue', calls: ctx.calls.views(socketId), replay: true});
          for (const [sessionId, watches] of ctx.watchHub?.all() ?? [])
            if (known.has(sessionId)) send({type: 'session_watches', sessionId, watches});
          subscriptions.set(
            '*',
            ctx.sessions.subscribeAll((sessionId, e) => {
              if (OVERVIEW_EVENTS.has(e.event.type))
                send({
                  type: 'session_event',
                  sessionId,
                  timestamp: e.timestamp,
                  status: e.status,
                  event: e.event
                });
            })
          );
          // serverTime lets clients correct clock skew when showing how long an activity has been running.
          send({type: 'subscribed_all', protocolVersion: PROTOCOL_VERSION, serverTime: Date.now()});
          return;
        }
        if (m.type === 'focus') {
          unfocus();
          if (m.sessionId === null || m.sessionId === undefined) return;
          const sessionId = String(m.sessionId),
            request = focusRequest;
          // Messages emitted while the snapshot is being sent wait for it; they are all newer.
          let held: DetailMessage[] | undefined = [];
          const focus = await ctx.sessions
            .focus(
              sessionId,
              message => (held ? held.push(message) : forwardDetail(sessionId, message)),
              m.limit
            )
            .catch(error => {
              if (request === focusRequest)
                send({type: 'focus_error', sessionId, error: {code: error.code, message: error.message}});
            });
          if (!focus) return;
          if (request !== focusRequest) return focus.unsubscribe(); // Focus moved on while loading.
          focused = sessionId;
          subscriptions.set('focus', focus.unsubscribe);
          send({type: 'focus_state', ...focus.snapshot, sessionId});
          const pending = held;
          held = undefined;
          for (const message of pending) forwardDetail(sessionId, message);
          return;
        }
        if (m.type === 'watch' || m.type === 'unwatch') {
          const toolCallId = String(m.toolCallId ?? '');
          if (m.type === 'unwatch') {
            watched.delete(toolCallId);
            pendingOutputs.delete(toolCallId);
          } else if (focused && toolCallId) {
            watched.add(toolCallId);
            const output = ctx.sessions.toolOutput(focused, toolCallId);
            if (output !== undefined) send({type: 'tool_output', sessionId: focused, toolCallId, output});
          }
          return;
        }
        if (['prompt', 'steer', 'follow-up', 'abort'].includes(m.type)) {
          const sessionId = String(m.sessionId ?? '');
          if (m.type !== 'abort') {
            ctx.recordPrompt?.(String(m.message ?? ''));
            ctx.voice?.recordUserPrompt(sessionId, String(m.message ?? ''));
            ctx.sessionNamer?.recordUserPrompt(sessionId, String(m.message ?? ''));
          }
          const disposition = await ctx.sessions.submitCommand(sessionId, m.type, m.message);
          send({type: 'command_result', requestId: m.requestId, success: true, disposition});
          return;
        }
        if (typeof m.type === 'string' && m.type.startsWith('call_') && ctx.calls) {
          const calls = ctx.calls,
            callId = String(m.callId ?? '');
          let data: unknown;
          if (m.type === 'call_request') data = await calls.request(String(m.sessionId ?? ''), socketId);
          else if (m.type === 'call_answer') await calls.answer(callId, socketId);
          else if (m.type === 'call_decline') calls.decline(callId);
          else if (m.type === 'call_hangup') await calls.hangup(callId, socketId);
          else if (m.type === 'call_say') await calls.say(callId, socketId, String(m.text ?? ''));
          else if (m.type === 'call_interrupt') await calls.interrupt(callId, socketId);
          else throw new Error('Unknown command');
          send({type: 'command_result', requestId: m.requestId, success: true, ...(data ? {data} : {})});
          return;
        }
        if (m.type === 'clear-queue') {
          send({
            type: 'command_result',
            requestId: m.requestId,
            success: true,
            queue: await ctx.sessions.clearQueue(String(m.sessionId ?? ''))
          });
          return;
        }
        throw new Error('Unknown command');
      } catch (e) {
        send({
          type: 'command_result',
          requestId: m?.requestId,
          success: false,
          error: {
            code: (e as any).code ?? 'BAD_REQUEST',
            message: e instanceof SyntaxError ? 'Invalid JSON' : (e as Error).message
          }
        });
      }
    })();
  });
}
