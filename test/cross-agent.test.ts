import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {once} from 'node:events';
import {Check} from 'typebox/value';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Sessions, MockBackend, type AgentEvent} from '../src/sessions.js';
import type {BackendOptions} from '../src/sdk-backend.js';
import {
  CROSS_AGENT_GUIDELINES,
  CROSS_AGENT_TOOL_NAMES,
  createCrossAgentExtension
} from '../src/cross-agent/pi-extension.js';
import schema from '../packages/protocol/websocket.schema.json' with {type: 'json'};

class ScriptedBackend extends MockBackend {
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
  emitCustom(event: AgentEvent) {
    (this as any).emit(event);
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupServer() {
  const root = await mkdtemp(path.join(tmpdir(), 'pi2web-cross-agent-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'repo');
  const subDir = path.join(wsDir, 'packages', 'api');
  await mkdir(subDir, {recursive: true});
  await writeFile(path.join(subDir, 'index.ts'), 'export const ok = true;\n');

  const workspaces = new WorkspaceStore();
  const backends = new Map<string, {backend: ScriptedBackend; options?: BackendOptions}>();
  const sessions = new Sessions(workspaces, (cwd, options) => {
    const backend = new ScriptedBackend(cwd, options);
    backends.set(backend.sessionId, {backend, options});
    return backend;
  });

  const server = new RemotePiServer({
    port: 0,
    dataDir,
    workspaces,
    sessions,
    watchDebounceMs: 30,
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

  const wsRes = await call('POST', '/api/v1/workspaces', {label: 'repo', rootPath: wsDir});
  expect(wsRes.status).toBe(201);

  return {root, dataDir, wsDir, subDir, workspace: wsRes.data, server, backends, base, token, call};
}

describe('cross-agent communication', () => {
  it('turns on at creation or at any time, also during a run, and persists across restarts', async () => {
    const {dataDir, workspace, server, backends, base, token, call} = await setupServer();
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/v1/ws`, {
      headers: {authorization: `Bearer ${token}`}
    });
    cleanups.push(async () => ws.terminate());
    const frames: any[] = [];
    ws.on('message', raw => frames.push(JSON.parse(String(raw))));
    await once(ws, 'open');
    ws.send(JSON.stringify({type: 'subscribe_all'}));
    await vi.waitFor(() => expect(frames.some(m => m.type === 'subscribed_all')).toBe(true));

    const lead = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    expect(lead.crossAgent).toBe(true);
    expect(backends.get(lead.sessionId)!.options?.crossAgent).toBe(true);
    const plain = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    expect(plain.crossAgent).toBe(false);
    expect(backends.get(plain.sessionId)!.backend.crossAgent).toBe(false);
    expect(
      (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: 'yes'})).status
    ).toBe(400);

    // During a run: the running session gets the tools, and every client hears of it.
    const backend = backends.get(plain.sessionId)!.backend;
    const release = backend.holdNextTurn();
    const run = server.sessions.command(plain.sessionId, 'prompt', 'long task');
    await vi.waitFor(() => expect(server.sessions.get(plain.sessionId).record.status).toBe('streaming'));
    const turnedOn = await call('POST', `/api/v1/sessions/${plain.sessionId}/cross-agent`, {enabled: true});
    expect(turnedOn).toMatchObject({status: 200, data: {crossAgent: true}});
    expect(backend.crossAgent).toBe(true);
    expect(server.sessions.get(plain.sessionId).record.status).toBe('streaming');
    await vi.waitFor(() =>
      expect(
        frames.find(m => m.type === 'session_event' && m.event.type === 'cross_agent_changed')
      ).toMatchObject({sessionId: plain.sessionId, status: 'streaming', event: {enabled: true}})
    );
    expect(
      Check(
        schema as any,
        frames.find(m => m.type === 'session_event' && m.event.type === 'cross_agent_changed')
      )
    ).toBe(true);
    release();
    await run;
    expect(
      (await call('GET', '/api/v1/sessions')).data.find((a: any) => a.sessionId === plain.sessionId)
    ).toMatchObject({crossAgent: true});
    expect((await call('POST', `/api/v1/sessions/${plain.sessionId}/cross-agent`, {})).status).toBe(400);

    // Unloaded: only the record changes, and the next load starts with it.
    await call('DELETE', `/api/v1/sessions/${lead.sessionId}`);
    expect(
      (await call('POST', `/api/v1/sessions/${lead.sessionId}/cross-agent`, {enabled: false})).data.crossAgent
    ).toBe(false);

    // The prompt preview shows a template together with the tools.
    const preview = await call(
      'GET',
      `/api/v1/system-prompt/preview?workspaceId=${workspace.id}&templateId=multi-agent-review&crossAgent=true`
    );
    expect(preview.data.systemPrompt).toContain('多模型并行代码评审');
    expect(preview.data.systemPrompt).toContain('Mock cross-agent tools');
    const templates = await call('GET', '/api/v1/agent-templates?includeBuiltIn=true');
    expect(templates.data.builtIn.map((t: any) => t.id)).toContain('multi-agent-review');

    await server.stop();
    const workspaces2 = new WorkspaceStore();
    const loaded: BackendOptions[] = [];
    const sessions2 = new Sessions(workspaces2, (cwd, opts) => {
      loaded.push(opts ?? {});
      return new ScriptedBackend(cwd, opts);
    });
    const server2 = new RemotePiServer({port: 0, dataDir, workspaces: workspaces2, sessions: sessions2});
    cleanups.push(async () => server2.stop());
    await server2.start();
    expect(server2.sessions.get(plain.sessionId).record.crossAgent).toBe(true);
    expect(server2.sessions.get(lead.sessionId).record.crossAgent).toBe(false);
    await server2.sessions.state(plain.sessionId);
    expect(loaded.at(-1)).toMatchObject({crossAgent: true});
  });

  it('registers inactive tools whose guidelines come with them, and refuses calls while switched off', async () => {
    const {workspace, server, call} = await setupServer();
    const lead = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const tools: Record<string, any> = {};
    const events: string[] = [];
    let enabled = false;
    createCrossAgentExtension(
      lead.sessionId,
      server.crossAgentToolBridge(),
      () => enabled
    )({
      on: (name: string) => events.push(name),
      registerTool: (tool: any) => (tools[tool.name] = tool)
    } as any);
    expect(new Set(Object.keys(tools))).toEqual(CROSS_AGENT_TOOL_NAMES);
    expect(Object.values(tools).every(tool => tool.defaultActive === false)).toBe(true);
    // No system prompt rewrite: the guidance is part of the tools.
    expect(events).toEqual([]);
    expect(tools.pi2web_list_sessions.promptGuidelines).toBe(CROSS_AGENT_GUIDELINES);
    await expect(tools.pi2web_list_workspaces.execute('call-1', {})).rejects.toThrow(/turned off/);
    enabled = true;
    const result = await tools.pi2web_list_workspaces.execute('call-2', {});
    expect(JSON.parse(result.content[0].text).workspaces[0].id).toBe(workspace.id);
  });

  it('keeps sessions with cross-agent communication from messaging, controlling or watching each other', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const lead = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const peer = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const service = server.crossAgentService;
    await expect(
      service.sendMessage(lead.sessionId, {sessionId: peer.sessionId, message: 'hi'})
    ).rejects.toThrow(/cross-agent communication on/);
    await expect(
      service.controlSession(lead.sessionId, {sessionId: peer.sessionId, action: 'abort'})
    ).rejects.toThrow(/cross-agent communication on/);
    const release = backends.get(peer.sessionId)!.backend.holdNextTurn();
    const run = server.sessions.command(peer.sessionId, 'prompt', 'busy');
    await vi.waitFor(() => expect(server.sessions.get(peer.sessionId).record.status).toBe('streaming'));
    expect(() => service.watchSessions(lead.sessionId, {action: 'watch', sessionId: peer.sessionId})).toThrow(
      /cross-agent communication on/
    );
    release();
    await run;
    // Without it, a session cannot watch at all.
    const plain = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    expect(() => server.watchHub.watch(plain.sessionId, peer.sessionId)).toThrow(
      /cross-agent communication on/
    );
    // Sessions it creates have it off, and it can find which sessions have it on.
    const worker = await service.createSession(lead.sessionId, {workspaceId: workspace.id});
    expect(worker.session.crossAgent).toBe(false);
    expect(
      (await service.listSessions(lead.sessionId, {crossAgent: true})).sessions.map(
        session => session.sessionId
      )
    ).toEqual([peer.sessionId]);
    // Without a workspace, models are listed for the caller's own directory.
    await expect(service.listModels(lead.sessionId)).resolves.toMatchObject({models: []});
  });
});

describe('cross-agent tools', () => {
  it('exposes pi2web_* tools via inline extension and supports list, search, read, create, send, and control', async () => {
    const {subDir, workspace, server, backends, call} = await setupServer();
    const orch = (
      await call('POST', '/api/v1/sessions', {
        workspaceId: workspace.id,
        crossAgent: true,
        sessionName: 'Boss'
      })
    ).data;

    const registeredTools: Record<string, any> = {};
    createCrossAgentExtension(
      orch.sessionId,
      server.crossAgentToolBridge()
    )({
      on: () => {},
      registerTool: (tool: any) => {
        registeredTools[tool.name] = tool;
      }
    } as any);

    expect(Object.keys(registeredTools)).toEqual(
      expect.arrayContaining([
        'pi2web_list_workspaces',
        'pi2web_list_models',
        'pi2web_list_sessions',
        'pi2web_read_session',
        'pi2web_create_session',
        'pi2web_send_message',
        'pi2web_watch_sessions',
        'pi2web_control_session',
        'pi2web_list_schedules',
        'pi2web_create_schedule'
      ])
    );

    const runTool = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await registeredTools[name].execute('call-1', args);
      return JSON.parse(result.content[0].text);
    };

    const wsList = await runTool('pi2web_list_workspaces');
    expect(wsList.workspaces).toHaveLength(1);
    expect(wsList.workspaces[0].id).toBe(workspace.id);

    // Create a code session by absolute cwd (auto-matches workspace) and launch initialPrompt.
    const created = await runTool('pi2web_create_session', {
      cwd: subDir,
      sessionName: 'API Worker',
      initialPrompt: 'Inspect index.ts'
    });
    expect(created.session.workspaceId).toBe(workspace.id);
    expect(created.session.crossAgent).toBe(false);
    expect(created.session.sessionName).toBe('API Worker');

    await vi.waitFor(() => {
      expect(backends.get(created.session.sessionId)?.backend.prompts).toContain('Inspect index.ts');
    });

    // Wait for worker turn to finish, then read & search its session.
    await vi.waitFor(() => {
      expect(server.sessions.get(created.session.sessionId).record.status).toBe('idle');
    });

    const list = await runTool('pi2web_list_sessions');
    expect(list.sessions.map((a: any) => a.sessionId)).toEqual([created.session.sessionId]);

    const searched = await runTool('pi2web_list_sessions', {query: 'API Worker'});
    expect(searched.sessions).toHaveLength(1);
    expect(searched.sessions[0].sessionId).toBe(created.session.sessionId);

    const read = await runTool('pi2web_read_session', {sessionId: created.session.sessionId, limit: 10});
    expect(
      read.items.some((item: any) => item.kind === 'user' && item.text.includes('Inspect index.ts'))
    ).toBe(true);
    expect(
      read.items.some(
        (item: any) => item.kind === 'assistant' && item.text.includes('Mock response: Inspect index.ts')
      )
    ).toBe(true);

    // Prevent self-messaging.
    await expect(
      runTool('pi2web_send_message', {sessionId: orch.sessionId, message: 'loop'})
    ).rejects.toThrow(/cannot send messages to itself/i);

    // Control: rename & archive.
    await runTool('pi2web_control_session', {
      sessionId: created.session.sessionId,
      action: 'rename',
      sessionName: 'API Worker Renamed'
    });
    expect(server.sessions.get(created.session.sessionId).record.sessionName).toBe('API Worker Renamed');

    await runTool('pi2web_control_session', {sessionId: created.session.sessionId, action: 'archive'});
    expect(server.sessions.list().some(a => a.sessionId === created.session.sessionId)).toBe(false);
  });

  it('pushes reverse completion notifications (single & notifyGroup barrier) and streams watch state over WS', async () => {
    const {workspace, server, backends, base, token, call} = await setupServer();
    const orch = (
      await call('POST', '/api/v1/sessions', {
        workspaceId: workspace.id,
        crossAgent: true,
        sessionName: 'Lead'
      })
    ).data;
    const orchBackend = backends.get(orch.sessionId)!.backend;

    // Subscribe over WebSocket to validate session_watches matches the published schema.
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/v1/ws`, {
      headers: {authorization: `Bearer ${token}`}
    });
    cleanups.push(async () => ws.terminate());
    const wsMessages: any[] = [];
    ws.on('message', raw => wsMessages.push(JSON.parse(String(raw))));
    await once(ws, 'open');
    ws.send(JSON.stringify({type: 'subscribe_all'}));
    await vi.waitFor(() => expect(wsMessages.some(m => m.type === 'subscribed_all')).toBe(true));
    expect(
      Check(
        schema as any,
        wsMessages.find(m => m.type === 'subscribed_all')
      )
    ).toBe(true);

    // Create two workers in the same notifyGroup, holding their turns so we can verify barrier behavior.
    const w1 = (
      await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'Reviewer 1'})
    ).data;
    const w2 = (
      await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'Reviewer 2'})
    ).data;
    const release1 = backends.get(w1.sessionId)!.backend.holdNextTurn();
    const release2 = backends.get(w2.sessionId)!.backend.holdNextTurn();

    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: w1.sessionId,
      message: 'Review PR part 1',
      notifyOnComplete: true,
      notifyGroup: 'review-r1',
      notifyLabel: 'model-A'
    });
    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: w2.sessionId,
      message: 'Review PR part 2',
      notifyOnComplete: true,
      notifyGroup: 'review-r1',
      notifyLabel: 'model-B'
    });

    await vi.waitFor(() =>
      expect(
        wsMessages.some(
          m => m.type === 'session_watches' && m.sessionId === orch.sessionId && m.watches.length === 2
        )
      ).toBe(true)
    );
    const watchFrame = wsMessages.find(
      m => m.type === 'session_watches' && m.sessionId === orch.sessionId && m.watches.length === 2
    );
    expect(Check(schema as any, watchFrame)).toBe(true);

    // Finishing only worker 1 must NOT wake the watching session yet (group barrier).
    release1();
    await new Promise(r => setTimeout(r, 120));
    expect(orchBackend.prompts).toHaveLength(0);

    // Finishing worker 2 wakes the watching session ONCE with both results.
    release2();
    await vi.waitFor(() => expect(orchBackend.prompts).toHaveLength(1));
    expect(orchBackend.prompts[0]).toContain('[pi2web completion notification]');
    expect(orchBackend.prompts[0]).toContain('Reviewer 1');
    expect(orchBackend.prompts[0]).toContain('Reviewer 2');
    expect(orchBackend.prompts[0]).toContain('Mock response: Review PR part 1');
    expect(orchBackend.prompts[0]).toContain('Mock response: Review PR part 2');
    expect(server.watchHub.listFor(orch.sessionId)).toEqual([]);
  });

  it('clears watches via REST API and when cross-agent communication is turned off', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const orch = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const worker = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    const release = backends.get(worker.sessionId)!.backend.holdNextTurn();

    const sent = await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: worker.sessionId,
      message: 'Work',
      notifyOnComplete: true
    });
    expect(server.watchHub.listFor(orch.sessionId)).toHaveLength(1);

    const del = await call('DELETE', `/api/v1/sessions/${orch.sessionId}/watches/${sent.watch!.id}`);
    expect(del.status).toBe(200);
    expect(del.data.removed).toBe(1);
    expect(server.watchHub.listFor(orch.sessionId)).toEqual([]);

    await server.crossAgentService.watchSessions(orch.sessionId, {
      action: 'watch',
      sessionId: worker.sessionId
    });
    expect(server.watchHub.listFor(orch.sessionId)).toHaveLength(1);
    await call('POST', `/api/v1/sessions/${orch.sessionId}/cross-agent`, {enabled: false});
    expect(server.watchHub.listFor(orch.sessionId)).toEqual([]);

    release();
  });

  it('reuses the cross-agent tools for scheduled task CRUD and handles dialog waiting_for_user alerts', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const orch = (
      await call('POST', '/api/v1/sessions', {
        workspaceId: workspace.id,
        crossAgent: true,
        sessionName: 'Mgr'
      })
    ).data;
    const orchBackend = backends.get(orch.sessionId)!.backend;

    // 1. Schedule CRUD via the cross-agent service (same path the tools call).
    const sched = await server.crossAgentService.createSchedule(orch.sessionId, {
      name: 'Morning Report',
      scheduleKind: 'cron',
      scheduleExpr: '0 9 * * *',
      prompt: 'Summarize recent commits',
      notifyMode: 'session'
    });
    expect(sched.notifySessionId).toBe(orch.sessionId);
    expect(server.crossAgentService.listSchedules().map(s => s.id)).toContain(sched.id);
    const updated = await server.crossAgentService.updateSchedule(orch.sessionId, sched.id, {enabled: false});
    expect(updated.enabled).toBe(false);
    expect(server.crossAgentService.deleteSchedule(sched.id)).toEqual({deleted: true, id: sched.id});

    // 2. Worker enters waiting_for_user -> the watching session is notified promptly even inside a notifyGroup.
    const w1 = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'W1'})).data;
    const w2 = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'W2'})).data;
    const release1 = backends.get(w1.sessionId)!.backend.holdNextTurn();
    const release2 = backends.get(w2.sessionId)!.backend.holdNextTurn();

    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: w1.sessionId,
      message: 'Step 1',
      notifyOnComplete: true,
      notifyGroup: 'g-alert'
    });
    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: w2.sessionId,
      message: 'Step 2',
      notifyOnComplete: true,
      notifyGroup: 'g-alert'
    });

    backends.get(w1.sessionId)!.backend.emitCustom({
      type: 'extension_ui_request',
      requestId: 'req-1',
      kind: 'confirm',
      title: 'Allow destructive migration?'
    });
    await vi.waitFor(() => expect(orchBackend.prompts).toHaveLength(1));
    expect(orchBackend.prompts[0]).toContain('waiting_for_user');
    expect(orchBackend.prompts[0]).toContain('Allow destructive migration?');

    // Both group members still finish and fire the group completion notification cleanly.
    backends.get(w1.sessionId)!.backend.emitCustom({type: 'extension_ui_response', requestId: 'req-1'});
    release1();
    release2();
    await vi.waitFor(() => expect(orchBackend.prompts).toHaveLength(2));
    expect(orchBackend.prompts[1]).toContain('W1');
    expect(orchBackend.prompts[1]).toContain('W2');
  });

  it('prevents a completion notification from racing while the watching session is busy streaming', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const orch = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const orchBackend = backends.get(orch.sessionId)!.backend;
    const worker = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'Fast'}))
      .data;

    // Hold the watching session's own turn while worker runs and completes.
    const releaseOrch = orchBackend.holdNextTurn();
    const orchRun = server.sessions.command(orch.sessionId, 'prompt', 'User asks the lead session');
    await vi.waitFor(() => expect(server.sessions.get(orch.sessionId).record.status).toBe('streaming'));

    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: worker.sessionId,
      message: 'Quick task',
      notifyOnComplete: true
    });
    await vi.waitFor(() => expect(server.sessions.get(worker.sessionId).record.status).toBe('idle'));
    await new Promise(r => setTimeout(r, 80));
    // The watching session is still streaming its first turn, so notification must wait.
    expect(orchBackend.prompts).toHaveLength(1);

    // Once the watching session finishes its turn, queued notification is delivered automatically.
    releaseOrch();
    await orchRun;
    await vi.waitFor(() => expect(orchBackend.prompts).toHaveLength(2));
    expect(orchBackend.prompts[1]).toContain('[pi2web completion notification]');
    expect(orchBackend.prompts[1]).toContain('Quick task');
  });

  it('keeps a notifyGroup open while the watching session is still streaming so a fast first worker cannot split the group', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const orch = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const orchBackend = backends.get(orch.sessionId)!.backend;
    const w1 = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'Fast-1'}))
      .data;
    const w2 = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, sessionName: 'Slow-2'}))
      .data;

    // The watching session is mid-turn while dispatching reviewer 1 and reviewer 2 into the same group.
    const releaseOrch = orchBackend.holdNextTurn();
    const orchRun = server.sessions.command(orch.sessionId, 'prompt', 'Run parallel review');
    await vi.waitFor(() => expect(server.sessions.get(orch.sessionId).record.status).toBe('streaming'));

    // Reviewer 1 finishes immediately BEFORE reviewer 2 is even registered.
    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: w1.sessionId,
      message: 'Review A',
      notifyOnComplete: true,
      notifyGroup: 'grp-race'
    });
    await vi.waitFor(() => expect(server.sessions.get(w1.sessionId).record.status).toBe('idle'));
    await new Promise(r => setTimeout(r, 60));

    // Now the watching session registers reviewer 2 (held) into the same group and finishes its own turn.
    const release2 = backends.get(w2.sessionId)!.backend.holdNextTurn();
    await server.crossAgentService.sendMessage(orch.sessionId, {
      sessionId: w2.sessionId,
      message: 'Review B',
      notifyOnComplete: true,
      notifyGroup: 'grp-race'
    });
    releaseOrch();
    await orchRun;
    await new Promise(r => setTimeout(r, 80));

    // Must still wait for reviewer 2 rather than firing a partial notification for reviewer 1.
    expect(orchBackend.prompts).toHaveLength(1);
    expect(server.watchHub.listFor(orch.sessionId)).toHaveLength(2);

    release2();
    await vi.waitFor(() => expect(orchBackend.prompts).toHaveLength(2));
    expect(orchBackend.prompts[1]).toContain('Fast-1');
    expect(orchBackend.prompts[1]).toContain('Slow-2');
  });

  it('archives metadata when createSession fails during initialPrompt preflight', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const orch = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const origCreate = server.sessions.create.bind(server.sessions);
    vi.spyOn(server.sessions, 'create').mockImplementationOnce(async (...args) => {
      const rec = await origCreate(...args);
      backends.get(rec.sessionId)!.backend.prompt = async () => {
        throw new Error('preflight rejected');
      };
      return rec;
    });

    await expect(
      server.crossAgentService.createSession(orch.sessionId, {
        workspaceId: workspace.id,
        sessionName: 'Doomed',
        initialPrompt: 'fail now'
      })
    ).rejects.toThrow('preflight rejected');

    expect(server.sessions.list().some(a => a.sessionName === 'Doomed')).toBe(false);
    expect(server.metadata.listOpenSessions().some(a => a.sessionName === 'Doomed')).toBe(false);
  });

  it('rejects explicit watch on idle session, surfaces existing dialog on watch, drops pending notice on unwatch, and slices long itemId bodies', async () => {
    const {workspace, server, backends, call} = await setupServer();
    const orch = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, crossAgent: true})).data;
    const orchBackend = backends.get(orch.sessionId)!.backend;
    const worker = (
      await call('POST', '/api/v1/sessions', {
        workspaceId: workspace.id,
        relativeCwd: 'packages/api',
        sessionName: 'API'
      })
    ).data;

    // 1. Explicit watch rejects idle worker; unwatch requires an explicit target/watchId.
    expect(() =>
      server.crossAgentService.watchSessions(orch.sessionId, {action: 'watch', sessionId: worker.sessionId})
    ).toThrow(/no active run to watch/i);
    expect(() => server.crossAgentService.watchSessions(orch.sessionId, {action: 'unwatch'})).toThrow(
      /watchId or sessionId is required/i
    );

    // 2. Listing with workspace-relative cwd and partial prefix works without failing.
    const byRel = await server.crossAgentService.listSessions(orch.sessionId, {
      workspaceId: workspace.id,
      cwd: 'packages/api'
    });
    expect(byRel.sessions.map(a => a.sessionId)).toContain(worker.sessionId);
    const byPrefix = await server.crossAgentService.listSessions(orch.sessionId, {
      workspaceId: workspace.id,
      cwd: 'packages/ap'
    });
    expect(byPrefix.sessions.map(a => a.sessionId)).toContain(worker.sessionId);

    // 3. Long itemId body returns unmodified slices with offset/hasMore/nextOffset.
    const longText = 'line1\n  indented   spaces\n' + 'X'.repeat(500);
    await server.sessions.command(worker.sessionId, 'prompt', longText);
    const page = await server.crossAgentService.readSession({sessionId: worker.sessionId, limit: 10});
    const userItem = page.items!.find((i: any) => i.kind === 'user') as any;
    const slice1 = await server.crossAgentService.readSession({
      sessionId: worker.sessionId,
      itemId: userItem.id,
      offset: 0,
      maxChars: 120
    });
    expect(slice1.hasMore).toBe(true);
    expect(slice1.body).toBe(longText.slice(0, 120));
    const slice2 = await server.crossAgentService.readSession({
      sessionId: worker.sessionId,
      itemId: userItem.id,
      offset: slice1.nextOffset,
      maxChars: 1000
    });
    expect(slice2.hasMore).toBe(false);
    expect(`${slice1.body}${slice2.body}`).toBe(longText);

    // 4. Adding a watch after a worker already entered waiting_for_user surfaces the existing dialog,
    //    and unwatching while the watching session is busy purges that queued dialog notice.
    const releaseOrch = orchBackend.holdNextTurn();
    const orchRun = server.sessions.command(orch.sessionId, 'prompt', 'Busy lead session');
    await vi.waitFor(() => expect(server.sessions.get(orch.sessionId).record.status).toBe('streaming'));

    const releaseWorker = backends.get(worker.sessionId)!.backend.holdNextTurn();
    const workerRun = server.sessions.command(worker.sessionId, 'prompt', 'Need confirm');
    await vi.waitFor(() => expect(server.sessions.get(worker.sessionId).record.status).toBe('streaming'));
    backends.get(worker.sessionId)!.backend.emitCustom({
      type: 'extension_ui_request',
      requestId: 'pre-dialog',
      kind: 'confirm',
      title: 'Existing dialog?'
    });
    await vi.waitFor(() =>
      expect(server.sessions.get(worker.sessionId).record.status).toBe('waiting_for_user')
    );

    const {watch} = server.crossAgentService.watchSessions(orch.sessionId, {
      action: 'watch',
      sessionId: worker.sessionId
    });
    // Cancel the watch before the watching session finishes; queued dialog notification must also be purged.
    server.crossAgentService.watchSessions(orch.sessionId, {action: 'unwatch', watchId: watch!.id});
    releaseOrch();
    await orchRun;
    await new Promise(r => setTimeout(r, 100));
    expect(orchBackend.prompts).toHaveLength(1);

    backends
      .get(worker.sessionId)!
      .backend.emitCustom({type: 'extension_ui_response', requestId: 'pre-dialog'});
    releaseWorker();
    await workerRun;
  });
});
