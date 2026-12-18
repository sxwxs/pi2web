import {describe, it, expect, afterEach, vi} from 'vitest';
import WebSocket from 'ws';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Sessions, MockBackend} from '../src/sessions.js';
let server: RemotePiServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});
describe('HTTP server', () => {
  it('protects API and supports login/health', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-'));
    server = new RemotePiServer({port: 0, dataDir: dir});
    const first = await server.auth.init();
    const address = await server.start();
    const base = `http://127.0.0.1:${address!.port}`;
    expect((await fetch(base + '/health')).status).toBe(200);
    const web = await fetch(base + '/'),
      html = await web.text();
    expect(web.status).toBe(200);
    expect(html).toContain('添加 Backend');
    expect(html).not.toContain('<script src="/vendor/xterm.js"></script>');
    expect(html).not.toContain('<script src="/vendor/addon-fit.js"></script>');
    expect(html).not.toContain('<link rel="stylesheet" href="/vendor/xterm.css">');
    expect((await fetch(base + '/app.js')).headers.get('content-type')).toContain('text/javascript');
    expect((await fetch(base + '/backend-state.js')).headers.get('content-type')).toContain(
      'text/javascript'
    );
    expect(web.headers.get('content-security-policy')).toBe(null);
    const keyboard = await fetch(base + '/hid-keyboard.js');
    expect(keyboard.status).toBe(200);
    expect(keyboard.headers.get('content-type')).toContain('text/javascript');
    expect(await keyboard.text()).toContain('window.SessionKeyboardController = SessionKeyboardController');
    const xterm = await fetch(base + '/vendor/xterm.js'),
      xtermEtag = xterm.headers.get('etag');
    expect(xterm.status).toBe(200);
    expect(xterm.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(xtermEtag).toBeTruthy();
    await xterm.arrayBuffer();
    const cachedXterm = await fetch(base + '/vendor/xterm.js', {headers: {'if-none-match': xtermEtag!}});
    expect(cachedXterm.status).toBe(304);
    expect(await cachedXterm.text()).toBe('');
    expect((await fetch(base + '/vendor/xterm.css')).headers.get('content-type')).toContain('text/css');
    expect((await fetch(base + '/vendor/marked.js')).status).toBe(200);
    expect((await fetch(base + '/vendor/dompurify.js')).status).toBe(200);
    expect((await fetch(base + '/api/v1/workspaces')).status).toBe(401);
    expect(
      (
        await fetch(base + '/api/v1/auth/login', {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({token: first.token})
        })
      ).status
    ).toBe(200);
    expect(
      (await fetch(base + '/api/v1/workspaces', {headers: {authorization: `Bearer ${first.token}`}})).status
    ).toBe(200);
  });
  it('ignores legacy Remote Pi metadata JSON files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-')),
      root = await mkdtemp(path.join(tmpdir(), 'remote-pi-ws-'));
    await import('node:fs/promises').then(fs =>
      Promise.all([
        fs.writeFile(
          path.join(dir, 'workspaces.json'),
          JSON.stringify([
            {id: 'legacy', label: 'legacy', rootPath: root, createdAt: new Date().toISOString()}
          ])
        ),
        fs.writeFile(path.join(dir, 'sessions.json'), '[]'),
        fs.writeFile(path.join(dir, 'sessions_archive.json'), '[]')
      ])
    );
    server = new RemotePiServer({port: 0, dataDir: dir});
    await server.auth.init();
    await server.start();
    expect(server.workspaces.list()).toEqual([]);
    expect(await import('node:fs/promises').then(fs => fs.stat(path.join(dir, 'pi2web.db')))).toBeTruthy();
  });
  it('restores workspace and agent metadata after restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-')),
      root = await mkdtemp(path.join(tmpdir(), 'remote-pi-ws-'));
    const makeServer = () => {
      const workspaces = new WorkspaceStore(),
        sessions = new Sessions(workspaces, (cwd, options) => new MockBackend(cwd, options));
      return new RemotePiServer({port: 0, dataDir: dir, workspaces, sessions});
    };
    server = makeServer();
    const first = await server.auth.init(),
      address = await server.start(),
      headers = {authorization: `Bearer ${first.token}`, 'content-type': 'application/json'};
    const workspace = (
      await (
        await fetch(`http://127.0.0.1:${address!.port}/api/v1/workspaces`, {
          method: 'POST',
          headers,
          body: JSON.stringify({label: 'persisted', rootPath: root})
        })
      ).json()
    ).data;
    const agent = (
      await (
        await fetch(`http://127.0.0.1:${address!.port}/api/v1/sessions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({workspaceId: workspace.id})
        })
      ).json()
    ).data;
    await server.stop();
    server = makeServer();
    await server.start();
    expect(server.workspaces.list()).toHaveLength(1);
    expect(server.sessions.list().map(x => x.sessionId)).toContain(agent.sessionId);
  });
  it('lists any absolute directory for the @ picker, outside every Workspace', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-')),
      outside = await mkdtemp(path.join(tmpdir(), 'remote-pi-outside-'));
    await mkdir(path.join(outside, 'zeta'));
    await writeFile(path.join(outside, 'alpha.txt'), 'x');
    server = new RemotePiServer({port: 0, dataDir: dir});
    const first = await server.auth.init(),
      address = await server.start(),
      base = `http://127.0.0.1:${address!.port}`,
      list = (value: string, token = first.token) =>
        fetch(`${base}/api/v1/directory?path=${encodeURIComponent(value)}`, {
          headers: {authorization: `Bearer ${token}`}
        });
    const listed = await list(outside + path.sep);
    expect(listed.status).toBe(200);
    expect((await listed.json()).data).toEqual({
      path: outside,
      entries: [
        {name: 'zeta', type: 'directory'},
        {name: 'alpha.txt', type: 'file'}
      ]
    });
    expect((await list(path.join(outside, 'missing'))).status).toBe(404);
    expect((await list(path.join(outside, 'alpha.txt'))).status).toBe(400);
    expect((await list('relative/dir')).status).toBe(400);
    expect((await list(outside, 'wrong-token')).status).toBe(401);
  });
  it('exposes protocol status, stat and agent controls', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-')),
      root = await mkdtemp(path.join(tmpdir(), 'remote-pi-ws-'));
    await import('node:fs/promises').then(fs => fs.writeFile(path.join(root, 'a.txt'), 'hello'));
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
    const modelPreview = (
      await (await fetch(base + `/api/v1/models?workspaceId=${workspace.id}&relativeCwd=.`, {headers})).json()
    ).data;
    expect(modelPreview).toMatchObject({model: null, models: []});
    const agent = (
      await (
        await post('/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'Auto-named Agent'})
      ).json()
    ).data;
    expect(agent.sessionName).toBe('Auto-named Agent');
    expect((await (await fetch(base + '/api/v1/system/status', {headers})).json()).data.protocolVersion).toBe(
      4
    );
    expect(
      (await (await fetch(base + `/api/v1/workspaces/${workspace.id}/stat?path=a.txt`, {headers})).json())
        .data.type
    ).toBe('file');
    expect(
      (await (await fetch(base + `/api/v1/sessions/${agent.sessionId}/capabilities`, {headers})).json()).data
        .thinkingLevel
    ).toBe('off');
    for (let i = 0; i < 30; i++) await sessions.command(agent.sessionId, 'prompt', `message-${i}`);
    const timeline = (
      await (await fetch(base + `/api/v1/sessions/${agent.sessionId}/timeline?limit=25`, {headers})).json()
    ).data;
    expect(timeline).toMatchObject({total: 60, start: 35, hasMore: true});
    expect(timeline.items).toHaveLength(25);
    const forkPoints = (
      await (await fetch(base + `/api/v1/sessions/${agent.sessionId}/fork-points`, {headers})).json()
    ).data;
    expect(forkPoints).toHaveLength(30);
    expect(forkPoints[0]).toEqual({
      entryId: expect.any(String),
      preview: 'message-29',
      timestamp: expect.any(Number)
    });
    expect(forkPoints.at(-1).preview).toBe('message-0');
    expect(
      (await (await fetch(base + `/api/v1/sessions/${agent.sessionId}/performance`, {headers})).json()).data
    ).toMatchObject({sessionId: expect.any(String), runs: [], legacyTools: []});
    const older = await fetch(
      base + `/api/v1/sessions/${agent.sessionId}/timeline?limit=25&before=${timeline.items[0].id}`,
      {headers}
    );
    expect((await older.json()).data).toMatchObject({start: 10});
    expect(
      (await fetch(base + `/api/v1/sessions/${agent.sessionId}/timeline?before=missing`, {headers})).status
    ).toBe(404);
    // A completed item's body never changes, so the browser may keep it for good.
    const last = timeline.items.at(-1);
    const detail = await fetch(base + `/api/v1/sessions/${agent.sessionId}/items/${last.id}`, {headers});
    expect(detail.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect((await detail.json()).data).toEqual({id: last.id, body: last.body});
    expect((await fetch(base + `/api/v1/sessions/${agent.sessionId}/items/missing`, {headers})).status).toBe(
      404
    );
    expect((await post(`/api/v1/sessions/${agent.sessionId}/compact`)).status).toBe(200);
    expect((await post(`/api/v1/sessions/${agent.sessionId}/thinking`, {level: 'off'})).status).toBe(200);
    expect((await post(`/api/v1/sessions/${agent.sessionId}/name`, {name: 'My Session'})).status).toBe(200);
    expect(
      (await post(`/api/v1/sessions/${agent.sessionId}/model`, {provider: 'mock', modelId: 'mock'})).status
    ).toBe(200);
    expect((await post(`/api/v1/sessions/${agent.sessionId}/navigate`, {entryId: 'entry'})).status).toBe(200);
    expect(
      (
        await post(`/api/v1/sessions/${agent.sessionId}/extension-response`, {
          requestId: 'request',
          value: true
        })
      ).status
    ).toBe(200);
    const session = (await (await fetch(base + `/api/v1/sessions/${agent.sessionId}/tree`, {headers})).json())
      .data;
    expect(session.sessionId).toBeTruthy();
    expect(session.contextUsage).toBeTruthy();
    const sessionSummary = (
      await (await fetch(base + `/api/v1/sessions/${agent.sessionId}/info`, {headers})).json()
    ).data;
    expect(sessionSummary.sessionId).toBe(session.sessionId);
    expect(sessionSummary.entries).toBeUndefined();
    expect(
      (await (await fetch(base + `/api/v1/workspaces/${workspace.id}/sessions?path=.`, {headers})).json())
        .data
    ).toEqual([]);
    expect(
      (await fetch(base + `/api/v1/sessions/${agent.sessionId}`, {method: 'DELETE', headers})).status
    ).toBe(200);
    expect((await (await fetch(base + '/api/v1/sessions', {headers})).json()).data).toMatchObject([
      {sessionId: agent.sessionId, status: 'unloaded'}
    ]);
    expect((await post(`/api/v1/sessions/${agent.sessionId}/archive`)).status).toBe(200);
    expect((await (await fetch(base + '/api/v1/sessions', {headers})).json()).data).toEqual([]);
    expect(await import('node:fs/promises').then(fs => fs.stat(path.join(dir, 'pi2web.db')))).toBeTruthy();
    await expect(
      import('node:fs/promises').then(fs => fs.access(path.join(dir, 'sessions_archive.json')))
    ).rejects.toThrow();
  });
  it('sends every agent state on subscribe_all and details only for the focused agent', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-')),
      root = await mkdtemp(path.join(tmpdir(), 'remote-pi-ws-')),
      workspaces = new WorkspaceStore(),
      workspace = workspaces.add('x', root),
      sessions = new Sessions(workspaces, (cwd, options) => new MockBackend(cwd, options));
    server = new RemotePiServer({port: 0, dataDir: dir, workspaces, sessions});
    const first = await server.auth.init(),
      address = await server.start(),
      agent = await sessions.create(workspace.id),
      other = await sessions.create(workspace.id);
    const ws = new WebSocket(`ws://127.0.0.1:${address!.port}/api/v1/ws`, {
      headers: {authorization: `Bearer ${first.token}`}
    });
    const messages: any[] = [];
    ws.on('message', raw => messages.push(JSON.parse(String(raw))));
    await new Promise(resolve => ws.on('open', resolve));
    const waitFor = (predicate: (m: any) => boolean) =>
      vi
        .waitFor(() => expect(messages.find(predicate)).toBeDefined(), {timeout: 3000})
        .then(() => messages.find(predicate));
    ws.send(JSON.stringify({type: 'subscribe_all'}));
    const subscribed = await waitFor(m => m.type === 'subscribed_all');
    expect(subscribed).toMatchObject({protocolVersion: 4, serverTime: expect.any(Number)});
    expect(
      messages
        .filter(m => m.type === 'session_state')
        .map(m => m.sessionId)
        .sort()
    ).toEqual([agent.sessionId, other.sessionId].sort());
    ws.send(JSON.stringify({type: 'focus', sessionId: agent.sessionId}));
    expect(await waitFor(m => m.type === 'focus_state')).toMatchObject({
      sessionId: agent.sessionId,
      live: null
    });
    await sessions.command(agent.sessionId, 'prompt', 'hello');
    await sessions.command(other.sessionId, 'prompt', 'elsewhere');
    await waitFor(m => m.type === 'items' && m.clearLive);
    await waitFor(
      m => m.type === 'session_event' && m.sessionId === other.sessionId && m.event.type === 'agent_end'
    );
    // Overview events carry no transcript; details arrive only for the focused agent.
    expect(messages.filter(m => m.type === 'session_event').map(m => m.event.type)).not.toContain(
      'message_end'
    );
    const details = messages.filter(m => ['delta', 'items'].includes(m.type));
    expect(details.every(m => m.sessionId === agent.sessionId)).toBe(true);
    expect(details.find(m => m.type === 'delta')).toEqual({
      type: 'delta',
      sessionId: agent.sessionId,
      kind: 'text',
      delta: 'Mock response: hello'
    });
    ws.close();
  });
});
describe('no-auth mode', () => {
  it('serves the API and websocket without a pairing code', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-noauth-'));
    server = new RemotePiServer({port: 0, dataDir: dir, noAuth: true});
    const address = await server.start(),
      base = `http://127.0.0.1:${address!.port}`;
    expect((await (await fetch(base + '/health')).json()).data.authRequired).toBe(false);
    const status = await fetch(base + '/api/v1/system/status');
    expect(status.status).toBe(200);
    expect((await status.json()).data.authRequired).toBe(false);
    expect((await fetch(base + '/api/v1/workspaces')).status).toBe(200);
    expect((await fetch(base + '/')).headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
    expect((await fetch(base + '/app.js')).headers.get('content-security-policy')).toBe(null);
    for (const protocols of [undefined, ['access-token.']])
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${address!.port}/api/v1/ws`, protocols);
        ws.on('open', () => {
          ws.close();
          resolve();
        });
        ws.on('error', reject);
      });
    expect(
      (
        await fetch(base + '/api/v1/auth/login', {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({token: 'whatever'})
        })
      ).status
    ).toBe(401);
  });
  it('serves only loopback callers and never answers a foreign origin', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-noauth-'));
    server = new RemotePiServer({port: 0, dataDir: dir, noAuth: true});
    const address = await server.start(),
      base = `http://127.0.0.1:${address!.port}`;
    const same = await fetch(base + '/api/v1/workspaces', {
      headers: {origin: `http://localhost:${address!.port}`}
    });
    expect(same.status).toBe(200);
    expect(same.headers.get('access-control-allow-origin')).toBe(`http://localhost:${address!.port}`);
    const foreign = await fetch(base + '/api/v1/workspaces', {headers: {origin: 'https://evil.example'}});
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('access-control-allow-origin')).toBe(null);
    const {request} = await import('node:http');
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: address!.port,
          path: '/api/v1/workspaces',
          headers: {host: 'attacker.example'}
        },
        response => {
          response.resume();
          resolve(response.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(rebound).toBe(403);
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${address!.port}/api/v1/ws`, {
          origin: 'https://evil.example'
        });
        ws.on('open', () => {
          ws.close();
          resolve(null);
        });
        ws.on('error', reject);
      })
    ).rejects.toThrow('403');
  });
  it.each(['0.0.0.0', '::', '192.168.1.10'])('refuses to listen on %s without the override', async host => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-noauth-'));
    server = new RemotePiServer({host, port: 0, dataDir: dir, noAuth: true});
    await expect(server.start()).rejects.toMatchObject({
      code: 'INVALID_BIND_ADDRESS',
      message: expect.stringContaining('loopback')
    });
  });
  it('requires noAuth when enabling the insecure override', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-noauth-'));
    server = new RemotePiServer({host: '0.0.0.0', port: 0, dataDir: dir, allowInsecureNoAuth: true});
    await expect(server.start()).rejects.toMatchObject({code: 'INVALID_OPTIONS'});
  });
  it('allows remote HTTP and websocket requests only with the explicit insecure override', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-noauth-'));
    server = new RemotePiServer({
      host: '0.0.0.0',
      port: 0,
      dataDir: dir,
      noAuth: true,
      allowInsecureNoAuth: true
    });
    const address = await server.start();
    expect(server.server.address()).toMatchObject({address: '0.0.0.0'});
    const {request} = await import('node:http');
    const remoteRequest = (pathname: string, method = 'GET', origin?: string) =>
      new Promise<{
        status: number | undefined;
        headers: import('node:http').IncomingHttpHeaders;
        body: string;
      }>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: address!.port,
            path: pathname,
            method,
            headers: {host: `remote.example:${address!.port}`, ...(origin ? {origin} : {})}
          },
          response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
              body += chunk;
            });
            response.on('end', () => resolve({status: response.statusCode, headers: response.headers, body}));
            response.on('error', reject);
          }
        );
        req.on('error', reject);
        req.end();
      });
    for (const origin of [undefined, `http://remote.example:${address!.port}`, 'https://ui.example']) {
      for (const pathname of ['/', '/health', '/api/v1/system/status', '/api/v1/workspaces']) {
        const response = await remoteRequest(pathname, 'GET', origin);
        expect(response.status).toBe(200);
        expect(response.headers['access-control-allow-origin']).toBe(origin);
        if (pathname === '/health' || pathname === '/api/v1/system/status')
          expect(JSON.parse(response.body).data.authRequired).toBe(false);
      }
      const preflight = await remoteRequest('/api/v1/workspaces', 'OPTIONS', origin);
      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(origin);
      for (const pathname of ['/api/v1/ws', '/api/v1/terminals/missing/ws'])
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${address!.port}${pathname}`, {
            headers: {host: `remote.example:${address!.port}`},
            origin
          });
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', reject);
        });
    }
    await expect(
      import('node:fs/promises').then(fs => fs.access(path.join(dir, 'auth.json')))
    ).rejects.toThrow();
  });
});
