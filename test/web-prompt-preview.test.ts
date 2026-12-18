import {describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const createSource = source.slice(
  source.indexOf('  async function createSession('),
  source.indexOf('  const templateModeText')
);
const terminalSource = source.slice(
  source.indexOf('  async function openTerminal('),
  source.indexOf('  async function closeTerminal(')
);
const menuSource = source.slice(
  source.indexOf('  let sessionContextTarget = null;'),
  source.indexOf('  async function bindKeyboard(')
);
const backendState = (() => {
  const window: Record<string, any> = {};
  runInNewContext(readFileSync(new URL('../web/backend-state.js', import.meta.url), 'utf8'), {window});
  return window.RemotePiBackendState;
})();
const previewSource = source.slice(
  source.indexOf('  function promptPreviewBox('),
  source.indexOf('  async function showSessionSystemPrompt()')
);

class Element {
  className = '';
  value = '';
  checked = false;
  open = false;
  disabled = false;
  textContent = '';
  innerHTML = '';
  children: Element[] = [];
  get options() {
    return this.children;
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
    this.value = children[0]?.value || '';
  }
  listeners = new Map<string, () => void>();
  onchange?: () => void;
  append(...children: Element[]) {
    this.children.push(...children);
  }
  addEventListener(event: string, listener: () => void) {
    this.listeners.set(event, listener);
  }
  fire(event: string) {
    this.listeners.get(event)?.();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => (resolve = done));
  return {promise, resolve};
}

async function setup(
  options: {
    submit?: boolean;
    catalog?: unknown;
    modelRefresh?: Promise<unknown>;
    onModal?: (dialog: Element, input: Element, submit: Element) => Promise<void>;
    templates?: {templates: object[]; builtIn?: object[]};
    /** Open the dialog from a Session's context menu instead of the New Agent button. */
    beside?: {item: object; backends: object[]};
  } = {}
) {
  const dialog = new Element();
  const submit = new Element();
  const requests: Array<{backend: string; url: string}> = [];
  let modelCalls = 0;
  const pending: Array<{url: string; response: ReturnType<typeof deferred<{systemPrompt: string}>>}> = [];
  let input!: Element, template!: Element;
  let created: unknown, modalOptions: unknown, templateChoicesShown: object[] | undefined;
  const context = {
    state: {workspace: {id: 'ws', backendId: 'backend'}, treePath: '.'},
    $: (id: string) => (id === 'modalOk' ? submit : dialog),
    document: {createElement: () => new Element(), createTextNode: (text: string) => text},
    el: (_tag: string, props: object = {}, ...children: Element[]) => {
      const node = Object.assign(new Element(), props);
      node.append(...children);
      return node;
    },
    field: (_body: Element, _label: string, value: string) => {
      input = new Element();
      input.value = value;
      return input;
    },
    templateSelect: (_body: Element, choices: object[]) => {
      templateChoicesShown = choices;
      return (template = new Element());
    },
    promptSourcesText: () => 'preview',
    toast: vi.fn(),
    URLSearchParams,
    requestBackend: (backend: string, url: string) => {
      requests.push({backend, url});
      if (url.startsWith('/api/v1/agent-templates'))
        return Promise.resolve(options.templates || {templates: []});
      if (url.startsWith('/api/v1/models?'))
        return ++modelCalls === 1
          ? Promise.resolve(options.catalog || {models: []})
          : options.modelRefresh || Promise.resolve(options.catalog || {models: []});
      const response = deferred<{systemPrompt: string}>();
      pending.push({url, response});
      return response.promise;
    },
    modal: async (
      _title: string,
      build: (body: Element) => () => unknown,
      _okText?: string,
      dialogOptions?: unknown
    ) => {
      modalOptions = dialogOptions;
      const selection = build(dialog);
      await options.onModal?.(dialog, input, submit);
      return options.submit ? selection() : null;
    },
    postBackend: async (backend: string, _path: string, body: object) => {
      created = {backend, ...body};
      return {sessionKey: 'new-session'};
    },
    localStorage: {getItem: () => null, setItem: () => {}},
    stampNewItem: (_backend: string, session: unknown) => session,
    autoBindNewSession: () => null,
    refreshSessions: async () => {},
    selectSession: async () => {},
    backendOf: (id: string) => options.beside?.backends.find((backend: any) => backend.id === id),
    matchWorkspace: backendState.matchWorkspace,
    clean: backendState.normalizePath,
    relativeTo: (file: string, dir: string) => (file === dir ? '.' : file.slice(dir.length + 1))
  };
  const {createSession, createSessionBeside} = runInNewContext(
    `${createSource}\n${previewSource}\n({createSession, createSessionBeside})`,
    context,
    {filename: 'web/app.js'}
  );
  await (options.beside ? createSessionBeside(options.beside.item) : createSession());
  const box = dialog.children.find(child => child.className === 'prompt-preview')!;
  const modelSelect = dialog.children.find(child => child.textContent === '模型')?.children[0];
  const crossAgent = dialog.children.find(child => child.className === 'toggle-row')?.children[0];
  return {
    input,
    template,
    templateChoices: templateChoicesShown,
    crossAgent,
    box,
    pending,
    modelSelect,
    created,
    modalOptions,
    requests: requests.map(request => request.url),
    backendRequests: requests,
    toast: context.toast
  };
}

describe("new Agent in a Session's directory", () => {
  const backend = {
    id: 'other',
    status: 'connected',
    workspaces: [
      {id: 'root', backendId: 'other', rootPath: '/srv'},
      {id: 'nested', backendId: 'other', rootPath: '/srv/app'}
    ]
  };

  it('opens the dialog in the Session cwd on its own Backend, not the browsed Workspace', async () => {
    const ui = await setup({
      submit: true,
      beside: {item: {backendId: 'other', cwd: '/srv/app/pkg'}, backends: [backend]}
    });
    expect(ui.input.value).toBe('pkg');
    expect(ui.backendRequests.every(request => request.backend === 'other')).toBe(true);
    expect(ui.created).toMatchObject({backend: 'other', workspaceId: 'nested', relativeCwd: 'pkg'});
  });

  it.each([
    {cwd: '/elsewhere', backends: [backend]},
    {cwd: '/srv/app', backends: [{...backend, status: 'disconnected'}]}
  ])('refuses $cwd without a connected Workspace owning it', async ({cwd, backends}) => {
    const ui = await setup({submit: true, beside: {item: {backendId: 'other', cwd}, backends}});
    expect(ui.created).toBeUndefined();
    expect(ui.toast).toHaveBeenCalledWith('这个目录不在已连接 Backend 的任何 Workspace 中');
  });
});

describe("new Terminal in a Session's directory", () => {
  function runTerminalBeside(item: object, backends: any[]) {
    const contextMenu = {hidden: false};
    const toast = vi.fn();
    const syncSessionLists = vi.fn();
    const selectTerminal = vi.fn(async () => {});
    const postBackend = vi.fn(async (_backend: string, _path: string, body: object) => ({
      terminalId: 't-1',
      ...body
    }));
    const context = {
      state: {workspace: {id: 'browsed', backendId: 'main'}},
      $: (id: string) => (id === 'contextMenu' ? contextMenu : {}),
      toast,
      postBackend,
      syncSessionLists,
      selectTerminal,
      backendRegistry: {
        stamp: (backend: any, created: any, idField: string) => ({
          ...created,
          backendId: backend.id,
          remoteId: created[idField],
          [idField]: `${backend.id}:${created[idField]}`
        })
      },
      backendOf: (id: string) => backends.find(backend => backend.id === id),
      matchWorkspace: backendState.matchWorkspace,
      clean: backendState.normalizePath,
      relativeTo: (file: string, dir: string) => (file === dir ? '.' : file.slice(dir.length + 1))
    };
    const {openTerminalBeside} = runInNewContext(
      `${terminalSource}\n${createSource}\n({openTerminalBeside})`,
      context,
      {filename: 'web/app.js'}
    );
    return {
      run: () => openTerminalBeside(item),
      toast,
      postBackend,
      syncSessionLists,
      selectTerminal
    };
  }

  it('creates a Terminal in the Session cwd on its own Backend, not the browsed Workspace', async () => {
    const backend = {
      id: 'other',
      status: 'connected',
      terminals: [] as any[],
      workspaces: [
        {id: 'root', backendId: 'other', rootPath: '/srv'},
        {id: 'nested', backendId: 'other', rootPath: '/srv/app'}
      ]
    };
    const harness = runTerminalBeside({backendId: 'other', cwd: '/srv/app/pkg'}, [backend]);
    await harness.run();
    expect(harness.postBackend).toHaveBeenCalledWith('other', '/api/v1/terminals', {
      workspaceId: 'nested',
      relativeCwd: 'pkg'
    });
    expect(backend.terminals).toHaveLength(1);
    expect(harness.syncSessionLists).toHaveBeenCalledTimes(1);
    expect(harness.selectTerminal).toHaveBeenCalledWith(backend.terminals[0]);
    expect(harness.toast).not.toHaveBeenCalled();
  });

  it('resolves the workspace root itself to "."', async () => {
    const backend = {
      id: 'other',
      status: 'connected',
      terminals: [] as any[],
      workspaces: [{id: 'nested', backendId: 'other', rootPath: '/srv/app'}]
    };
    const harness = runTerminalBeside({backendId: 'other', cwd: '/srv/app'}, [backend]);
    await harness.run();
    expect(harness.postBackend).toHaveBeenCalledWith('other', '/api/v1/terminals', {
      workspaceId: 'nested',
      relativeCwd: '.'
    });
  });

  it.each([
    {cwd: '/elsewhere', status: 'connected'},
    {cwd: '/srv/app', status: 'disconnected'}
  ])('refuses $cwd when backend is $status without an owning Workspace', async ({cwd, status}) => {
    const backend = {
      id: 'other',
      status,
      terminals: [] as any[],
      workspaces: [{id: 'nested', backendId: 'other', rootPath: '/srv/app'}]
    };
    const harness = runTerminalBeside({backendId: 'other', cwd}, [backend]);
    await harness.run();
    expect(harness.postBackend).not.toHaveBeenCalled();
    expect(harness.toast).toHaveBeenCalledWith('这个目录不在已连接 Backend 的任何 Workspace 中');
  });

  it('hides both same-directory items for Agents outside every Workspace, and shows them for other Sessions and Terminals', () => {
    const nodes: Record<string, any> = {};
    const getNode = (id: string) =>
      (nodes[id] ??= {
        hidden: false,
        disabled: false,
        title: '',
        style: {},
        offsetWidth: 100,
        offsetHeight: 100
      });
    const {showItemContextMenu} = runInNewContext(`${menuSource}\n({showItemContextMenu})`, {
      $: getNode,
      innerWidth: 1200,
      innerHeight: 800,
      sessionKeyboard: {getBinding: () => null, getBindings: () => []}
    });
    const event = {preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 20, clientY: 20};

    showItemContextMenu(event, 'session', {sessionKey: 'a1', workspaceId: 'w1', status: 'idle'});
    expect(getNode('menuNewSessionHere').hidden).toBe(false);
    expect(getNode('menuNewTerminalHere').hidden).toBe(false);

    showItemContextMenu(event, 'session', {sessionKey: 's1', status: 'idle'});
    expect(getNode('menuNewSessionHere').hidden).toBe(true);
    expect(getNode('menuNewTerminalHere').hidden).toBe(true);

    showItemContextMenu(event, 'terminal', {terminalId: 't1', status: 'running'});
    expect(getNode('menuNewSessionHere').hidden).toBe(false);
    expect(getNode('menuNewTerminalHere').hidden).toBe(false);
    expect(getNode('menuCrossAgent').hidden).toBe(true);
  });

  it('offers to turn cross-agent communication on or off, also while the Agent runs', () => {
    const nodes: Record<string, any> = {};
    const getNode = (id: string) =>
      (nodes[id] ??= {
        hidden: false,
        disabled: false,
        title: '',
        style: {},
        offsetWidth: 100,
        offsetHeight: 100
      });
    const {showItemContextMenu} = runInNewContext(`${menuSource}\n({showItemContextMenu})`, {
      $: getNode,
      innerWidth: 1200,
      innerHeight: 800,
      sessionKeyboard: {getBinding: () => null, getBindings: () => []}
    });
    const event = {preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 20, clientY: 20};
    showItemContextMenu(event, 'session', {sessionKey: 'a1', workspaceId: 'w1', status: 'streaming'});
    expect(getNode('menuCrossAgent')).toMatchObject({hidden: false, textContent: '开启跨 Agent 通信'});
    expect(getNode('menuCrossAgent').disabled).toBe(false);
    showItemContextMenu(event, 'session', {
      sessionKey: 'a1',
      workspaceId: 'w1',
      status: 'idle',
      crossAgent: true
    });
    expect(getNode('menuCrossAgent').textContent).toBe('关闭跨 Agent 通信');
  });
});

describe('create-Agent model selection', () => {
  it('lists project models and sends the selected model when creating', async () => {
    const ui = await setup({
      submit: true,
      catalog: {model: {provider: 'p', id: 'm'}, models: [{provider: 'p', id: 'm', name: 'Model M'}]}
    });
    expect(ui.modelSelect?.options.map(option => option.textContent)).toEqual(['Pi 默认模型', 'p / Model M']);
    expect(ui.created).toMatchObject({model: {provider: 'p', modelId: 'm'}});
    expect(ui.created).not.toHaveProperty('sessionFile');
    expect(ui.requests.some(url => url.startsWith('/api/v1/sessions?'))).toBe(false);
  });

  it('opens on the create button, so mobile keeps the keyboard down and Enter creates', async () => {
    const ui = await setup();
    expect(ui.modalOptions).toEqual({focusOk: true});
  });

  it('waits for the new directory catalog and preserves a still-available model', async () => {
    const refresh = deferred<unknown>();
    const ui = await setup({
      submit: true,
      catalog: {model: {provider: 'p', id: 'm'}, models: [{provider: 'p', id: 'm'}]},
      modelRefresh: refresh.promise,
      onModal: async (dialog, input, submit) => {
        const select = dialog.children.find(child => child.textContent === '模型')!.children[0];
        input.value = 'subdir';
        input.fire('change');
        expect(submit.disabled).toBe(true);
        expect(select.disabled).toBe(true);
        refresh.resolve({
          models: [
            {provider: 'p', id: 'm'},
            {provider: 'p', id: 'other'}
          ]
        });
        await vi.waitFor(() => expect(submit.disabled).toBe(false));
        expect(select.value).toBe(JSON.stringify(['p', 'm']));
      }
    });
    expect(ui.created).toMatchObject({model: {provider: 'p', modelId: 'm'}, relativeCwd: 'subdir'});
  });

  it('warns when the previous model is not available in the new directory', async () => {
    const refresh = deferred<unknown>();
    const ui = await setup({
      submit: true,
      catalog: {model: {provider: 'p', id: 'm'}, models: [{provider: 'p', id: 'm'}]},
      modelRefresh: refresh.promise,
      onModal: async (dialog, input, submit) => {
        input.value = 'subdir';
        input.fire('change');
        refresh.resolve({models: []});
        await vi.waitFor(() => expect(submit.disabled).toBe(false));
      }
    });
    expect(ui.toast).toHaveBeenCalledWith(expect.stringContaining('所选模型在新工作路径不可用'));
    expect(ui.created).not.toHaveProperty('model');
  });

  it('creates with cross-agent communication when it is checked, and previews the prompt with it', async () => {
    const ui = await setup({
      submit: true,
      onModal: async dialog => {
        const row = dialog.children.find(child => child.className === 'toggle-row')!;
        row.children[0].checked = true;
        row.children[0].onchange!();
      }
    });
    expect(ui.created).toMatchObject({crossAgent: true});
    ui.box.open = true;
    ui.box.fire('toggle');
    expect(new URLSearchParams(ui.pending[0].url.split('?')[1]).get('crossAgent')).toBe('true');
  });

  it('creates without cross-agent communication by default', async () => {
    const ui = await setup({submit: true});
    expect(ui.crossAgent?.checked).toBe(false);
    expect(ui.created).not.toHaveProperty('crossAgent');
  });

  it('offers the built-in templates the backend does not override', async () => {
    const ui = await setup({
      templates: {
        templates: [{id: 'mine'}, {id: 'review', name: 'my review'}],
        builtIn: [
          {id: 'review', builtIn: true},
          {id: 'other', builtIn: true}
        ]
      }
    });
    expect(ui.templateChoices).toEqual([
      {id: 'other', builtIn: true},
      {id: 'mine'},
      {id: 'review', name: 'my review'}
    ]);
  });

  it('allows the Pi default when no model catalog is available', async () => {
    const ui = await setup({submit: true});
    expect(ui.modelSelect?.options).toHaveLength(1);
    expect(ui.created).not.toHaveProperty('model');
    expect(ui.created).not.toHaveProperty('sessionFile');
  });
});

describe('create-Agent system prompt preview', () => {
  it('reloads for the new cwd even after the earlier preview was loaded', async () => {
    const ui = await setup();
    ui.box.open = true;
    ui.box.fire('toggle');
    expect(ui.pending).toHaveLength(1);
    ui.pending[0].response.resolve({systemPrompt: 'cwd A'});
    await vi.waitFor(() => expect(ui.box.children[2].textContent).toBe('cwd A'));

    ui.input.value = 'subdir';
    ui.input.fire('input');
    expect(ui.pending).toHaveLength(2);
    expect(new URLSearchParams(ui.pending[1].url.split('?')[1]).get('relativeCwd')).toBe('subdir');
    ui.pending[1].response.resolve({systemPrompt: 'cwd B'});
    await vi.waitFor(() => expect(ui.box.children[2].textContent).toBe('cwd B'));
  });

  it('ignores a pending response after the closed preview is reset', async () => {
    const ui = await setup();
    ui.box.open = true;
    ui.box.fire('toggle');
    ui.box.open = false;
    ui.box.fire('toggle');
    ui.template.value = 'reviewer';
    ui.template.onchange!();
    ui.pending[0].response.resolve({systemPrompt: 'old template'});
    await ui.pending[0].response.promise;
    await Promise.resolve();

    ui.box.open = true;
    ui.box.fire('toggle');
    expect(ui.pending).toHaveLength(2);
    expect(new URLSearchParams(ui.pending[1].url.split('?')[1]).get('templateId')).toBe('reviewer');
    ui.pending[1].response.resolve({systemPrompt: 'new template'});
    await vi.waitFor(() => expect(ui.box.children[2].textContent).toBe('new template'));
  });
});
