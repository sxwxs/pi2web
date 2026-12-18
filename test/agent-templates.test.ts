import {describe, it, expect, afterEach, beforeEach} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, readFile, writeFile, stat} from 'node:fs/promises';
import {appendFileSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {RemotePiServer} from '../src/server.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Sessions, MockBackend} from '../src/sessions.js';
import {AgentTemplateStore, formatTemplateFile} from '../src/agent-templates.js';

const temp = (prefix: string) => mkdtemp(path.join(tmpdir(), prefix));

describe('AgentTemplateStore', () => {
  it('round-trips templates as shareable Markdown files and picks up hand-written ones', async () => {
    const dir = path.join(await temp('pi2web-templates-'), 'agent-templates'),
      store = new AgentTemplateStore(dir);
    expect(store.list()).toEqual({templates: [], errors: []});
    const saved = store.save('reviewer', {
      name: 'Code: "reviewer"',
      description: 'Reviews diffs',
      mode: 'replace',
      systemPrompt: 'You review code.\n\n---\nNever edit files.'
    });
    expect(saved).toMatchObject({id: 'reviewer', name: 'Code: "reviewer"', mode: 'replace'});
    expect(saved.systemPrompt).toBe('You review code.\n\n---\nNever edit files.');
    expect(await readFile(path.join(dir, 'reviewer.md'), 'utf8')).toContain('mode: replace');
    await writeFile(path.join(dir, 'shared.md'), '---\nname: Shared\nmode: append\n---\nBe brief.\n');
    await writeFile(path.join(dir, 'plain.md'), 'Just text, no front matter.');
    await writeFile(path.join(dir, 'notes.txt'), 'ignored');
    const {templates, errors} = store.list();
    expect(errors).toEqual([]);
    expect(templates.map(t => [t.id, t.name, t.mode])).toEqual([
      ['reviewer', 'Code: "reviewer"', 'replace'],
      ['plain', 'plain', 'append'],
      ['shared', 'Shared', 'append']
    ]);
    expect(store.snapshot('shared')).toEqual({
      id: 'shared',
      name: 'Shared',
      mode: 'append',
      systemPrompt: 'Be brief.'
    });
    store.remove('plain');
    expect(store.list().templates).toHaveLength(2);
  });
  it('rejects unsafe ids and invalid input', async () => {
    const store = new AgentTemplateStore(await temp('pi2web-templates-'));
    for (const id of ['../x', 'a/b', '', 'default', '.hidden'])
      expect(() => store.save(id, {mode: 'append', systemPrompt: 'x'})).toThrow();
    expect(() => store.save('ok', {mode: 'other', systemPrompt: 'x'})).toThrow(/mode/);
    expect(() => store.save('ok', {mode: 'append', systemPrompt: '  '})).toThrow(/systemPrompt/);
    expect(() => store.get('missing')).toThrow(expect.objectContaining({code: 'TEMPLATE_NOT_FOUND'}));
  });
  it('formats files that parse back to the same values', () => {
    expect(formatTemplateFile({name: 'a: b', description: '', mode: 'append', systemPrompt: ' hi \n'})).toBe(
      '---\nname: "a: b"\nmode: append\n---\n\nhi\n'
    );
  });
});

describe('system prompt and template API', () => {
  let server: RemotePiServer | undefined, previousSessionDir: string | undefined;
  beforeEach(() => {
    previousSessionDir = process.env.PI_CODING_AGENT_DIR;
  });
  afterEach(async () => {
    await server?.stop();
    server = undefined;
    if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousSessionDir;
  });
  const boot = async (dataDir: string) => {
    const workspaces = new WorkspaceStore(),
      sessions = new Sessions(workspaces, (cwd, options = {}) => {
        // Persist mock conversation messages too: restarting must not turn a used session into an empty one.
        const sessionId = options.sessionId ?? randomUUID(),
          sessionFile = options.sessionFile ?? path.join(dataDir, `${sessionId}.jsonl`);
        return new (class extends MockBackend {
          constructor() {
            super(cwd, {...options, sessionId, sessionFile});
            if (existsSync(sessionFile))
              for (const line of readFileSync(sessionFile, 'utf8').trim().split('\n').filter(Boolean))
                super.append(JSON.parse(line));
          }
          override async getState() {
            return {...(await super.getState()), sessionFile};
          }
          protected override append(message: Record<string, unknown>) {
            const entry = super.append(message);
            appendFileSync(sessionFile, JSON.stringify(message) + '\n');
            return entry;
          }
        })();
      });
    server = new RemotePiServer({port: 0, noAuth: true, dataDir, workspaces, sessions});
    const address = await server.start(),
      base = `http://127.0.0.1:${address!.port}`;
    const call = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(base + url, {
        method,
        headers: {'content-type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)})
      });
      const payload: any = await response.json();
      return {status: response.status, data: payload.data, error: payload.error};
    };
    return call;
  };

  it('fixes the template on an Agent at creation, across edits, forks and restarts', async () => {
    const dataDir = await temp('pi2web-data-'),
      root = await temp('pi2web-ws-');
    let call = await boot(dataDir);
    const workspace = (await call('POST', '/api/v1/workspaces', {label: 'w', rootPath: root})).data;
    expect((await call('GET', '/api/v1/agent-templates')).data).toEqual({
      dir: path.join(dataDir, 'agent-templates'),
      templates: [],
      errors: []
    });
    const saved = await call('PUT', '/api/v1/agent-templates/reviewer', {
      name: 'Reviewer',
      mode: 'replace',
      systemPrompt: 'You are a reviewer.'
    });
    expect(saved.status).toBe(200);
    expect(await stat(path.join(dataDir, 'agent-templates', 'reviewer.md'))).toBeTruthy();

    const preview = await call(
      'GET',
      `/api/v1/system-prompt/preview?workspaceId=${workspace.id}&templateId=reviewer`
    );
    expect(preview.data.systemPrompt).toContain('You are a reviewer.');
    expect(preview.data.template).toMatchObject({id: 'reviewer', mode: 'replace'});

    expect(
      (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, templateId: 'missing'})).status
    ).toBe(404);
    const plain = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    expect(plain.template).toBeUndefined();
    const agent = (
      await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, templateId: 'reviewer'})
    ).data;
    expect(agent.template).toEqual({
      id: 'reviewer',
      name: 'Reviewer',
      mode: 'replace',
      systemPrompt: 'You are a reviewer.'
    });
    // The list names the template but leaves the (possibly long) text to the system-prompt endpoint.
    const listed = (await call('GET', '/api/v1/sessions')).data.find(
      (a: any) => a.sessionId === agent.sessionId
    );
    expect(listed.template).toEqual({id: 'reviewer', name: 'Reviewer', mode: 'replace'});

    await call('PUT', '/api/v1/agent-templates/reviewer', {
      name: 'Reviewer v2',
      mode: 'append',
      systemPrompt: 'Changed later.'
    });
    const prompt = (await call('GET', `/api/v1/sessions/${agent.sessionId}/system-prompt`)).data;
    expect(prompt.systemPrompt).toContain('You are a reviewer.');
    expect(prompt.systemPrompt).not.toContain('Changed later.');
    expect(prompt.template.name).toBe('Reviewer');

    // Restart: the snapshot is restored from the database and used when the Agent loads again.
    await server!.stop();
    call = await boot(dataDir);
    const restored = (await call('GET', `/api/v1/sessions/${agent.sessionId}`)).data;
    expect(restored.template.systemPrompt).toBe('You are a reviewer.');
    expect(
      (await call('GET', `/api/v1/sessions/${agent.sessionId}/system-prompt`)).data.systemPrompt
    ).toContain('You are a reviewer.');
    expect((await call('GET', `/api/v1/sessions/${plain.sessionId}`)).data.template).toBeUndefined();
    expect(server!.metadata.file).toBe(path.join(dataDir, 'pi2web.db'));

    expect((await call('DELETE', '/api/v1/agent-templates/reviewer')).status).toBe(200);
    expect((await call('GET', '/api/v1/agent-templates/reviewer')).status).toBe(404);
    expect((await call('GET', `/api/v1/sessions/${agent.sessionId}/system-prompt`)).data.template.id).toBe(
      'reviewer'
    );
  });

  it('switches an empty Agent prompt and refuses after the first message', async () => {
    const dataDir = await temp('pi2web-data-');
    const call = await boot(dataDir);
    const root = await temp('pi2web-ws-');
    const workspace = (await call('POST', '/api/v1/workspaces', {label: 'w', rootPath: root})).data;
    await call('PUT', '/api/v1/agent-templates/reviewer', {
      name: 'Reviewer',
      mode: 'append',
      systemPrompt: 'Review only.'
    });
    const agent = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    const url = `/api/v1/sessions/${agent.sessionId}`;
    expect((await call('POST', `${url}/system-prompt`, {templateId: 'reviewer'})).data.template.id).toBe(
      'reviewer'
    );
    expect((await call('GET', `${url}/system-prompt`)).data.systemPrompt).toContain('Review only.');
    expect((await call('POST', `${url}/system-prompt`, {templateId: ''})).data.template).toBeNull();
    expect((await call('GET', `${url}/system-prompt`)).data.systemPrompt).not.toContain('Review only.');
    await call('POST', `${url}/prompt`, {message: 'begin'});
    const rejected = await call('POST', `${url}/system-prompt`, {templateId: 'reviewer'});
    expect(rejected.status).toBe(400);
    expect(rejected.error.code).toBe('SESSION_STARTED');
  });

  it.each([
    {from: '', to: 'b'},
    {from: 'a', to: 'b'},
    {from: 'a', to: ''}
  ])(
    'keeps the pre-conversation choice $from → $to locked across unloads and restarts',
    async ({from, to}) => {
      const dataDir = await temp('pi2web-data-'),
        rootPath = await temp('pi2web-ws-');
      let call = await boot(dataDir);
      const workspace = (await call('POST', '/api/v1/workspaces', {label: 'w', rootPath})).data;
      for (const id of ['a', 'b'])
        await call('PUT', `/api/v1/agent-templates/${id}`, {
          name: id,
          mode: 'append',
          systemPrompt: `Original template ${id}`
        });
      const agent = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id, templateId: from}))
        .data;
      const url = `/api/v1/sessions/${agent.sessionId}`,
        promptUrl = `${url}/system-prompt`;
      expect((await call('POST', promptUrl, {templateId: to})).status).toBe(200);
      const chosen = (await call('GET', promptUrl)).data;
      expect(chosen.template?.id ?? '').toBe(to);
      expect(
        server!.metadata.listOpenSessions().find(x => x.sessionId === agent.sessionId)?.template ?? null
      ).toEqual(chosen.template);
      expect((await call('POST', `${url}/prompt`, {message: 'begin with the chosen prompt'})).status).toBe(
        200
      );
      const assertLocked = async () => {
        expect((await call('GET', promptUrl)).data).toEqual(chosen);
        expect((await call('GET', `${url}/tree`)).data.entries).toHaveLength(2);
        const rejected = await call('POST', promptUrl, {templateId: from});
        expect(rejected.status).toBe(400);
        expect(rejected.error.code).toBe('SESSION_STARTED');
        expect(
          server!.metadata.listOpenSessions().find(x => x.sessionId === agent.sessionId)?.template ?? null
        ).toEqual(chosen.template);
      };
      await assertLocked();
      // The chosen snapshot, not a later edit to its source file, belongs to this conversation.
      await call('PUT', '/api/v1/agent-templates/b', {
        name: 'b',
        mode: 'append',
        systemPrompt: 'Changed later'
      });
      await call('DELETE', url);
      await assertLocked();
      await server!.stop();
      call = await boot(dataDir);
      await assertLocked();
    }
  );

  it('does not activate a new template when saving it fails', async () => {
    const call = await boot(await temp('pi2web-data-'));
    const rootPath = await temp('pi2web-ws-');
    const workspace = (await call('POST', '/api/v1/workspaces', {label: 'w', rootPath})).data;
    await call('PUT', '/api/v1/agent-templates/b', {name: 'b', mode: 'append', systemPrompt: 'New prompt'});
    const agent = (await call('POST', '/api/v1/sessions', {workspaceId: workspace.id})).data;
    const promptUrl = `/api/v1/sessions/${agent.sessionId}/system-prompt`;
    const before = (await call('GET', promptUrl)).data;
    const backend = server!.sessions.get(agent.sessionId).backend;
    server!.metadata.connection
      .exec(`CREATE TRIGGER reject_template_change BEFORE UPDATE OF template ON session_state
      BEGIN SELECT RAISE(FAIL, 'test persistence failure'); END`);
    const rejected = await call('POST', promptUrl, {templateId: 'b'});
    expect(rejected.status).toBe(400);
    expect(rejected.error.message).toContain('test persistence failure');
    expect((await call('GET', promptUrl)).data).toEqual(before);
    expect(server!.sessions.get(agent.sessionId).backend).toBe(backend);
    expect((await backend!.getState()).status).toBe('idle');
    expect(
      server!.metadata.listOpenSessions().find(x => x.sessionId === agent.sessionId)?.template
    ).toBeUndefined();
  });

  it('forks keep the template of their source session', async () => {
    const dataDir = await temp('pi2web-data-'),
      root = await temp('pi2web-ws-');
    const workspaces = new WorkspaceStore();
    const sessions = new Sessions(workspaces, (cwd, options) => new MockBackend(cwd, options));
    await workspaces.add('w', root);
    const workspace = workspaces.list()[0];
    const template = {id: 't', name: 'T', mode: 'append' as const, systemPrompt: 'Extra rules.'};
    const source = await sessions.create(workspace.id, '.', undefined, {template});
    (sessions.get(source.sessionId).backend as any).fork = async () => ({
      sessionFile: path.join(dataDir, 'f.jsonl')
    });
    const {session: forked} = await sessions.fork(source.sessionId, 'entry');
    expect(forked.template).toEqual(template);
    expect((await sessions.systemPrompt(forked.sessionId)).systemPrompt).toContain('Extra rules.');
  });

  it('reads and writes Pi global SYSTEM.md / APPEND_SYSTEM.md', async () => {
    const agentDir = await temp('pi2web-sessiondir-');
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const call = await boot(await temp('pi2web-data-'));
    let files = (await call('GET', '/api/v1/system-prompt')).data;
    expect(files.agentDir).toBe(agentDir);
    expect(files.system).toEqual({path: path.join(agentDir, 'SYSTEM.md'), exists: false, content: ''});
    files = (await call('PUT', '/api/v1/system-prompt', {kind: 'append', content: 'Always answer in haiku.'}))
      .data;
    expect(files.append.exists).toBe(true);
    expect(await readFile(path.join(agentDir, 'APPEND_SYSTEM.md'), 'utf8')).toBe('Always answer in haiku.');
    files = (await call('PUT', '/api/v1/system-prompt', {kind: 'append', content: '  '})).data;
    expect(files.append.exists).toBe(false);
    expect((await call('PUT', '/api/v1/system-prompt', {kind: 'other', content: 'x'})).status).toBe(400);
  });
});

describe('SDK backend system prompt', () => {
  it('applies replace/append templates and can show Pi built-in prompt', async () => {
    const {createSdkBackend} = await import('../src/sdk-backend.js');
    const agentDir = await temp('pi2web-sessiondir-'),
      cwd = await temp('pi2web-cwd-'),
      previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await mkdir(agentDir, {recursive: true});
    await writeFile(path.join(agentDir, 'APPEND_SYSTEM.md'), 'GLOBAL-APPEND-MARKER');
    const promptOf = async (options: Parameters<typeof createSdkBackend>[1]) => {
      const backend = await createSdkBackend(cwd, options).catch((error: any) =>
        error.code === 'PI_MODEL_UNAVAILABLE' ? undefined : Promise.reject(error)
      );
      if (!backend) return undefined;
      try {
        return (await backend.getSystemPrompt()).systemPrompt;
      } finally {
        await backend.dispose();
      }
    };
    try {
      const effective = await promptOf({});
      if (effective === undefined) return; // No model configured in this environment.
      expect(effective).toContain('GLOBAL-APPEND-MARKER');
      expect(effective).toContain('expert coding assistant');
      const builtin = await promptOf({piDefaultPrompt: true});
      expect(builtin).not.toContain('GLOBAL-APPEND-MARKER');
      expect(builtin).toContain('expert coding assistant');
      const replaced = await promptOf({
        template: {id: 'r', name: 'R', mode: 'replace', systemPrompt: 'REPLACED-MARKER'}
      });
      expect(replaced).toContain('REPLACED-MARKER');
      expect(replaced).not.toContain('expert coding assistant');
      expect(replaced).toContain('GLOBAL-APPEND-MARKER');
      const appended = await promptOf({
        template: {id: 'a', name: 'A', mode: 'append', systemPrompt: 'APPENDED-MARKER'}
      });
      expect(appended).toContain('expert coding assistant');
      expect(appended!.indexOf('APPENDED-MARKER')).toBeGreaterThan(appended!.indexOf('GLOBAL-APPEND-MARKER'));
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  }, 60_000);
});
