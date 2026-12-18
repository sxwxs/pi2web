import {afterEach, describe, expect, it, vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools
} from '@earendil-works/pi-ai';
import {ModelRuntime, SettingsManager} from '@earendil-works/pi-coding-agent';
import {Sessions, MockBackend, type AgentEvent} from '../src/sessions.js';
import {MetadataStore} from '../src/metadata-store.js';
import {RemotePiServer} from '../src/server.js';
import {UnseenResults} from '../src/unseen-results.js';
import {WorkspaceStore} from '../src/workspaces.js';
import {Check} from 'typebox/value';
import schema from '../packages/protocol/websocket.schema.json' with {type: 'json'};
import {buildCallBriefing} from '../src/agent-calls/briefing.js';
import {AgentCallService, type CallChange} from '../src/agent-calls/service.js';
import {
  CALL_SYSTEM_PROMPT,
  createPiCallConversation,
  type CallConversation,
  type ConversationEvent,
  type ConversationFactory
} from '../src/agent-calls/conversation.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
};
async function waitFor(check: () => unknown, timeoutMs = 3000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

let entryId = 0;
const entry = (message: Record<string, unknown>) => ({
  type: 'message',
  id: `e${++entryId}`,
  parentId: null,
  timestamp: new Date().toISOString(),
  message
});

describe('call briefing', () => {
  it('tells the first task, this run’s request, its steps and the final reply', () => {
    const entries = [
      entry({role: 'user', content: '给登录页加上记住我'}),
      entry({role: 'assistant', content: [{type: 'text', text: '好的，已完成第一版。'}]}),
      entry({role: 'user', content: 'Safari 下页面空白，修一下'}),
      entry({
        role: 'assistant',
        content: [
          {type: 'text', text: '先看一下报错。'},
          {type: 'toolCall', id: 't1', name: 'read', arguments: {path: 'src/login.ts'}},
          {type: 'toolCall', id: 't2', name: 'bash', arguments: {command: 'npm test'}}
        ]
      }),
      entry({role: 'toolResult', toolCallId: 't1', toolName: 'read', content: 'code', isError: false}),
      entry({role: 'toolResult', toolCallId: 't2', toolName: 'bash', content: 'FAIL', isError: true}),
      entry({
        role: 'assistant',
        content: [{type: 'text', text: '已修复：Intl.Segmenter 加了兜底。测试通过。'}]
      })
    ];
    const {text, outcome} = buildCallBriefing({entries, sessionName: '登录页', cwd: '/w/app'});
    expect(outcome).toBe('completed');
    expect(text).toContain('会话名称：登录页');
    expect(text).toContain('【会话最初的任务】\n给登录页加上记住我');
    expect(text).toContain('【本轮用户的请求】\nSafari 下页面空白，修一下');
    expect(text).toContain('- 说明：先看一下报错。');
    expect(text).toContain('- read: src/login.ts');
    expect(text).toContain('- bash: npm test（失败）');
    expect(text).toContain('【Agent 的最终回复】\n已修复：Intl.Segmenter 加了兜底。测试通过。');
    expect(text).not.toContain('好的，已完成第一版');
  });

  it('reports a run that recovered from a provider error by retrying as completed', () => {
    // Pi keeps the failed attempt in the history and retries.
    const entries = [
      entry({role: 'user', content: 'go'}),
      entry({role: 'assistant', content: [{type: 'toolCall', id: 't', name: 'ls', arguments: {}}]}),
      entry({role: 'toolResult', toolCallId: 't', toolName: 'ls', content: 'a', isError: false}),
      entry({role: 'assistant', content: [], stopReason: 'error', errorMessage: 'overloaded'}),
      entry({role: 'assistant', content: [{type: 'text', text: 'Done.'}]})
    ];
    const {text, outcome} = buildCallBriefing({entries, cwd: '/w'});
    expect(outcome).toBe('completed');
    expect(text).toContain('本轮结果：已完成');
    expect(text).toContain('【Agent 的最终回复】\nDone.');
  });

  it('reports a run that ended with a provider error', () => {
    const entries = [
      entry({role: 'user', content: 'go'}),
      entry({role: 'assistant', content: [], stopReason: 'error', errorMessage: 'rate limited'})
    ];
    const {text, outcome} = buildCallBriefing({entries, cwd: '/w'});
    expect(outcome).toBe('error');
    expect(text).toContain('本轮结果：以错误结束');
    expect(text).toContain('rate limited');
  });
});

type FakeConversation = CallConversation & {
  sent: string[];
  interrupted: number;
  disposed: boolean;
  options: Parameters<ConversationFactory>[0];
  emit: (event: ConversationEvent) => void;
};
function fakeConversations() {
  const created: FakeConversation[] = [];
  const factory: ConversationFactory = async options => {
    const emitter = new EventEmitter();
    const conversation: FakeConversation = {
      options,
      sent: [],
      interrupted: 0,
      disposed: false,
      model: 'faux/call',
      sessionFile: '/calls/call.jsonl',
      async send(text) {
        conversation.sent.push(text);
      },
      async interrupt() {
        conversation.interrupted++;
      },
      subscribe(listener) {
        emitter.on('event', listener);
        return () => emitter.off('event', listener);
      },
      async dispose() {
        conversation.disposed = true;
      },
      emit: event => emitter.emit('event', event)
    };
    created.push(conversation);
    return conversation;
  };
  return {factory, created};
}

async function serviceHarness(options: {enabled?: boolean; factory?: ConversationFactory} = {}) {
  const dir = tempDir('pi2web-calls-');
  await mkdir(path.join(dir, 'w'));
  const workspaces = new WorkspaceStore(),
    workspace = workspaces.add('w', path.join(dir, 'w'));
  const sessions = new Sessions(workspaces, (cwd, options) => new MockBackend(cwd, options));
  const metadata = new MetadataStore(path.join(dir, 'data'));
  metadata.init();
  cleanups.push(() => metadata.close());
  const unseen = new UnseenResults();
  unseen.init(metadata.connection, []);
  const fake = fakeConversations();
  const sendToSession = vi.fn(async () => 'queued');
  const readSession = vi.fn(async () => ({items: []}));
  const calls = new AgentCallService({
    sessions,
    unseen,
    metadata,
    callsDir: path.join(dir, 'calls'),
    readSession,
    sendToSession,
    createConversation: options.factory ?? fake.factory,
    ringDelayMs: 0
  });
  calls.init();
  cleanups.push(() => calls.close());
  if (options.enabled !== false) calls.updateSettings({enabled: true});
  const changes: CallChange[] = [];
  calls.subscribe(change => changes.push(change));
  const session = await sessions.create(workspace.id);
  await sessions.setSessionName(session.sessionId, '登录页');
  await sessions.command(session.sessionId, 'prompt', '修复 Safari 空白');
  const finish = (text = '已修复。') => {
    unseen.handleAgentEvent(session.sessionId, {type: 'agent_start'});
    unseen.handleAgentEvent(session.sessionId, {
      type: 'message_end',
      message: {role: 'assistant', content: [{type: 'text', text}]}
    });
    unseen.handleAgentEvent(session.sessionId, {type: 'agent_settled'});
  };
  const events = (owner = 'phone') =>
    changes.filter(change => change.type === 'event' && change.owner === owner).map((c: any) => c.event);
  return {
    calls,
    unseen,
    sessions,
    session,
    metadata,
    fake,
    sendToSession,
    readSession,
    changes,
    finish,
    events
  };
}

describe('AgentCallService', () => {
  it('queues a call when a result becomes unseen and withdraws it once the result is seen', async () => {
    const h = await serviceHarness();
    h.finish();
    await waitFor(() => h.calls.views().length === 1);
    expect(h.calls.views('phone')[0]).toMatchObject({
      sessionId: h.session.sessionId,
      state: 'queued',
      sessionName: '登录页',
      result: {outcome: 'completed', preview: '已修复。'},
      mine: false
    });
    h.unseen.markSeen(h.session.sessionId);
    expect(h.calls.views()).toEqual([]);
    expect(h.fake.created).toHaveLength(0);
  });

  it('does not ring for a result seen during the grace period, nor when calls are off', async () => {
    const h = await serviceHarness({enabled: false});
    h.finish();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.calls.views()).toEqual([]);
    h.calls.updateSettings({enabled: true});
    h.finish();
    h.unseen.markSeen(h.session.sessionId);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.calls.views()).toEqual([]);
  });

  it('answers with a briefing, relays the conversation to its owner, and marks the result seen when done', async () => {
    const h = await serviceHarness();
    h.calls.updateSettings({model: {provider: 'anthropic', modelId: 'claude-sonnet'}, thinkingLevel: 'low'});
    h.finish();
    await waitFor(() => h.calls.views().length === 1);
    const [{id}] = h.calls.views();
    await h.calls.answer(id, 'phone');
    const conversation = h.fake.created[0];
    expect(conversation.options).toMatchObject({
      model: {provider: 'anthropic', modelId: 'claude-sonnet'},
      thinkingLevel: 'low',
      sessionName: '来电汇报 · 登录页'
    });
    expect(conversation.sent[0]).toContain('【本轮用户的请求】\n修复 Safari 空白');
    expect(h.calls.views('phone')[0]).toMatchObject({state: 'active', mine: true, model: 'faux/call'});
    expect(h.calls.views('computer')[0].mine).toBe(false);
    await expect(h.calls.say(id, 'computer', 'hi')).rejects.toMatchObject({code: 'CALL_NOT_OWNER'});

    conversation.emit({type: 'assistant_delta', delta: '登录页的会话来电。'});
    await h.calls.say(id, 'phone', '  让它再补一个单元测试  ');
    expect(conversation.sent.at(-1)).toBe('让它再补一个单元测试');
    // The Agent passes the confirmed message on, then hangs up after its goodbye.
    expect(await conversation.options.tools.sendToSession('请补一个单元测试')).toBe('queued');
    expect(h.sendToSession).toHaveBeenCalledWith(h.session.sessionId, '请补一个单元测试');
    await conversation.options.tools.readSession({limit: 5});
    expect(h.readSession).toHaveBeenCalledWith({limit: 5, sessionId: h.session.sessionId});
    conversation.options.tools.endCall('done', '已汇报，补测试的要求已转达');
    expect(h.calls.views()).toHaveLength(1);
    conversation.emit({type: 'turn_end'});
    await waitFor(() => conversation.disposed);

    expect(h.calls.views()).toEqual([]);
    expect(h.unseen.get(h.session.sessionId)).toBeUndefined();
    expect(h.events().map(event => event.type)).toEqual([
      'connected',
      'assistant_delta',
      'user',
      'sent',
      'turn_end',
      'ended'
    ]);
    expect(h.events().at(-1)).toMatchObject({outcome: 'done', summary: '已汇报，补测试的要求已转达'});
    expect(h.calls.history()).toEqual([
      expect.objectContaining({
        sessionId: h.session.sessionId,
        outcome: 'done',
        model: 'faux/call',
        sessionFile: '/calls/call.jsonl',
        sent: ['请补一个单元测试']
      })
    ]);
  });

  it('keeps the result unseen after "later", a hang-up or a lost client', async () => {
    const h = await serviceHarness();
    h.finish();
    await waitFor(() => h.calls.views().length === 1);
    await h.calls.answer(h.calls.views()[0].id, 'phone');
    h.fake.created[0].options.tools.endCall('later', '稍后再看');
    h.fake.created[0].emit({type: 'turn_end'});
    await waitFor(() => !h.calls.views().length);
    expect(h.unseen.get(h.session.sessionId)).toBeDefined();

    const {callId, model} = await h.calls.request(h.session.sessionId, 'phone');
    expect(model).toBe('faux/call');
    await h.calls.hangup(callId, 'phone');
    expect(h.fake.created[1].disposed).toBe(true);
    await h.calls.request(h.session.sessionId, 'phone');
    h.calls.ownerGone('phone');
    await waitFor(() => h.fake.created[2].disposed);
    expect(h.unseen.get(h.session.sessionId)).toBeDefined();
    expect(h.calls.history().map(call => call.outcome)).toEqual(['hangup', 'hangup', 'later']);
  });

  it('marks only the reported result seen; one that finished during the call rings afterwards', async () => {
    const h = await serviceHarness();
    h.finish('第一轮完成');
    await waitFor(() => h.calls.views().length === 1);
    await h.calls.answer(h.calls.views()[0].id, 'phone');
    // The user had the Agent do something small, and it finished before the goodbye.
    await new Promise(resolve => setTimeout(resolve, 5));
    h.finish('补充的测试也加好了');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(h.calls.views().map(call => call.state)).toEqual(['active']);
    h.fake.created[0].options.tools.endCall('done', '已汇报');
    h.fake.created[0].emit({type: 'turn_end'});
    await waitFor(() => h.fake.created[0].disposed);
    expect(h.unseen.get(h.session.sessionId)?.preview).toBe('补充的测试也加好了');
    await waitFor(() => h.calls.views().length === 1);
    expect(h.calls.views()[0]).toMatchObject({state: 'queued', result: {preview: '补充的测试也加好了'}});
  });

  it('hangs up the client’s own call while it is still connecting, before its id is known', async () => {
    let connect!: () => void;
    const fake = fakeConversations();
    const h = await serviceHarness({
      factory: async options => {
        await new Promise<void>(resolve => (connect = resolve));
        return fake.factory(options);
      }
    });
    await h.calls.hangup('', 'phone'); // Nothing to hang up: no error.
    const requested = h.calls.request(h.session.sessionId, 'phone');
    await waitFor(() => connect);
    await h.calls.hangup('', 'phone');
    expect(h.calls.views()).toEqual([]);
    connect();
    await requested;
    expect(fake.created[0].disposed).toBe(true);
    // The line is free again.
    connect = undefined as any;
    const again = h.calls.request(h.session.sessionId, 'phone');
    await waitFor(() => connect);
    connect();
    await again;
    expect(h.calls.views('phone')[0]).toMatchObject({state: 'active', mine: true});
  });

  it('fails to connect, and says why, when Pi refuses the first turn', async () => {
    const fake = fakeConversations();
    const h = await serviceHarness({
      factory: async options => {
        const conversation = await fake.factory(options);
        conversation.send = async () => {
          throw new Error('No API key found for x');
        };
        return conversation;
      }
    });
    h.finish();
    await waitFor(() => h.calls.views().length === 1);
    const [{id}] = h.calls.views();
    await expect(h.calls.answer(id, 'phone')).rejects.toThrow('No API key found for x');
    expect(fake.created[0].disposed).toBe(true);
    // Nothing announced the call as connected; the failure travels in the reply (and as ended).
    expect(h.events()).toEqual([{type: 'ended', outcome: 'failed', reason: 'No API key found for x'}]);
    expect(h.calls.views()[0]).toMatchObject({id, state: 'queued', mine: false});
    // A call asked for by hand is dropped instead.
    h.calls.decline(id);
    await expect(h.calls.request(h.session.sessionId, 'phone')).rejects.toThrow('No API key found for x');
    expect(h.calls.views()).toEqual([]);
  });

  it('allows one connected call at a time and puts a failed automatic call back in the queue', async () => {
    let attempt = 0;
    const fake = fakeConversations();
    const h = await serviceHarness({
      factory: async options => {
        if (attempt++ === 0)
          throw Object.assign(new Error('model missing'), {code: 'CALL_MODEL_UNAVAILABLE'});
        return fake.factory(options);
      }
    });
    h.finish();
    await waitFor(() => h.calls.views().length === 1);
    const [{id}] = h.calls.views();
    await expect(h.calls.answer(id, 'phone')).rejects.toThrow('model missing');
    expect(h.events().at(-1)).toMatchObject({type: 'ended', outcome: 'failed', reason: 'model missing'});
    expect(h.calls.views()[0]).toMatchObject({id, state: 'queued'});
    await h.calls.answer(id, 'phone');
    await expect(h.calls.request(h.session.sessionId, 'computer')).rejects.toMatchObject({code: 'CALL_BUSY'});
    // A new run withdraws only queued calls; the connected one goes on.
    h.unseen.handleAgentEvent(h.session.sessionId, {type: 'agent_start'});
    expect(h.calls.views()[0].state).toBe('active');
  });

  it('validates settings and forgets queued calls when switched off', async () => {
    const h = await serviceHarness();
    expect(() => h.calls.updateSettings({thinkingLevel: 'max'})).toThrow(/thinkingLevel/);
    expect(() => h.calls.updateSettings({model: {provider: 'x'}})).toThrow(/model/);
    h.finish();
    await waitFor(() => h.calls.views().length === 1);
    h.calls.updateSettings({enabled: false});
    expect(h.calls.views()).toEqual([]);
    expect(h.metadata.getSetting('agentCalls')).toMatchObject({enabled: false});
  });
});

describe('Pi call conversation', () => {
  it('runs a separate session with the call prompt, read-only tools and the call tools', async () => {
    const dir = tempDir('pi2web-call-session-');
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const model = faux.getModel() as any;
    let context: any;
    faux.setResponses([
      ctx => {
        context = ctx;
        return fauxAssistantMessage([
          fauxText('登录页的会话来电，已经修好了。'),
          fauxToolCall('end_call', {outcome: 'done', summary: '已汇报'})
        ]);
      },
      fauxAssistantMessage('')
    ]);
    const ended = vi.fn();
    const conversation = await createPiCallConversation({
      cwd: dir,
      sessionDir: path.join(dir, 'calls'),
      sessionName: '来电汇报 · 登录页',
      model: {provider: model.provider, modelId: model.id},
      thinkingLevel: 'high',
      tools: {readSession: vi.fn(), sendToSession: vi.fn(), endCall: ended},
      runtime: {modelRuntime, settingsManager: SettingsManager.inMemory({}), agentDir: dir}
    });
    cleanups.push(() => conversation.dispose());
    const events: ConversationEvent[] = [];
    conversation.subscribe(event => events.push(event));
    await conversation.send('简报');
    await waitFor(() => events.some(event => event.type === 'turn_end'));

    expect(getCurrentSystemPrompt(context.messages)).toContain(CALL_SYSTEM_PROMPT.slice(0, 40));
    expect(getCurrentSystemPrompt(context.messages)).not.toContain('AGENTS.md');
    expect(
      getCurrentTools(context.messages)
        .map(tool => tool.name)
        .sort()
    ).toEqual(['end_call', 'find', 'grep', 'ls', 'read', 'read_reported_session', 'send_to_session'].sort());
    expect(ended).toHaveBeenCalledWith('done', '已汇报');
    expect(
      events
        .filter(event => event.type === 'assistant_delta')
        .map((event: any) => event.delta)
        .join('')
    ).toBe('登录页的会话来电，已经修好了。');
    expect(conversation.model).toBe(`${model.provider}/${model.id}`);
    // The call has its own session file, outside the project's sessions.
    await waitFor(() => existsSync(path.join(dir, 'calls')) && readdirSync(path.join(dir, 'calls')).length);
    const file = readdirSync(path.join(dir, 'calls'))[0];
    expect(readFileSync(path.join(dir, 'calls', file), 'utf8')).toContain('来电汇报 · 登录页');
  });

  it('cannot start a call on a provider without login', async () => {
    const dir = tempDir('pi2web-call-session-');
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false
    });
    let model: any;
    for (const candidate of modelRuntime.getModels() as any[])
      if (
        !modelRuntime.hasConfiguredAuth(candidate.provider) &&
        (await modelRuntime.checkAuth(candidate.provider)) === undefined
      ) {
        model = candidate;
        break;
      }
    if (!model) return; // Every built-in provider has credentials in this environment.
    // Pi refuses when the model is set or, at the latest, when the first turn starts: either way the
    // call fails to connect, with the reason.
    const connect = async () => {
      const conversation = await createPiCallConversation({
        cwd: dir,
        sessionDir: path.join(dir, 'calls'),
        sessionName: 'x',
        model: {provider: model.provider, modelId: model.id},
        thinkingLevel: 'off',
        tools: {readSession: vi.fn(), sendToSession: vi.fn(), endCall: vi.fn()},
        runtime: {modelRuntime, settingsManager: SettingsManager.inMemory({}), agentDir: dir}
      });
      cleanups.push(() => conversation.dispose());
      await conversation.send('简报');
    };
    await expect(connect()).rejects.toThrow(/API key|Authentication/);
  });

  it('refuses a model Pi does not know', async () => {
    const dir = tempDir('pi2web-call-session-');
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(dir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false
    });
    modelRuntime.registerNativeProvider(fauxProvider().provider);
    await expect(
      createPiCallConversation({
        cwd: dir,
        sessionDir: path.join(dir, 'calls'),
        sessionName: 'x',
        model: {provider: 'nope', modelId: 'missing'},
        thinkingLevel: 'off',
        tools: {readSession: vi.fn(), sendToSession: vi.fn(), endCall: vi.fn()},
        runtime: {modelRuntime, settingsManager: SettingsManager.inMemory({}), agentDir: dir}
      })
    ).rejects.toMatchObject({code: 'CALL_MODEL_UNAVAILABLE'});
  });
});

class ControlledBackend extends MockBackend {
  publish!: (event: AgentEvent) => void;
  override subscribe(listener: (event: AgentEvent) => void) {
    this.publish = listener;
    return super.subscribe(listener);
  }
}

describe('archiving a session', () => {
  it('ends its call and forgets its unseen result, also when another session archives it', async () => {
    const dir = tempDir('pi2web-calls-archive-');
    await mkdir(path.join(dir, 'w'));
    const workspaces = new WorkspaceStore(),
      workspace = workspaces.add('w', path.join(dir, 'w'));
    let backend!: ControlledBackend;
    const sessions = new Sessions(
      workspaces,
      (cwd, options) => (backend = new ControlledBackend(cwd, options))
    );
    const fake = fakeConversations();
    const server = new RemotePiServer({
      port: 0,
      dataDir: path.join(dir, 'data'),
      workspaces,
      sessions,
      callConversationFactory: fake.factory,
      callRingDelayMs: 0
    });
    await server.auth.init();
    await server.start();
    cleanups.push(() => server.stop());
    server.calls.updateSettings({enabled: true});
    const session = await sessions.create(workspace.id);
    backend.publish({type: 'agent_start'});
    backend.publish({
      type: 'message_end',
      message: {role: 'assistant', content: [{type: 'text', text: 'done'}]}
    });
    backend.publish({type: 'agent_settled'});
    await waitFor(() => server.calls.views().length === 1);
    await server.calls.answer(server.calls.views()[0].id, 'phone');
    await server.crossAgentService.controlSession('lead-session-1', {
      sessionId: session.sessionId,
      action: 'archive'
    });
    await waitFor(() => fake.created[0].disposed);
    expect(server.unseen.all()).toEqual([]);
    expect(server.calls.history()[0]).toMatchObject({outcome: 'hangup', summary: 'Session 已被归档'});
  });
});

describe('calls over the WebSocket', () => {
  it('shows the queue to every client and the conversation only to the one that answered', async () => {
    const dir = tempDir('pi2web-calls-ws-');
    await mkdir(path.join(dir, 'w'));
    const workspaces = new WorkspaceStore(),
      workspace = workspaces.add('w', path.join(dir, 'w'));
    let backend!: ControlledBackend;
    const sessions = new Sessions(
      workspaces,
      (cwd, options) => (backend = new ControlledBackend(cwd, options))
    );
    const fake = fakeConversations();
    const server = new RemotePiServer({
      port: 0,
      dataDir: path.join(dir, 'data'),
      workspaces,
      sessions,
      callConversationFactory: fake.factory,
      callRingDelayMs: 0
    });
    const {token} = await server.auth.init(),
      address = await server.start();
    cleanups.push(() => server.stop());
    server.calls.updateSettings({enabled: true});
    const session = await sessions.create(workspace.id);
    const connect = async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v1/ws`, [`access-token.${token}`]);
      const frames: any[] = [];
      socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
      await new Promise(resolve => socket.once('open', resolve));
      socket.send(JSON.stringify({type: 'subscribe_all'}));
      await waitFor(() => frames.some(f => f.type === 'subscribed_all'));
      cleanups.push(() => void socket.terminate());
      return {socket, frames};
    };
    const phone = await connect(),
      computer = await connect();
    expect(phone.frames.find(f => f.type === 'call_queue')).toMatchObject({calls: [], replay: true});
    backend.publish({type: 'agent_start'});
    backend.publish({
      type: 'message_end',
      message: {role: 'assistant', content: [{type: 'text', text: 'done'}]}
    });
    backend.publish({type: 'agent_settled'});
    await waitFor(() => computer.frames.some(f => f.type === 'call_queue' && f.calls.length));
    const queued = computer.frames.findLast(f => f.type === 'call_queue').calls[0];
    expect(queued).toMatchObject({sessionId: session.sessionId, state: 'queued', mine: false});

    phone.socket.send(JSON.stringify({type: 'call_answer', callId: queued.id, requestId: 'r1'}));
    await waitFor(() => phone.frames.some(f => f.requestId === 'r1'));
    expect(phone.frames.find(f => f.requestId === 'r1')).toMatchObject({success: true});
    await waitFor(() => computer.frames.findLast(f => f.type === 'call_queue').calls[0]?.state === 'active');
    expect(phone.frames.findLast(f => f.type === 'call_queue').calls[0].mine).toBe(true);
    fake.created[0].emit({type: 'assistant_delta', delta: '你好'});
    await waitFor(() =>
      phone.frames.some(f => f.type === 'call_event' && f.event.type === 'assistant_delta')
    );
    expect(computer.frames.some(f => f.type === 'call_event')).toBe(false);
    for (const frame of [...phone.frames, ...computer.frames].filter(f => f.type.startsWith('call_')))
      expect(Check(schema, frame)).toBe(true);

    computer.socket.send(JSON.stringify({type: 'call_say', callId: queued.id, text: 'hi', requestId: 'r2'}));
    await waitFor(() => computer.frames.some(f => f.requestId === 'r2'));
    expect(computer.frames.find(f => f.requestId === 'r2')).toMatchObject({
      success: false,
      error: {code: 'CALL_NOT_OWNER'}
    });
    // Closing the page that answered ends the call.
    phone.socket.close();
    await waitFor(() => fake.created[0].disposed);
    await waitFor(() => !computer.frames.findLast(f => f.type === 'call_queue').calls.length);
  });
});
