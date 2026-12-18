import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {once} from 'node:events';
import {Check} from 'typebox/value';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Sessions, MockBackend} from '../src/sessions.js';
import {MailNotifier} from '../src/mail-notifier.js';
import {computeNextRun, parseCronExpression, parseIntervalMs} from '../src/schedules.js';
import schema from '../packages/protocol/websocket.schema.json' with {type: 'json'};

class TrackingBackend extends MockBackend {
  prompts: string[] = [];
  private gate?: {resolve: () => void};
  override async prompt(message: string, onAccepted?: () => void) {
    this.prompts.push(message);
    await super.prompt(message, onAccepted);
    (this as any).emit({type: 'agent_settled', aborted: false});
  }
  override async abort() {
    const wasStreaming = (await this.getState()).status === 'streaming';
    await super.abort();
    if (wasStreaming) (this as any).emit({type: 'agent_settled', aborted: true});
  }
  holdNextTurn() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
      resolve = r;
    });
    this.gate = {resolve};
    this.runTurn = () => promise;
    return () => {
      this.gate?.resolve();
      this.runTurn = () => new Promise<void>(r => setTimeout(r, 0));
    };
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe('schedule expression parser', () => {
  it('parses cron and interval expressions and computes the next local trigger', () => {
    const cron = parseCronExpression('30 9 * * 1-5');
    expect(cron.minutes.has(30)).toBe(true);
    expect(cron.hours.has(9)).toBe(true);
    expect(cron.weekdays.has(1)).toBe(true);
    expect(cron.weekdays.has(0)).toBe(false);

    // Sunday 2026-05-03 08:00 local -> next Mon 2026-05-04 09:30 local
    const base = new Date(2026, 4, 3, 8, 0, 0, 0).getTime();
    const next = computeNextRun('cron', '30 9 * * 1-5', base)!;
    const d = new Date(next);
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(4);
    expect(d.getDate()).toBe(4);
    expect(d.getHours()).toBe(9);
    expect(d.getMinutes()).toBe(30);

    expect(parseIntervalMs('15m')).toBe(15 * 60_000);
    expect(parseIntervalMs('2h')).toBe(2 * 3_600_000);
    expect(() => parseIntervalMs('5s')).toThrow();
    expect(() => parseCronExpression('bad')).toThrow();

    // Quartz-style numeric/step expands through the field's upper bound.
    const stepped = parseCronExpression('0/15 2/6 * * *');
    expect([...stepped.minutes]).toEqual([0, 15, 30, 45]);
    expect([...stepped.hours]).toEqual([2, 8, 14, 20]);

    // Wildcard-step day-of-month `*/1` still restricts weekdays with AND (`0 9 */1 * 1-5` skips Sunday).
    const weekdayOnly = computeNextRun('cron', '0 9 */1 * 1-5', base)!;
    expect(new Date(weekdayOnly).getDay()).toBe(1);

    // Wildcard-step `*/2` on day-of-month honors the parsed alternating days (May 3 -> May 5, not May 4).
    const everyTwoDays = computeNextRun('cron', '0 9 */2 * *', new Date(2026, 4, 3, 10, 0, 0, 0).getTime())!;
    expect(new Date(everyTwoDays).getDate()).toBe(5);
  });
});

describe('scheduled sessions', () => {
  it('runs a fresh-context session, archives outputs to runs/ and latest.md, notifies an session, and archives transient session', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'pi2web-sched-'));
    const dataDir = path.join(root, 'data');
    const wsDir = path.join(root, 'ws');
    await mkdir(wsDir, {recursive: true});
    const workspaces = new WorkspaceStore();
    const backends = new Map<string, TrackingBackend>();
    const sessions = new Sessions(workspaces, (cwd, opts) => {
      const backend = new TrackingBackend(cwd, opts);
      backends.set(backend.sessionId, backend);
      return backend;
    });

    const server = new RemotePiServer({
      port: 0,
      dataDir,
      workspaces,
      sessions,
      schedulerTickMs: 60_000
    });
    cleanups.push(async () => {
      await server.stop();
      await rm(root, {recursive: true, force: true});
    });

    const {token} = await server.auth.init();
    const address = await server.start();
    const base = `http://127.0.0.1:${address!.port}`;
    const headers = {authorization: `Bearer ${token}`, 'content-type': 'application/json'};
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, {
        method,
        headers,
        ...(body !== undefined ? {body: JSON.stringify(body)} : {})
      });
      return {status: res.status, ...(await res.json())};
    };

    const workspace = (await call('POST', '/api/v1/workspaces', {label: 'ws', rootPath: wsDir})).data;
    const plain = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    const orch = (
      await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true, sessionName: 'HQ'})
    ).data;
    const schedule = {
      name: 'Inbox Check',
      scheduleKind: 'interval',
      scheduleExpr: '30m',
      prompt: 'Check inbox for urgent items',
      notifyMode: 'session'
    };

    // Results go only to an session with cross-agent communication on.
    const refused = await call('POST', '/api/v1/schedules', {...schedule, notifySessionId: plain.sessionId});
    expect(refused.status).toBe(400);
    expect(refused.error.message).toMatch(/cross-agent communication/);

    // Create a standalone scheduled task notifying that session.
    const created = await call('POST', '/api/v1/schedules', {...schedule, notifySessionId: orch.sessionId});
    expect(created.status).toBe(201);
    const task = created.data;
    expect(task.historyDir).toContain(task.id);
    expect(existsSync(path.join(task.historyDir, 'runs'))).toBe(true);

    // Trigger manual run.
    const runRes = await call('POST', `/api/v1/schedules/${task.id}/run`);
    expect(runRes.status).toBe(200);
    const run = runRes.data;

    // Wait for completion, archive of output files, archive of transient session, and notification to the session.
    await vi.waitFor(async () => {
      const list = (await call('GET', `/api/v1/schedules/${task.id}/runs`)).data.runs;
      expect(list[0].status).toBe('completed');
    });

    const latestPath = path.join(task.historyDir, 'latest.md');
    expect(existsSync(latestPath)).toBe(true);
    const latestText = await readFile(latestPath, 'utf8');
    expect(latestText).toContain('Inbox Check');
    expect(latestText).toContain('Mock response:');
    expect(latestText).toContain('Check inbox for urgent items');

    // Transient session is archived out of the active sidebar list.
    await vi.waitFor(() => {
      expect(server.sessions.list().some(a => a.sessionId === run.sessionId)).toBe(false);
    });

    // The session received the scheduled task result.
    const orchBackend = backends.get(orch.sessionId)!;
    await vi.waitFor(() => expect(orchBackend.prompts).toHaveLength(1));
    expect(orchBackend.prompts[0]).toContain('[pi2web scheduled task result]');
    expect(orchBackend.prompts[0]).toContain('Inbox Check');

    // Update & delete task via REST.
    const updated = await call('PUT', `/api/v1/schedules/${task.id}`, {enabled: false});
    expect(updated.status).toBe(200);
    expect(updated.data.enabled).toBe(false);

    const deleted = await call('DELETE', `/api/v1/schedules/${task.id}`);
    expect(deleted.status).toBe(200);
    expect((await call('GET', '/api/v1/schedules')).data.tasks).toHaveLength(0);
    // Archived files on disk stay intact.
    expect(existsSync(latestPath)).toBe(true);
  });

  it('migrates legacy agents table with NOT NULL workspace_id so workspace-less sessions can be saved', async () => {
    const Database = (await import('better-sqlite3')).default;
    const {MetadataStore} = await import('../src/metadata-store.js');
    const dir = await mkdtemp(path.join(tmpdir(), 'pi2web-mig-'));
    cleanups.push(async () => rm(dir, {recursive: true, force: true}));

    // Create a legacy schema where agents.workspace_id is NOT NULL.
    const dbFile = path.join(dir, 'pi2web.db');
    const legacy = new Database(dbFile);
    legacy.exec(`
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, label TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, session_file TEXT,
        session_name TEXT, cwd TEXT NOT NULL, status TEXT NOT NULL, profile TEXT NOT NULL DEFAULT 'default',
        template TEXT, created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, archived_at INTEGER,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );
      INSERT INTO workspaces VALUES('w1', 'W1', '/tmp/w1', 1000);
      INSERT INTO agents VALUES('a1', 'w1', 's1', NULL, 'Old', '/tmp/w1', 'idle', 'default', NULL, 1000, 2000, NULL);
      INSERT INTO agents VALUES('o1', 'w1', 's2', NULL, 'Boss', '/tmp/w1', 'idle', 'orchestrator', NULL, 1000, 1500, NULL);
    `);
    legacy.close();

    const store = new MetadataStore(dir);
    store.init();
    try {
      store.saveSession({
        sessionId: 'sess-orch',
        sessionName: 'Global',
        cwd: dir,
        status: 'idle',
        crossAgent: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastActiveAt: '2026-01-02T00:00:00.000Z'
      });
      const all = store.listOpenSessions();
      expect(all.map(a => a.sessionId)).toEqual(['sess-orch', 's1', 's2']);
      expect(all.find(a => a.sessionId === 'sess-orch')).toMatchObject({crossAgent: true});
      expect(all.find(a => a.sessionId === 'sess-orch')?.workspaceId).toBeUndefined();
      expect(all.find(a => a.sessionId === 's1')).toMatchObject({workspaceId: 'w1', crossAgent: false});
    } finally {
      store.close();
    }
  });

  it('reads the scheduled tasks of an older database as they are', async () => {
    const Database = (await import('better-sqlite3')).default;
    const dataDir = await mkdtemp(path.join(tmpdir(), 'pi2web-sched-mig-'));
    cleanups.push(async () => rm(dataDir, {recursive: true, force: true}));
    const legacy = new Database(path.join(dataDir, 'pi2web.db'));
    legacy.exec(`
      CREATE TABLE scheduled_tasks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        schedule_kind TEXT NOT NULL, schedule_expr TEXT NOT NULL, prompt TEXT NOT NULL,
        workspace_id TEXT, relative_cwd TEXT, model_json TEXT, thinking_level TEXT, template_id TEXT,
        timeout_seconds INTEGER NOT NULL DEFAULT 1800,
        notify_mode TEXT NOT NULL DEFAULT 'none', notify_orchestrator_id TEXT,
        next_run_at INTEGER, last_run_at INTEGER, last_run_status TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO scheduled_tasks(id,name,enabled,schedule_kind,schedule_expr,prompt,notify_mode,notify_orchestrator_id,created_at,updated_at)
        VALUES('t1','Report',0,'interval','1h','hi','orchestrator','session-boss',1000,1000);
    `);
    legacy.close();
    const server = new RemotePiServer({
      port: 0,
      dataDir,
      workspaces: new WorkspaceStore(),
      sessions: new Sessions(new WorkspaceStore(), (cwd, options) => new MockBackend(cwd, options)),
      schedulerTickMs: 60_000
    });
    cleanups.push(async () => server.stop());
    await server.start();
    // Nothing is migrated: a task that notified an orchestrator notifies no one, and can still be
    // switched on or off without choosing a new recipient.
    expect(server.schedules.listTasks()).toMatchObject([{id: 't1', notifyMode: 'none'}]);
    expect(server.schedules.updateTask('t1', {enabled: true})).toMatchObject({
      enabled: true,
      notifyMode: 'none'
    });
  });

  it('aborts timed-out scheduled runs, records timed_out status, alerts WS/mail directly, and supports clearing workspace + stopping mid-run', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'pi2web-sched-edge-'));
    const dataDir = path.join(root, 'data');
    const wsDir = path.join(root, 'ws');
    await mkdir(wsDir, {recursive: true});

    const sentMails: any[] = [];
    const mailNotifier = new MailNotifier(
      {endpoint: 'http://mail.test/send', apiKey: 'k', recipient: 'me@test'},
      (async (_url, init) => {
        sentMails.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ok: true}), {status: 200});
      }) as typeof fetch
    );
    mailNotifier.updateSettings({enabled: true});

    const workspaces = new WorkspaceStore();
    const backends = new Map<string, TrackingBackend>();
    let holdNext = false;
    const sessions = new Sessions(workspaces, (cwd, opts) => {
      const backend = new TrackingBackend(cwd, opts);
      if (holdNext) {
        backend.holdNextTurn();
        holdNext = false;
      }
      backends.set(backend.sessionId, backend);
      return backend;
    });

    const server = new RemotePiServer({
      port: 0,
      dataDir,
      workspaces,
      sessions,
      mailNotifier,
      schedulerTickMs: 60_000
    });
    cleanups.push(async () => {
      await server.stop();
      await rm(root, {recursive: true, force: true});
    });

    const {token} = await server.auth.init();
    const address = await server.start();
    const base = `http://127.0.0.1:${address!.port}`;
    const headers = {authorization: `Bearer ${token}`, 'content-type': 'application/json'};
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, {
        method,
        headers,
        ...(body !== undefined ? {body: JSON.stringify(body)} : {})
      });
      return {status: res.status, ...(await res.json())};
    };

    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/v1/ws`, {
      headers: {authorization: `Bearer ${token}`}
    });
    cleanups.push(async () => ws.terminate());
    const wsMessages: any[] = [];
    ws.on('message', raw => wsMessages.push(JSON.parse(String(raw))));
    await once(ws, 'open');
    ws.send(JSON.stringify({type: 'subscribe_all'}));
    await vi.waitFor(() => expect(wsMessages.some(m => m.type === 'subscribed_all')).toBe(true));

    const workspace = (await call('POST', '/api/v1/workspaces', {label: 'ws', rootPath: wsDir})).data;
    const task = (
      await call('POST', '/api/v1/schedules', {
        name: 'Slow Job',
        scheduleKind: 'interval',
        scheduleExpr: '10m',
        workspaceId: workspace.id,
        relativeCwd: '.',
        timeoutSeconds: 1,
        prompt: 'Hang forever',
        notifyMode: 'none'
      })
    ).data;
    expect(task.workspaceId).toBe(workspace.id);

    // Clearing workspaceId via empty string detaches the task from the Workspace.
    const cleared = (await call('PUT', `/api/v1/schedules/${task.id}`, {workspaceId: '', relativeCwd: ''}))
      .data;
    expect(cleared.workspaceId).toBeUndefined();

    // 1. Trigger a run that stalls until the 1s timeout kills it.
    holdNext = true;
    const runRes = await call('POST', `/api/v1/schedules/${task.id}/run`);
    expect(runRes.status).toBe(200);

    // Concurrent manual run while active must be rejected.
    const dup = await call('POST', `/api/v1/schedules/${task.id}/run`);
    expect(dup.status).toBe(400);

    await vi.waitFor(
      async () => {
        const runs = (await call('GET', `/api/v1/schedules/${task.id}/runs`)).data.runs;
        expect(runs[0].status).toBe('timed_out');
      },
      {timeout: 3000}
    );

    // Timeout produces both a schema-valid WS schedule_event and a direct email.
    await vi.waitFor(() => expect(wsMessages.some(m => m.type === 'schedule_event')).toBe(true));
    const schedFrame = wsMessages.find(m => m.type === 'schedule_event');
    expect(Check(schema as any, schedFrame)).toBe(true);
    expect(schedFrame.event.run.status).toBe('timed_out');

    await vi.waitFor(() => expect(sentMails.length).toBeGreaterThanOrEqual(1));
    expect(sentMails[0].subject).toContain('超时已中止');

    // 2. Stopping (unloading) a running scheduled Agent finalizes the run as aborted instead of locking the task.
    await call('PUT', `/api/v1/schedules/${task.id}`, {timeoutSeconds: 0});
    holdNext = true;
    const run2 = (await call('POST', `/api/v1/schedules/${task.id}/run`)).data;

    // Deleting a task while it is running must be rejected.
    expect((await call('DELETE', `/api/v1/schedules/${task.id}`)).status).toBe(400);

    await call('DELETE', `/api/v1/sessions/${run2.sessionId}`);
    await vi.waitFor(async () => {
      const runs = (await call('GET', `/api/v1/schedules/${task.id}/runs`)).data.runs;
      expect(runs[0].id).toBe(run2.id);
      expect(runs[0].status).toBe('aborted');
    });

    // 3. Normal scheduled run with notifyMode='none' must NOT trigger generic completion mail.
    const mailCountBefore = sentMails.length;
    const normalRun = await call('POST', `/api/v1/schedules/${task.id}/run`);
    expect(normalRun.status).toBe(200);
    await vi.waitFor(async () => {
      const runs = (await call('GET', `/api/v1/schedules/${task.id}/runs`)).data.runs;
      expect(runs[0].id).toBe(normalRun.data.id);
      expect(runs[0].status).toBe('completed');
    });
    await new Promise(r => setTimeout(r, 80));
    expect(sentMails.length).toBe(mailCountBefore);

    // 4. Validation: reject past one-shot timestamp and an unknown recipient.
    const pastOnce = await call('POST', '/api/v1/schedules', {
      name: 'Past',
      scheduleKind: 'once',
      scheduleExpr: '2020-01-01T00:00:00Z',
      prompt: 'too late'
    });
    expect(pastOnce.status).toBe(400);

    const badRecipient = await call('POST', '/api/v1/schedules', {
      name: 'Bad Recipient',
      scheduleKind: 'interval',
      scheduleExpr: '10m',
      prompt: 'hi',
      notifyMode: 'session',
      notifySessionId: 'nonexistent-session'
    });
    expect(badRecipient.status).toBe(404);

    // 5. Built-in templates (like multi-agent-review) are accepted by schedule validation.
    const withBuiltIn = await call('POST', '/api/v1/schedules', {
      name: 'BuiltIn Template Task',
      scheduleKind: 'interval',
      scheduleExpr: '1h',
      prompt: 'review',
      templateId: 'multi-agent-review'
    });
    expect(withBuiltIn.status).toBe(201);
  });
});
