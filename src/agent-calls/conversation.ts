import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  type AgentSession,
  type ModelRuntime,
  type SettingsManager,
  type ToolDefinition
} from '@earendil-works/pi-coding-agent';
import {StringEnum} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {EventEmitter} from 'node:events';

/**
 * The calling Agent: its own Pi session that reports one finished session to the user by voice.
 * It only reads (the briefing, the reported session, files); the one thing it can do to the reported
 * session is pass on a message the user confirmed, exactly like typing it into the composer.
 */
export type CallOutcome = 'done' | 'later';
export type CallTools = {
  /** Read the reported session: a timeline page, or one item's body (orchestrator's read_session). */
  readSession: (input: {
    limit?: number;
    before?: string;
    itemId?: string;
    offset?: number;
  }) => Promise<unknown>;
  /** Pass a message to the reported session as the user's next prompt (queued if it is running). */
  sendToSession: (message: string) => Promise<string>;
  /** The Agent asks to hang up once it has said goodbye. */
  endCall: (outcome: CallOutcome, summary: string) => void;
};
/** What a call sends to the person on the phone; text only, speech is made by the browser. */
export type ConversationEvent =
  | {type: 'assistant_delta'; delta: string}
  | {type: 'assistant_done'}
  | {type: 'tool'; name: string; summary?: string}
  | {type: 'turn_end'; error?: string};
export interface CallConversation {
  readonly sessionFile?: string;
  readonly model?: string;
  /**
   * The briefing, then whatever the user says: a new turn, or steering while the Agent is busy.
   * Resolves once the turn is accepted; rejects if Pi refuses to start it.
   */
  send(text: string): Promise<void>;
  /** Stop what the Agent is saying or doing (barge-in). */
  interrupt(): Promise<void>;
  subscribe(listener: (event: ConversationEvent) => void): () => void;
  dispose(): Promise<void>;
}
export type ConversationOptions = {
  cwd: string;
  /** Where the call's own session file is written, away from every project's sessions. */
  sessionDir: string;
  sessionName: string;
  model: {provider: string; modelId: string} | null;
  thinkingLevel: string;
  tools: CallTools;
  /** Tests run the session on a scripted model. */
  runtime?: {modelRuntime: ModelRuntime; settingsManager: SettingsManager; agentDir: string};
};
export type ConversationFactory = (options: ConversationOptions) => Promise<CallConversation>;

export const CALL_SYSTEM_PROMPT = `你是 pi2web 的“来电汇报”助手：一个 AI 编程 Agent 刚结束了一轮工作，你正在给用户打电话，向用户汇报这个会话做了什么，并和用户讨论接下来怎么办。你不是那个编程 Agent，也不能修改代码或执行命令。

第一条用户消息是 pi2web 生成的来电简报，之后的用户消息是用户在电话里说的话，经过语音识别转成文字，可能有同音字、错别字或断句错误，请按上下文理解；实在听不懂时请用户再说一遍。

你说的每句话都会被语音合成后读给用户听，所以：
- 用口语，句子短，一次只说一两件事；不要使用 Markdown、标题、列表符号、表格、代码、命令、URL 和完整路径；文件只说文件名，数字说个大概即可。
- 不要复述简报原文，不要说“根据简报”。
- 默认使用简体中文；用户说别的语言时跟随用户。

开场：先用一句话说明是哪个会话来电，然后用两到四句话汇报：任务是否完成、最重要的结果或改动、验证情况（没有证据就不要说测试通过）、有没有需要用户决定或补充的信息。最后问用户有没有问题或要交代的事。

回答问题时以简报为准；简报里没有的细节，用 read_reported_session 查看原会话，必要时用 read、grep、find、ls 看文件。调用工具前先简短说一句，比如“我查一下”。

用户要让原来的 Agent 继续做事、补充信息或改变方向时：先把用户的意思整理成一条直接发给 Agent 的消息（用户的口吻，清楚完整），念给用户听并问“要我这样发过去吗？”。只有用户明确确认（例如“对”“发吧”“可以”）之后才调用 send_to_session；用户要修改就改好再确认一次。不要发送用户没有确认的内容。

结束：用户表示知道了、没有别的事或要挂电话时，简短道别，然后调用 end_call，outcome 为 done；用户说稍后再看、以后再处理时，outcome 为 later。发送消息后，如果用户没有别的事，也用 done 结束。`;

const asResult = (text: string, details: unknown = {}) => ({
  content: [{type: 'text' as const, text}],
  details
});

function callTools(tools: CallTools): ToolDefinition[] {
  return [
    {
      name: 'read_reported_session',
      label: 'Read Reported Session',
      description:
        'Read the session this call reports on. Without itemId: a page of its timeline (newest first page; pass `before` with the oldest item id to go back). With itemId: the full body of one item (paged by offset).',
      parameters: Type.Object(
        {
          limit: Type.Optional(Type.Number({description: 'Items per page, at most 80 (default 30)'})),
          before: Type.Optional(Type.String({description: 'Return items before this item id'})),
          itemId: Type.Optional(Type.String({description: 'Read the full body of this item'})),
          offset: Type.Optional(Type.Number({description: 'Character offset into the item body'}))
        },
        {additionalProperties: false}
      ),
      async execute(_id: string, input: any) {
        return asResult(JSON.stringify(await tools.readSession(input ?? {}), null, 2));
      }
    },
    {
      name: 'send_to_session',
      label: 'Send To Session',
      description:
        "Send a message to the reported session as the user's next prompt (queued as a follow-up if that Agent is still running). Only call this after you read the exact message to the user and the user explicitly confirmed it.",
      parameters: Type.Object(
        {message: Type.String({description: "The confirmed message, in the user's voice"})},
        {additionalProperties: false}
      ),
      async execute(_id: string, input: any) {
        const message = String(input?.message ?? '').trim();
        if (!message) throw new Error('message is empty');
        const disposition = await tools.sendToSession(message);
        return asResult(
          disposition === 'queued'
            ? 'Sent. The Agent is still running; the message waits for the current run.'
            : 'Sent. The Agent has started working on it.'
        );
      }
    },
    {
      name: 'end_call',
      label: 'End Call',
      description:
        'Hang up after you said goodbye. outcome "done": the user has taken note of the result (it will be marked as seen). "later": the user wants to look at it later (it stays unseen).',
      parameters: Type.Object(
        {
          outcome: StringEnum(['done', 'later'] as const),
          summary: Type.String({description: 'One sentence: what was reported and decided'})
        },
        {additionalProperties: false}
      ),
      async execute(_id: string, input: any) {
        tools.endCall(input?.outcome === 'later' ? 'later' : 'done', String(input?.summary ?? '').trim());
        return asResult('The call ends when you finish this turn. Do not say anything else.');
      }
    }
  ] as unknown as ToolDefinition[];
}

const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'];
const CALL_TOOLS = ['read_reported_session', 'send_to_session', 'end_call'];

class PiCallConversation implements CallConversation {
  private emitter = new EventEmitter();
  private disposed = false;
  /** A prompt was started and its run has not settled: Pi may not report streaming yet. */
  private running = false;
  private prompts = 0;
  constructor(private readonly session: AgentSession) {
    session.subscribe((event: any) => {
      if (this.disposed) return;
      if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta')
        this.emit({type: 'assistant_delta', delta: String(event.assistantMessageEvent.delta ?? '')});
      else if (event.type === 'message_end' && event.message?.role === 'assistant')
        this.emit({type: 'assistant_done'});
      else if (event.type === 'tool_execution_start')
        this.emit({type: 'tool', name: String(event.toolName ?? 'tool'), summary: toolTarget(event.args)});
      else if (event.type === 'agent_settled') {
        // The run is over before prompt() resolves; the user may answer right away.
        this.running = false;
        const last = session.state.messages.at(-1) as any;
        this.emit({
          type: 'turn_end',
          ...(last?.role === 'assistant' && last.stopReason === 'error'
            ? {error: String(last.errorMessage || 'Model request failed')}
            : {})
        });
      }
    });
  }
  get sessionFile() {
    return this.session.sessionFile;
  }
  get model() {
    const model = this.session.model as any;
    return model ? `${model.provider}/${model.id}` : undefined;
  }
  private emit(event: ConversationEvent) {
    this.emitter.emit('event', event);
  }
  subscribe(listener: (event: ConversationEvent) => void) {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
  async send(text: string) {
    if (this.running || this.session.isStreaming) {
      await this.session.steer(text);
      return;
    }
    this.running = true;
    const prompt = ++this.prompts;
    // Resolves once Pi has accepted the turn; a turn it refuses (no model, no login) rejects here.
    // Later failures end the turn with an error instead.
    await new Promise<void>((accepted, refused) => {
      let started = false;
      const start = () => {
        started = true;
        accepted();
      };
      this.session
        .prompt(text, {preflightResult: start})
        .then(start, error => {
          if (!started) refused(error);
          else if (!this.disposed) this.emit({type: 'turn_end', error: (error as Error).message});
        })
        .finally(() => {
          if (prompt === this.prompts) this.running = false;
        });
    });
  }
  interrupt() {
    return this.session.abort();
  }
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.emitter.removeAllListeners();
    await this.session.abort().catch(() => {});
    this.session.dispose();
  }
}

const toolTarget = (args: any) => {
  const value = args?.path ?? args?.pattern ?? args?.itemId ?? args?.message;
  return typeof value === 'string' ? value.slice(0, 120) : undefined;
};

export const createPiCallConversation: ConversationFactory = async options => {
  const agentDir = options.runtime?.agentDir ?? getAgentDir();
  // Nothing of the user's or the project's setup: no extensions, skills, templates or AGENTS.md.
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    ...(options.runtime ? {settingsManager: options.runtime.settingsManager} : {}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => CALL_SYSTEM_PROMPT,
    appendSystemPromptOverride: () => []
  });
  await resourceLoader.reload();
  const {session} = await createAgentSession({
    cwd: options.cwd,
    ...(options.runtime
      ? {
          agentDir,
          modelRuntime: options.runtime.modelRuntime,
          settingsManager: options.runtime.settingsManager
        }
      : {}),
    sessionManager: SessionManager.create(options.cwd, options.sessionDir),
    resourceLoader,
    tools: [...READ_ONLY_TOOLS, ...CALL_TOOLS],
    customTools: callTools(options.tools)
  });
  try {
    if (options.model) {
      const model = session.modelRuntime.getModel(options.model.provider, options.model.modelId);
      if (!model)
        throw Object.assign(
          new Error(`Call model ${options.model.provider}/${options.model.modelId} is not available in Pi`),
          {code: 'CALL_MODEL_UNAVAILABLE'}
        );
      await session.setModel(model, {persist: false});
    }
    if (!session.model)
      throw Object.assign(new Error('No Pi model is available for calls'), {code: 'CALL_MODEL_UNAVAILABLE'});
    const level = options.thinkingLevel as any;
    session.setThinkingLevel(
      level === 'off' || session.getAvailableThinkingLevels().includes(level) ? level : 'off'
    );
    session.setSessionName(options.sessionName);
    return new PiCallConversation(session);
  } catch (error) {
    session.dispose();
    throw error;
  }
};
