import {afterEach, describe, expect, it, vi} from 'vitest';
import {once} from 'node:events';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {Sessions, MockBackend, type AgentEvent} from '../src/sessions.js';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Check} from 'typebox/value';
import schema from '../packages/protocol/websocket.schema.json' with {type: 'json'};

class ControlledBackend extends MockBackend {
  publish!: (event: AgentEvent) => void;
  override subscribe(listener: (event: AgentEvent) => void) {
    this.publish = listener;
    return super.subscribe(listener);
  }
  /** Record a message the way Pi does: after listeners saw it. */
  record(message: Record<string, unknown>) {
    return this.append(message);
  }
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** `reloadGate` holds loading a backend again (after the first) until it resolves. */
async function setup({reloadGate}: {reloadGate?: Promise<void>} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-session-socket-'));
  const workspaceDir = path.join(dir, 'workspace');
  await mkdir(workspaceDir);
  const workspaces = new WorkspaceStore(),
    workspace = workspaces.add('test', workspaceDir);
  const backends: ControlledBackend[] = [];
  const sessions = new Sessions(workspaces, async (cwd, options) => {
    if (backends.length && reloadGate) await reloadGate;
    const backend = new ControlledBackend(cwd, options);
    backends.push(backend);
    return backend;
  });
  const server = new RemotePiServer({port: 0, dataDir: path.join(dir, 'data'), workspaces, sessions});
  const sockets: WebSocket[] = [];
  cleanup.push(async () => {
    for (const socket of sockets) socket.terminate();
    await server.stop();
    await rm(dir, {recursive: true, force: true});
  });
  const {token} = await server.auth.init(),
    address = await server.start();
  const session = await sessions.create(workspace.id),
    backend = backends[0];
  const publish = (event: AgentEvent) => backend.publish(event);
  async function connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${address!.port}/api/v1/ws`, {
      headers: {authorization: `Bearer ${token}`}
    });
    sockets.push(socket);
    const messages: any[] = [];
    socket.on('message', raw => messages.push(JSON.parse(String(raw))));
    await once(socket, 'open');
    return {
      socket,
      messages,
      send: (message: unknown) => socket.send(JSON.stringify(message)),
      async wait(predicate: (message: any) => boolean) {
        await vi.waitFor(() => expect(messages.some(predicate)).toBe(true));
        return messages.find(predicate);
      },
      /** Round trip: everything the server sent before this is in `messages`. */
      async barrier() {
        const count = messages.filter(m => m.type === 'subscribed_drafts').length;
        socket.send(JSON.stringify({type: 'subscribe_drafts'}));
        await vi.waitFor(() =>
          expect(messages.filter(m => m.type === 'subscribed_drafts')).toHaveLength(count + 1)
        );
      }
    };
  }
  return {
    sessions,
    session,
    backend,
    backends,
    publish,
    connect,
    workspaces,
    /** Open WebSocket connections, as the server counts them once their close is handled. */
    connections: async () =>
      (
        await (
          await fetch(`http://127.0.0.1:${address!.port}/api/v1/system/status`, {
            headers: {authorization: `Bearer ${token}`}
          })
        ).json()
      ).data.webSocketConnections,
    unload: () =>
      fetch(`http://127.0.0.1:${address!.port}/api/v1/sessions/${session.sessionId}`, {
        method: 'DELETE',
        headers: {authorization: `Bearer ${token}`}
      })
  };
}

const dialogRequest = {
  type: 'extension_ui_request',
  requestId: 'dialog-1',
  kind: 'confirm',
  title: 'Confirm',
  message: 'Continue?'
};
const startWork = (publish: (event: AgentEvent) => void) => {
  publish({type: 'bash_execution_start', id: 'bash-1', command: 'sleep 30'});
  publish(dialogRequest);
};
const emptyQueue = {steering: [], followUp: []};
const since = expect.any(Number);
const active = {
  run: null,
  phase: {kind: 'idle', since},
  bash: [{id: 'bash-1', command: 'sleep 30', since}],
  dialogs: [{requestId: 'dialog-1', title: 'Confirm', since}],
  dialogRequests: [dialogRequest],
  queue: emptyQueue
};
const idle = {
  run: null,
  phase: {kind: 'idle', since},
  bash: [],
  dialogs: [],
  dialogRequests: [],
  queue: emptyQueue
};
/** `active` with concrete times, for schema checks. */
const activeValue = {
  ...active,
  phase: {kind: 'idle', since: 1},
  bash: [{id: 'bash-1', command: 'sleep 30', since: 1}],
  dialogs: [{requestId: 'dialog-1', title: 'Confirm', since: 1}]
};

describe('WebSocket schema', () => {
  it('requires core state fields and validates activity', () => {
    const state = {sessionId: 'session-a', cwd: '/workspace', status: 'idle'};
    const message = {type: 'session_state', sessionId: state.sessionId, state};
    expect(Check(schema, message)).toBe(true);
    expect(Check(schema, {...message, state: {...state, activity: activeValue}})).toBe(true);
    expect(
      Check(schema, {
        ...message,
        state: {...state, activity: {...activeValue, phase: {kind: 'nope', since: 1}}}
      })
    ).toBe(false);
    for (const key of ['sessionId', 'sessionId', 'cwd', 'status']) {
      const incomplete: Record<string, unknown> = {...state};
      delete incomplete[key];
      expect(Check(schema, {...message, state: incomplete})).toBe(false);
    }
  });

  it('accepts the detail messages', () => {
    const call = {id: 'e1.0', kind: 'tool_call', title: 'bash', toolCallId: 't', size: 2, body: '{}'};
    const page = {items: [call], total: 1, start: 0, hasMore: false};
    for (const message of [
      {type: 'focus', sessionId: 'a', limit: 50},
      {
        type: 'focus_state',
        sessionId: 'a',
        page,
        live: {text: 'hi', thinking: ''},
        dialogRequests: []
      },
      {type: 'focus_error', sessionId: 'a', error: {message: 'nope'}},
      {type: 'delta', sessionId: 'a', kind: 'text', delta: 'hi'},
      {type: 'items', sessionId: 'a', items: [call], clearLive: true},
      {type: 'timeline_reset', sessionId: 'a'},
      {type: 'tool_output', sessionId: 'a', toolCallId: 't', output: 'line'}
    ])
      expect(Check(schema, message)).toBe(true);
    expect(Check(schema, {type: 'items', sessionId: 'a', items: [{id: 'x'}]})).toBe(false);
  });
});

describe('authoritative activity state', () => {
  it('tracks parallel operations independently of LLM turns and clears them by ID', async () => {
    const {sessions, session, backend, publish} = await setup();
    startWork(publish);
    publish({type: 'bash_execution_start', id: 'bash-2'});
    publish({type: 'bash_execution_update', id: 'bash-1', delta: 'output'});
    publish({type: 'extension_ui_request', requestId: 'dialog-2'});
    publish({type: 'agent_start'});
    publish({type: 'agent_end'});
    publish({type: 'agent_settled'});
    expect((await backend.getState()).status).toBe('idle');
    // A pending dialog blocks the run, which is reported as waiting_for_user rather than idle.
    expect(sessions.snapshotState(session.sessionId)).toMatchObject({
      status: 'waiting_for_user',
      activity: {
        run: null,
        phase: {kind: 'idle'},
        bash: [{id: 'bash-1'}, {id: 'bash-2'}],
        dialogs: [{requestId: 'dialog-1'}, {requestId: 'dialog-2'}]
      }
    });
    expect(sessions.get(session.sessionId).record).not.toHaveProperty('activity');
    publish({type: 'bash_execution_end', id: 'bash-2'});
    publish({type: 'extension_ui_response', requestId: 'dialog-2'});
    publish({type: 'bash_execution_end', id: 'unknown'});
    expect(sessions.snapshotState(session.sessionId).activity).toEqual(active);
    publish({type: 'bash_execution_end', id: 'bash-1'});
    publish({type: 'extension_ui_response', requestId: 'dialog-1'});
    expect(sessions.snapshotState(session.sessionId).activity).toEqual(idle);
  });

  it('drops runtime activity on unload/restore and ignores late events from the old backend', async () => {
    const {sessions, session, publish, workspaces} = await setup();
    startWork(publish);
    const saved = {...sessions.get(session.sessionId).record};
    await sessions.dispose(session.sessionId);
    publish({type: 'bash_execution_update', id: 'bash-1', delta: 'late output'});
    expect(sessions.snapshotState(session.sessionId)).toMatchObject({status: 'unloaded', activity: idle});
    const restored = new Sessions(workspaces, () => {
      throw Error('must remain unloaded');
    });
    await restored.restore([saved]);
    expect(restored.snapshotState(session.sessionId)).toMatchObject({status: 'unloaded', activity: idle});
  });
});

describe('overview stream', () => {
  it('starts with the state of every Agent, including pending dialog payloads', async () => {
    const {session, publish, connect} = await setup();
    startWork(publish);
    const client = await connect();
    client.send({type: 'subscribe_all'});
    await client.wait(m => m.type === 'subscribed_all');
    expect(client.messages.map(m => m.type)).toEqual(['session_state', 'call_queue', 'subscribed_all']);
    const state = client.messages[0];
    expect(state).toMatchObject({
      sessionId: session.sessionId,
      state: {status: 'waiting_for_user', activity: active}
    });
    expect(Check(schema, state)).toBe(true);
  });

  it('sends the current status with every event, and nothing a viewer alone needs', async () => {
    const {sessions, session, publish, connect} = await setup();
    const client = await connect();
    client.send({type: 'subscribe_all'});
    await client.wait(m => m.type === 'subscribed_all');
    publish({type: 'agent_start'});
    expect(await client.wait(m => m.event?.type === 'agent_start')).toMatchObject({status: 'streaming'});
    publish(dialogRequest);
    expect(await client.wait(m => m.event?.type === 'extension_ui_request')).toMatchObject({
      status: 'waiting_for_user'
    });
    expect((await sessions.state(session.sessionId)).status).toBe('waiting_for_user');
    publish({type: 'extension_ui_response', requestId: 'dialog-1'});
    expect(await client.wait(m => m.event?.type === 'extension_ui_response')).toMatchObject({
      status: 'streaming'
    });
    publish({
      type: 'message_end',
      message: {role: 'assistant', content: [{type: 'text', text: 'x'.repeat(5000)}]}
    });
    publish({type: 'bash_execution_start', id: 'b', command: 'ls'});
    publish({type: 'tool_execution_start', toolCallId: 't', toolName: 'read', args: {path: 'a'}});
    await client.barrier();
    const types = client.messages.filter(m => m.type === 'session_event').map(m => m.event.type);
    for (const type of ['message_end', 'bash_execution_start', 'tool_execution_start'])
      expect(types).not.toContain(type);
    expect(client.messages.some(m => ['delta', 'items'].includes(m.type))).toBe(false);
  });

  it('reports an Agent loaded on demand, so its status leaves unloaded', async () => {
    const {sessions, session, connect} = await setup();
    await sessions.dispose(session.sessionId);
    const observer = await connect();
    observer.send({type: 'subscribe_all'});
    await observer.wait(m => m.type === 'subscribed_all');
    const before = sessions.get(session.sessionId).record.lastActiveAt;
    await new Promise(resolve => setTimeout(resolve, 5));
    await sessions.timeline(session.sessionId);
    expect(await observer.wait(m => m.event?.type === 'session_loaded')).toMatchObject({status: 'idle'});
    // Viewing is not activity: the list order must not change.
    expect(sessions.get(session.sessionId).record.lastActiveAt).toBe(before);
  });

  it('moves an Agent up the list only when a run starts', async () => {
    const {sessions, session, publish, connect} = await setup();
    const observer = await connect();
    observer.send({type: 'subscribe_all'});
    await observer.wait(m => m.type === 'subscribed_all');
    const order = () => sessions.get(session.sessionId).record.lastActiveAt,
      created = order();
    await new Promise(resolve => setTimeout(resolve, 5));
    // During and after a run, and answering a dialog in it, are not a new run.
    publish({type: 'turn_start'});
    publish({type: 'tool_execution_start', toolCallId: 't', toolName: 'read', args: {}});
    publish({type: 'extension_ui_request', requestId: 'q', kind: 'confirm', title: 'Go?'});
    publish({type: 'extension_ui_response', requestId: 'q'});
    publish({type: 'agent_end'});
    await observer.wait(m => m.event?.type === 'agent_end');
    expect(order()).toBe(created);
    publish({type: 'agent_start'});
    const started = await observer.wait(m => m.event?.type === 'agent_start');
    expect(order()).toBe(new Date(started.timestamp).toISOString());
    expect(order() > created).toBe(true);
  });

  it('broadcasts unloading so other clients can clear activity without reconnecting', async () => {
    const {sessions, session, publish, connect, unload, backends} = await setup();
    const observer = await connect();
    observer.send({type: 'subscribe_all'});
    await observer.wait(m => m.type === 'subscribed_all');
    startWork(publish);
    await observer.wait(m => m.event?.type === 'extension_ui_request');
    expect((await unload()).status).toBe(200);
    expect(await observer.wait(m => m.event?.type === 'session_unloaded')).toMatchObject({
      type: 'session_event',
      sessionId: session.sessionId,
      status: 'unloaded'
    });
    expect(sessions.snapshotState(session.sessionId)).toMatchObject({status: 'unloaded', activity: idle});
    expect(backends).toHaveLength(1); // Observing unload must not reload the backend.
  });
});

describe('detail stream of the focused Agent', () => {
  it('answers focus with a snapshot, then sends only newer messages, in order', async () => {
    const {session, backend, publish, connect} = await setup();
    backend.record({role: 'user', content: 'published'});
    publish({type: 'message_start', message: {role: 'assistant'}}); // Publishes what is recorded so far.
    publish({type: 'message_update', assistantMessageEvent: {type: 'thinking_delta', delta: 'hmm '}});
    publish({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Hel'}});
    // Recorded but not yet published when the client focuses: the snapshot has it, nothing repeats it.
    backend.record({role: 'user', content: 'unpublished'});
    const client = await connect();
    client.send({type: 'focus', sessionId: session.sessionId, limit: 10});
    const focus = await client.wait(m => m.type === 'focus_state');
    expect(focus).toMatchObject({
      sessionId: session.sessionId,
      page: {items: [{body: 'published'}, {body: 'unpublished'}], total: 2},
      live: {text: 'Hel', thinking: 'hmm '},
      dialogRequests: []
    });
    expect(Check(schema, focus)).toBe(true);
    publish({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'lo'}});
    const answer = {role: 'assistant', content: [{type: 'text', text: 'Hello'}]};
    publish({type: 'message_end', message: answer});
    const entryId = backend.record(answer);
    const items = await client.wait(m => m.type === 'items');
    expect(items).toEqual({
      type: 'items',
      sessionId: session.sessionId,
      clearLive: true,
      items: [expect.objectContaining({id: `${entryId}.0`, kind: 'assistant', body: 'Hello'})]
    });
    // Nothing older than the snapshot is sent after it.
    expect(client.messages.map(m => m.type)).toEqual(['focus_state', 'delta', 'items']);
  });

  it('streams a running tool output only to clients watching it, latest output per window', async () => {
    const {session, backend, publish, connect} = await setup();
    const watcher = await connect(),
      other = await connect();
    for (const client of [watcher, other]) {
      client.send({type: 'focus', sessionId: session.sessionId});
      await client.wait(m => m.type === 'focus_state');
    }
    backend.record({role: 'assistant', content: [{type: 'toolCall', id: 'c', name: 'bash', arguments: {}}]});
    publish({type: 'tool_execution_start', toolCallId: 'c', toolName: 'bash', args: {}});
    await watcher.wait(m => m.type === 'items');
    const update = (text: string) =>
      publish({
        type: 'tool_execution_update',
        toolCallId: 'c',
        partialResult: {content: [{type: 'text', text}]}
      });
    update('one');
    watcher.send({type: 'watch', toolCallId: 'c'});
    // Watching mid-run starts with the output so far.
    expect(await watcher.wait(m => m.type === 'tool_output')).toMatchObject({toolCallId: 'c', output: 'one'});
    for (let i = 0; i < 50; i++) update(`one\nline ${i}`);
    await watcher.wait(m => m.type === 'tool_output' && m.output.endsWith('line 49'));
    // Fifty updates within one window become one frame.
    expect(watcher.messages.filter(m => m.type === 'tool_output')).toHaveLength(2);
    backend.record({
      role: 'toolResult',
      toolCallId: 'c',
      toolName: 'bash',
      content: [{type: 'text', text: 'ok'}],
      isError: false
    });
    publish({type: 'tool_execution_end', toolCallId: 'c', toolName: 'bash', isError: false});
    expect(await watcher.wait(m => m.type === 'items' && m.items[0].kind === 'tool_result')).toMatchObject({
      items: [{kind: 'tool_result', toolCallId: 'c', status: 'ok'}]
    });
    await other.barrier();
    expect(other.messages.some(m => m.type === 'tool_output')).toBe(false);
  });

  it('stops details when the focus moves away and resets the timeline when the branch changes', async () => {
    const {sessions, session, backend, publish, connect} = await setup();
    const client = await connect();
    client.send({type: 'focus', sessionId: session.sessionId});
    const focus = await client.wait(m => m.type === 'focus_state');
    const first = backend.record({role: 'user', content: 'one'});
    backend.record({role: 'user', content: 'two'});
    publish({type: 'turn_end'});
    expect((await client.wait(m => m.type === 'items')).items.map((item: any) => item.body)).toEqual([
      'one',
      'two'
    ]);
    await sessions.navigate(session.sessionId, first);
    expect(await client.wait(m => m.type === 'timeline_reset')).toEqual({
      type: 'timeline_reset',
      sessionId: session.sessionId
    });
    client.send({type: 'focus', sessionId: null});
    await client.barrier();
    const count = client.messages.length;
    await sessions.command(session.sessionId, 'prompt', 'unseen');
    await client.barrier();
    expect(client.messages.slice(count).map(m => m.type)).toEqual(['subscribed_drafts']);
  });

  it('keeps sending appended items to a viewer across an unload and reload of the Agent', async () => {
    const {sessions, session, connect} = await setup();
    const client = await connect();
    client.send({type: 'focus', sessionId: session.sessionId});
    await client.wait(m => m.type === 'focus_state');
    await sessions.dispose(session.sessionId);
    await sessions.command(session.sessionId, 'prompt', 'after reload');
    const items = await client.wait(
      m => m.type === 'items' && m.items.some((i: any) => i.body === 'after reload')
    );
    expect(items.items[0]).toMatchObject({kind: 'user', body: 'after reload'});
  });

  it('leaves no listener behind when the socket closes while focus is loading the Agent', async () => {
    let release!: () => void;
    const {sessions, session, connect, connections} = await setup({
      reloadGate: new Promise<void>(resolve => (release = resolve))
    });
    await sessions.dispose(session.sessionId);
    const client = await connect();
    client.send({type: 'focus', sessionId: session.sessionId});
    await vi.waitFor(() => expect(sessions.get(session.sessionId).record.status).toBe('starting'));
    client.socket.close();
    // The server has handled the close before the Agent finishes loading.
    await vi.waitFor(async () => expect(await connections()).toBe(0));
    release();
    await vi.waitFor(() => expect(sessions.isLoaded(session.sessionId)).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((sessions as any).detailListeners.get(session.sessionId)?.size ?? 0).toBe(0);
  });

  it('reports a focus that cannot load', async () => {
    const {connect} = await setup();
    const client = await connect();
    client.send({type: 'focus', sessionId: 'session-missing'});
    expect(await client.wait(m => m.type === 'focus_error')).toMatchObject({
      sessionId: 'session-missing',
      error: {code: 'SESSION_NOT_FOUND'}
    });
  });
});
