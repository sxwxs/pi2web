import {describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../web/agent-call.js', import.meta.url), 'utf8');

class Element {
  children: any[] = [];
  textContent = '';
  value = '';
  hidden = false;
  dataset: Record<string, string> = {};
  id = '';
  className = '';
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  onclick?: () => unknown;
  onsubmit?: (event: any) => unknown;
  type = '';
  classList = {toggle: vi.fn()};
  constructor(public tagName: string) {}
  append(...nodes: any[]) {
    this.children.push(...nodes.filter(node => node !== ''));
  }
  replaceChildren(...nodes: any[]) {
    this.children = [];
    this.append(...nodes);
  }
  get lastChild() {
    return this.children.at(-1);
  }
  focus() {}
  all(): Element[] {
    return this.children.flatMap(child => (child instanceof Element ? [child, ...child.all()] : []));
  }
}
function load(extra: Record<string, unknown> = {}) {
  const window: any = {};
  const elements: Record<string, Element> = {callPanel: new Element('div'), callPill: new Element('button')};
  const document = {
    createElement: (tag: string) => new Element(tag),
    getElementById: (id: string) =>
      elements[id] ??
      Object.values(elements)
        .flatMap(el => el.all())
        .find(el => el.id === id) ??
      null,
    activeElement: null
  };
  runInNewContext(source, {
    window,
    document,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    ...extra
  });
  return {api: window.RemotePiAgentCalls, elements, window};
}
const texts = (el: Element): string[] =>
  el.all().flatMap(child => (child.textContent ? [child.textContent] : []));

describe('SpeechChunker', () => {
  it('speaks sentence by sentence, and long sentences clause by clause', () => {
    const {SpeechChunker} = load().api,
      chunker = new SpeechChunker();
    expect(chunker.add('登录页白屏的会话来电。问题已经')).toEqual(['登录页白屏的会话来电。']);
    expect(chunker.add('修好了！原因是 word-count.ts 里直接用了 Intl.Segmenter，Safari 15 不支持')).toEqual([
      '问题已经修好了！',
      '原因是 word-count.ts 里直接用了 Intl.Segmenter，'
    ]);
    // A short clause waits for the rest of its sentence.
    expect(chunker.add('，一用就抛异常')).toEqual([]);
    expect(chunker.flush()).toEqual(['Safari 15 不支持，一用就抛异常']);
  });

  it('drops Markdown, code and links, and pieces with nothing to say', () => {
    const {SpeechChunker, speakable} = load().api,
      chunker = new SpeechChunker();
    expect(speakable('**改动**：`npm test` 通过，见 https://x.y/z')).toBe('改动：npm test 通过，见 链接');
    expect(chunker.add('## 结果\n- 第一项\n---\n')).toEqual(['结果', '第一项']);
    expect(chunker.add('版本 4.5 已发布. Done')).toEqual(['版本 4.5 已发布.']);
    expect(chunker.flush()).toEqual(['Done']);
  });
});

describe('Speaker', () => {
  function audio() {
    const started: number[] = [];
    const context: any = {
      currentTime: 0,
      destination: {},
      createBuffer: (_channels: number, length: number, rate: number) => ({
        duration: length / rate,
        copyToChannel: vi.fn()
      }),
      createBufferSource: () => {
        const source: any = {connect: vi.fn(), stop: vi.fn(), start: (at: number) => started.push(at)};
        return source;
      }
    };
    return {context, started};
  }
  const pcm = (samples: number) => new Uint8Array(samples * 2);
  const body = (...chunks: Uint8Array[]) => ({
    getReader: () => ({
      read: async () =>
        chunks.length ? {done: false, value: chunks.shift()} : {done: true, value: undefined}
    })
  });

  it('plays sentences back to back as they stream, keeping odd bytes for the next chunk', async () => {
    const {api} = load(),
      {context, started} = audio();
    const synthesize = vi.fn(async (text: string) =>
      text === 'a' ? body(pcm(12000).subarray(0, 23999), pcm(1).subarray(0, 1)) : body(pcm(24000))
    );
    const speaker = new api.Speaker({context, synthesize, onError: vi.fn()});
    speaker.enqueue('a');
    speaker.enqueue('b');
    expect(speaker.speaking).toBe(true);
    await speaker.drained(1000);
    expect(synthesize.mock.calls.map(call => call[0])).toEqual(['a', 'b']);
    // 0.5 s, then the carried byte completes one more sample, then 1 s right after.
    expect(started[0]).toBeCloseTo(0.05);
    expect(started.at(-1)).toBeCloseTo(0.05 + 12001 / 24000);
  });

  it('stops everything on barge-in', async () => {
    const {api} = load(),
      {context} = audio();
    let abort: any;
    const synthesize = vi.fn(
      (_text: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          abort = () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'}));
          signal.addEventListener('abort', abort);
        })
    );
    const onError = vi.fn(),
      speaker = new api.Speaker({context, synthesize, onError});
    speaker.enqueue('a');
    speaker.enqueue('b');
    speaker.stop();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(speaker.speaking).toBe(false);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('call queue and a text call', () => {
  /** With `voice`, a local Sotto, a microphone whose worklet module loads when the test says so. */
  function controller({voice = false} = {}) {
    const track = {stop: vi.fn()};
    const worklet = {
      load: undefined as undefined | {resolve: () => void; reject: (error: Error) => void}
    };
    const sockets: any[] = [];
    class FakeSocket {
      static OPEN = 1;
      readyState = 0;
      close = vi.fn();
      constructor(public url: string) {
        sockets.push(this);
      }
    }
    const loaded = load(
      voice
        ? {
            navigator: {mediaDevices: {getUserMedia: vi.fn(async () => ({getTracks: () => [track]}))}},
            fetch: vi.fn(async () => {
              throw new Error('offline');
            }),
            WebSocket: FakeSocket
          }
        : {}
    );
    if (voice) {
      loaded.window.AudioWorkletNode = class {};
      loaded.window.AudioContext = class {
        currentTime = 0;
        sampleRate = 48000;
        audioWorklet = {
          addModule: () => new Promise<void>((resolve, reject) => (worklet.load = {resolve, reject}))
        };
        resume = async () => {};
        close = async () => {};
      };
    }
    const sent: any[] = [];
    const host = {
      send: vi.fn((backendId: string, message: any) => {
        sent.push({backendId, ...message});
        return true;
      }),
      speechBackend: () => (voice ? {base: 'http://local', token: ''} : null),
      voice: () => '',
      session: (key: string) =>
        key === 'bk:session-1' ? {sessionKey: key, sessionName: '登录页'} : undefined,
      keyOf: (backendId: string, id: string) => `${backendId}:${id}`,
      splitKey: (key: string) => ({backendId: key.split(':')[0], remoteId: key.split(':')[1]}),
      label: (session: any) => session.sessionName,
      openSession: vi.fn(),
      stopDictation: vi.fn(),
      toast: vi.fn(),
      notify: vi.fn()
    };
    const calls = loaded.api.createAgentCalls(host);
    const queued = {
      id: 'call-1',
      sessionId: 'session-1',
      state: 'queued',
      queuedAt: 1,
      result: {preview: '修好了'}
    };
    const reply = (requestId: string, data?: unknown) =>
      calls.handleMessage({type: 'command_result', requestId, success: true, data});
    const button = (text: string) => loaded.elements.callPanel.all().find(el => el.textContent === text)!;
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    return {...loaded, calls, host, sent, queued, reply, button, flush, track, worklet, sockets};
  }

  it('announces a new call once, not calls that were waiting before the page connected', () => {
    const h = controller();
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued], replay: true});
    expect(h.host.notify).not.toHaveBeenCalled();
    h.calls.handleMessage({
      type: 'call_queue',
      backendId: 'bk',
      calls: [h.queued, {...h.queued, id: 'call-2', sessionId: 'session-2', sessionName: 'Other'}]
    });
    h.calls.handleMessage({
      type: 'call_queue',
      backendId: 'bk',
      calls: [h.queued, {...h.queued, id: 'call-2'}]
    });
    expect(h.host.notify).toHaveBeenCalledOnce();
    expect(h.host.notify.mock.calls[0][1]).toContain('Other');
    expect(h.elements.callPanel.hidden).toBe(false);
    expect(h.elements.callPill.textContent).toBe('📞 2');
    expect(texts(h.elements.callPanel)).toContain('登录页');
  });

  it('answers, shows the conversation, sends what is typed, and closes when the call ends', async () => {
    const h = controller();
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
    const answer = h.elements.callPanel.all().find(el => el.textContent === '接听')!;
    const answered = answer.onclick!();
    expect(h.sent[0]).toMatchObject({backendId: 'bk', type: 'call_answer', callId: 'call-1'});
    h.calls.handleMessage({
      type: 'call_event',
      backendId: 'bk',
      callId: 'call-1',
      event: {type: 'connected', model: 'p/sonnet'}
    });
    h.reply(h.sent[0].requestId);
    await answered;
    for (const event of [
      {type: 'assistant_delta', delta: '登录页的会话来电，'},
      {type: 'assistant_delta', delta: '已经修好了。'},
      {type: 'assistant_done'},
      {type: 'turn_end'}
    ])
      h.calls.handleMessage({type: 'call_event', backendId: 'bk', callId: 'call-1', event});
    expect(texts(h.elements.callPanel)).toContain('登录页的会话来电，已经修好了。');
    expect(texts(h.elements.callPanel).join(' ')).toContain('本机 Sotto 未启用');
    const form = h.elements.callPanel.all().find(el => el.tagName === 'form')!;
    const input = h.elements.callPanel.all().find(el => el.id === 'callInput')!;
    input.value = '让它补个测试';
    form.onsubmit!({preventDefault: vi.fn()});
    expect(h.sent.at(-1)).toMatchObject({type: 'call_say', callId: 'call-1', text: '让它补个测试'});
    h.reply(h.sent.at(-1).requestId);
    h.calls.handleMessage({
      type: 'call_event',
      backendId: 'bk',
      callId: 'call-1',
      event: {type: 'user', text: '让它补个测试'}
    });
    expect(texts(h.elements.callPanel)).toContain('我：让它补个测试');
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: []});
    h.calls.handleMessage({
      type: 'call_event',
      backendId: 'bk',
      callId: 'call-1',
      event: {type: 'ended', outcome: 'done'}
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.calls.active()).toBe(false);
    expect(h.elements.callPanel.hidden).toBe(true);
  });

  it('hangs up a call that is still connecting: with its id when queued, without one when requested', async () => {
    const h = controller();
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
    void h.button('接听').onclick!();
    h.button('挂断').onclick!();
    expect(h.sent.at(-1)).toMatchObject({type: 'call_hangup', callId: 'call-1'});
    void h.calls.request('bk:session-1');
    await h.flush();
    h.button('挂断').onclick!();
    expect(h.sent.at(-1).type).toBe('call_hangup');
    expect(h.sent.at(-1).callId).toBeUndefined();
    expect(h.calls.active()).toBe(false);
  });

  it('counts a requested call’s events only from its own reply on, never a previous call’s', async () => {
    const h = controller();
    const event = (callId: string, value: any) =>
      h.calls.handleMessage({type: 'call_event', backendId: 'bk', callId, event: value});
    const first = h.calls.request('bk:session-1');
    const firstRequest = h.sent.at(-1).requestId;
    await h.flush();
    h.button('挂断').onclick!();
    const second = h.calls.request('bk:session-1');
    const secondRequest = h.sent.at(-1).requestId;
    // Late messages of the first call while the second one connects: its end, and its reply.
    event('call-A', {type: 'ended', outcome: 'hangup'});
    h.reply(firstRequest, {callId: 'call-A'});
    await first;
    await h.flush();
    expect(h.calls.active()).toBe(true);
    event('call-B', {type: 'assistant_delta', delta: '太早了'});
    h.reply(secondRequest, {callId: 'call-B', model: 'p/sonnet'});
    await second;
    event('call-A', {type: 'assistant_delta', delta: '不是这通'});
    event('call-B', {type: 'assistant_delta', delta: '第二通电话'});
    const shown = texts(h.elements.callPanel).join('\n');
    expect(shown).toContain('第二通电话');
    expect(shown).toContain('p/sonnet');
    expect(shown).not.toContain('不是这通');
  });

  it('keeps what was typed until the call is connected', async () => {
    const h = controller();
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
    const answered = h.button('接听').onclick!();
    const input = h.elements.callPanel.all().find(el => el.id === 'callInput')!;
    const form = h.elements.callPanel.all().find(el => el.tagName === 'form')!;
    input.value = '先别汇报，直接说结论';
    form.onsubmit!({preventDefault: vi.fn()});
    expect(input.value).toBe('先别汇报，直接说结论');
    expect(h.host.toast).toHaveBeenCalledWith('还在接通，接通后再发送');
    expect(h.sent.some(message => message.type === 'call_say')).toBe(false);
    h.reply(h.sent.find(message => message.type === 'call_answer').requestId);
    await answered;
    form.onsubmit!({preventDefault: vi.fn()});
    expect(h.sent.at(-1)).toMatchObject({type: 'call_say', callId: 'call-1', text: '先别汇报，直接说结论'});
  });

  it('starts a new call with an empty text box, not the last call’s unsent draft', async () => {
    const h = controller();
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
    const answered = h.button('接听').onclick!();
    h.reply(h.sent.find(message => message.type === 'call_answer').requestId);
    await answered;
    h.elements.callPanel.all().find(el => el.id === 'callInput')!.value = '给 A 的话';
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: []});
    h.calls.handleMessage({
      type: 'call_event',
      backendId: 'bk',
      callId: 'call-1',
      event: {type: 'ended', outcome: 'done'}
    });
    await h.flush();
    expect(h.elements.callPanel.hidden).toBe(true);
    void h.calls.request('bk:session-1');
    expect(h.elements.callPanel.all().find(el => el.id === 'callInput')!.value).toBe('');
  });

  it('hangs up its server-side call when the page gives up connecting (a timeout)', async () => {
    vi.useFakeTimers();
    try {
      const h = controller();
      h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
      const answered = h.button('接听').onclick!();
      await vi.advanceTimersByTimeAsync(90_000);
      await answered;
      expect(h.calls.active()).toBe(false);
      expect(h.host.toast).toHaveBeenCalledWith('接通失败：请求超时');
      // Without an id: whatever this page holds, but not the queued call itself.
      expect(h.sent.at(-1).type).toBe('call_hangup');
      expect(h.sent.at(-1).callId).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a call that was cut off end the call that replaced it', async () => {
    vi.useFakeTimers();
    try {
      const h = controller();
      h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
      const first = h.button('接听').onclick!();
      // The connection drops while the first call connects; its request is left waiting.
      h.calls.backendGone('bk', '连接已断开，通话已结束');
      await vi.advanceTimersByTimeAsync(10_000);
      // Reconnected, another call is answered and connects.
      h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [{...h.queued, id: 'call-2'}]});
      const second = h.button('接听').onclick!();
      h.reply(h.sent.filter(message => message.type === 'call_answer').at(-1).requestId);
      await second;
      // The first request times out now: it must leave the second call alone.
      await vi.advanceTimersByTimeAsync(90_000);
      await first;
      expect(h.calls.active()).toBe(true);
      expect(h.sent.some(message => message.type === 'call_hangup')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds the microphone against dictation from answer to hang-up, also while connecting', () => {
    const h = controller();
    h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
    expect(h.calls.micBusy()).toBe(false);
    void h.button('接听').onclick!();
    expect(h.calls.micBusy()).toBe(true);
    h.button('挂断').onclick!();
    expect(h.calls.micBusy()).toBe(false);
  });

  it('does not make the panel a live region: it redraws twice a second', () => {
    const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    expect(html).toMatch(/<div id="callPanel"[^>]*>/);
    expect(html.match(/<div id="callPanel"[^>]*>/)![0]).not.toContain('aria-live');
  });

  it('releases the microphone when its setup fails or the call ends during it', async () => {
    for (const ending of ['hang up', 'failure'] as const) {
      const h = controller({voice: true});
      h.calls.handleMessage({type: 'call_queue', backendId: 'bk', calls: [h.queued]});
      const answered = h.button('接听').onclick!();
      await h.flush();
      h.reply(h.sent.find(message => message.type === 'call_answer').requestId);
      await answered;
      await h.flush();
      expect(h.worklet.load).toBeDefined();
      if (ending === 'hang up') {
        h.button('挂断').onclick!();
        h.worklet.load!.resolve();
      } else h.worklet.load!.reject(new Error('module failed'));
      await h.flush();
      expect(h.track.stop).toHaveBeenCalled();
      expect(h.sockets).toHaveLength(0);
      if (ending === 'failure') expect(texts(h.elements.callPanel).join(' ')).toContain('麦克风不可用');
    }
  });

  it('drops the call when its backend disconnects, and refuses a second call', async () => {
    const h = controller();
    const first = h.calls.request('bk:session-1');
    expect(h.sent[0]).toMatchObject({type: 'call_request', sessionId: 'session-1'});
    await h.calls.request('bk:session-1');
    expect(h.host.toast).toHaveBeenCalledWith('已有通话进行中');
    h.reply(h.sent[0].requestId, {callId: 'call-9'});
    await first;
    expect(h.calls.active()).toBe(true);
    h.calls.backendGone('bk');
    expect(h.calls.active()).toBe(false);
    expect(h.host.toast).toHaveBeenCalledWith('Backend 已断开，通话结束');
  });
});
