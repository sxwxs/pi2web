(() => {
  'use strict';
  /**
   * "Agent 来电" in the browser: the queue of incoming calls, and the one call this page answered.
   *
   * The backend that owns the Agent runs the calling session and sends text. Speech stays on this
   * computer, like dictation: the local backend's Sotto recognises the microphone and speaks the
   * Agent's text. Turn-taking is half-duplex, so no echo cancellation is needed: while the Agent is
   * speaking the microphone sends silence, and a pause after a recognised sentence ends the user's turn.
   */
  const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);
  const CLAUSE_END = new Set(['，', ',', '、', '：', ':']);
  const CLOSING = new Set(['”', '’', '"', "'", '）', ')', '】', ']', '」']);

  /** Streamed text in speakable pieces: sentences, or clauses once a sentence runs long. */
  class SpeechChunker {
    constructor({clauseAfter = 24, maxChars = 90} = {}) {
      this.buffer = '';
      this.clauseAfter = clauseAfter;
      this.maxChars = maxChars;
    }
    add(delta) {
      this.buffer += delta;
      return this.take(false);
    }
    flush() {
      return this.take(true);
    }
    take(final) {
      const chunks = [];
      for (;;) {
        let cut = -1;
        for (let i = 0; i < this.buffer.length; i++) {
          const c = this.buffer[i];
          if (SENTENCE_END.has(c) || (i >= this.clauseAfter && CLAUSE_END.has(c))) {
            cut = i + 1;
            break;
          }
          // "word-count.ts" and "4.5" are not sentence ends; ". " and a final "." are.
          if (c === '.') {
            const next = this.buffer[i + 1];
            if (next === undefined && !final) break;
            if (next === undefined || /\s/.test(next)) {
              cut = i + 1;
              break;
            }
          }
        }
        if (cut < 0 && this.buffer.length >= this.maxChars) cut = this.maxChars;
        if (cut < 0 && final && this.buffer.trim()) cut = this.buffer.length;
        if (cut < 0) break;
        while (cut < this.buffer.length && CLOSING.has(this.buffer[cut])) cut++;
        const chunk = speakable(this.buffer.slice(0, cut));
        this.buffer = this.buffer.slice(cut);
        if (chunk) chunks.push(chunk);
      }
      return chunks;
    }
  }
  /** What a voice should read: no Markdown marks, code or links. Empty when nothing is pronounceable. */
  function speakable(text) {
    const value = String(text)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/https?:\/\/\S+/g, '链接')
      .replace(/[*_`#>|]/g, '')
      .replace(/^\s*[-+]\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
    return /[\p{L}\p{N}]/u.test(value) ? value : '';
  }

  /** Plays one sentence after another as Sotto streams 24 kHz PCM16; stop() cuts everything (barge-in). */
  class Speaker {
    constructor({context, synthesize, onError}) {
      this.context = context;
      this.synthesize = synthesize;
      this.onError = onError;
      this.queue = [];
      this.busy = false;
      this.nextTime = 0;
      this.sources = new Set();
      this.generation = 0;
      this.controller = null;
    }
    enqueue(text) {
      this.queue.push(text);
      void this.pump();
    }
    /** Talking, or about to: the microphone stays quiet until a short tail after the last sample. */
    get speaking() {
      return (
        this.busy ||
        this.queue.length > 0 ||
        (this.nextTime > 0 && this.context.currentTime < this.nextTime + 0.3)
      );
    }
    async pump() {
      if (this.busy) return;
      this.busy = true;
      const generation = this.generation;
      try {
        while (this.queue.length && generation === this.generation) {
          const text = this.queue.shift(),
            controller = (this.controller = new AbortController());
          try {
            const body = await this.synthesize(text, controller.signal);
            await this.play(body.getReader(), generation);
          } catch (error) {
            if (generation === this.generation && error?.name !== 'AbortError') this.onError(error);
          }
        }
      } finally {
        if (generation === this.generation) this.busy = false;
      }
    }
    async play(reader, generation) {
      let carry = null;
      for (;;) {
        const {done, value} = await reader.read();
        if (done || generation !== this.generation) break;
        let bytes = value;
        if (carry) {
          bytes = new Uint8Array(carry.length + value.length);
          bytes.set(carry);
          bytes.set(value, carry.length);
          carry = null;
        }
        const even = bytes.length & ~1;
        if (even < bytes.length) carry = bytes.slice(even);
        if (even) this.schedule(bytes.subarray(0, even));
      }
    }
    schedule(bytes) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        samples = new Float32Array(bytes.byteLength / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
      const buffer = this.context.createBuffer(1, samples.length, 24000);
      buffer.copyToChannel(samples, 0);
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      source.connect(this.context.destination);
      const start = Math.max(this.context.currentTime + 0.05, this.nextTime);
      source.start(start);
      this.nextTime = start + buffer.duration;
      this.sources.add(source);
      source.onended = () => this.sources.delete(source);
    }
    stop() {
      this.generation++;
      this.queue = [];
      this.busy = false;
      this.controller?.abort();
      for (const source of this.sources)
        try {
          source.stop();
        } catch {}
      this.sources.clear();
      this.nextTime = 0;
    }
    /** Resolves once everything queued has been heard (at most `limitMs`). */
    async drained(limitMs = 20000) {
      const until = Date.now() + limitMs;
      while (this.speaking && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  const TOOL_LABELS = {
    read_reported_session: '查看会话记录',
    send_to_session: '把消息发给会话',
    read: '查看文件',
    grep: '搜索文件',
    find: '查找文件',
    ls: '查看目录',
    end_call: '结束通话'
  };
  const OUTCOME_TEXT = {
    done: '通话结束，结果已标为已查看',
    later: '通话结束，结果留在「待查看」',
    hangup: '已挂断',
    failed: '接通失败'
  };
  /** After a recognised sentence, this much quiet ends the user's turn. */
  const END_OF_TURN_MS = 900;

  function createAgentCalls(host) {
    const $ = id => document.getElementById(id);
    const node = (tag, props = {}, ...children) => {
      const el = Object.assign(document.createElement(tag), props);
      el.append(...children);
      return el;
    };
    /** Calls per backend, as the server last listed them. */
    const queues = new Map();
    const announced = new Set();
    const pending = new Map();
    let sequence = 0,
      active = null,
      collapsed = false,
      ticker = null;

    function command(backendId, message) {
      return new Promise((resolve, reject) => {
        const requestId = `call-${++sequence}`,
          timer = setTimeout(() => {
            pending.delete(requestId);
            reject(Error('请求超时'));
          }, 90000);
        pending.set(requestId, {resolve, reject, timer});
        if (!host.send(backendId, {...message, requestId})) {
          clearTimeout(timer);
          pending.delete(requestId);
          reject(Error('Backend 未连接'));
        }
      });
    }
    /** Messages of the session socket that belong to calls; returns whether it was one. */
    function handleMessage(message) {
      if (message.type === 'command_result' && pending.has(message.requestId)) {
        const {resolve, reject, timer} = pending.get(message.requestId);
        pending.delete(message.requestId);
        clearTimeout(timer);
        if (message.success) resolve(message.data);
        else reject(Object.assign(Error(message.error?.message || '操作失败'), {code: message.error?.code}));
        return true;
      }
      if (message.type === 'call_queue') {
        setQueue(message.backendId, message.calls || [], message.replay === true);
        return true;
      }
      if (message.type === 'call_event') {
        onCallEvent(message.backendId, message.callId, message.event || {});
        return true;
      }
      return false;
    }
    const callKey = (backendId, id) => `${backendId}:${id}`;
    function setQueue(backendId, calls, replay) {
      const views = calls.map(call => ({
        ...call,
        backendId,
        sessionKey: host.keyOf(backendId, call.sessionId)
      }));
      queues.set(backendId, views);
      for (const call of views) {
        const key = callKey(backendId, call.id);
        if (call.state !== 'queued' || announced.has(key)) continue;
        announced.add(key);
        if (replay) continue;
        collapsed = false;
        host.notify(
          'Agent 来电',
          `${callName(call)} 完成了${call.result?.outcome === 'error' ? '（出错）' : ''}，接听听汇报`,
          `remote-pi-${call.sessionKey}`
        );
      }
      render();
    }
    /** The backend, or only its socket, went away: the server has ended this page's call with it. */
    function backendGone(backendId, reason = 'Backend 已断开，通话结束') {
      queues.delete(backendId);
      if (active?.backendId === backendId) cleanup(reason);
      render();
    }
    function callName(call) {
      const session = host.session(call.sessionKey);
      return session ? host.label(session) : call.sessionName || call.cwd || 'Session';
    }
    const incoming = () => [...queues.values()].flat().filter(call => call.state === 'queued');
    const busyElsewhere = () =>
      [...queues.values()].flat().some(call => call.state !== 'queued' && !call.mine);

    // ---- The call this page answered.
    function newActive(backendId, callId, sessionKey, name) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      return {
        backendId,
        callId,
        sessionKey,
        name,
        startedAt: Date.now(),
        lines: [],
        current: null,
        heard: [],
        partial: '',
        muted: false,
        thinking: true,
        ending: false,
        speech: host.speechBackend(),
        context: Audio ? new Audio() : null,
        chunker: new SpeechChunker(),
        speaker: null,
        mic: null,
        endTimer: null,
        notice: ''
      };
    }
    async function begin(call, start) {
      if (active) return host.toast('已有通话进行中');
      // A queued call's id is known; a requested one learns it from the reply to its request.
      active = newActive(call.backendId, call.id ?? null, call.sessionKey, callName(call));
      const current = active;
      collapsed = false;
      if (current.context) await current.context.resume().catch(() => {});
      if (current.speech && current.context) {
        current.speaker = new Speaker({
          context: current.context,
          synthesize: (text, signal) => synthesize(current, text, signal),
          onError: error => note(current, `语音合成失败：${error.message}`)
        });
        // The first sentence of a voice loads its model (a few seconds): do it while the Agent thinks.
        void synthesize(current, '嗯。', new AbortController().signal)
          .then(body => body.cancel())
          .catch(() => {});
      } else
        current.notice = current.speech
          ? '浏览器不支持音频播放：以文字通话'
          : '本机 Sotto 未启用：以文字通话（在「配置 → 语音输入」中启用）';
      ticker = setInterval(renderActive, 500);
      render();
      try {
        await start(current);
      } catch (error) {
        // Only for the page's current call: one hung up or cut off before has been ended already, and an
        // id-less hang-up now would end the call that replaced it.
        if (active === current) {
          // The page gives up (say, a timeout); the server must not go on connecting a call nobody hears.
          // Without an id this ends only a call this page holds: a failed queued call stays queued.
          void command(current.backendId, {type: 'call_hangup'}).catch(() => {});
          cleanup(`接通失败：${error.message}`);
        }
        return;
      }
      current.connected = true;
      if (active === current && current.speaker)
        startMic(current).catch(error => {
          if (active === current) note(current, `麦克风不可用（${error.message}），可以打字`);
        });
    }
    function answer(call) {
      return begin(call, () => command(call.backendId, {type: 'call_answer', callId: call.id}));
    }
    /** Have a session call right now, whether or not its result is new. */
    function request(sessionKey) {
      if (!host.session(sessionKey)) return;
      const {backendId, remoteId} = host.splitKey(sessionKey);
      return begin({backendId, sessionKey, sessionId: remoteId}, async current => {
        const data = await command(backendId, {type: 'call_request', sessionId: remoteId});
        current.callId = data.callId;
        current.model ??= data.model;
      });
    }
    async function decline(call) {
      try {
        await command(call.backendId, {type: 'call_decline', callId: call.id});
      } catch (error) {
        host.toast(`拒接失败：${error.message}`);
      }
    }
    async function hangup() {
      const current = active;
      if (!current) return;
      cleanup();
      // Also while connecting, before the id is known: without one the server ends this page's own call.
      await command(current.backendId, {
        type: 'call_hangup',
        ...(current.callId ? {callId: current.callId} : {})
      }).catch(() => {});
    }
    function interrupt() {
      const current = active;
      if (!current?.callId) return;
      current.speaker?.stop();
      current.chunker = new SpeechChunker();
      endLine(current);
      void command(current.backendId, {type: 'call_interrupt', callId: current.callId}).catch(() => {});
    }
    async function say(text) {
      const current = active,
        value = String(text || '').trim();
      if (!current?.connected || !value) return;
      current.thinking = true;
      try {
        await command(current.backendId, {type: 'call_say', callId: current.callId, text: value});
      } catch (error) {
        if (active === current) note(current, `发送失败：${error.message}`);
      }
    }
    function onCallEvent(backendId, callId, event) {
      const current = active;
      // Until a requested call knows its id, nothing is its own: a late event of the previous call
      // (its "ended") must not be taken for it.
      if (!current || current.backendId !== backendId || !current.callId || current.callId !== callId) return;
      if (event.type === 'connected') {
        if (event.model) current.model = event.model;
      } else if (event.type === 'assistant_delta') {
        current.current ??= {who: 'agent', text: ''};
        if (!current.lines.includes(current.current)) current.lines.push(current.current);
        current.current.text += event.delta || '';
        for (const chunk of current.chunker.add(event.delta || '')) current.speaker?.enqueue(chunk);
      } else if (event.type === 'assistant_done') endLine(current);
      else if (event.type === 'tool') {
        endLine(current);
        note(current, `正在${TOOL_LABELS[event.name] || `使用 ${event.name}`}…`);
      } else if (event.type === 'turn_end') {
        endLine(current);
        current.thinking = false;
        if (event.error) note(current, `出错：${event.error}`);
      } else if (event.type === 'user') current.lines.push({who: 'me', text: event.text});
      else if (event.type === 'sent') {
        note(current, `已发给会话：${event.message}`);
        host.toast('已把你确认的消息发给会话');
      } else if (event.type === 'ended') {
        endLine(current);
        current.ending = true;
        note(
          current,
          event.reason
            ? `${OUTCOME_TEXT[event.outcome] || '通话结束'}：${event.reason}`
            : OUTCOME_TEXT[event.outcome] || '通话结束'
        );
        // Let the goodbye finish before the line goes quiet.
        void (current.speaker?.drained() ?? Promise.resolve()).then(() => {
          if (active === current)
            cleanup(event.outcome === 'failed' ? `接通失败：${event.reason || ''}` : '');
        });
      }
      renderActive();
    }
    function endLine(current) {
      for (const chunk of current.chunker.flush()) current.speaker?.enqueue(chunk);
      current.current = null;
    }
    function note(current, text) {
      current.lines.push({who: 'note', text});
      renderActive();
    }
    async function synthesize(current, text, signal) {
      const backend = current.speech;
      const response = await fetch(`${backend.base}/api/v1/speech`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(backend.token ? {authorization: `Bearer ${backend.token}`} : {})
        },
        body: JSON.stringify({text, ...(host.voice() ? {voice: host.voice()} : {})}),
        signal
      });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => ({}));
        throw Error(body.error?.message || `HTTP ${response.status}`);
      }
      return response.body;
    }

    // ---- Microphone → local Sotto, a turn per pause.
    async function startMic(current, attempt = 0) {
      if (!navigator.mediaDevices?.getUserMedia) throw Error('浏览器不支持麦克风');
      host.stopDictation();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true}
      });
      if (active !== current) return stream.getTracks().forEach(track => track.stop());
      // The call owns the microphone from here on, so every way it ends also releases it.
      const mic = (current.mic = {stream, socket: null, source: null, node: null, sink: null, closed: false});
      const context = current.context;
      try {
        if (context.audioWorklet && window.AudioWorkletNode)
          await context.audioWorklet.addModule('/voice-pcm.js');
      } catch (error) {
        if (current.mic === mic) closeMic(current);
        throw error;
      }
      if (active !== current || current.mic !== mic) return;
      const backend = current.speech,
        socket = (mic.socket = new WebSocket(
          backend.base.replace(/^http/, 'ws') + '/api/v1/transcribe/ws',
          backend.token ? ['access-token.' + backend.token] : []
        ));
      const send = buffer => {
        if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 500000) return;
        // Silence while the Agent talks: it must not hear itself, and Sotto keeps its stream.
        const quiet = current.muted || current.speaker?.speaking;
        socket.send(quiet ? new Float32Array(buffer.byteLength / 4).buffer : buffer);
      };
      socket.onmessage = event => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (active !== current) return;
        if (msg.type === 'ready') {
          socket.send(JSON.stringify({type: 'start', format: 'float32', sample_rate: context.sampleRate}));
          mic.source = context.createMediaStreamSource(stream);
          mic.sink = context.createGain();
          mic.sink.gain.value = 0;
          if (context.audioWorklet && window.AudioWorkletNode) {
            mic.node = new AudioWorkletNode(context, 'voice-pcm');
            mic.node.port.onmessage = e => e.data instanceof ArrayBuffer && send(e.data);
          } else {
            mic.node = context.createScriptProcessor(4096, 1, 1);
            mic.node.onaudioprocess = e => send(new Float32Array(e.inputBuffer.getChannelData(0)).buffer);
          }
          mic.source.connect(mic.node);
          mic.node.connect(mic.sink);
          mic.sink.connect(context.destination);
          current.listening = true;
          renderActive();
        } else if (msg.type === 'partial') {
          current.partial = String(msg.text || '');
          if (current.partial) clearTimeout(current.endTimer);
          renderActive();
        } else if (msg.type === 'final') {
          const text = String(msg.text || '').trim();
          current.partial = '';
          if (text) current.heard.push(text);
          clearTimeout(current.endTimer);
          if (current.heard.length) current.endTimer = setTimeout(() => endTurn(current), END_OF_TURN_MS);
          renderActive();
        } else if (msg.type === 'error') {
          const busy = /in use|demo/.test(String(msg.message));
          closeMic(current);
          // Dictation that was just stopped may still hold Sotto's single stream for a moment.
          if (busy && attempt < 3)
            setTimeout(() => active === current && startMic(current, attempt + 1).catch(() => {}), 1000);
          else note(current, `语音识别：${msg.message || '出错'}，可以打字`);
        }
      };
      socket.onclose = () => {
        if (active === current && current.mic === mic && !mic.closed) {
          closeMic(current);
          note(current, '语音识别连接已断开，可以打字');
        }
      };
    }
    function endTurn(current) {
      if (active !== current || current.partial) return;
      const text = current.heard.join('');
      current.heard = [];
      if (text) void say(text);
    }
    function closeMic(current) {
      const mic = current.mic;
      if (!mic) return;
      mic.closed = true;
      current.mic = null;
      current.listening = false;
      mic.stream.getTracks().forEach(track => track.stop());
      mic.source?.disconnect();
      mic.node?.disconnect();
      mic.sink?.disconnect();
      if (mic.socket && mic.socket.readyState <= WebSocket.OPEN) mic.socket.close();
    }
    function cleanup(message = '') {
      const current = active;
      if (!current) return;
      active = null;
      clearTimeout(current.endTimer);
      clearInterval(ticker);
      ticker = null;
      current.speaker?.stop();
      closeMic(current);
      void current.context?.close().catch(() => {});
      // The ended call's text box (and an unsent draft in it) must not carry over to the next call.
      $('callPanel')?.replaceChildren();
      if (message) host.toast(message);
      render();
    }

    // ---- View.
    const phase = current =>
      current.ending
        ? '正在结束'
        : !current.connected
          ? '正在接通…'
          : current.speaker?.speaking
            ? '正在说'
            : current.thinking
              ? '思考中…'
              : current.mic && current.listening
                ? current.muted
                  ? '已静音'
                  : current.partial || current.heard.length
                    ? '在听…'
                    : '请说'
                : '等你回复';
    const clock = ms => {
      const s = Math.max(0, Math.floor(ms / 1000));
      return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    };
    const button = (text, onclick, title = '', className = '') =>
      node('button', {type: 'button', textContent: text, title, onclick, className});
    function render() {
      const panel = $('callPanel'),
        pill = $('callPill');
      if (!panel) return;
      const calls = incoming();
      pill.hidden = !calls.length && !active;
      pill.textContent = active ? `📞 通话中` : `📞 ${calls.length}`;
      pill.classList.toggle('ringing', !active && calls.length > 0);
      panel.hidden = collapsed || (!calls.length && !active);
      // On a phone the pill floats and is only needed to reopen a collapsed panel.
      pill.dataset.panelOpen = String(!panel.hidden);
      if (panel.hidden) return;
      const head = node(
        'div',
        {className: 'call-head'},
        node('b', {textContent: active ? `📞 ${active.name}` : `📞 来电（${calls.length}）`}),
        button(
          '–',
          () => {
            collapsed = true;
            render();
          },
          '收起（来电保留在队列中）'
        )
      );
      const parts = [head];
      if (active) parts.push(activeView());
      const others = calls.filter(call => !active || call.sessionKey !== active.sessionKey);
      if (others.length) {
        if (active)
          parts.push(node('small', {className: 'call-sub', textContent: `还有 ${others.length} 个来电排队`}));
        for (const call of active ? [] : others) parts.push(incomingView(call));
      }
      if (!active && busyElsewhere())
        parts.push(node('small', {className: 'call-sub', textContent: '另一台设备正在通话，挂断后才能接听'}));
      // A queue update during the call must not lose what is being typed.
      const typing = $('callInput'),
        draft = typing?.value || '',
        focused = typing && document.activeElement === typing;
      panel.replaceChildren(...parts);
      const input = $('callInput');
      if (input) {
        input.value = draft;
        if (focused) input.focus();
      }
      renderActive();
    }
    function incomingView(call) {
      const preview = call.result?.preview || '';
      return node(
        'div',
        {className: `call-incoming${call.result?.outcome === 'error' ? ' call-error' : ''}`},
        node('div', {className: 'call-name', textContent: callName(call)}),
        preview ? node('div', {className: 'call-preview', textContent: preview}) : '',
        node(
          'div',
          {className: 'call-actions'},
          button('接听', () => void answer(call), '接听来电，听 Agent 汇报', 'call-answer'),
          button('拒接', () => void decline(call), '不接这通电话；结果仍在「待查看」'),
          button('打开会话', () => host.openSession(call.sessionKey), '直接查看会话（来电随之撤销）')
        )
      );
    }
    function activeView() {
      const current = active;
      const status = node('div', {className: 'call-status', id: 'callStatus'});
      const transcript = node('div', {className: 'call-transcript', id: 'callTranscript'});
      const input = node('input', {
        id: 'callInput',
        type: 'text',
        placeholder: current.mic ? '也可以打字' : '输入要说的话',
        autocomplete: 'off'
      });
      const form = node(
        'form',
        {
          className: 'call-say',
          onsubmit: event => {
            event.preventDefault();
            // Nobody to say it to yet: keep the draft.
            if (!active?.connected) return host.toast('还在接通，接通后再发送');
            const text = input.value;
            input.value = '';
            void say(text);
          }
        },
        input,
        button('发送', null)
      );
      form.lastChild.type = 'submit';
      const controls = node(
        'div',
        {className: 'call-actions'},
        button(
          current.muted ? '🎤 取消静音' : '🎤 静音',
          () => {
            current.muted = !current.muted;
            render();
          },
          '静音时麦克风只发送静音'
        ),
        button('打断', interrupt, '让 Agent 停下来，听你说'),
        button('打开会话', () => host.openSession(current.sessionKey)),
        button('挂断', () => void hangup(), '结束通话；结果仍在「待查看」', 'call-hangup')
      );
      return node('div', {className: 'call-active'}, status, transcript, form, controls);
    }
    function renderActive() {
      const current = active,
        status = $('callStatus'),
        transcript = $('callTranscript');
      if (!current || !status || !transcript) return;
      status.textContent = [
        clock(Date.now() - current.startedAt),
        phase(current),
        current.model,
        current.notice
      ]
        .filter(Boolean)
        .join(' · ');
      const input = $('callInput');
      if (input) input.placeholder = current.mic ? '也可以打字' : '输入要说的话';
      const follow = transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 8;
      const lines = current.lines.slice(-40).map(line =>
        node('div', {
          className: `call-line call-${line.who}`,
          textContent: line.who === 'me' ? `我：${line.text}` : line.who === 'agent' ? line.text : line.text
        })
      );
      const live = [...current.heard, current.partial].filter(Boolean).join('');
      if (live)
        lines.push(node('div', {className: 'call-line call-me call-live', textContent: `我：${live}…`}));
      transcript.replaceChildren(...lines);
      if (follow) transcript.scrollTop = transcript.scrollHeight;
    }
    function expand() {
      collapsed = false;
      render();
    }
    return {
      handleMessage,
      backendGone,
      request,
      expand,
      render,
      /**
       * From answer to hang-up the call holds the microphone and Sotto's single recognition stream,
       * including while the browser asks for microphone permission: dictation must wait.
       */
      micBusy: () => !!active,
      active: () => !!active
    };
  }
  window.RemotePiAgentCalls = {createAgentCalls, SpeechChunker, Speaker, speakable};
})();
