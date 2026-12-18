import {describe, it, expect, afterEach} from 'vitest';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Sessions, MockBackend, type AgentEvent} from '../src/sessions.js';
let server: RemotePiServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});
describe('slash commands and session bash', () => {
  it('lists commands and runs bash inside the session', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-')),
      root = await mkdtemp(path.join(tmpdir(), 'remote-pi-ws-'));
    const workspaces = new WorkspaceStore(),
      sessions = new Sessions(workspaces, (cwd, options) => new MockBackend(cwd, options));
    server = new RemotePiServer({port: 0, dataDir: dir, workspaces, sessions});
    const first = await server.auth.init(),
      address = await server.start(),
      base = `http://127.0.0.1:${address!.port}`,
      headers = {authorization: `Bearer ${first.token}`, 'content-type': 'application/json'};
    const post = (url: string, body = {}) =>
      fetch(base + url, {method: 'POST', headers, body: JSON.stringify(body)});
    const workspace = (await (await post('/api/v1/workspaces', {label: 'x', rootPath: root})).json()).data;
    const session = (await (await post('/api/v1/sessions', {workspaceId: workspace.id})).json()).data;
    const commands = (
      await (await fetch(base + `/api/v1/sessions/${session.sessionId}/commands`, {headers})).json()
    ).data;
    expect(commands).toEqual([{name: 'mock', description: 'Mock prompt template', source: 'prompt'}]);
    const events: AgentEvent[] = [];
    sessions.subscribeAll(
      (sessionId, published) => sessionId === session.sessionId && events.push(published.event)
    );
    const result = (
      await (await post(`/api/v1/sessions/${session.sessionId}/bash`, {command: 'echo hi'})).json()
    ).data;
    expect(result).toMatchObject({output: 'Mock bash: echo hi', exitCode: 0, cancelled: false});
    expect(events.map(event => event.type)).toEqual([
      'bash_execution_start',
      'activity_changed',
      'bash_execution_update',
      'bash_execution_end',
      'activity_changed'
    ]);
    expect((events[1] as any).activity.bash).toEqual([
      {id: result.id, command: 'echo hi', since: expect.any(Number)}
    ]);
    expect((events[4] as any).activity.bash).toEqual([]);
    expect(events[0]).toMatchObject({id: result.id, command: 'echo hi'});
    expect(events.some(event => event.type === 'bash_execution_update' && event.id === result.id)).toBe(true);
    expect(events.some(event => event.type === 'bash_execution_end' && event.id === result.id)).toBe(true);
    // Both ! and !! are recorded; !! only excludes the message from model context.
    const recorded = async () =>
      (
        await (await fetch(base + `/api/v1/sessions/${session.sessionId}/tree`, {headers})).json()
      ).data.entries.map((entry: any) => entry.message);
    let messages = await recorded();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'bashExecution',
      command: 'echo hi',
      output: 'Mock bash: echo hi',
      excludeFromContext: false
    });
    const timeline = (
      await (await fetch(base + `/api/v1/sessions/${session.sessionId}/timeline`, {headers})).json()
    ).data;
    expect(timeline.items).toEqual([
      expect.objectContaining({kind: 'bash', title: 'echo hi', status: 'ok', body: 'Mock bash: echo hi'})
    ]);
    await post(`/api/v1/sessions/${session.sessionId}/bash`, {
      command: 'echo hidden',
      excludeFromContext: true
    });
    messages = await recorded();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: 'bashExecution',
      command: 'echo hidden',
      excludeFromContext: true
    });
    expect((await post(`/api/v1/sessions/${session.sessionId}/bash`, {command: '   '})).status).toBe(400);
    expect(
      (await post(`/api/v1/sessions/${session.sessionId}/bash`, {command: {unexpected: true} as any})).status
    ).toBe(400);
    expect(
      (await post(`/api/v1/sessions/${session.sessionId}/bash`, {command: 'x'.repeat(8001)})).status
    ).toBe(400);
    expect((await post(`/api/v1/sessions/${session.sessionId}/bash-abort`)).status).toBe(200);
  });
});
