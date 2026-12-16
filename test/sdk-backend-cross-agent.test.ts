import {afterEach, expect, it} from 'vitest';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Type} from 'typebox';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Message
} from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition
} from '@earendil-works/pi-coding-agent';
import {SdkBackend, type CrossAgentSwitch} from '../src/sdk-backend.js';
import {
  CROSS_AGENT_GUIDELINES,
  CROSS_AGENT_TOOL_NAMES,
  createCrossAgentExtension,
  type CrossAgentToolBridge
} from '../src/cross-agent/pi-extension.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What a request offers the model: Pi declares tools and prompt sections in system messages. */
function offered(messages: Message[]) {
  const tools = new Set<string>(),
    sections: Record<string, string | null> = {};
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    Object.assign(sections, message.sections);
  }
  return {tools, rules: String(sections.rules ?? '')};
}
const crossAgentTools = (tools: Set<string>) => [...tools].filter(name => CROSS_AGENT_TOOL_NAMES.has(name));

/**
 * A real, persisted Pi session with the cross-agent extension and a scripted model. `work` is a tool
 * whose completion the test controls, so it can act while a run is between two model requests.
 */
async function open(dir: string, crossAgent: CrossAgentSwitch, sessionFile?: string) {
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false
  });
  modelRuntime.registerNativeProvider(faux.provider);
  let release!: () => void, started!: () => void;
  const toolStarted = new Promise<void>(resolve => (started = resolve)),
    gate = new Promise<void>(resolve => (release = resolve));
  const work = {
    name: 'work',
    label: 'Work',
    description: 'Do some work',
    parameters: Type.Object({}),
    async execute() {
      started();
      await gate;
      return {content: [{type: 'text', text: 'worked'}], details: {}};
    }
  } as unknown as ToolDefinition;
  const bridge = {listWorkspaces: () => [{id: 'ws-1', label: 'repo'}]} as unknown as CrossAgentToolBridge;
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      {
        name: 'pi2web-cross-agent',
        factory: createCrossAgentExtension('agent-a', bridge, () => crossAgent.enabled)
      }
    ]
  } as any);
  await resourceLoader.reload();
  const sessionDir = join(dir, 'sessions');
  const {session} = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model: faux.getModel(),
    sessionManager: sessionFile
      ? SessionManager.open(sessionFile, sessionDir, dir)
      : SessionManager.create(dir, sessionDir),
    settingsManager,
    resourceLoader,
    customTools: [work]
  });
  const backend = await SdkBackend.fromSession(session, 'agent-a', dir, crossAgent);
  cleanups.push(() => backend.dispose());
  const requests: ReturnType<typeof offered>[] = [];
  /** A scripted reply that records what its request offered. */
  const reply = (message: ReturnType<typeof fauxAssistantMessage>) => (context: {messages: Message[]}) => {
    requests.push(offered(context.messages));
    return message;
  };
  return {backend, session, faux, requests, reply, toolStarted, release};
}

it('offers the cross-agent tools from the next model request when switched on during a run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi2web-cross-agent-sdk-'));
  cleanups.push(() => rmSync(dir, {recursive: true, force: true}));
  const crossAgent = {enabled: false};
  const {backend, session, faux, requests, reply, toolStarted, release} = await open(dir, crossAgent);
  faux.setResponses([
    reply(fauxAssistantMessage(fauxToolCall('work', {}), {stopReason: 'toolUse'})),
    reply(fauxAssistantMessage(fauxToolCall('pi2web_list_workspaces', {}), {stopReason: 'toolUse'})),
    reply(fauxAssistantMessage(fauxText('done')))
  ]);
  const run = backend.prompt('start');
  await toolStarted;
  await backend.setCrossAgent(true); // The run is between its first and second model request.
  release();
  await run;

  expect(requests).toHaveLength(3);
  expect(requests[0].tools.has('work')).toBe(true);
  expect(crossAgentTools(requests[0].tools)).toEqual([]);
  expect(requests[0].rules).not.toContain(CROSS_AGENT_GUIDELINES[0]);
  expect(new Set(crossAgentTools(requests[1].tools))).toEqual(CROSS_AGENT_TOOL_NAMES);
  expect(requests[1].rules).toContain(CROSS_AGENT_GUIDELINES[0]);
  // The model could use one at once.
  const result = session.agent.state.messages.find(
    (message: any) => message.role === 'toolResult' && message.toolName === 'pi2web_list_workspaces'
  ) as any;
  expect(result.isError).toBe(false);
  expect(result.content[0].text).toContain('ws-1');

  // Off again: the next request no longer offers them.
  await backend.setCrossAgent(false);
  faux.setResponses([reply(fauxAssistantMessage(fauxText('ok')))]);
  await backend.prompt('again');
  expect(crossAgentTools(requests[3].tools)).toEqual([]);
  expect(requests[3].rules).not.toContain(CROSS_AGENT_GUIDELINES[0]);
});

it('follows the switch, not the transcript, when the session is opened again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi2web-cross-agent-sdk-'));
  cleanups.push(() => rmSync(dir, {recursive: true, force: true}));
  const first = await open(dir, {enabled: true});
  first.faux.setResponses([first.reply(fauxAssistantMessage(fauxText('hi')))]);
  await first.backend.prompt('hello');
  expect(crossAgentTools(first.requests[0].tools)).toHaveLength(CROSS_AGENT_TOOL_NAMES.size);
  const file = first.session.sessionFile!;
  await first.backend.dispose();

  // Turned off while unloaded: the transcript still declares the tools.
  const off = await open(dir, {enabled: false}, file);
  expect(crossAgentTools(new Set(off.session.getActiveToolNames()))).toEqual([]);
  off.faux.setResponses([off.reply(fauxAssistantMessage(fauxText('ok')))]);
  await off.backend.prompt('next');
  expect(crossAgentTools(off.requests[0].tools)).toEqual([]);
  await off.backend.dispose();

  const on = await open(dir, {enabled: true}, file);
  expect(new Set(crossAgentTools(new Set(on.session.getActiveToolNames())))).toEqual(CROSS_AGENT_TOOL_NAMES);
});
