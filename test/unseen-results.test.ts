import {afterEach, describe, expect, it} from 'vitest';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import {Sessions, MockBackend, type AgentEvent} from '../src/sessions.js';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {UnseenResults} from '../src/unseen-results.js';

const reply = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'message_end',
  message: {role: 'assistant', content: [{type: 'text', text}], ...extra}
});
const run = (
  results: UnseenResults,
  sessionId: string,
  text: string,
  settled: Record<string, unknown> = {}
) => {
  results.handleAgentEvent(sessionId, {type: 'agent_start'});
  results.handleAgentEvent(sessionId, reply(text));
  results.handleAgentEvent(sessionId, {type: 'agent_settled', ...settled});
};

describe('UnseenResults', () => {
  it('flags a finished run until it is seen, and a new run replaces it', () => {
    const results = new UnseenResults(),
      changes: Array<[string, unknown]> = [];
    results.subscribe((sessionId, result) => changes.push([sessionId, result]));
    run(results, 'a', '## 完成\n\n已修复 `foo` 并通过测试。');
    expect(results.get('a')).toMatchObject({outcome: 'completed', preview: '完成 已修复 foo 并通过测试。'});
    results.handleAgentEvent('a', {type: 'agent_start'});
    expect(results.get('a')).toBeUndefined();
    run(results, 'a', 'again');
    expect(results.markSeen('a')).toBe(true);
    expect(results.markSeen('a')).toBe(false);
    expect(changes.map(([, result]) => (result ? 'set' : 'clear'))).toEqual(['set', 'clear', 'set', 'clear']);
  });

  it('ignores runs the user cancelled or paused, and reports failures as errors', () => {
    const results = new UnseenResults();
    run(results, 'a', 'partial', {aborted: true});
    run(results, 'b', 'partial', {paused: true});
    expect(results.all()).toEqual([]);
    results.handleAgentEvent('c', {type: 'agent_start'});
    results.handleAgentEvent('c', {
      type: 'message_end',
      message: {role: 'assistant', content: [], stopReason: 'error', errorMessage: 'rate limited'}
    });
    results.handleAgentEvent('c', {type: 'agent_settled'});
    expect(results.get('c')).toMatchObject({outcome: 'error', preview: 'rate limited'});
  });

  it('keeps results across restarts and forgets Agents that are gone', () => {
    const db = new Database(':memory:'),
      first = new UnseenResults();
    first.init(db, ['a', 'b']);
    run(first, 'a', 'result a');
    run(first, 'b', 'result b');
    const second = new UnseenResults();
    second.init(db, ['a']);
    expect(second.all().map(([id, result]) => [id, result.preview])).toEqual([['a', 'result a']]);
    second.markSeen('a');
    const third = new UnseenResults();
    third.init(db, ['a', 'b']);
    expect(third.all()).toEqual([]);
    db.close();
  });
});

class ControlledBackend extends MockBackend {
  publish!: (event: AgentEvent) => void;
  override subscribe(listener: (event: AgentEvent) => void) {
    this.publish = listener;
    return super.subscribe(listener);
  }
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** A server with one Agent whose runs the test finishes, and clients subscribed to it. */
async function serverWithSession() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-unseen-'));
  const workspaceDir = path.join(dir, 'workspace');
  await mkdir(workspaceDir);
  const workspaces = new WorkspaceStore(),
    workspace = workspaces.add('test', workspaceDir);
  let backend!: ControlledBackend;
  const sessions = new Sessions(
    workspaces,
    (cwd, options) => (backend = new ControlledBackend(cwd, options))
  );
  const server = new RemotePiServer({port: 0, dataDir: path.join(dir, 'data'), workspaces, sessions});
  const {token} = await server.auth.init(),
    address = await server.start();
  const session = await sessions.create(workspace.id);
  const sockets: WebSocket[] = [];
  cleanup.push(async () => {
    for (const socket of sockets) socket.terminate();
    await server.stop();
    await rm(dir, {recursive: true, force: true});
  });
  const connect = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v1/ws`, [`access-token.${token}`]);
    sockets.push(socket);
    const frames: any[] = [];
    socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
    await new Promise(resolve => socket.once('open', resolve));
    socket.send(JSON.stringify({type: 'subscribe_all'}));
    await waitFor(() => frames.some(f => f.type === 'subscribed_all'));
    return {socket, frames};
  };
  const finishRun = (text: string) => {
    backend.publish({type: 'agent_start'});
    backend.publish(reply(text));
    backend.publish({type: 'agent_settled'});
  };
  return {server, session, connect, finishRun};
}

describe('unseen results over the WebSocket', () => {
  it('are sent to every client and cleared by mark_seen from any of them', async () => {
    const {server, session, connect, finishRun} = await serverWithSession();
    const phone = await connect();
    finishRun('Done: tests pass.');
    await waitFor(() => phone.frames.some(f => f.type === 'result_unseen' && f.result));
    // A client that connects later gets it with the Agent states.
    const computer = await connect();
    const replayed = computer.frames.find(f => f.type === 'result_unseen');
    expect(replayed).toMatchObject({sessionId: session.sessionId, result: {preview: 'Done: tests pass.'}});
    expect(computer.frames.indexOf(replayed)).toBeGreaterThan(
      computer.frames.findIndex(f => f.type === 'session_state')
    );
    computer.socket.send(
      JSON.stringify({type: 'mark_seen', sessionId: session.sessionId, settledAt: replayed.result.settledAt})
    );
    await waitFor(() => phone.frames.some(f => f.type === 'result_unseen' && f.result === null));
    expect(server.unseen.all()).toEqual([]);
  });

  it('a late mark_seen clears only the result it names, not one that finished meanwhile', async () => {
    const {server, session, connect, finishRun} = await serverWithSession();
    const phone = await connect();
    finishRun('first');
    await waitFor(() => !!server.unseen.get(session.sessionId));
    const shown = server.unseen.get(session.sessionId)!.settledAt;
    // The phone's mark_seen for the first result is held up (say, in a tunnel); meanwhile the Agent
    // runs again and finishes.
    await new Promise(resolve => setTimeout(resolve, 5));
    finishRun('second');
    await waitFor(() => server.unseen.get(session.sessionId)?.preview === 'second');
    phone.socket.send(JSON.stringify({type: 'mark_seen', sessionId: session.sessionId, settledAt: shown}));
    phone.socket.send(JSON.stringify({type: 'subscribe_all'})); // Processed after mark_seen.
    await waitFor(() => phone.frames.filter(f => f.type === 'subscribed_all').length === 2);
    expect(server.unseen.get(session.sessionId)?.preview).toBe('second');
  });
});

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
