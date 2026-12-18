import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';

export type VoiceConfig = {
  speechBaseUrl: string;
  speechApiKey?: string;
  sttModel?: string;
  ttsModel: string;
  ttsVoice: string;
  ttsFormat?: 'pcm' | 'mp3';
  summaryBaseUrl: string;
  summaryApiKey?: string;
  summaryModel: string;
  language?: string;
  maxInputChars?: number;
  /** Optional hard cap on summary tokens. Left unset by default: the prompt already bounds the length, and a low cap starves reasoning models. */
  maxOutputTokens?: number;
  /** Optional sampling temperature. Left unset by default because reasoning models reject it. */
  summaryTemperature?: number;
  sampleRate?: number;
  /** Whole-request timeout for transcription, summary, and speech calls. */
  requestTimeoutMs?: number;
};
export type VoiceEvent = {type: string; [key: string]: unknown};
export type VoiceSummaryInput = {
  userPrompt: string;
  finalOutput: string;
  sessionName?: string;
  setSessionName?: (name: string) => Promise<void> | void;
};
export type VoiceAgentContext = {
  sessionName?: string;
  setSessionName?: (name: string) => Promise<void> | void;
};
type Fetcher = typeof fetch;
const punctuation = new Set(['。', '！', '？', '!', '?', '.']);
const closing = new Set(['”', '’', '"', "'", '）', ')', '】', ']']);

export const endpoint = (base: string, path: string) =>
  `${base.replace(/\/$/, '')}${base.replace(/\/$/, '').endsWith('/v1') ? '' : '/v1'}${path}`;
export const authHeaders = (key?: string): Record<string, string> =>
  key ? {authorization: `Bearer ${key}`} : {};
const abortError = (error: unknown) => error instanceof Error && error.name === 'AbortError';
const timeoutError = (error: unknown) => error instanceof Error && error.name === 'TimeoutError';
/** Combines caller cancellation with a hard timeout so a stalled speech server cannot block the announcement queue forever. */
export const deadline = (ms: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

export function assistantText(message: unknown): string | undefined {
  if (typeof message === 'string') return message.trim() || undefined;
  if (!message || typeof message !== 'object') return;
  const value = message as any;
  if (value.role && value.role !== 'assistant') return;
  if (typeof value.content === 'string') return value.content.trim() || undefined;
  if (Array.isArray(value.content)) {
    const text = value.content
      .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
      .map((part: any) => part.text)
      .join('\n')
      .trim();
    return text || undefined;
  }
}

export function prepareSummaryInput(text: string, maxChars = 32000): string {
  let cleaned = text
    .replace(/```[\s\S]*?```/g, ' [代码已省略] ')
    .replace(/<details[\s\S]*?<\/details>/gi, ' [详细内容已省略] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '链接')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const head = Math.floor(maxChars * 0.375),
    tail = maxChars - head;
  cleaned = `${cleaned.slice(0, head)}\n\n[中间内容已省略]\n\n${cleaned.slice(-tail)}`;
  return cleaned;
}

export function clipSummaryField(text: string, maxChars: number): string {
  const normalized = text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  const head = Math.floor(maxChars * 0.375),
    tail = maxChars - head;
  return `${normalized.slice(0, head)}\n\n[中间内容已省略]\n\n${normalized.slice(-tail)}`;
}

export function prepareSummaryContext(input: VoiceSummaryInput, maxChars = 32000): string {
  const promptBudget = Math.max(1, Math.floor(maxChars * 0.4)),
    outputBudget = Math.max(1, maxChars - promptBudget);
  return JSON.stringify({
    userPrompt: clipSummaryField(input.userPrompt, promptBudget),
    piFinalOutput: prepareSummaryInput(input.finalOutput, outputBudget),
    sessionNeedsName: !input.sessionName?.trim()
  });
}

export function parseSummaryResult(text: string): {summary: string; sessionName?: string} {
  const trimmed = text.trim(),
    candidate = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let value: any;
  try {
    value = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{'),
      end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('Summary endpoint returned invalid JSON');
    try {
      value = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      throw new Error('Summary endpoint returned invalid JSON');
    }
  }
  const summary = typeof value?.summary === 'string' ? value.summary.trim() : '';
  if (!summary) throw new Error('Summary endpoint returned no summary');
  const rawName = typeof value?.sessionName === 'string' ? value.sessionName.trim() : '';
  const sessionName = rawName
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .slice(0, 60)
    .trim();
  return {summary, ...(sessionName ? {sessionName} : {})};
}

export function formatSpokenSummary(summary: string, sessionName: string | undefined, language = 'zh-CN') {
  const name = sessionName
    ?.replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .slice(0, 60)
    .trim();
  if (!name) return summary;
  return language.toLowerCase().startsWith('zh')
    ? `会话${name}已完成：${summary}`
    : `Session ${name} completed: ${summary}`;
}

export class SentenceChunker {
  private buffer = '';
  constructor(private maxChars = 100) {}
  add(delta: string) {
    this.buffer += delta;
    return this.consume(false);
  }
  close() {
    return this.consume(true);
  }
  private consume(final: boolean) {
    const chunks: string[] = [];
    while (this.buffer) {
      let cut = -1;
      for (let i = 0; i < this.buffer.length; i++)
        if (punctuation.has(this.buffer[i]) && i >= 3) {
          cut = i + 1;
          while (cut < this.buffer.length && closing.has(this.buffer[cut])) cut++;
          break;
        }
      if (cut < 0 && this.buffer.length >= this.maxChars) {
        const range = this.buffer.slice(0, this.maxChars + 1),
          fallback = Math.max(range.lastIndexOf('，'), range.lastIndexOf(','), range.lastIndexOf(' '));
        cut = fallback >= 8 ? fallback + 1 : this.maxChars;
      }
      if (cut < 0) {
        if (!final) break;
        cut = this.buffer.length;
      }
      const chunk = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (chunk) chunks.push(chunk);
    }
    return chunks;
  }
}

async function* sseText(response: Response): AsyncGenerator<string> {
  if (!response.body) throw new Error('Summary endpoint returned no response body');
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const {done, value} = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), {stream: !done});
    const records = buffer.split(/\r?\n\r?\n/);
    buffer = records.pop() ?? '';
    for (const record of records) {
      for (const line of record.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let parsed: any;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        const content = parsed?.choices?.[0]?.delta?.content;
        if (typeof content === 'string' && content) yield content;
        else if (Array.isArray(content))
          for (const part of content)
            if (part?.type === 'text' && typeof part.text === 'string') yield part.text;
      }
    }
    if (done) break;
  }
}

export class VoiceManager {
  private emitter = new EventEmitter();
  private lastAssistant = new Map<string, string>();
  private lastPrompt = new Map<string, string>();
  private active = new Map<string, AbortController>();
  private generations = new Map<string, number>();
  private announcementQueue = Promise.resolve();
  private closed = false;
  /** Some backends rename or reject optional sampling parameters; the working shape is learned once and reused. */
  private summaryParams: {
    temperature: boolean;
    tokenLimitField: 'max_tokens' | 'max_completion_tokens' | null;
  } = {temperature: true, tokenLimitField: 'max_tokens'};
  private readonly config: Required<
    Pick<VoiceConfig, 'language' | 'maxInputChars' | 'sampleRate' | 'ttsFormat' | 'requestTimeoutMs'>
  > &
    VoiceConfig;
  constructor(
    config: VoiceConfig,
    private fetcher: Fetcher = fetch
  ) {
    this.config = {
      language: 'zh-CN',
      maxInputChars: 32000,
      sampleRate: 24000,
      ttsFormat: 'pcm',
      requestTimeoutMs: 120000,
      ...config
    };
  }
  subscribe(listener: (sessionId: string, event: VoiceEvent) => void) {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
  capabilities() {
    return {tts: true, stt: !!this.config.sttModel};
  }
  recordUserPrompt(sessionId: string, prompt: string) {
    const value = prompt.trim();
    if (value) this.lastPrompt.set(sessionId, value);
  }
  private emit(sessionId: string, event: VoiceEvent) {
    this.emitter.emit('event', sessionId, event);
  }
  handleAgentEvent(
    sessionId: string,
    event: {type: string; [key: string]: unknown},
    context: VoiceAgentContext = {}
  ) {
    if (event.type === 'before_agent_start' && typeof event.prompt === 'string') {
      this.lastPrompt.set(sessionId, event.prompt);
      return;
    }
    if (event.type === 'message_end') {
      const text = assistantText(event.message);
      if (text) this.lastAssistant.set(sessionId, text);
      return;
    }
    if (event.type === 'agent_start') {
      if (typeof event.message === 'string') this.recordUserPrompt(sessionId, event.message);
      this.cancel(sessionId);
      return;
    }
    if (event.type === 'agent_settled') {
      const finalOutput = this.lastAssistant.get(sessionId),
        userPrompt = this.lastPrompt.get(sessionId) ?? '';
      this.lastAssistant.delete(sessionId);
      this.lastPrompt.delete(sessionId);
      // A run the user cancelled or safely paused has no result worth speaking (`aborted` / `paused`).
      if (finalOutput && event.aborted !== true && event.paused !== true)
        void this.announce(sessionId, {userPrompt, finalOutput, ...context});
    }
  }
  cancel(sessionId: string) {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
    const controller = this.active.get(sessionId);
    if (controller) {
      controller.abort();
      this.active.delete(sessionId);
      this.emit(sessionId, {type: 'voice_cancelled'});
    }
  }
  close() {
    this.closed = true;
    for (const id of [...new Set([...this.active.keys(), ...this.generations.keys()])]) this.cancel(id);
    this.emitter.removeAllListeners();
  }
  async transcribe(audio: Uint8Array, mimeType = 'audio/webm', filename = 'recording.webm') {
    if (!this.config.sttModel)
      throw Object.assign(new Error('Voice STT model is not configured'), {code: 'VOICE_STT_DISABLED'});
    const copy = new Uint8Array(audio.byteLength);
    copy.set(audio);
    const form = new FormData();
    form.append('file', new Blob([copy.buffer], {type: mimeType}), filename);
    form.append('model', this.config.sttModel);
    form.append('response_format', 'json');
    const response = await this.fetcher(endpoint(this.config.speechBaseUrl, '/audio/transcriptions'), {
      method: 'POST',
      signal: deadline(this.config.requestTimeoutMs),
      headers: authHeaders(this.config.speechApiKey),
      body: form
    }).catch(error => {
      throw timeoutError(error)
        ? Object.assign(
            new Error(`Speech transcription timed out after ${this.config.requestTimeoutMs} ms`),
            {code: 'VOICE_STT_FAILED'}
          )
        : error;
    });
    if (!response.ok)
      throw Object.assign(
        new Error(
          `Speech transcription failed (${response.status}): ${(await response.text()).slice(0, 500)}`
        ),
        {code: 'VOICE_STT_FAILED'}
      );
    const value: any = await response.json();
    const text = typeof value === 'string' ? value : value?.text;
    if (typeof text !== 'string')
      throw Object.assign(new Error('Speech transcription returned no text'), {code: 'VOICE_STT_FAILED'});
    return {text: text.trim(), language: value?.language};
  }
  async announce(sessionId: string, value: VoiceSummaryInput | string) {
    const input: VoiceSummaryInput = typeof value === 'string' ? {userPrompt: '', finalOutput: value} : value;
    this.cancel(sessionId);
    const generation = this.generations.get(sessionId)!;
    const job = this.announcementQueue.then(() =>
      this.closed || this.generations.get(sessionId) !== generation
        ? undefined
        : this.runAnnouncement(sessionId, input, generation)
    );
    this.announcementQueue = job.then(
      () => undefined,
      () => undefined
    );
    return job;
  }
  private async runAnnouncement(sessionId: string, input: VoiceSummaryInput, generation: number) {
    const controller = new AbortController(),
      playbackId = randomUUID();
    this.active.set(sessionId, controller);
    this.emit(sessionId, {
      type: 'voice_start',
      playbackId,
      encoding: this.config.ttsFormat === 'mp3' ? 'mp3' : 'pcm_s16le',
      sampleRate: this.config.sampleRate,
      channels: 1
    });
    let rawResult = '',
      spokenSummary = '';
    try {
      const summaryInput = prepareSummaryContext(input, this.config.maxInputChars);
      const response = await this.requestSummary(summaryInput, controller.signal);
      for await (const delta of sseText(response)) rawResult += delta;
      const result = parseSummaryResult(rawResult),
        sessionName = input.sessionName?.trim() || result.sessionName;
      spokenSummary = formatSpokenSummary(result.summary, sessionName, this.config.language);
      if (!input.sessionName?.trim() && result.sessionName && input.setSessionName) {
        try {
          await input.setSessionName(result.sessionName);
        } catch (error) {
          this.emit(sessionId, {
            type: 'voice_session_name_error',
            playbackId,
            message: (error as Error).message
          });
        }
      }
      this.emit(sessionId, {type: 'voice_summary_delta', playbackId, text: spokenSummary});
      const chunker = new SentenceChunker();
      for (const sentence of [...chunker.add(spokenSummary), ...chunker.close()])
        await this.speak(sessionId, playbackId, sentence, controller.signal);
      if (this.active.get(sessionId) === controller)
        this.emit(sessionId, {
          type: 'voice_end',
          playbackId,
          summary: spokenSummary,
          sessionName: result.sessionName
        });
    } catch (error) {
      if (!abortError(error) && this.active.get(sessionId) === controller) {
        this.emit(sessionId, {type: 'voice_error', playbackId, message: (error as Error).message});
        const fallback = this.config.language.toLowerCase().startsWith('zh')
          ? 'Agent 已完成，等待输入。'
          : 'The agent has finished and is ready for input.';
        if (!spokenSummary)
          try {
            this.emit(sessionId, {type: 'voice_summary_delta', playbackId, text: fallback});
            await this.speak(sessionId, playbackId, fallback, controller.signal);
            this.emit(sessionId, {type: 'voice_end', playbackId, summary: fallback});
          } catch {
            /* The text notification remains available when TTS also fails. */
          }
        else this.emit(sessionId, {type: 'voice_end', playbackId, summary: spokenSummary, partial: true});
      }
    } finally {
      if (this.active.get(sessionId) === controller) this.active.delete(sessionId);
      if (this.generations.get(sessionId) !== generation) controller.abort();
    }
  }
  /** Retries once per unsupported parameter so a strict model still produces a summary instead of failing the announcement. */
  private async requestSummary(summaryInput: string, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      const body: Record<string, unknown> = {
        model: this.config.summaryModel,
        stream: true,
        messages: [
          {role: 'system', content: this.summaryPrompt()},
          {role: 'user', content: summaryInput}
        ]
      };
      if (this.summaryParams.temperature && typeof this.config.summaryTemperature === 'number')
        body.temperature = this.config.summaryTemperature;
      if (this.summaryParams.tokenLimitField && this.config.maxOutputTokens)
        body[this.summaryParams.tokenLimitField] = this.config.maxOutputTokens;
      const response = await this.fetcher(endpoint(this.config.summaryBaseUrl, '/chat/completions'), {
        method: 'POST',
        signal: deadline(this.config.requestTimeoutMs, signal),
        headers: {'content-type': 'application/json', ...authHeaders(this.config.summaryApiKey)},
        body: JSON.stringify(body)
      });
      if (response.ok) return response;
      const detail = (await response.text()).slice(0, 500);
      if (response.status === 400 && attempt < 2 && this.relaxSummaryParams(detail)) continue;
      throw new Error(`Summary request failed (${response.status}): ${detail}`);
    }
  }
  private relaxSummaryParams(detail: string) {
    const text = detail.toLowerCase();
    if (!/unsupported|not supported|unrecognized|unknown|invalid/.test(text)) return false;
    let changed = false;
    if (this.summaryParams.temperature && text.includes('temperature')) {
      this.summaryParams.temperature = false;
      changed = true;
    }
    const field = this.summaryParams.tokenLimitField;
    if (field === 'max_tokens' && text.includes('max_tokens')) {
      this.summaryParams.tokenLimitField = text.includes('max_completion_tokens')
        ? 'max_completion_tokens'
        : null;
      changed = true;
    } else if (field === 'max_completion_tokens' && text.includes('max_completion_tokens')) {
      this.summaryParams.tokenLimitField = null;
      changed = true;
    }
    return changed;
  }
  private summaryPrompt() {
    const language = this.config.language.toLowerCase().startsWith('zh')
      ? '简体中文'
      : '与用户输入相同的主要语言';
    return `你负责把一次 Pi 编程任务压缩成准确、自然、可直接朗读的完成通知，并在需要时为 Session 命名。\n\n输入是一个 JSON 对象：\n- userPrompt：用户本轮真正想完成的任务。\n- piFinalOutput：Pi 最后一次回复，包含完成情况、改动、验证结果和后续事项。\n- sessionNeedsName：只有为 true 时才需要生成 Session 名称。\n\n先结合 userPrompt 判断目标，再以 piFinalOutput 为事实依据总结。不要把用户的要求误说成已经完成；没有明确证据时不要声称测试通过或任务成功。摘要使用${language}，写 2 到 4 个短句，最多 120 个中文字符或 70 个英文单词。优先交代：是否完成、最重要的结果或修改、测试/验证结果、失败原因，以及用户必须采取的下一步。省略代码、命令、URL、完整路径、哈希、冗长文件清单、日志和 Markdown；不要使用标题、列表、“总结如下”等套话。\n\n如果 sessionNeedsName 为 true，请根据 userPrompt 生成一个具体、简短、便于检索的名称：中文建议 6 到 18 个字，英文建议 3 到 8 个词；使用任务主题或目标，不写“新会话”“任务总结”等空泛名称，不带句号、引号、Emoji 或路径。如果 sessionNeedsName 为 false，sessionName 必须为 null。\n\n只输出一个合法 JSON 对象，不要输出 Markdown 代码块、解释或任何额外文字。有名称时使用 {"summary":"适合直接朗读的摘要","sessionName":"简短名称"}；无需命名时使用 {"summary":"适合直接朗读的摘要","sessionName":null}。summary 必须是 JSON 字符串，sessionName 必须是 JSON 字符串或 null。`;
  }
  private async speak(sessionId: string, playbackId: string, text: string, signal: AbortSignal) {
    const response = await this.fetcher(endpoint(this.config.speechBaseUrl, '/audio/speech'), {
      method: 'POST',
      signal: deadline(this.config.requestTimeoutMs, signal),
      headers: {'content-type': 'application/json', ...authHeaders(this.config.speechApiKey)},
      body: JSON.stringify({
        model: this.config.ttsModel,
        voice: this.config.ttsVoice,
        input: text,
        response_format: this.config.ttsFormat,
        sample_rate: this.config.sampleRate,
        stream_format: 'audio'
      })
    });
    if (!response.ok)
      throw new Error(
        `Speech synthesis failed (${response.status}): ${(await response.text()).slice(0, 500)}`
      );
    if (this.config.ttsFormat === 'mp3') {
      const audio = Buffer.from(await response.arrayBuffer());
      if (!audio.length) throw new Error('Speech synthesis returned no audio');
      this.emit(sessionId, {
        type: 'voice_audio_chunk',
        playbackId,
        encoding: 'mp3',
        audio: audio.toString('base64')
      });
      return;
    }
    if (!response.body) throw new Error('Speech synthesis returned no audio');
    const reader = response.body.getReader();
    let pending: Buffer | undefined;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const bytes = pending ? Buffer.concat([pending, Buffer.from(value)]) : Buffer.from(value);
      const evenLength = bytes.length & ~1;
      if (evenLength)
        this.emit(sessionId, {
          type: 'voice_audio_chunk',
          playbackId,
          sampleRate: this.config.sampleRate,
          audio: bytes.subarray(0, evenLength).toString('base64')
        });
      pending = evenLength < bytes.length ? Buffer.from(bytes.subarray(evenLength)) : undefined;
    }
    if (pending) throw new Error('Speech synthesis returned an incomplete PCM16 sample');
  }
}
