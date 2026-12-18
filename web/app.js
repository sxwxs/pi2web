(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const {
    BackendRegistry,
    createBackendId,
    resourceKey,
    splitResourceKey,
    normalizePath,
    isInsidePath,
    matchWorkspace
  } = window.RemotePiBackendState;
  const mentionPaths = window.MentionPath;
  const backendRegistry = new BackendRegistry(localStorage, location.origin);
  // The registry owns backend connections and their resource caches. This object
  // only keeps cross-backend UI selections and transient view state.
  const state = {
    backends: backendRegistry.items,
    backendFilter: localStorage.rpBackendFilter || '',
    sessionFilter: '',
    workspace: null,
    treePath: '.',
    filePath: null,
    fileOffset: 0,
    fileSize: 0,
    fileLimit: 64 * 1024,
    session: null,
    sessions: [],
    terminals: [],
    terminal: null,
    selectedKind: 'session',
    terminalWs: null,
    terminalEmulator: null,
    terminalAssetsPromise: null,
    terminalConnectAttempt: 0,
    fitAddon: null,
    resizeObserver: null,
    streams: new Map(),
    contextTarget: null,
    // The @ picker lists one directory (resolved, `/`-separated) of mentionBackendId; mentionOptions is
    // null until it loads. mentionDirText is the typed part before the name being completed.
    mentionDir: null,
    mentionBackendId: null,
    mentionDirText: '',
    mentionStart: null,
    mentionEnd: null,
    mentionOptions: null,
    mentionFiltered: [],
    mentionIndex: 0,
    mentionRequest: 0,
    extensionStatus: new Map(),
    widgets: new Map(),
    contexts: new Map(),
    mobileView: 'home',
    queues: new Map(),
    // Server-maintained activity of each busy session; idle ones are absent.
    activities: new Map(),
    // Timeline of the viewed session; see loadTimeline.
    timeline: null,
    timelineCache: new Map(),
    itemBodies: new Map(),
    // Cards of the message being streamed, and of running `!` commands, until they are recorded.
    liveCards: [],
    bashCards: new Map(),
    // Prompts shown before the server records them.
    optimistic: [],
    // Whether the transcript keeps to its newest output; see followLatest.
    followOutput: true,
    messagesScrollTop: 0,
    messagesHeight: 0,
    commands: [],
    commandsSessionKey: null,
    commandFiltered: [],
    commandIndex: 0,
    commandRequest: 0,
    // Composer history of the selected session's backend (texts, newest first) and the ↑/↓ position in it.
    promptHistory: {backendId: null, items: [], request: 0},
    historyNav: {index: -1, draft: ''},
    // Server-made follow-up advice of each session after its last run; see renderAdviceBar.
    advice: new Map(),
    // Active completion watches of each session with cross-agent communication on; see renderWatchBar.
    watches: new Map(),
    // Results of finished runs nobody has looked at yet (server-kept, shared by all devices).
    unseen: new Map(),
    // Unseen scheduled-task timeout alerts for the header badge.
    scheduleAlerts: [],
    followUpBackendId: null,
    followUpRequest: 0,
    callBackendId: null,
    callSettingsRequest: 0,
    // The template / history picker next to the composer.
    library: {
      tab: localStorage.rpLibraryTab === 'history' ? 'history' : 'templates',
      backendId: null,
      dir: '',
      templates: [],
      error: '',
      request: 0,
      filtered: [],
      index: 0
    },
    sessionPageSize: Number(localStorage.rpSessionPageSize || 10),
    sessionVisibleCount: Number(localStorage.rpSessionPageSize || 10),
    voiceEnabled: false,
    voiceSttEnabled: false,
    voicePlaybackEnabled: localStorage.rpVoicePlayback === 'true',
    // Per browser: 'enter' sends on Enter (Shift+Enter for a new line), 'ctrl-enter' on Ctrl/⌘+Enter.
    enterSendMode: localStorage.rpEnterSendMode === 'enter' ? 'enter' : 'ctrl-enter',
    voiceAudio: {
      context: null,
      nextTime: 0,
      playbackId: null,
      backendId: null,
      sources: new Set(),
      decodeChain: Promise.resolve(),
      generation: 0
    },
    mediaRecorder: null,
    voiceStream: null,
    voiceCorrection: null,
    voiceCorrectionBackendId: null,
    voiceCorrectionSettingsRequest: 0,
    mediaChunks: [],
    mediaStream: null,
    mediaTimer: null,
    mediaSessionKey: null,
    mediaBackendId: null,
    pendingTranscription: null,
    /** Messages that failed after the user switched away; restored when that session is selected again. */
    failedSends: new Map(),
    /** Lost acknowledgements are notices, not drafts to send again. Kept across focus snapshots. */
    uncertainSends: new Map(),
    mailBackendId: null,
    mailRequest: 0,
    sottoBackendId: null,
    sottoSettingsRequest: 0,
    mailNotificationsAvailable: false,
    mailSettings: {
      enabled: false,
      aggregationDelaySeconds: 0,
      includeResponse: true,
      includeSessionDetails: true
    }
  };
  $('pairBase').value = state.backends[0]?.base || location.origin;
  $('pairName').value = state.backends[0]?.name || '';

  const clean = normalizePath;
  const joinPath = (base, name) => (base === '.' ? name : `${base}/${name}`);
  const parentPath = value => {
    const p = value.split('/');
    p.pop();
    return p.join('/') || '.';
  };
  const absolutePath = relative => clean(`${state.workspace.rootPath}/${relative === '.' ? '' : relative}`);
  const isInside = isInsidePath;
  /** A cwd only belongs to a Workspace of the same Backend: the same path on two machines is two directories. */
  const ownsPath = (workspace, item) =>
    !!workspace &&
    workspace.backendId === item.backendId &&
    isInside(clean(item.cwd), clean(workspace.rootPath));
  const relativeTo = (file, dir) => (file === dir ? '.' : file.slice(dir.length + 1));
  const esc = value =>
    String(value ?? '').replace(
      /[&<>"']/g,
      c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]
    );
  const toast = text => {
    $('toast').textContent = text;
    $('toast').hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => ($('toast').hidden = true), 3000);
  };
  const backendOf = id => backendRegistry.find(id);
  // Must equal the server's PROTOCOL_VERSION (src/ws/session-socket.ts); test/web-protocol-version.test.ts checks it.
  const PROTOCOL_VERSION = 4;
  const connectedBackends = () => backendRegistry.connected();
  const primaryBackend = () => backendRegistry.primary();
  const hasConnection = () => connectedBackends().length > 0;
  const requireConnection = () => {
    if (!hasConnection()) {
      openPair(state.backends[0] || null);
      return false;
    }
    return true;
  };
  const mobileMedia = matchMedia('(max-width: 700px)');
  const isMobile = () => mobileMedia.matches;
  function setMobileView(view, {push = false, replace = false} = {}) {
    if (!['home', 'workspace', 'file', 'session'].includes(view)) view = 'home';
    const changed = state.mobileView !== view;
    state.mobileView = view;
    document.body.dataset.mobileView = view;
    $('workspaceHeading').textContent = view === 'home' ? 'Workspace' : state.workspace?.label || 'Workspace';
    $('mobileSessionActions').closest('.toolbar')?.classList.remove('actions-open');
    if (view === 'session') markViewedSeen();
    if (!isMobile()) return;
    const historyState = {...(history.state || {}), rpView: view};
    if (replace) history.replaceState(historyState, '');
    else if (push && (changed || history.state?.rpView !== view)) history.pushState(historyState, '');
  }
  const navigateMobile = view => {
    if (isMobile()) setMobileView(view, {push: true});
  };
  const mobileBack = fallback => {
    if (isMobile() && history.state?.rpView === state.mobileView && state.mobileView !== 'home')
      history.back();
    else setMobileView(fallback, {replace: true});
  };

  async function request(base, token, url, options = {}, onUnauthorized) {
    const headers = {
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
      ...(options.body ? {'Content-Type': 'application/json'} : {}),
      ...options.headers
    };
    const response = await fetch(base + url, {...options, headers});
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) onUnauthorized?.();
      const error = Error(body.error?.message || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return body.data;
  }
  async function backendRequiresAuth(base) {
    try {
      return (await request(base, '', '/health')).authRequired !== false;
    } catch (error) {
      if (error.status === 401) return true;
      if (error.status === 403)
        throw Error(
          '服务拒绝访问（403）：无认证服务默认仅允许本机访问；请检查服务地址、代理和 --no-auth 设置'
        );
      if (error.status === 404) throw Error('服务未提供 /health（404）：请检查地址和远端版本');
      if (error instanceof TypeError) throw Error('无法访问服务：请检查地址、网络及浏览器跨域限制（CORS）');
      throw error;
    }
  }
  async function requestBackend(backendId, url, options = {}) {
    const backend = backendOf(backendId);
    if (!backend) throw Error('Backend 不存在');
    if (backend.status !== 'connected') throw Error(`Backend「${backend.name || backendId}」未连接`);
    return request(backend.base, backend.token, url, options, () => {
      if (backend.status === 'connected')
        void deactivateBackend(backend, {status: 'error', error: '配对码无效或已失效'});
    });
  }
  const postBackend = (backendId, url, body = {}) =>
    requestBackend(backendId, url, {method: 'POST', body: JSON.stringify(body)});
  const requestSession = (sessionKey, suffix = '', options = {}) => {
    const {backendId, remoteId} = splitResourceKey(sessionKey);
    return requestBackend(backendId, `/api/v1/sessions/${encodeURIComponent(remoteId)}${suffix}`, options);
  };
  const postSession = (sessionKey, suffix = '', body = {}) =>
    requestSession(sessionKey, suffix, {method: 'POST', body: JSON.stringify(body)});

  function openPair(backend = null) {
    if ($('pairDialog').open) return;
    if ($('configDialog').open) $('configDialog').close();
    $('pairDialog').dataset.backendId = backend?.id || '';
    $('pairName').value = backend?.name || '';
    $('pairBase').value = backend?.base || location.origin;
    $('pairToken').value = backend?.token || '';
    if (!$('pairDialog').open) $('pairDialog').showModal();
  }
  function persistConnections() {
    backendRegistry.persist();
  }

  function updateHeaderStatus() {
    const connected = connectedBackends();
    const reconnecting = connected.some(backend => backend.reconnecting);
    if (!connected.length) {
      $('status').className = 'bad';
      $('status').textContent = '未配对';
      $('serverInfo').textContent = '';
      return;
    }
    $('status').className = 'ok';
    $('status').textContent =
      state.backends.length > 1 ? `已连接 ${connected.length}/${state.backends.length}` : '已配对';
    if (reconnecting) $('status').textContent += ' · 重连中';
    $('serverInfo').textContent = connected.map(backend => backend.name).join(' · ');
  }

  function closeBackendSocket(backend) {
    clearTimeout(backend.reconnectTimer);
    backend.manuallyClosed = true;
    backend.reconnecting = false;
    backend.ws?.close();
    backend.ws = null;
  }

  function clearWorkspaceSelection(backendId) {
    if (backendId && state.workspace?.backendId !== backendId) return;
    state.workspace = null;
    localStorage.removeItem('rpWorkspaceId');
    $('filePanel').hidden = true;
    $('tree').innerHTML = '<div class="muted">请添加 Workspace</div>';
    $('workspaceHeading').textContent = 'Workspace';
  }

  /**
   * Voice input belongs to the shared composer and the local speech backend, not to a session: only that
   * backend going away (or no `backendId`: everything) cancels it. The session's backend only supplies
   * correction context, which falls back to none when it cannot be read.
   */
  function cancelVoiceRecording(backendId) {
    state.voiceCorrection?.clear(backendId);
    if (state.voiceStream && (!backendId || state.voiceStream.transcribeBackendId === backendId))
      finishSottoStream(state.voiceStream, true);
    const pending = state.pendingTranscription;
    if (pending && (!backendId || pending.transcribeBackendId === backendId)) {
      state.pendingTranscription = null;
      pending.controller.abort();
      $('voiceInput').textContent = '🎙';
      $('voiceInput').disabled = false;
      $('voiceInput').title = '开始语音输入（Space；输入框内 Alt+Shift+V）';
    }
    if (!state.mediaSessionKey || (backendId && state.mediaBackendId !== backendId)) return;
    clearTimeout(state.mediaTimer);
    if (state.mediaRecorder) {
      state.mediaRecorder.onstop = null;
      if (state.mediaRecorder.state === 'recording') state.mediaRecorder.stop();
    }
    state.mediaStream?.getTracks().forEach(track => track.stop());
    state.mediaRecorder = null;
    state.mediaStream = null;
    state.mediaChunks = [];
    state.mediaSessionKey = null;
    state.mediaBackendId = null;
    $('voiceInput').textContent = '🎙';
    $('voiceInput').disabled = false;
    $('voiceInput').classList.remove('recording');
  }

  function clearSessionSelection(backendId) {
    cancelVoiceRecording(backendId);
    if (backendId && state.session?.backendId !== backendId) return;
    state.session = null;
    updateVoiceAvailability();
    state.timeline = null;
    sendFocus();
    localStorage.removeItem('rpSessionKey');
    $('sessionTitle').textContent = '请选择 Session';
    $('sessionStatus').textContent = '';
    $('sessionStateBadge').textContent = '未选择';
    $('sessionStateBadge').className = 'state-badge state-none';
    $('contextUsage').hidden = true;
    $('messages').innerHTML = '<div class="empty">选择或创建 Session 开始对话</div>';
    state.extensionStatus.clear();
    state.widgets.clear();
    renderExtensionStatus();
    renderWidgets();
    renderAdviceBar();
    renderWatchBar();
  }

  function clearTerminalSelection(backendId) {
    if (backendId && state.terminal?.backendId !== backendId) return;
    state.terminalConnectAttempt++;
    state.terminalWs?.close();
    state.terminalWs = null;
    state.terminal = null;
    localStorage.removeItem('rpTerminalId');
    if (state.selectedKind === 'terminal') {
      state.selectedKind = 'session';
      localStorage.rpSelectedKind = 'session';
      showSessionView();
    }
  }

  function deactivateBackendState(backend, status, error = '') {
    closeBackendSocket(backend);
    if (state.voiceAudio.backendId === backend.id) stopVoiceAudio();
    backendRegistry.deactivate(backend, status, error);
    // Its advice, watches, and schedule alerts come back on reconnect.
    for (const sessionKey of [...state.advice.keys()])
      if (splitResourceKey(sessionKey).backendId === backend.id) state.advice.delete(sessionKey);
    for (const sessionKey of [...state.watches.keys()])
      if (splitResourceKey(sessionKey).backendId === backend.id) state.watches.delete(sessionKey);
    for (const sessionKey of [...state.unseen.keys()])
      if (splitResourceKey(sessionKey).backendId === backend.id) state.unseen.delete(sessionKey);
    agentCalls.backendGone(backend.id);
    state.scheduleAlerts = state.scheduleAlerts.filter(alert => alert.backendId !== backend.id);
    renderScheduleBadge();
    clearWorkspaceSelection(backend.id);
    clearSessionSelection(backend.id);
    clearTerminalSelection(backend.id);
  }

  async function deactivateBackend(backend, {status = 'off', error = ''} = {}) {
    deactivateBackendState(backend, status, error);
    syncSessionLists();
    updateVoiceAvailability();
    updateHeaderStatus();
    renderBackendList();
    renderBackendFilter();
    await renderWorkspaces();
    await loadPrimaryMailSettings();
    updateConfigUi();
  }

  async function disconnectAll(reason = '已断开全部连接') {
    for (const backend of state.backends) deactivateBackendState(backend, 'off');
    clearWorkspaceSelection();
    clearSessionSelection();
    clearTerminalSelection();
    syncSessionLists();
    updateVoiceAvailability();
    updateHeaderStatus();
    renderBackendList();
    renderBackendFilter();
    await renderWorkspaces();
    await loadPrimaryMailSettings();
    updateConfigUi();
    if (reason) {
      $('status').className = 'bad';
      $('status').textContent = reason;
    }
  }

  function applyVoiceStatus(backend, statusInfo) {
    const voice = state.voiceStream;
    if (
      voice &&
      voice.transcribeBackendId === backend.id &&
      (!statusInfo.sottoStt?.enabled ||
        statusInfo.sottoStt.endpoint !== backend.statusInfo?.sottoStt?.endpoint)
    )
      finishSottoStream(voice, true);
    if (statusInfo.voiceCorrection) applyVoiceCorrectionSettings(backend, statusInfo.voiceCorrection);
    backend.statusInfo = statusInfo;
    backend.voiceEnabled = Boolean(statusInfo.voiceCapabilities?.tts ?? statusInfo.voiceEnabled);
    backend.voiceSttEnabled = Boolean(statusInfo.voiceCapabilities?.stt ?? statusInfo.voiceEnabled);
  }
  // The page is opened on the user's own pi2web server. Never route microphone audio to a remote Backend.
  function localBackend() {
    return (
      connectedBackends().find(backend => {
        if (backend.status !== 'connected') return false;
        try {
          const url = new URL(backend.base);
          return (
            url.origin === location.origin &&
            url.pathname === '/' &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash
          );
        } catch {
          return false;
        }
      }) || null
    );
  }
  function transcriptionBackend() {
    if (!state.session || backendOf(state.session.backendId)?.status !== 'connected') return null;
    const backend = localBackend();
    return backend?.voiceSttEnabled ? backend : null;
  }
  function updateVoiceAvailability() {
    const backends = connectedBackends();
    state.voiceEnabled = backends.some(backend => backend.voiceEnabled);
    state.voiceSttEnabled = Boolean(transcriptionBackend());
    $('voicePlayback').hidden = !state.voiceEnabled;
    // A recording in progress stays stoppable even when a new one could not be started.
    $('voiceInput').hidden = !state.voiceSttEnabled && !state.voiceStream && !state.mediaRecorder;
    $('voiceInput').title = '开始语音输入（Space；输入框内 Alt+Shift+V）';
    if (!state.voiceEnabled) stopVoiceAudio();
    updateVoiceButton();
  }
  async function connectBackend(entry, {confirmSave = true, pair = true} = {}) {
    const base =
      String(entry.base || '')
        .trim()
        .replace(/\/$/, '') || location.origin;
    let token = String(entry.token || '').trim();
    if (!token && (await backendRequiresAuth(base))) {
      if (pair) openPair(entry);
      throw Error('请先输入配对码');
    }

    const statusInfo = await request(base, token, '/api/v1/system/status');
    if (statusInfo.protocolVersion !== PROTOCOL_VERSION) {
      throw Error(`不支持的协议版本 ${statusInfo.protocolVersion}（需要 ${PROTOCOL_VERSION}）`);
    }
    const authRequired = statusInfo.authRequired !== false;
    if (!authRequired) token = '';

    let backend = backendOf(entry.id);
    if (!backend) {
      backend = backendRegistry.add({
        id: entry.id || createBackendId(),
        name: '',
        base: '',
        token: '',
        saved: false
      });
    }

    closeBackendSocket(backend);
    Object.assign(backend, {
      name: String(entry.name || '').trim() || base,
      base,
      token,
      status: 'connected',
      error: '',
      authRequired,
      serverInfo: `v${statusInfo.version} · Pi ${statusInfo.piVersion}`,
      reconnectAttempt: 0
    });
    applyVoiceStatus(backend, statusInfo);

    try {
      await refreshBackendData(backend);
    } catch (error) {
      if (backend.status !== 'error')
        await deactivateBackend(backend, {status: 'error', error: error.message});
      throw error;
    }

    if (entry.saved) backend.saved = true;
    if (
      confirmSave &&
      authRequired &&
      !backend.saved &&
      confirm(`是否将「${backend.name}」的配对码保存到浏览器本地存储？\n\n请仅在可信设备上保存。`)
    ) {
      backend.saved = true;
    }
    persistConnections();
    connectSocket(backend);
    updateVoiceAvailability();
    updateHeaderStatus();
    renderBackendList();
    renderBackendFilter();
    await renderWorkspaces();
    await restorePreviousSelection();
    await loadPrimaryMailSettings();
    updateConfigUi();
    return backend;
  }

  async function refreshBackendData(backend) {
    const [workspaces, sessions, terminals] = await Promise.all([
      requestBackend(backend.id, '/api/v1/workspaces'),
      requestBackend(backend.id, '/api/v1/sessions'),
      requestBackend(backend.id, '/api/v1/terminals')
    ]);
    if (backend.status !== 'connected') return;
    backend.workspaces = workspaces.map(workspace => ({
      ...workspace,
      backendId: backend.id,
      backendName: backend.name
    }));
    backend.sessions = sessions.map(session =>
      backendRegistry.stamp(backend, session, 'sessionId', 'sessionKey')
    );
    backend.terminals = terminals.map(terminal => backendRegistry.stamp(backend, terminal, 'terminalId'));
    syncSessionLists();
  }

  async function refreshBackendWorkspaces(backend) {
    const workspaces = await requestBackend(backend.id, '/api/v1/workspaces');
    if (backend.status !== 'connected') return;
    backend.workspaces = workspaces.map(workspace => ({
      ...workspace,
      backendId: backend.id,
      backendName: backend.name
    }));
  }

  async function restorePreviousSelection() {
    if (state.session || state.terminal) return;
    const terminal = state.terminals.find(item => item.terminalId === localStorage.rpTerminalId);
    const session = state.sessions.find(item => item.sessionKey === localStorage.rpSessionKey);
    if (localStorage.rpSelectedKind === 'terminal' && terminal) await selectTerminal(terminal, false);
    else if (session) await selectSession(session, false);
  }

  const visibleWorkspaces = () => backendRegistry.resources('workspaces', state.backendFilter);
  const workspaceKey = workspace => resourceKey(workspace.backendId, workspace.id);
  const workspaceLabel = workspace =>
    connectedBackends().length > 1 ? `${workspace.backendName} · ${workspace.label}` : workspace.label;
  async function renderWorkspaces() {
    const workspaces = visibleWorkspaces();
    $('workspaces').replaceChildren(
      ...workspaces.map(workspace => {
        const option = document.createElement('option');
        option.value = workspaceKey(workspace);
        option.textContent = `${workspaceLabel(workspace)} (${workspace.rootPath})`;
        return option;
      })
    );
    renderMobileWorkspaces();
    if (workspaces.length) {
      const wanted = state.workspace ? workspaceKey(state.workspace) : localStorage.rpWorkspaceId;
      const values = workspaces.map(workspaceKey);
      if (values.includes(wanted)) {
        $('workspaces').value = wanted;
        if (!state.workspace) await selectWorkspace();
      } else {
        $('workspaces').value = values[0];
        await selectWorkspace();
      }
    } else {
      clearWorkspaceSelection();
    }
  }
  function renderBackendFilter() {
    const select = $('backendFilter');
    if (!select) return;
    // Every saved Backend is listed, not only the connected ones: this also runs before the automatic
    // connections start, where dropping the filter of a still disconnected Backend would discard the
    // stored choice on every reload. Removing a Backend clears the filter where it is removed.
    select.replaceChildren(
      ...state.backends.map(backend => {
        const option = document.createElement('option');
        option.value = backend.id;
        option.textContent = backend.name || backend.base;
        return option;
      })
    );
    const all = document.createElement('option');
    all.value = '';
    all.textContent = '全部 Backend';
    select.prepend(all);
    select.value = state.backendFilter;
    select.hidden = state.backends.length < 2;
  }
  function renderBackendList() {
    const list = $('backendList');
    if (!list) return;
    list.replaceChildren(
      ...state.backends.map(backend => {
        const row = document.createElement('div');
        row.className = 'backend-row';
        const info = document.createElement('div');
        info.className = 'backend-row-info';
        const name = document.createElement('b');
        name.textContent = backend.name || backend.base;
        const detail = document.createElement('small');
        const statusText =
          backend.status === 'connected'
            ? backend.reconnecting
              ? '已连接 · 重连中'
              : `已连接 · ${backend.authRequired === false ? '无需认证 · ' : ''}${backend.serverInfo}`
            : backend.status === 'error'
              ? `连接失败 · ${backend.error || ''}`
              : '未连接';
        detail.textContent = `${backend.base} · ${statusText}`;
        info.append(name, detail);
        const actions = document.createElement('div');
        actions.className = 'backend-row-actions';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = backend.status === 'connected' ? '断开' : '连接';
        toggle.onclick = async () => {
          toggle.disabled = true;
          try {
            if (backend.status === 'connected') {
              await deactivateBackend(backend);
            } else {
              await connectBackend(backend, {confirmSave: false});
              toast(`已连接 ${backend.name}`);
            }
          } catch (error) {
            if (backend.status !== 'error')
              await deactivateBackend(backend, {status: 'error', error: error.message});
            toast(error.message);
          } finally {
            toggle.disabled = false;
          }
        };
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.textContent = '修改';
        edit.onclick = () => openPair(backend);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'danger-action';
        remove.textContent = '删除';
        remove.onclick = async () => {
          if (!confirm(`删除 backend「${backend.name}」？只影响这个页面，不会停止该机器上的服务。`)) return;
          const sessionKeys = backend.sessions.map(session => session.sessionKey);
          deactivateBackendState(backend, 'off');
          backendRegistry.remove(backend);
          persistConnections();
          for (const sessionKey of sessionKeys) sessionKeyboard.unbind(sessionKey);
          if (state.backendFilter === backend.id) {
            state.backendFilter = '';
            localStorage.removeItem('rpBackendFilter');
          }
          syncSessionLists();
          updateVoiceAvailability();
          updateHeaderStatus();
          renderBackendFilter();
          await renderWorkspaces();
          await loadPrimaryMailSettings();
          updateConfigUi();
          toast('已删除 backend');
        };
        actions.append(toggle, edit, remove);
        row.append(info, actions);
        return row;
      })
    );
  }

  async function refreshWs() {
    if (!requireConnection()) return;
    await Promise.allSettled(connectedBackends().map(refreshBackendWorkspaces));
    await renderWorkspaces();
  }
  function renderMobileWorkspaces() {
    $('mobileWorkspaces').replaceChildren(
      ...visibleWorkspaces().map(workspace => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'workspace-card';
        const name = document.createElement('b'),
          path = document.createElement('small');
        name.textContent = workspaceLabel(workspace);
        path.textContent = workspace.rootPath;
        button.append(name, path);
        button.onclick = async () => {
          try {
            $('workspaces').value = workspaceKey(workspace);
            await selectWorkspace();
            navigateMobile('workspace');
          } catch (error) {
            toast(error.message);
          }
        };
        return button;
      })
    );
  }
  async function selectWorkspace(selectedKey = $('workspaces').value) {
    const {backendId, remoteId} = splitResourceKey(selectedKey);
    state.workspace = backendOf(backendId)?.workspaces.find(workspace => workspace.id === remoteId) || null;
    if (!state.workspace) return;
    // A Backend filter can hide the owning Workspace from the picker; the selection still has to follow it.
    if ([...$('workspaces').options].some(option => option.value === selectedKey))
      $('workspaces').value = selectedKey;
    localStorage.rpWorkspaceId = selectedKey;
    state.treePath = '.';
    $('filePanel').hidden = true;
    $('workspaceHeading').textContent =
      isMobile() && state.mobileView !== 'home' ? workspaceLabel(state.workspace) : 'Workspace';
    await loadTree();
  }
  async function loadTree() {
    const workspace = state.workspace;
    const treePath = state.treePath;
    if (!workspace) return;
    $('treePath').textContent = absolutePath(treePath);
    try {
      const items = await requestBackend(
        workspace.backendId,
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/tree?path=${encodeURIComponent(treePath)}`
      );
      if (
        !state.workspace ||
        workspaceKey(state.workspace) !== workspaceKey(workspace) ||
        state.treePath !== treePath
      )
        return;
      $('tree').replaceChildren(
        ...items.map(item => {
          const el = document.createElement('div');
          el.className = `entry ${item.type === 'directory' ? 'dir' : 'file-entry'}`;
          el.textContent = `${item.type === 'directory' ? '📁' : '📄'} ${item.name}`;
          const relativePath = joinPath(treePath, item.name);
          el.onclick = () =>
            item.type === 'directory' ? openDirectory(relativePath) : openFile(relativePath, 0);
          const contextTarget = {relativePath, type: item.type};
          el.oncontextmenu = event => showContextMenu(event, contextTarget);
          enableLongPressMenu(el, event => showContextMenu(event, contextTarget));
          return el;
        })
      );
    } catch (error) {
      $('tree').textContent = error.message;
    }
  }
  async function openDirectory(relativePath) {
    state.treePath = relativePath;
    $('filePanel').hidden = true;
    await loadTree();
  }
  async function openFile(relativePath, offset, showView = true) {
    const workspace = state.workspace;
    if (!workspace) return;
    try {
      const file = await requestBackend(
        workspace.backendId,
        `/api/v1/workspaces/${encodeURIComponent(workspace.id)}/file?path=${encodeURIComponent(relativePath)}&offset=${offset}&limit=${state.fileLimit}`
      );
      if (!state.workspace || workspaceKey(state.workspace) !== workspaceKey(workspace)) return;
      state.filePath = relativePath;
      state.fileOffset = file.offset;
      state.fileSize = file.size;
      $('filePanel').hidden = false;
      $('fileName').textContent = relativePath;
      $('file').textContent = file.binary ? `[二进制文件，${file.size} bytes，无法预览]` : file.content;
      $('filePage').textContent =
        `${file.offset.toLocaleString()}–${Math.min(file.offset + file.limit, file.size).toLocaleString()} / ${file.size.toLocaleString()} bytes`;
      $('filePrev').disabled = file.offset <= 0;
      $('fileNext').disabled = file.binary || file.offset + file.limit >= file.size;
      if (showView) navigateMobile('file');
    } catch (error) {
      toast(error.message);
    }
  }
  function showContextMenu(event, target) {
    event.preventDefault();
    state.contextTarget = target;
    const isDirectory = target.type === 'directory';
    $('menuStartSession').hidden = !isDirectory;
    $('menuOpenTerminal').hidden = !isDirectory;
    const menu = $('contextMenu');
    menu.hidden = false;
    const margin = 8;
    menu.style.left = `${Math.max(margin, Math.min(event.clientX, innerWidth - menu.offsetWidth - margin))}px`;
    menu.style.top = `${Math.max(margin, Math.min(event.clientY, innerHeight - menu.offsetHeight - margin))}px`;
  }
  function enableLongPressMenu(element, openMenu) {
    let timer = null,
      pointerId = null,
      startX = 0,
      startY = 0,
      suppressClickUntil = 0;
    const cancel = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pointerId = null;
      element.classList.remove('long-press-pending');
    };
    element.classList.add('long-press-menu');
    element.addEventListener('pointerdown', event => {
      if (!isMobile() || event.pointerType === 'mouse' || event.button !== 0 || !event.isPrimary) return;
      cancel();
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      element.classList.add('long-press-pending');
      timer = setTimeout(() => {
        timer = null;
        suppressClickUntil = Date.now() + 700;
        element.classList.remove('long-press-pending');
        navigator.vibrate?.(15);
        openMenu({preventDefault() {}, stopPropagation() {}, clientX: startX, clientY: startY});
      }, 550);
    });
    element.addEventListener('pointermove', event => {
      if (event.pointerId === pointerId && Math.hypot(event.clientX - startX, event.clientY - startY) > 10)
        cancel();
    });
    element.addEventListener('pointerup', event => {
      if (event.pointerId === pointerId) cancel();
    });
    element.addEventListener('pointercancel', cancel);
    element.addEventListener('pointerleave', event => {
      if (event.pointerId === pointerId) cancel();
    });
    element.addEventListener(
      'click',
      event => {
        if (Date.now() < suppressClickUntil) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true
    );
  }
  function mentionContext() {
    const input = $('input'),
      end = input.selectionStart,
      before = input.value.slice(0, end),
      match = before.match(/(^|\s)@(?:"([^"]*)"?|([^\s]*))$/);
    if (!match) return null;
    const token = match[0].slice(match[1]?.length || 0),
      start = end - token.length,
      replacementEnd = end + (token.startsWith('@"') && input.value[end] === '"' ? 1 : 0);
    return {
      start,
      end,
      replacementEnd,
      queryStart: start + (token.startsWith('@"') ? 2 : 1),
      query: match[2] ?? match[3] ?? ''
    };
  }
  // Relative @ paths start at the session's cwd, because that is how the session reads them.
  const mentionBase = () => state.session?.cwd || (state.workspace ? absolutePath(state.treePath) : null);
  const mentionBackendId = () => state.session?.backendId || state.workspace?.backendId;
  /** A Workspace-relative path as the composer writes it after `@`. */
  function mentionValue(relativePath) {
    const base = mentionBase(),
      windows = mentionPaths.isWindowsPath(base),
      target = mentionPaths.resolveMentionDir(absolutePath(relativePath), base, windows);
    return mentionPaths.mentionText(target, base, windows) || '.';
  }
  /** Replace the @ token being typed (or insert at the caret) with `@value`; `close` ends it with a space. */
  function writeMention(value, close) {
    const input = $('input'),
      context = mentionContext(),
      from = state.mentionStart ?? context?.start ?? input.selectionStart,
      to = state.mentionEnd ?? context?.replacementEnd ?? input.selectionStart;
    const quoted = value.includes(' '),
      mention = `@${quoted ? `"${value}"` : value}`;
    input.setRangeText(`${mention}${close ? ' ' : ''}`, from, to, 'end');
    state.mentionStart = from;
    state.mentionEnd = from + mention.length;
    if (!close && quoted) input.setSelectionRange(state.mentionEnd - 1, state.mentionEnd - 1);
    input.focus();
    if (close) closeMention();
  }
  function insertMention(relativePath) {
    if (!state.workspace) return;
    state.mentionStart = null;
    state.mentionEnd = null;
    writeMention(mentionValue(relativePath), true);
  }
  function setMentionSelection(index) {
    const count = state.mentionFiltered.length;
    if (!count) {
      state.mentionIndex = 0;
      return;
    }
    state.mentionIndex = (index + count) % count;
    $('mentionItems')
      .querySelectorAll('.picker-item')
      .forEach((element, i) => element.classList.toggle('selected', i === state.mentionIndex));
    $('mentionItems').querySelector('.picker-item.selected')?.scrollIntoView({block: 'nearest'});
  }
  /**
   * Enter writes the chosen entry and ends the mention; Tab keeps it open and goes into a directory.
   * The typed directory part is kept as written (relative or absolute), only the name is completed.
   */
  function chooseMention(option, close) {
    if (!option) return;
    // To Windows a bare `d:` is the drive's current directory, but the picker listed its root.
    const dirText = state.mentionDirText.replace(/^[A-Za-z]:$/, '$&\\');
    if (option.current) {
      // The listed directory itself, without its trailing separator unless it is a root (`C:\`, `/`).
      writeMention(dirText.replace(/(?<=[^\\/:])[\\/]$/, '') || '.', true);
      return;
    }
    const separator = mentionPaths.isWindowsPath(state.mentionDir) ? '\\' : '/',
      browse = option.type === 'directory' && !close;
    writeMention(`${dirText}${option.name}${browse ? separator : ''}`, close);
    if (!close) syncMention();
  }
  function renderMentionItems(filter = '') {
    // Only the name counts: every entry shares the listed directory.
    const options = filter
      ? mentionPaths.rankByName(
          filter,
          state.mentionOptions.filter(option => !option.current)
        )
      : state.mentionOptions;
    state.mentionFiltered = options;
    state.mentionIndex = 0;
    if (!options.length) {
      const empty = document.createElement('div');
      empty.className = 'picker-empty muted';
      empty.textContent = '没有匹配的文件或目录';
      $('mentionItems').replaceChildren(empty);
      return;
    }
    $('mentionItems').replaceChildren(
      ...options.map((option, index) => {
        const el = document.createElement('div');
        el.className = `picker-item ${option.type === 'directory' ? 'dir' : 'file-entry'}${index === 0 ? ' selected' : ''}`;
        el.textContent = option.label;
        el.onmouseenter = () => setMentionSelection(index);
        el.onclick = () => chooseMention(option, option.type !== 'directory' || option.current);
        return el;
      })
    );
  }
  /**
   * Follow the @ token at the caret: list the directory its text names (`sub/`, `../x/`, `C:\src\`,
   * `d:`, `/`), asking the backend only when that directory changes, i.e. when a separator is typed or
   * deleted, and filter the listing by the name after the last separator.
   */
  function syncMention() {
    const context = mentionContext(),
      base = mentionBase(),
      backendId = mentionBackendId();
    if (!context || !base || !backendId) return closeMention();
    const windows = mentionPaths.isWindowsPath(base),
      {dir, name} = mentionPaths.splitMentionQuery(context.query, windows),
      target = mentionPaths.resolveMentionDir(dir, base, windows);
    state.mentionStart = context.start;
    state.mentionEnd = context.replacementEnd;
    state.mentionDirText = dir ?? '';
    if (
      state.mentionDir === null ||
      state.mentionBackendId !== backendId ||
      !mentionPaths.sameDir(state.mentionDir, target, windows)
    ) {
      void loadMentionDir(backendId, target, windows);
      return;
    }
    // Still loading, or the directory does not exist: keep what is shown.
    if (!state.mentionOptions) return;
    // The backend found the directory, so write it the Windows way. The caret is put back explicitly:
    // 'preserve' selects the replaced text when the caret is right after it, as just after typing `/`.
    if (windows && dir?.includes('/')) {
      const input = $('input');
      state.mentionDirText = dir.replace(/\//g, '\\');
      input.setRangeText(state.mentionDirText, context.queryStart, context.queryStart + dir.length);
      input.setSelectionRange(context.end, context.end);
    }
    renderMentionItems(name);
  }
  async function loadMentionDir(backendId, dir, windows) {
    const request = ++state.mentionRequest,
      path = mentionPaths.nativePath(dir, windows);
    Object.assign(state, {mentionDir: dir, mentionBackendId: backendId, mentionOptions: null});
    state.mentionFiltered = [];
    closeLibrary();
    $('mentionPicker').hidden = false;
    $('mentionPath').textContent = path;
    $('mentionItems').replaceChildren();
    try {
      const {entries} = await requestBackend(backendId, `/api/v1/directory?path=${encodeURIComponent(path)}`);
      if (request !== state.mentionRequest) return;
      state.mentionOptions = [
        {name: '', type: 'directory', current: true, label: '📁 引用当前目录'},
        ...entries.map(entry => ({
          name: entry.name,
          type: entry.type,
          current: false,
          label: `${entry.type === 'directory' ? '📁' : '📄'} ${entry.name}`
        }))
      ];
      // The composer may have moved on while this loaded.
      syncMention();
    } catch (error) {
      if (request === state.mentionRequest)
        $('mentionItems').textContent = error.status === 404 ? '路径不存在' : error.message;
    }
  }
  /** Up one directory: the @ token becomes the parent, written relative to the session cwd when inside it. */
  function mentionParent() {
    if (state.mentionDir === null) return;
    const base = mentionBase(),
      windows = mentionPaths.isWindowsPath(base);
    writeMention(mentionPaths.mentionDirText(mentionPaths.parentDir(state.mentionDir), base, windows), false);
    syncMention();
  }
  function closeMention() {
    state.mentionRequest++;
    Object.assign(state, {
      mentionStart: null,
      mentionEnd: null,
      mentionDir: null,
      mentionDirText: '',
      mentionOptions: null
    });
    $('mentionPicker').hidden = true;
  }
  /**
   * An open @mention remembers offsets into the composer, so text that code (not typing) rewrites
   * before it must move them too. Dictated text is never inside a mention: that would have been an edit.
   */
  function shiftMentionAfterWrite({start, end, text}) {
    if (state.mentionStart === null || state.mentionStart < end) return;
    const delta = text.length - (end - start);
    state.mentionStart += delta;
    state.mentionEnd += delta;
  }

  // Slash commands: prompt templates and skills are expanded by the Pi session itself
  // (AgentSession.prompt() expands them by default), so the composer only has to help discover them.
  function commandContext() {
    const input = $('input'),
      end = input.selectionStart,
      before = input.value.slice(0, end);
    const match = before.match(/^\/([^\s]*)$/);
    return match ? {end, query: match[1]} : null;
  }
  async function loadCommands(sessionKey) {
    if (state.commandsSessionKey === sessionKey) return state.commands;
    const commands = await requestSession(sessionKey, '/commands');
    return Array.isArray(commands) ? commands : [];
  }
  function setCommandSelection(index) {
    const count = state.commandFiltered.length;
    if (!count) {
      state.commandIndex = 0;
      return;
    }
    state.commandIndex = (index + count) % count;
    $('commandItems')
      .querySelectorAll('.picker-item')
      .forEach((element, i) => element.classList.toggle('selected', i === state.commandIndex));
    $('commandItems').querySelector('.picker-item.selected')?.scrollIntoView({block: 'nearest'});
  }
  function chooseCommand(option) {
    if (!option) return;
    const input = $('input'),
      context = commandContext();
    input.setRangeText(`/${option.name} `, 0, context ? context.end : input.value.length, 'end');
    closeCommandPicker();
    input.focus();
  }
  function renderCommandItems(query = '') {
    const filter = query.toLocaleLowerCase(),
      options = state.commands.filter(
        command => !filter || command.name.toLocaleLowerCase().includes(filter)
      );
    state.commandFiltered = options;
    state.commandIndex = 0;
    if (!options.length) {
      const empty = document.createElement('div');
      empty.className = 'picker-empty muted';
      empty.textContent = state.commands.length ? '没有匹配的命令' : '当前目录没有 prompt template 或 skill';
      $('commandItems').replaceChildren(empty);
      return;
    }
    $('commandItems').replaceChildren(
      ...options.map((option, index) => {
        const el = document.createElement('div');
        el.className = `picker-item${index === 0 ? ' selected' : ''}`;
        const name = document.createElement('b');
        name.textContent = `/${option.name}${option.argumentHint ? ` ${option.argumentHint}` : ''}`;
        const description = document.createElement('small');
        description.className = 'muted';
        description.textContent = `${option.source === 'skill' ? 'skill' : 'prompt'}${option.description ? ` · ${option.description}` : ''}`;
        el.append(name, description);
        el.onmouseenter = () => setCommandSelection(index);
        el.onclick = () => chooseCommand(option);
        return el;
      })
    );
  }
  async function openCommandPicker(query = '') {
    if (!state.session) return;
    const sessionKey = state.session.sessionKey,
      request = ++state.commandRequest;
    closeLibrary();
    $('commandPicker').hidden = false;
    if (state.commandsSessionKey !== sessionKey) {
      state.commands = [];
      $('commandItems').textContent = '正在加载命令…';
    }
    try {
      const commands = await loadCommands(sessionKey);
      if (
        request !== state.commandRequest ||
        state.session?.sessionKey !== sessionKey ||
        $('commandPicker').hidden
      )
        return;
      state.commands = commands;
      state.commandsSessionKey = sessionKey;
      renderCommandItems(query);
    } catch (error) {
      if (request === state.commandRequest && state.session?.sessionKey === sessionKey) {
        state.commands = [];
        $('commandItems').textContent = '无法加载命令';
        console.error('Unable to load slash commands', error);
      }
    }
  }
  function closeCommandPicker() {
    state.commandRequest++;
    $('commandPicker').hidden = true;
    state.commandFiltered = [];
    state.commandIndex = 0;
  }

  // Prompt library: composer history and Pi prompt templates, both kept by the selected session's backend
  // so every browser of that backend shares them.
  const promptLibrary = window.PromptLibrary;
  const libraryBackendId = () =>
    state.selectedKind === 'session' && state.session ? state.session.backendId : null;
  async function loadPromptHistory(backendId = libraryBackendId()) {
    if (!backendId || backendOf(backendId)?.status !== 'connected') return;
    const request = ++state.promptHistory.request;
    if (state.promptHistory.backendId !== backendId) state.promptHistory = {backendId, items: [], request};
    try {
      const data = await requestBackend(backendId, '/api/v1/prompt-history');
      if (request !== state.promptHistory.request) return;
      state.promptHistory.items = (data.items || []).map(item => item.text);
      if (!$('libraryPicker').hidden && state.library.tab === 'history') renderLibraryItems();
    } catch (error) {
      // Backends older than the shared history answer 404; ↑/↓ then simply has nothing to recall.
      console.warn('Unable to load prompt history', error);
    }
  }
  /** The server records every sent input; mirror it so ↑ recalls it before the next refresh. */
  function rememberPrompt(text) {
    const value = text.trim();
    if (!value || state.promptHistory.backendId !== libraryBackendId()) return;
    state.promptHistory.items = [value, ...state.promptHistory.items.filter(item => item !== value)];
  }
  function resetHistoryNav() {
    state.historyNav = {index: -1, draft: ''};
  }
  async function loadPromptTemplates(backendId = libraryBackendId()) {
    // Only the selected session's backend: the rows' edit and delete buttons act on that backend.
    if (!backendId || backendId !== libraryBackendId()) return;
    const request = ++state.library.request;
    try {
      const data = await requestBackend(backendId, '/api/v1/prompt-templates');
      if (request !== state.library.request || backendId !== libraryBackendId()) return;
      Object.assign(state.library, {
        backendId,
        dir: data.dir || '',
        templates: data.templates || [],
        error: ''
      });
    } catch (error) {
      if (request !== state.library.request) return;
      Object.assign(state.library, {backendId, dir: '', templates: [], error: error.message});
    }
    if (!$('libraryPicker').hidden) renderLibraryItems();
  }
  function setLibraryTab(tab) {
    state.library.tab = tab === 'history' ? 'history' : 'templates';
    localStorage.rpLibraryTab = state.library.tab;
    $('libraryPicker')
      .querySelectorAll('.library-tabs button')
      .forEach(button => button.classList.toggle('selected', button.dataset.tab === state.library.tab));
    $('librarySave').hidden = state.library.tab !== 'templates';
  }
  function openLibrary(tab = state.library.tab) {
    if (!state.session) return toast('请先创建或选择 Session');
    closeCommandPicker();
    closeMention();
    setLibraryTab(tab);
    $('libraryFilter').value = '';
    $('libraryPicker').hidden = false;
    if (state.library.backendId !== state.session.backendId) state.library.templates = [];
    renderLibraryItems();
    void loadPromptTemplates();
    void loadPromptHistory();
    // On a phone, focusing the filter would cover the list with the keyboard.
    if (!isMobile()) $('libraryFilter').focus();
  }
  function closeLibrary() {
    $('libraryPicker').hidden = true;
  }
  function setLibrarySelection(index) {
    const count = state.library.filtered.length;
    state.library.index = count ? (index + count) % count : 0;
    $('libraryItems')
      .querySelectorAll('.library-item')
      .forEach((element, i) => element.classList.toggle('selected', i === state.library.index));
    $('libraryItems').querySelector('.library-item.selected')?.scrollIntoView({block: 'nearest'});
  }
  function renderLibraryItems() {
    const query = $('libraryFilter').value,
      templates = state.library.tab === 'templates',
      items = templates
        ? state.library.templates.filter(t => promptLibrary.matches(query, t.name, t.description, t.content))
        : state.promptHistory.items.filter(text => promptLibrary.matches(query, text));
    state.library.filtered = items;
    state.library.index = 0;
    $('libraryNote').textContent = templates
      ? state.library.error
        ? `无法读取模板：${state.library.error}（Backend 可能版本过旧）`
        : `Pi 全局 prompt template${state.library.dir ? ` · ${state.library.dir}` : ''}；Pi CLI 中也可用 /名称 调用`
      : `最近 ${state.promptHistory.items.length} 条，该 Backend 的所有设备共享；输入框中按 ↑/↓ 也可翻看`;
    if (!items.length) {
      const empty = el('div', {
        className: 'picker-empty muted',
        textContent: query.trim()
          ? '没有匹配的内容'
          : templates
            ? '还没有模板：在输入框写好提示词后点「＋ 保存为模板」'
            : '还没有历史记录'
      });
      $('libraryItems').replaceChildren(empty);
      return;
    }
    $('libraryItems').replaceChildren(
      ...items.map((item, index) => {
        const row = el('div', {className: `picker-item library-item${index === 0 ? ' selected' : ''}`});
        if (templates) {
          const summary = item.description || item.content.split('\n').find(line => line.trim()) || '';
          const edit = el('button', {type: 'button', textContent: '✎', title: '编辑模板'}),
            remove = el('button', {type: 'button', textContent: '🗑', title: '删除模板'});
          edit.onclick = event => {
            event.stopPropagation();
            void editPromptTemplate(item);
          };
          remove.onclick = event => {
            event.stopPropagation();
            void deletePromptTemplate(item);
          };
          row.append(
            el(
              'div',
              {className: 'library-main'},
              el('b', {textContent: `/${item.name}${item.argumentHint ? ` ${item.argumentHint}` : ''}`}),
              el('small', {className: 'muted', textContent: summary})
            ),
            el('span', {className: 'library-actions'}, edit, remove)
          );
          row.title = item.content;
        } else row.append(el('span', {className: 'library-text', textContent: item, title: item}));
        row.onmouseenter = () => setLibrarySelection(index);
        row.onclick = () => chooseLibraryItem(item);
        return row;
      })
    );
  }
  /** Put text into the composer without losing what is already typed there. */
  function putInComposer(text) {
    const input = $('input'),
      result = promptLibrary.insertText(input.value, input.selectionStart, input.selectionEnd, text);
    input.value = result.value;
    resetHistoryNav();
    input.focus();
    input.setSelectionRange(result.caret, result.caret);
  }
  /** History entries and templates both go in as text; a template's $1/$@ are left for the person to replace. */
  function chooseLibraryItem(item) {
    if (item === undefined) return;
    closeLibrary();
    if (typeof item === 'string') return putInComposer(item);
    putInComposer(item.content);
    if (promptLibrary.usesArguments(item.content))
      toast('模板含 $1 等参数占位符，请手动替换；也可以输入 /名称 参数 由 Pi 展开');
  }
  async function editPromptTemplate(template = null, initialContent = '') {
    const backendId = libraryBackendId();
    if (!backendId) return toast('请先选择 Session');
    const result = await modal(
      template ? `编辑模板 /${template.name}` : '保存为提示词模板',
      body => {
        const name = field(body, '名称（即 /命令名，不含空格）', template?.name || ''),
          description = field(
            body,
            '描述（可选；自动跟进判断是否匹配模板时主要看它）',
            template?.description || ''
          ),
          area = el('textarea', {className: 'prompt-editor', value: template?.content ?? initialContent});
        body.append(
          el('label', {textContent: '内容'}, area),
          el('small', {
            className: 'muted',
            textContent: `保存为 ${state.library.dir || '~/.pi/agent/prompts'}/<名称>.md。新模板在这里立即可用；/ 命令在会话下次加载后可用。`
          })
        );
        if (!template) setTimeout(() => name.focus());
        return () => ({name: name.value.trim(), description: description.value.trim(), content: area.value});
      },
      '保存'
    );
    if (!result) return;
    if (!result.name || /[\s\\/:*?"<>|]/.test(result.name) || result.name.startsWith('.'))
      return toast('名称不能为空，不能以 . 开头，不能包含空格或 \\ / : * ? " < > |');
    if (!result.content.trim()) return toast('模板内容不能为空');
    const save = overwrite =>
      requestBackend(backendId, `/api/v1/prompt-templates/${encodeURIComponent(result.name)}`, {
        method: 'PUT',
        body: JSON.stringify({
          description: result.description,
          content: result.content,
          editing: template?.name,
          overwrite
        })
      });
    try {
      try {
        await save(false);
      } catch (error) {
        if (error.status !== 409) throw error;
        if (!confirm(`模板 /${result.name} 已存在，覆盖它？`)) return;
        await save(true);
      }
      toast(`模板 /${result.name} 已保存`);
      await loadPromptTemplates(backendId);
    } catch (error) {
      toast(`保存模板失败：${error.message}`);
    }
  }
  async function deletePromptTemplate(template) {
    const backendId = libraryBackendId();
    if (!backendId || !confirm(`删除模板 /${template.name}？文件会从 Pi 的 prompts 目录中删除。`)) return;
    try {
      await requestBackend(backendId, `/api/v1/prompt-templates/${encodeURIComponent(template.name)}`, {
        method: 'DELETE'
      });
      toast(`模板 /${template.name} 已删除`);
      await loadPromptTemplates(backendId);
    } catch (error) {
      toast(`删除失败：${error.message}`);
    }
  }

  function sessionName(session) {
    return session.sessionName || session.name;
  }
  function sessionLabel(session) {
    if (sessionName(session)) return sessionName(session);
    return session.cwd || session.sessionKey;
  }
  function sessionSubtitle(session) {
    return sessionName(session) ? session.cwd : session.sessionKey;
  }
  function updateKeyboardUi(connection) {
    const connected = connection?.connected ?? sessionKeyboard.connected,
      name = connection?.name || sessionKeyboard.device?.productName || 'Codex Micro';
    $('keyboardConnect').hidden = connected;
    $('keyboardDisconnect').hidden = !connected;
    const unavailable = !window.isSecureContext
      ? '需要 HTTPS 或 localhost'
      : !navigator.hid
        ? '当前浏览器不支持 WebHID'
        : '';
    $('keyboardConnect').disabled = Boolean(unavailable);
    $('keyboardConnect').title = unavailable;
    $('keyboardStatus').textContent = connected
      ? `已连接 ${name} · LLM 慢速呼吸，Tool 中速呼吸，Retry 快速呼吸，等待输入浅呼吸，空闲常亮`
      : unavailable || '未连接 · 绑定保存在当前浏览器';
    renderKeyboardBindings();
  }
  function renderKeyboardBindings() {
    const slots = $('keyboardSlots');
    if (!slots) return;
    const focusedId = slots.contains(document.activeElement) ? document.activeElement.id : '';
    const sessions = new Map(state.sessions.map(session => [session.sessionKey, session]));
    const canBind =
      hasConnection() && state.sessions.some(session => !sessionKeyboard.getBinding(session.sessionKey));
    slots.replaceChildren(
      ...Array.from({length: 6}, (_, slot) => {
        const binding = sessionKeyboard.getSlot(slot),
          session = binding && sessions.get(binding.sessionKey);
        const el = document.createElement('div');
        el.className = 'keyboard-slot';
        el.style.setProperty('--key-color', binding?.color || '#586174');
        const title = document.createElement('b');
        title.textContent = `键 ${slot + 1}${binding ? ' · ' + binding.color : ''}`;
        const detail = document.createElement('small');
        detail.textContent = binding ? (session ? sessionLabel(session) : 'Session 当前不可用') : '未绑定';
        const actions = document.createElement('div');
        actions.className = 'keyboard-slot-actions';
        if (binding) {
          const color = document.createElement('button');
          color.type = 'button';
          color.textContent = '颜色…';
          color.id = `keyboardSlot${slot}Color`;
          color.setAttribute('aria-label', `更换按键 ${slot + 1} 的颜色`);
          color.onclick = () => changeKeyboardColor(binding).catch(error => toast(error.message));
          actions.append(color);
        }
        const action = document.createElement('button');
        action.type = 'button';
        action.id = `keyboardSlot${slot}Binding`;
        action.textContent = binding ? '取消绑定' : '绑定 Session…';
        action.setAttribute('aria-label', `${binding ? '取消' : '设置'}按键 ${slot + 1} 的绑定`);
        action.disabled = !binding && !canBind;
        action.onclick = async () => {
          try {
            if (binding) {
              sessionKeyboard.unbind(binding.sessionKey);
              toast('已取消键盘按键绑定');
            } else await bindKeyboard({slot});
          } catch (error) {
            toast(error.message);
          }
        };
        actions.append(action);
        el.append(title, detail, actions);
        return el;
      })
    );
    if (focusedId) $(focusedId)?.focus();
  }
  const sessionKeyboard = new window.SessionKeyboardController({
    onKey: openBoundSession,
    onStateChange: updateKeyboardUi,
    onBindingsChange: () => {
      renderSessionList();
      renderKeyboardBindings();
    },
    onError: error => {
      console.error('Session keyboard error', error);
      toast(`键盘：${error.message}`);
    }
  });
  /** A key of the six-key keyboard, or digit 1-6 on the computer keyboard, opens its bound session. */
  function openBoundSession(binding) {
    const session = state.sessions.find(item => item.sessionKey === binding.sessionKey);
    if (!session) return toast(`按键 ${binding.slot + 1} 绑定的 Session 当前不可用`);
    if (state.selectedKind === 'session' && state.session?.sessionKey === session.sessionKey)
      return navigateMobile('session');
    selectSession(session).catch(error => toast(error.message));
  }
  const formatTokens = value => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
    return String(Math.round(n));
  };
  const usageLevel = usage =>
    Number(usage?.percent) > 90 ? 'usage-danger' : Number(usage?.percent) > 70 ? 'usage-warning' : '';
  const usageText = usage => {
    if (!usage || !Number(usage.contextWindow)) return 'Context ?';
    const percent = usage.percent == null ? '?' : `${Number(usage.percent).toFixed(1)}%`;
    return `${percent} · ${formatTokens(usage.tokens)}/${formatTokens(usage.contextWindow)}`;
  };
  const costText = usage => {
    const cost = Number(usage?.cost);
    if (!Number.isFinite(cost)) return 'Session cost ?';
    return `Session cost ~$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
  };
  const sessionUsage = session => ({...(session.contextUsage || {}), cost: session.stats?.cost});
  // Server time for a backend, corrected by the skew measured when its socket subscribed.
  const serverNow = backendId => Date.now() + (backendOf(backendId)?.clockOffset || 0);
  const activityView = window.ActivityView.createActivityView(serverNow);
  setInterval(activityView.tick, 1000);
  /**
   * Each session or Terminal owns one card, built once with a fixed set of elements. A change to an item
   * only sets text, classes and visibility on its own card (renderListItem); no element is created or
   * removed. renderSessionList decides which cards are listed and in which order, and only moves the
   * cards that are out of place. A card goes away only with its item.
   */
  let listCards = new Map();
  const listKey = (kind, id) => `${kind}:${id}`;
  const SESSION_CARD =
    '<div class="session-top"><span class="cross-agent-tag" hidden title="已开启跨 Agent 通信：可查看、创建并调度其他 Agent">跨 Agent</span><span class="unseen-mark" hidden title="有新结果未查看">●</span><b></b><span class="advice-mark" hidden></span><span class="state-badge"></span><span class="key-binding" hidden></span><span class="template-tag" hidden></span><span class="backend-tag" hidden></span></div><small></small><div class="session-activity" hidden></div><div class="session-context"><span>Context</span><div class="mini-track"><i></i></div><span class="context-text"></span></div>';
  const TERMINAL_CARD =
    '<div class="session-top"><span class="terminal-kind">&gt;_</span><b></b><span class="state-badge"></span><span class="backend-tag" hidden></span></div><small></small>';
  function createListCard(kind, id) {
    const el = document.createElement('div');
    el.className = 'session';
    el.dataset.itemId = id;
    el.innerHTML = kind === 'session' ? SESSION_CARD : TERMINAL_CARD;
    const part = selector => el.querySelector(selector);
    const card = {
      kind,
      id,
      listKey: listKey(kind, id),
      el,
      item: null,
      status: '',
      activity: null,
      crossAgent: part('.cross-agent-tag'),
      name: part('b'),
      badge: part('.state-badge'),
      subtitle: part('small'),
      backend: part('.backend-tag'),
      advice: part('.advice-mark'),
      unseen: part('.unseen-mark'),
      key: part('.key-binding'),
      template: part('.template-tag'),
      activityLine: part('.session-activity'),
      context: part('.session-context'),
      bar: part('.mini-track i'),
      usage: part('.context-text')
    };
    const openMenu = event => showItemContextMenu(event, card.kind, card.item);
    el.onclick = () => (kind === 'session' ? selectSession(card.item) : selectTerminal(card.item));
    el.oncontextmenu = openMenu;
    enableLongPressMenu(el, openMenu);
    return card;
  }
  /** Set a property only when it differs, so an unchanged card is not touched at all. */
  const setProp = (node, name, value) => {
    if (node[name] !== value) node[name] = value;
  };
  /** Bring one card in line with its item. */
  function updateListCard(card, item) {
    const isSession = card.kind === 'session',
      selectedId = isSession ? state.session?.sessionKey : state.terminal?.terminalId;
    card.item = item;
    card.el.classList.toggle('selected', state.selectedKind === card.kind && selectedId === card.id);
    card.el.classList.toggle('cursor', shortcuts.isCursor(card.listKey));
    if (card.status !== item.status) {
      if (card.status) card.el.classList.remove(card.status);
      card.el.classList.add(item.status);
      card.status = item.status;
    }
    setProp(card.name, 'textContent', isSession ? sessionLabel(item) : item.title || 'Terminal');
    setProp(card.subtitle, 'textContent', (isSession ? sessionSubtitle(item) : item.cwd) || '');
    setProp(card.badge, 'className', `state-badge state-${item.status}`);
    setProp(card.badge, 'textContent', item.status);
    setProp(card.backend, 'hidden', connectedBackends().length < 2);
    setProp(card.backend, 'textContent', item.backendName || '');
    setProp(card.backend, 'title', `来自 backend ${item.backendName}`);
    if (!isSession) return;
    if (card.crossAgent) setProp(card.crossAgent, 'hidden', !item.crossAgent);
    const unseen = state.unseen.has(item.sessionKey);
    card.el.classList.toggle('unseen', unseen);
    setProp(card.unseen, 'hidden', !unseen);
    const advice = state.advice.get(item.sessionKey);
    setProp(card.advice, 'hidden', !advice);
    if (advice) {
      const [icon, label] = adviceSummary(advice);
      setProp(
        card.advice,
        'className',
        `advice-mark advice-${advice.state === 'ready' ? advice.outcome : advice.state}`
      );
      setProp(card.advice, 'textContent', icon);
      setProp(card.advice, 'title', `跟进建议：${label}`);
    }
    const binding = sessionKeyboard.getBinding(item.sessionKey);
    setProp(card.key, 'hidden', !binding);
    if (binding) {
      if (card.key.style.getPropertyValue('--key-color') !== binding.color)
        card.key.style.setProperty('--key-color', binding.color);
      setProp(card.key, 'textContent', `K${binding.slot + 1}`);
      setProp(card.key, 'title', `键盘按键 ${binding.slot + 1} · ${binding.color}`);
    }
    const template = item.template,
      templateName = template?.name || template?.id;
    setProp(card.template, 'hidden', !template);
    if (template) {
      setProp(card.template, 'textContent', templateName);
      setProp(
        card.template,
        'title',
        `System Prompt 模板：${templateName}（${templateModeText(template.mode)}，创建时固定）`
      );
    }
    const usage = state.contexts.get(item.sessionKey);
    setProp(card.context, 'className', `session-context ${usageLevel(usage)}`.trim());
    setProp(card.bar.style, 'width', `${Math.min(100, Math.max(0, Number(usage?.percent) || 0))}%`);
    setProp(card.usage, 'textContent', `${usageText(usage)} · ${costText(usage)}`);
    // Elapsed times in the activity line tick in place; see ActivityView.
    const activity = state.activities.get(item.sessionKey);
    if (card.activity !== activity) {
      card.activity = activity;
      activityView.updateLine(card.activityLine, activity, item.backendId);
    }
  }
  /** One item changed: update its own card, if listed, and leave the list and its order alone. */
  function renderListItem(kind, id) {
    const card = listCards.get(listKey(kind, id));
    if (card) updateListCard(card, card.item);
    if (kind === 'session' && state.unseen.has(id)) renderUnseenPanel();
  }
  const recentTime = (value, fallback) => {
    const time = Date.parse(value || fallback || '');
    return Number.isFinite(time) ? time : 0;
  };
  const normalizeFilterText = value =>
    String(value || '')
      .replace(/\\/g, '/')
      .toLocaleLowerCase();
  /** Every space-separated token must appear in either the session's title or its path. */
  function matchesSessionFilter({kind, item}, query) {
    const tokens = normalizeFilterText(query).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;
    const title = normalizeFilterText(kind === 'session' ? sessionLabel(item) : item.title || 'Terminal');
    const cwd = normalizeFilterText(item.cwd);
    return tokens.every(token => title.includes(token) || cwd.includes(token));
  }
  /**
   * The listed sessions and Terminals, before paging: newest first by `lastActiveAt` (a session's last run
   * start, a Terminal's last input, or creation). Nothing else changes it, so no other update reorders
   * the list.
   */
  function sessionEntries({applyFilter = true} = {}) {
    const entries = [
      ...state.sessions.map(item => ({kind: 'session', item})),
      ...state.terminals.map(item => ({kind: 'terminal', item}))
    ].sort(
      (a, b) =>
        recentTime(b.item.lastActiveAt, b.item.createdAt) - recentTime(a.item.lastActiveAt, a.item.createdAt)
    );
    const byBackend = state.backendFilter
      ? entries.filter(entry => entry.item.backendId === state.backendFilter)
      : entries;
    const query = applyFilter ? String(state.sessionFilter || '').trim() : '';
    return query ? byBackend.filter(entry => matchesSessionFilter(entry, query)) : byBackend;
  }
  function renderSessionList() {
    const query = String(state.sessionFilter || '').trim();
    const totalItems = sessionEntries({applyFilter: false});
    const allItems = query ? totalItems.filter(entry => matchesSessionFilter(entry, query)) : totalItems;
    // Cards live as long as their items, so filtering or paging only hides and shows them.
    const cards = new Map();
    for (const [kind, items] of [
      ['session', state.sessions],
      ['terminal', state.terminals]
    ])
      for (const item of items) {
        const key = listKey(kind, kind === 'session' ? item.sessionKey : item.terminalId);
        if (listCards.has(key)) cards.set(key, listCards.get(key));
      }
    listCards = cards;
    const items = allItems.slice(0, state.sessionVisibleCount);
    const nodes = items.map(({kind, item}) => {
      const id = kind === 'session' ? item.sessionKey : item.terminalId,
        key = listKey(kind, id);
      if (!listCards.has(key)) listCards.set(key, createListCard(kind, id));
      const card = listCards.get(key);
      updateListCard(card, item);
      return card.el;
    });
    // Take out cards that are no longer shown and move only the cards that are out of place.
    const list = $('sessions'),
      shown = new Set(nodes);
    for (const node of [...list.children]) if (!shown.has(node)) node.remove();
    nodes.forEach((node, index) => {
      if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null);
    });
    if (query && !nodes.length) {
      const empty = document.createElement('div');
      empty.className = 'session-empty';
      empty.textContent = '没有匹配的 Session';
      list.append(empty);
    }
    const clearButton = $('clearSessionFilter');
    if (clearButton) clearButton.hidden = !state.sessionFilter;
    $('sessionListCount').textContent = query
      ? `匹配 ${items.length} / ${allItems.length}（共 ${totalItems.length}）`
      : `已显示 ${items.length} / ${allItems.length}`;
    $('loadMoreSessions').hidden = items.length >= allItems.length;
    $('loadMoreSessions').disabled = items.length >= allItems.length;
    renderUnseenPanel();
  }
  async function loadSessionContexts(sessions = state.sessions) {
    await Promise.allSettled(
      sessions.map(async session => {
        const info = await requestSession(session.sessionKey, '/info');
        session.sessionName = info.sessionName || undefined;
        state.contexts.set(session.sessionKey, sessionUsage(info));
      })
    );
    renderSessionList();
    if (state.session) updateSessionHeader();
  }

  function stampNewItem(backendId, item) {
    const backend = backendOf(backendId);
    return item.terminalId
      ? backendRegistry.stamp(backend, item, 'terminalId')
      : backendRegistry.stamp(backend, item, 'sessionId', 'sessionKey');
  }

  async function refreshBackendSessions(backend) {
    const [sessions, terminals] = await Promise.all([
      requestBackend(backend.id, '/api/v1/sessions'),
      requestBackend(backend.id, '/api/v1/terminals')
    ]);
    if (backend.status !== 'connected') return;
    backend.sessions = sessions.map(session =>
      backendRegistry.stamp(backend, session, 'sessionId', 'sessionKey')
    );
    backend.terminals = terminals.map(terminal => backendRegistry.stamp(backend, terminal, 'terminalId'));
  }

  function syncSessionLists() {
    state.sessions = backendRegistry.resources('sessions');
    state.terminals = backendRegistry.resources('terminals');
    if (state.session) {
      const current = state.sessions.find(session => session.sessionKey === state.session.sessionKey);
      if (current) Object.assign(state.session, current);
      else clearSessionSelection(state.session.backendId);
    }
    if (state.terminal) {
      const current = state.terminals.find(terminal => terminal.terminalId === state.terminal.terminalId);
      if (current) Object.assign(state.terminal, current);
      else clearTerminalSelection(state.terminal.backendId);
    }
    sessionKeyboard.setSessions(state.sessions);
    renderSessionList();
    renderKeyboardBindings();
  }

  async function refreshSessions(selectPrevious = false) {
    if (!hasConnection()) return;
    const previousSessionKey = state.session?.sessionKey || localStorage.rpSessionKey;
    const previousTerminalId = state.terminal?.terminalId || localStorage.rpTerminalId;
    await Promise.allSettled(connectedBackends().map(refreshBackendSessions));
    syncSessionLists();

    renderSessionList();
    if (!selectPrevious) return;
    const terminal = state.terminals.find(item => item.terminalId === previousTerminalId);
    const session = state.sessions.find(item => item.sessionKey === previousSessionKey);
    if (localStorage.rpSelectedKind === 'terminal' && terminal) await selectTerminal(terminal, false);
    else if (session) await selectSession(session, false);
  }
  function renderActivityBar() {
    const bar = $('activityBar'),
      session = state.selectedKind === 'session' ? state.session : null,
      nodes = session ? activityView.bar(state.activities.get(session.sessionKey), session.backendId) : [];
    bar.replaceChildren(...nodes);
    bar.hidden = !nodes.length;
    // A pending safe pause can be withdrawn with the same button until a model request was withheld.
    const pause = session ? state.activities.get(session.sessionKey)?.pauseRequested : null,
      button = $('safePause');
    button.textContent = pause?.reached ? '暂停中…' : pause ? '取消暂停' : '安全暂停';
    button.disabled = !!pause?.reached;
  }
  function setSessionActivity(sessionKey, activity) {
    // A pause request outlives the run (agent_end → agent_settled); its safe_pause event clears it.
    if (window.ActivityView.isBusy(activity) || activity?.pauseRequested)
      state.activities.set(sessionKey, activity);
    else state.activities.delete(sessionKey);
    sessionKeyboard.setActivity(sessionKey, activity);
    refreshToolCards(sessionKey);
    renderListItem('session', sessionKey);
    if (state.session?.sessionKey === sessionKey) renderActivityBar();
  }
  function setSessionStatus(sessionKey, status) {
    const session = state.sessions.find(x => x.sessionKey === sessionKey);
    if (!session) {
      void refreshSessions();
      return null;
    }
    // Every event reports the status; only a change re-sorts the list, never each delta.
    if (session.status === status) return session;
    session.status = status;
    if (state.session?.sessionKey === sessionKey) state.session.status = status;
    sessionKeyboard.updateSession(session);
    renderSessionList();
    updateSessionHeader();
    if (
      state.selectedKind === 'session' &&
      state.session &&
      state.watches.get(state.session.sessionKey)?.length
    )
      renderWatchBar();
    if (state.session?.sessionKey === sessionKey) {
      const picker = $('sendMode');
      if (status === 'streaming' || status === 'waiting_for_user') {
        if (picker.value === 'prompt') picker.value = 'follow-up';
      } else picker.value = 'prompt';
    }
    return session;
  }
  function updateSessionHeader(session = state.session) {
    if (!session) return;
    $('sessionTitle').textContent = sessionLabel(session);
    $('sessionStatus').textContent = sessionSubtitle(session);
    const badge = $('sessionStateBadge');
    badge.textContent = session.status;
    badge.className = `state-badge state-${session.status}`;
    const usage = state.contexts.get(session.sessionKey),
      panel = $('contextUsage');
    panel.hidden = false;
    $('contextText').textContent = `Context ${usageText(usage)} · ${costText(usage)}`;
    const percent = Math.min(100, Math.max(0, Number(usage?.percent) || 0));
    $('contextBar').style.width = `${percent}%`;
    panel.className = `context-usage ${usageLevel(usage)}`;
    renderActivityBar();
  }
  function showSessionView() {
    $('sessionToolbar').hidden = false;
    $('terminalToolbar').hidden = true;
    $('terminalView').hidden = true;
    $('widgets').hidden = false;
    $('messages').hidden = false;
    $('prompt').hidden = false;
  }
  const loadTerminalStyle = () =>
    new Promise((resolve, reject) => {
      const id = 'xterm-styles',
        loaded = document.getElementById(id);
      if (loaded?.dataset.loaded === 'true') return resolve();
      const link = loaded || document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = '/vendor/xterm.css';
      link.onload = () => {
        link.dataset.loaded = 'true';
        resolve();
      };
      link.onerror = () => {
        link.remove();
        reject(Error('无法加载 /vendor/xterm.css'));
      };
      if (!loaded) document.head.append(link);
    });
  const loadTerminalScript = (id, src) =>
    new Promise((resolve, reject) => {
      const loaded = document.getElementById(id);
      if (loaded?.dataset.loaded === 'true') return resolve();
      const script = loaded || document.createElement('script');
      script.id = id;
      script.src = src;
      script.async = true;
      script.onload = () => {
        script.dataset.loaded = 'true';
        resolve();
      };
      script.onerror = () => {
        script.remove();
        reject(Error(`无法加载 ${src}`));
      };
      if (!loaded) document.head.append(script);
    });
  function loadTerminalAssets() {
    if (window.Terminal && window.FitAddon?.FitAddon) return Promise.resolve();
    if (!state.terminalAssetsPromise)
      state.terminalAssetsPromise = (async () => {
        await Promise.all([loadTerminalStyle(), loadTerminalScript('xterm-script', '/vendor/xterm.js')]);
        await loadTerminalScript('xterm-fit-script', '/vendor/addon-fit.js');
        if (typeof window.Terminal !== 'function' || typeof window.FitAddon?.FitAddon !== 'function')
          throw Error('xterm.js 初始化失败');
      })().catch(error => {
        state.terminalAssetsPromise = null;
        throw error;
      });
    return state.terminalAssetsPromise;
  }
  async function ensureTerminalEmulator() {
    if (state.terminalEmulator) return state.terminalEmulator;
    await loadTerminalAssets();
    if (state.terminalEmulator) return state.terminalEmulator;
    const term = new window.Terminal({
        cursorBlink: true,
        convertEol: false,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 14,
        scrollback: 5000,
        theme: {background: '#111111', foreground: '#d8dee9', cursor: '#88c0d0'}
      }),
      fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($('terminal'));
    term.onData(data => {
      if (state.terminalWs?.readyState !== WebSocket.OPEN) return;
      state.terminalWs.send(JSON.stringify({type: 'input', data}));
      // Typing moves the Terminal up the list, as the server does; see renderSessionList.
      const listed = state.terminals.find(item => item.terminalId === state.terminal?.terminalId);
      if (listed) {
        listed.lastActiveAt = new Date(serverNow(listed.backendId)).toISOString();
        renderSessionList();
      }
    });
    term.onResize(size => {
      if (state.terminalWs?.readyState === WebSocket.OPEN)
        state.terminalWs.send(JSON.stringify({type: 'resize', cols: size.cols, rows: size.rows}));
    });
    state.resizeObserver = new ResizeObserver(() => {
      if (!$('terminalView').hidden)
        try {
          fit.fit();
        } catch {}
    });
    state.resizeObserver.observe($('terminalView'));
    state.terminalEmulator = term;
    state.fitAddon = fit;
    return term;
  }
  async function connectTerminalSocket(terminal, focus = true) {
    state.terminalWs?.close();
    state.terminalWs = null;
    const terminalId = terminal.terminalId,
      attempt = ++state.terminalConnectAttempt;
    $('terminalStatus').textContent = `${terminal.cwd} · 正在加载 Terminal…`;
    try {
      const term = await ensureTerminalEmulator();
      if (
        attempt !== state.terminalConnectAttempt ||
        state.selectedKind !== 'terminal' ||
        state.terminal?.terminalId !== terminalId
      )
        return;
      term.reset();
      term.clear();
      $('terminalStatus').textContent = `${terminal.cwd} · 正在连接…`;
      const terminalBackend = backendOf(terminal.backendId);
      if (!terminalBackend || terminalBackend.status !== 'connected')
        throw Error(`Backend「${terminal.backendName || terminal.backendId}」未连接`);
      const ws = new WebSocket(
        terminalBackend.base.replace(/^http/, 'ws') +
          `/api/v1/terminals/${encodeURIComponent(terminal.remoteId)}/ws`,
        ['access-token.' + terminalBackend.token]
      );
      state.terminalWs = ws;
      ws.onopen = () => {
        if (ws !== state.terminalWs) return;
        requestAnimationFrame(() => {
          try {
            state.fitAddon.fit();
            ws.send(JSON.stringify({type: 'resize', cols: term.cols, rows: term.rows}));
            if (focus) term.focus();
          } catch {}
        });
      };
      ws.onmessage = event => {
        if (ws !== state.terminalWs) return;
        try {
          const message = JSON.parse(event.data);
          if (message.type === 'snapshot') {
            term.reset();
            if (message.data) term.write(message.data);
            terminal.status = message.record.status;
            updateTerminalHeader();
            renderListItem('terminal', terminal.terminalId);
          } else if (message.type === 'output') term.write(message.data);
          else if (message.type === 'exit') {
            terminal.status = 'exited';
            terminal.exitCode = message.exitCode;
            updateTerminalHeader();
            renderListItem('terminal', terminal.terminalId);
            void refreshSessions();
          } else if (message.type === 'error') toast(message.message);
        } catch (error) {
          console.error(error);
        }
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        if (ws === state.terminalWs && terminal.status === 'running')
          $('terminalStatus').textContent = `${terminal.cwd} · 连接已断开`;
      };
    } catch (error) {
      if (
        attempt === state.terminalConnectAttempt &&
        state.selectedKind === 'terminal' &&
        state.terminal?.terminalId === terminalId
      ) {
        $('terminalStatus').textContent = `${terminal.cwd} · Terminal 加载失败`;
        toast(`Terminal 加载失败：${error.message}`);
      }
    }
  }
  function updateTerminalHeader() {
    const terminal = state.terminal;
    if (!terminal) return;
    $('terminalTitle').textContent = terminal.title || 'Terminal';
    $('terminalStatus').textContent =
      `${terminal.cwd}${terminal.exitCode === undefined ? '' : ` · exit ${terminal.exitCode}`}`;
    const badge = $('terminalStateBadge');
    badge.textContent = terminal.status;
    badge.className = `state-badge state-${terminal.status}`;
  }
  /**
   * Mentions, cwd defaults and "start session here" all read the selected Workspace, so selecting a
   * session on another Backend must move the file browser with it. Without this the browser keeps
   * pointing at the previous machine and inserts its paths into prompts sent elsewhere.
   *
   * Never await this from a selection: the Workspace is committed synchronously and only the tree
   * load is asynchronous, so waiting for it would let a slow tree restore the older selection.
   */
  async function syncWorkspaceForSelection(item) {
    // A session outside every Workspace (a standalone scheduled run) has no tree to show.
    if (item.sessionKey && !item.workspaceId) return;
    const backend = backendOf(item.backendId);
    if (!backend || backend.status !== 'connected') return;
    if (ownsPath(state.workspace, item)) return;
    const match =
      matchWorkspace(backend.workspaces, item.cwd) ||
      (state.workspace?.backendId === item.backendId ? state.workspace : backend.workspaces[0]);
    if (!match) {
      clearWorkspaceSelection();
      return;
    }
    if (state.workspace && workspaceKey(state.workspace) === workspaceKey(match)) return;
    await selectWorkspace(workspaceKey(match));
  }
  /** `focus`: false when opened from the keyboard, so the Terminal does not swallow the next shortcut. */
  async function selectTerminal(terminal, openView = true, focus = true) {
    state.selectedKind = 'terminal';
    state.terminal = terminal;
    shortcuts.noteSelection(listKey('terminal', terminal.terminalId));
    localStorage.rpTerminalId = terminal.terminalId;
    localStorage.rpSelectedKind = 'terminal';
    $('sessionToolbar').hidden = true;
    $('terminalToolbar').hidden = false;
    $('terminalView').hidden = false;
    $('widgets').hidden = true;
    $('messages').hidden = true;
    $('prompt').hidden = true;
    updateTerminalHeader();
    renderSessionList();
    sendFocus();
    if (openView) navigateMobile('session');
    void syncWorkspaceForSelection(terminal);
    void connectTerminalSocket(terminal, focus);
  }
  const autoBindNewSession = session => sessionKeyboard.autoBind(session.sessionKey);
  async function startSession(relativePath) {
    $('contextMenu').hidden = true;
    await createSession({cwd: relativePath});
  }
  async function openTerminal(relativePath, workspace = state.workspace) {
    if (!workspace) return toast('请先选择 Workspace');
    try {
      const backend = backendOf(workspace.backendId);
      const created = await postBackend(backend.id, '/api/v1/terminals', {
        workspaceId: workspace.id,
        relativeCwd: relativePath
      });
      const terminal = backendRegistry.stamp(backend, created, 'terminalId');
      backend.terminals.unshift(terminal);
      syncSessionLists();
      $('contextMenu').hidden = true;
      await selectTerminal(terminal);
    } catch (error) {
      toast(error.message);
    }
  }
  async function closeTerminal(terminal = state.terminal) {
    if (!terminal) return;
    try {
      await requestBackend(terminal.backendId, `/api/v1/terminals/${encodeURIComponent(terminal.remoteId)}`, {
        method: 'DELETE'
      });
      const backend = backendOf(terminal.backendId);
      if (backend)
        backend.terminals = backend.terminals.filter(item => item.terminalId !== terminal.terminalId);
      if (state.terminal?.terminalId === terminal.terminalId) clearTerminalSelection(terminal.backendId);
      syncSessionLists();
      toast('Terminal 已关闭');
    } catch (error) {
      toast(error.message);
    }
  }
  async function selectSession(session, openView = true) {
    // The composer is shared by all sessions, so dictation and its correction carry on across a switch.
    state.selectedKind = 'session';
    state.terminalWs?.close();
    state.terminalWs = null;
    state.session = session;
    shortcuts.noteSelection(listKey('session', session.sessionKey));
    updateVoiceAvailability();
    const failed = state.failedSends.get(session.sessionKey);
    if (failed !== undefined) {
      state.failedSends.delete(session.sessionKey);
      prependInput(failed);
      toast('之前发送失败的消息已放回输入框');
    }
    localStorage.rpSessionKey = session.sessionKey;
    localStorage.rpSelectedKind = 'session';
    showSessionView();
    updateSessionHeader();
    $('sendMode').value =
      session.status === 'streaming' || session.status === 'waiting_for_user' ? 'follow-up' : 'prompt';
    if (openView) navigateMobile('session');
    void syncWorkspaceForSelection(session);
    $('messages').replaceChildren();
    closeCommandPicker();
    closeLibrary();
    if (state.promptHistory.backendId !== session.backendId) void loadPromptHistory(session.backendId);
    state.commands = [];
    state.commandsSessionKey = null;
    renderQueueBar();
    renderAdviceBar();
    renderWatchBar();
    markViewedSeen();
    try {
      loadTimeline(session);
      await loadSessionIdentity();
    } catch (error) {
      addCard('加载消息失败', error.message, 'error', true);
    }
    renderSessionList();
    const backend = backendOf(session.backendId);
    if (backend?.ws?.readyState === WebSocket.OPEN)
      backend.ws.send(JSON.stringify({type: 'subscribe_drafts'}));
  }
  async function loadSessionIdentity() {
    if (!state.session) return;
    const info = await requestSession(state.session.sessionKey, '/info');
    state.session.sessionName = info.sessionName || undefined;
    state.contexts.set(state.session.sessionKey, sessionUsage(info));
    renderListItem('session', state.session.sessionKey);
    updateSessionHeader();
  }

  function textContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map(part =>
        part?.type === 'text'
          ? part.text
          : part?.type === 'thinking'
            ? part.thinking || part.text
            : part?.type === 'toolCall'
              ? `${part.name || 'Tool'}\n${JSON.stringify(part.arguments || {}, null, 2)}`
              : ''
      )
      .filter(Boolean)
      .join('\n');
  }
  // Pi persists failed provider responses as empty assistant messages with
  // stopReason="error" and errorMessage. They have no content to render, so
  // handle the error metadata explicitly instead of silently dropping them.
  function renderCardBody(body, content, markdown = false) {
    const value = String(content ?? '');
    body.classList.toggle('markdown', markdown);
    if (markdown && window.marked && window.DOMPurify) {
      body.innerHTML = DOMPurify.sanitize(marked.parse(value, {gfm: true, breaks: true}));
      for (const link of body.querySelectorAll('a')) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
    } else body.textContent = value;
  }
  // The transcript only shows what a human reads linearly: prompts, answers, thinking, dialogs and errors.
  // Everything else (tool calls, bash output, retries, extension chatter) is folded into one collapsed
  // activity group per stretch of activity, whose summary tracks the most recent item while it streams.
  const TRANSCRIPT_KINDS = new Set(['user', 'assistant', 'thinking', 'dialog', 'voice', 'error']);
  function activityGroup(target) {
    const last = target.lastElementChild;
    if (last?.classList?.contains('activity-group')) return last;
    const group = document.createElement('details');
    group.className = 'msg activity-group';
    const summary = document.createElement('summary'),
      text = document.createElement('span'),
      count = document.createElement('span'),
      time = document.createElement('span');
    text.className = 'summary-text';
    text.textContent = '活动';
    count.className = 'activity-count';
    time.className = 'event-time';
    summary.append(text, count, time);
    const items = document.createElement('div');
    items.className = 'activity-items';
    group.append(summary, items);
    target.append(group);
    return group;
  }
  const eventTime = timestamp => {
    const value = Number(timestamp);
    return Number.isFinite(value) && value > 0
      ? new Date(value > 1e12 ? value : value * 1000).toLocaleTimeString()
      : '';
  };
  function updateActivityGroup(group, title, timestamp) {
    const count = group.querySelector('.activity-items').childElementCount;
    group.querySelector('.summary-text').textContent = title || '活动';
    group.querySelector('.activity-count').textContent = `${count} 项`;
    const time = eventTime(timestamp);
    if (time) group.querySelector('.event-time').textContent = time;
  }
  /** A transcript card that is not yet in the page; see addCard and placeCard. */
  function createCard(title, content, kind = 'system', open = false, timestamp) {
    const derivedTitle = !title,
      details = document.createElement('details');
    details.className = `msg ${kind}${derivedTitle ? ' derived-title' : ''}`;
    details.open = open;
    const summary = document.createElement('summary'),
      summaryText = document.createElement('span'),
      summaryLabel = document.createElement('span');
    summaryText.className = 'summary-text';
    summaryText.textContent = title || String(content).trim() || kind;
    summaryLabel.className = 'summary-label';
    summaryLabel.textContent = kind === 'user' ? 'You' : kind === 'assistant' ? 'Assistant' : kind;
    summary.append(summaryText, summaryLabel);
    const time = document.createElement('span');
    time.className = 'event-time';
    time.textContent = eventTime(timestamp);
    summary.append(time);
    const body = document.createElement('div');
    body.className = 'msg-content';
    renderCardBody(body, content, kind === 'assistant');
    details.append(summary, body);
    return {details, summary, summaryText, summaryTime: time, body, kind, content: String(content ?? '')};
  }
  /** Append a card to the transcript, folding non-transcript kinds into the trailing activity group. */
  function placeCard(card, target = $('messages'), timestamp) {
    const group = TRANSCRIPT_KINDS.has(card.kind) ? null : activityGroup(target);
    (group ? group.querySelector('.activity-items') : target).append(card.details);
    card.group = group;
    if (group) updateActivityGroup(group, card.summaryText.textContent, timestamp);
    return card;
  }
  function addCard(title, content, kind = 'system', open = false, timestamp, target = $('messages')) {
    const card = placeCard(createCard(title, content, kind, open, timestamp), target, timestamp);
    if (target === $('messages')) followLatest();
    return card;
  }

  // ---- Following the newest output. The transcript keeps to its end while the reader is there.
  // Scrolling up frees it; scrolling back to the end, or the jump button, follows again.
  const FOLLOW_SLACK = 40;
  function setFollowOutput(on) {
    state.followOutput = on;
    const jump = $('jumpToLatest');
    jump.hidden = on;
    if (on) {
      jump.classList.toggle('has-new', false);
      jump.textContent = '↓ 最新';
    }
  }
  /** New output arrived: stay at the end when following, otherwise just say there is more below. */
  function followLatest(force = false) {
    if (force && !state.followOutput) setFollowOutput(true);
    if (!state.followOutput) {
      const jump = $('jumpToLatest');
      if (!jump.classList.contains('has-new')) {
        jump.classList.toggle('has-new', true);
        jump.textContent = '↓ 有新输出';
      }
      return;
    }
    const box = $('messages');
    box.scrollTop = box.scrollHeight;
    state.messagesScrollTop = box.scrollTop;
  }
  /**
   * Moving up stops following at once, so the stream cannot pull a reader back down. Following stays
   * correct through our own scrolling and through content shrinking: both leave the view at its end.
   */
  function onMessagesScroll() {
    const box = $('messages'),
      top = box.scrollTop,
      distance = box.scrollHeight - box.clientHeight - top;
    if (distance <= 1) {
      if (!state.followOutput) setFollowOutput(true);
    } else if (top < state.messagesScrollTop) {
      if (state.followOutput) setFollowOutput(false);
    } else if (distance <= FOLLOW_SLACK && !state.followOutput) setFollowOutput(true);
    state.messagesScrollTop = top;
  }
  /**
   * The composer takes its height from the transcript when it grows (voice correction, advice, queue, a
   * taller textarea, a soft keyboard). The transcript's last lines are pushed up rather than hidden behind
   * it: a following view stays at the end, and a scrolled-up one keeps its bottom line in view.
   */
  function onMessagesResize() {
    const box = $('messages'),
      height = box.clientHeight,
      shrunk = state.messagesHeight - height;
    state.messagesHeight = height;
    // A hidden transcript (a Terminal, another mobile view) has no edge to keep.
    if (!height) return;
    if (state.followOutput) followLatest();
    else if (shrunk > 0) {
      box.scrollTop += shrunk;
      state.messagesScrollTop = box.scrollTop;
    }
  }
  /** Pi 0.99+ reports the recorded execution time of a finished tool call. */
  function setToolDuration(card, durationMs) {
    const value = Number(durationMs);
    if (!Number.isFinite(value) || value < 0) return;
    const label =
      card.durationLabel ||
      (card.durationLabel = Object.assign(document.createElement('span'), {className: 'tool-duration'}));
    label.textContent =
      value < 1000
        ? `${Math.round(value)} ms`
        : value < 60000
          ? `${(value / 1000).toFixed(1)} s`
          : `${Math.floor(value / 60000)} 分 ${Math.round((value % 60000) / 1000)} 秒`;
    card.summaryTime.before(label);
  }
  /** Live output of a `!` command; once recorded it reappears as a timeline item. */
  function updateBashCard(ev, timestamp) {
    const key = ev.id || 'default';
    let card = state.bashCards.get(key);
    if (!card) {
      card = addCard(ev.command ? `$ ${ev.command}` : '$ bash', '', 'tool', false, timestamp);
      card.content = '';
      state.bashCards.set(key, card);
    }
    if (ev.type === 'bash_execution_update') card.content += String(ev.delta || '');
    else if (ev.type === 'bash_execution_end') {
      state.bashCards.delete(key);
      if (!ev.isError) {
        removeCard(card);
        return;
      }
      // A run that failed to start was never recorded; keep it visible.
      card.details.classList.add('tool-error');
      card.summaryText.textContent = `✗ $ ${ev.command || 'bash'} · ${ev.errorMessage || '失败'}`;
    }
    renderCardBody(card.body, card.content);
    card.summaryTime.textContent = eventTime(timestamp);
    if (card.group) updateActivityGroup(card.group, card.summaryText.textContent, timestamp);
  }
  function removeCard(card) {
    card.details.remove();
    const group = card.group;
    if (!group) return;
    if (group.querySelector('.activity-items').childElementCount) refreshActivityGroup(group);
    else group.remove();
  }
  /** A group's summary shows its newest card, which may just have been replaced or removed. */
  function refreshActivityGroup(group) {
    const last = group.querySelector('.activity-items').lastElementChild;
    updateActivityGroup(group, last?.querySelector('.summary-text')?.textContent);
  }

  // ---- Timeline of the viewed session. Items never change. Focusing the session makes the server send
  // a snapshot (focus_state), then append items in order on the same socket; anything that is not an
  // append makes it send timeline_reset, and the view takes a new snapshot. A tool's call and result
  // are two items shown as one card, and whether a call is running comes from the session's activity.
  // Large bodies load when a card is expanded; they never change, so they are cached for good.
  const TIMELINE_PAGE = 50;
  const CARD_KIND = {
    user: 'user',
    assistant: 'assistant',
    thinking: 'thinking',
    error: 'error',
    bash: 'tool'
  };
  const formatSize = chars => (chars < 1024 ? `${chars} 字符` : `${(chars / 1024).toFixed(1)}K 字符`);
  const RESULT_MARK = {ok: '✓', error: '✗', cancelled: '⊘'};
  function itemTitle(item) {
    const detail = item.summary ? ` · ${item.summary}` : '';
    switch (item.kind) {
      case 'user':
      case 'assistant':
        return null;
      case 'bash':
        return `${RESULT_MARK[item.status] || ''} $ ${item.title}${detail}`;
      case 'tool_result': // Its call is not on this page.
        return `${RESULT_MARK[item.status] || ''} ${item.title}`;
      case 'thinking':
        return item.body === undefined ? `Thinking${detail}` : 'Thinking';
      case 'error':
        return 'LLM Error';
      default:
        return `${item.title || item.kind}${detail}`;
    }
  }
  function itemCard(item) {
    const lazy = item.body === undefined,
      card = createCard(
        itemTitle(item),
        lazy ? `展开以加载（${formatSize(item.size)}）` : item.body,
        CARD_KIND[item.kind] || (item.kind === 'tool_result' ? 'tool' : 'system'),
        item.kind === 'error',
        item.timestamp
      );
    card.item = item;
    card.details.dataset.itemId = item.id;
    card.details.classList.toggle('tool-error', item.status === 'error');
    if (item.durationMs !== undefined) setToolDuration(card, item.durationMs);
    if (lazy) card.details.addEventListener('toggle', () => void expandItem(card));
    return card;
  }
  async function expandItem(card) {
    if (!card.details.open || card.loaded) return;
    card.loaded = true;
    try {
      renderCardBody(card.body, await loadItemBody(card.item), card.item.kind === 'assistant');
    } catch (error) {
      card.loaded = false;
      renderCardBody(card.body, `加载失败：${error.message}`);
    }
  }
  async function loadItemBody(item) {
    const timeline = state.timeline,
      key = `${timeline.backendId}|${timeline.sessionId}|${item.id}`;
    if (state.itemBodies.has(key)) return state.itemBodies.get(key);
    const data = await requestSession(timeline.sessionKey, `/items/${encodeURIComponent(item.id)}`);
    state.itemBodies.set(key, data.body);
    // The browser's HTTP cache keeps everything; this only makes recent expansions instant.
    if (state.itemBodies.size > 200) state.itemBodies.delete(state.itemBodies.keys().next().value);
    return data.body;
  }

  // A tool card: its call, its result once recorded, and while it runs and is expanded, its output.
  const TOOL_MARK = {ok: '✓', error: '✗', running: '⏳', waiting: '⋯', unfinished: '⊘'};
  const TOOL_NOTE = {running: ' · 执行中', waiting: ' · 等待执行', unfinished: ' · 未完成'};
  const entryOf = itemId => itemId.slice(0, itemId.lastIndexOf('.'));
  /** ok/error once recorded; otherwise running, waiting (in the newest calls of a run going on) or unfinished. */
  function toolState(card) {
    if (card.result) return card.result.status;
    const timeline = state.timeline,
      activity = state.activities.get(timeline.sessionKey),
      phase = activity?.phase;
    if (phase?.kind === 'running_tools' && phase.tools.some(tool => tool.toolCallId === card.call.toolCallId))
      return 'running';
    return activity?.run && entryOf(card.call.id) === timeline.lastCallEntry ? 'waiting' : 'unfinished';
  }
  function toolCard(call) {
    const card = createCard(call.title, '', 'tool', false, call.timestamp);
    card.call = card.item = call;
    card.details.dataset.itemId = call.id;
    card.details.addEventListener('toggle', () => void expandTool(card));
    return card;
  }
  function updateToolCard(card) {
    const status = toolState(card),
      {call, result} = card;
    card.summaryText.textContent = `${TOOL_MARK[status]} ${call.title}${call.summary ? ` · ${call.summary}` : ''}${TOOL_NOTE[status] || ''}`;
    card.details.classList.toggle('tool-error', status === 'error');
    if (result?.durationMs !== undefined) setToolDuration(card, result.durationMs);
    if (card.group) refreshActivityGroup(card.group);
    if (card.details.open) void expandTool(card);
  }
  /** Refresh the calls still without a result, whose state follows the session's activity. */
  function refreshToolCards(sessionKey) {
    if (state.timeline?.sessionKey !== sessionKey) return;
    for (const card of state.timeline.toolCards.values()) if (!card.result) updateToolCard(card);
  }
  /** What an expanded tool card shows: the call's arguments, then its result or the output so far. */
  function toolBodyText(card) {
    const head = card.args ?? '加载中…',
      tail = card.result
        ? `— 结果 —\n${card.resultText ?? '加载中…'}`
        : card.output !== undefined
          ? `— 输出 —\n${card.output}`
          : '';
    return [head, tail].filter(Boolean).join('\n\n');
  }
  function renderToolBody(card) {
    renderCardBody(card.body, toolBodyText(card));
  }
  async function loadToolBodies(card) {
    if (card.args === undefined) card.args = card.call.body ?? (await loadItemBody(card.call));
    if (card.result && card.resultText === undefined)
      card.resultText = card.result.body ?? (await loadItemBody(card.result));
  }
  /** Expanding loads the call's and result's bodies; expanding a running call also watches its output. */
  async function expandTool(card) {
    const watch = card.details.open && toolState(card) === 'running';
    if (watch !== !!card.watching) {
      card.watching = watch;
      sendFocused({type: watch ? 'watch' : 'unwatch', toolCallId: card.call.toolCallId});
    }
    if (!card.details.open) return;
    renderToolBody(card);
    try {
      await loadToolBodies(card);
    } catch (error) {
      renderCardBody(card.body, `加载失败：${error.message}`);
      return;
    }
    renderToolBody(card);
  }
  function applyToolOutput(message) {
    const card = state.timeline.toolCards.get(message.toolCallId);
    if (!card || card.result) return;
    card.output = message.output;
    if (card.details.open) renderToolBody(card);
  }

  /** Add items in order: a result joins its call's card, everything else gets a card of its own. */
  function placeItems(items, target) {
    const timeline = state.timeline;
    for (const item of items) {
      const call = item.kind === 'tool_result' ? timeline.toolCards.get(item.toolCallId) : undefined;
      if (call) {
        call.result = item;
        timeline.cards.set(item.id, call);
        updateToolCard(call);
        continue;
      }
      const card = item.kind === 'tool_call' ? toolCard(item) : itemCard(item);
      timeline.cards.set(item.id, card);
      placeCard(card, target, item.timestamp);
      if (item.kind === 'tool_call') {
        timeline.toolCards.set(item.toolCallId, card);
        updateToolCard(card);
      }
    }
  }
  function renderTimelinePage(page, prepend) {
    const timeline = state.timeline,
      box = $('messages'),
      fragment = document.createDocumentFragment();
    if (!prepend) {
      timeline.cards.clear();
      timeline.toolCards.clear();
      const calls = page.items.filter(item => item.kind === 'tool_call');
      timeline.lastCallEntry = calls.length ? entryOf(calls[calls.length - 1].id) : null;
    }
    placeItems(page.items, fragment);
    if (prepend) {
      box.querySelector('#messageHistoryControls')?.remove();
      box.prepend(fragment);
      timeline.items = [...page.items, ...timeline.items];
    } else {
      clearLiveCards();
      state.optimistic = [];
      box.replaceChildren(fragment);
      timeline.items = [...page.items];
      if (!page.items.length) box.innerHTML = '<div class="empty">尚无消息</div>';
      else expandLastMessage(timeline);
    }
    timeline.start = page.start;
    updateMessageHistoryControl();
  }
  function saveTimelineCache() {
    const timeline = state.timeline;
    state.timelineCache.delete(timeline.sessionKey);
    state.timelineCache.set(timeline.sessionKey, {
      sessionId: timeline.sessionId,
      items: timeline.items,
      start: timeline.start
    });
    if (state.timelineCache.size > 20) state.timelineCache.delete(state.timelineCache.keys().next().value);
  }
  /**
   * Show a session: its cached timeline at once, then the snapshot the server answers `focus` with.
   * Until that arrives, detail messages are older than it and are ignored.
   * `jumpToLatest` is false when a reconnect reloads the session being read: the reader keeps their place.
   */
  function loadTimeline(session, jumpToLatest = true) {
    const timeline = {
      sessionKey: session.sessionKey,
      backendId: session.backendId,
      sessionId: null,
      cards: new Map(),
      toolCards: new Map(),
      lastCallEntry: null,
      items: [],
      start: 0,
      ready: false,
      // Opening the session, not a reconnect: its first snapshot shows the last message.
      reveal: jumpToLatest
    };
    state.timeline = timeline;
    discardStreams();
    const box = $('messages'),
      cached = state.timelineCache.get(session.sessionKey),
      top = box.scrollTop;
    if (cached) {
      timeline.sessionId = cached.sessionId;
      renderTimelinePage(cached, false);
    } else box.innerHTML = '<div class="empty">正在加载…</div>';
    if (jumpToLatest || state.followOutput) followLatest(true);
    else box.scrollTop = top;
    if (!sendFocus(true) && !cached) box.innerHTML = '<div class="empty">等待连接 backend…</div>';
    for (const text of state.uncertainSends.get(session.sessionKey) || [])
      showUncertainSend(session.sessionKey, text);
    if (cached && jumpToLatest) revealLastMessage(timeline);
  }
  /** The socket (re)connected: reload what may have changed while it was down. */
  function reconnectTimeline(session) {
    // A session opened while disconnected is still waiting for its first snapshot: just ask for it.
    if (state.timeline?.sessionKey === session.sessionKey && state.timeline.reveal) sendFocus(true);
    else loadTimeline(session, false);
  }

  // ---- The last message is shown expanded (user and assistant bodies always come with the timeline).
  // Opening a Session shows it from where it starts, so what was said last is read from its beginning,
  // not from its end. While the session runs, the view follows its output instead.
  const REVEAL_GAP = 8;
  function lastMessageCard(timeline) {
    for (let i = timeline.items.length - 1; i >= 0; i--) {
      const item = timeline.items[i];
      if (item.kind === 'user' || item.kind === 'assistant') return timeline.cards.get(item.id);
    }
    return undefined;
  }
  function expandLastMessage(timeline) {
    const card = lastMessageCard(timeline);
    if (card) card.details.open = true;
  }
  function revealLastMessage(timeline) {
    const box = $('messages'),
      card = lastMessageCard(timeline);
    if (!card || state.activities.get(timeline.sessionKey)?.run) followLatest(true);
    else {
      box.scrollTop +=
        card.details.getBoundingClientRect().top - box.getBoundingClientRect().top - REVEAL_GAP;
      state.messagesScrollTop = box.scrollTop;
      // A message taller than the view leaves the end below it, where the jump button leads.
      setFollowOutput(box.scrollHeight - box.clientHeight - box.scrollTop <= 1);
    }
    // Where the reader was left; see showSnapshot.
    timeline.revealedTop = box.scrollTop;
  }
  /** Ask for a new snapshot, e.g. when the branch changed. */
  function refocus() {
    if (!state.timeline) return;
    state.timeline.ready = false;
    sendFocus(true);
  }
  function showSnapshot(message) {
    const timeline = state.timeline,
      // Opening shows the last message, unless the reader has scrolled the cached copy shown before.
      // Read before the snapshot replaces the transcript, which may move the position.
      reveal =
        timeline.reveal &&
        (timeline.revealedTop === undefined || $('messages').scrollTop === timeline.revealedTop);
    timeline.reveal = false;
    timeline.sessionId = message.sessionId;
    timeline.snapshots = (timeline.snapshots || 0) + 1;
    renderTimelinePage(message.page, false);
    timeline.ready = true;
    applyLive(message.live);
    restoreExtensionRequests(message.sessionKey, {dialogRequests: message.dialogRequests || []});
    for (const text of state.uncertainSends.get(message.sessionKey) || [])
      showUncertainSend(message.sessionKey, text);
    saveTimelineCache();
    if (reveal) revealLastMessage(timeline);
    // A reconnect or branch switch re-renders; a reader scrolled up keeps their place.
    else if (state.followOutput) followLatest();
    // Now the latest result is on screen.
    markViewedSeen();
  }
  async function loadOlderItems(limit = TIMELINE_PAGE) {
    const timeline = state.timeline;
    if (!timeline?.ready || !timeline.items.length) return;
    const box = $('messages'),
      snapshot = timeline.snapshots;
    const page = await requestSession(
      timeline.sessionKey,
      `/timeline?limit=${limit}&before=${encodeURIComponent(timeline.items[0].id)}`
    );
    // An older page belongs to the snapshot it was asked for.
    if (state.timeline !== timeline || timeline.snapshots !== snapshot) return;
    const oldHeight = box.scrollHeight,
      oldTop = box.scrollTop;
    if (page.sessionId !== timeline.sessionId) return refocus();
    renderTimelinePage(page, true);
    box.scrollTop = oldTop + (box.scrollHeight - oldHeight);
    saveTimelineCache();
  }
  function updateMessageHistoryControl() {
    $('messageHistoryControls')?.remove();
    const timeline = state.timeline;
    if (!timeline || timeline.start <= 0) return;
    const controls = document.createElement('div');
    controls.id = 'messageHistoryControls';
    controls.className = 'message-history-controls';
    const older = document.createElement('button');
    older.id = 'loadOlderMessages';
    older.type = 'button';
    older.textContent = `加载更早的对话（还有 ${timeline.start} 项）`;
    // Disabled while its page loads: a second request before the first answers would prepend it twice.
    older.onclick = () => {
      older.disabled = true;
      loadOlderItems()
        .catch(error => toast(error.message))
        .finally(() => (older.disabled = false));
    };
    const all = document.createElement('button');
    all.id = 'loadAllMessages';
    all.type = 'button';
    all.textContent = '加载全部对话';
    all.onclick = async () => {
      all.disabled = older.disabled = true;
      all.textContent = '正在加载全部对话…';
      try {
        while (state.timeline === timeline && timeline.start > 0) await loadOlderItems(500);
      } catch (error) {
        toast(error.message);
      } finally {
        all.disabled = older.disabled = false;
        all.textContent = '加载全部对话';
      }
    };
    controls.append(older, all);
    $('messages').prepend(controls);
  }
  function applyItems(message) {
    const timeline = state.timeline,
      box = $('messages');
    if (message.clearLive) clearLiveCards();
    if (!message.items.length) return;
    box.querySelector('.empty')?.remove();
    for (const card of state.optimistic.splice(0)) removeCard(card);
    const calls = message.items.filter(item => item.kind === 'tool_call');
    if (calls.length) timeline.lastCallEntry = entryOf(calls[calls.length - 1].id);
    placeItems(message.items, box);
    timeline.items.push(...message.items);
    // A reply stays expanded once recorded, as it was while it streamed.
    for (const item of message.items)
      if (item.kind === 'assistant') timeline.cards.get(item.id).details.open = true;
    // Older calls without a result are no longer the newest: they did not finish.
    if (calls.length) refreshToolCards(timeline.sessionKey);
    saveTimelineCache();
    followLatest();
  }
  /** Messages of the focused session's detail stream, and its events that add to the transcript. */
  function handleDetail(message) {
    const timeline = state.timeline;
    if (!timeline || timeline.sessionKey !== message.sessionKey || state.selectedKind !== 'session') return;
    if (message.type === 'focus_state') return showSnapshot(message);
    if (message.type === 'focus_error') {
      addCard('加载消息失败', message.error?.message || '', 'error', true);
      return;
    }
    if (!timeline.ready) return; // Older than the snapshot on its way, which includes it.
    if (message.type === 'session_event') renderTranscriptEvent(message);
    else if (message.type === 'delta') appendDelta(message.kind, message.delta);
    else if (message.type === 'items') applyItems(message);
    else if (message.type === 'timeline_reset') refocus();
    else if (message.type === 'tool_output') applyToolOutput(message);
  }

  // ---- Streamed text of the message being generated. Its cards stay until the server
  // reports the message recorded (`items` with clearLive) and its timeline items replace them.
  function applyLive(live) {
    clearLiveCards();
    if (live?.thinking) appendDelta('thinking', live.thinking);
    if (live?.text) appendDelta('text', live.text);
  }
  function appendDelta(kind, delta) {
    const stream =
      kind === 'text'
        ? ensureStream('assistant', null, 'assistant')
        : ensureStream('thinking', 'Thinking', 'thinking');
    stream.content += delta || '';
    scheduleStreamPaint(stream);
  }
  function ensureStream(key, title, kind) {
    if (!state.streams.has(key)) {
      $('messages').querySelector('.empty')?.remove();
      const card = addCard(title, '', kind, true);
      card.renderFrame = null;
      state.streams.set(key, card);
      state.liveCards.push(card);
    }
    return state.streams.get(key);
  }
  // Parsing and sanitizing the complete accumulated Markdown for every tiny
  // provider delta is O(n²) and can leave the browser minutes behind the session.
  // Paint plain text at most once per animation frame and parse Markdown once
  // when the message finishes.
  function paintStream(card) {
    card.renderFrame = null;
    card.body.textContent = card.content;
    card.summaryText.textContent = (card.content.trim().split('\n')[0] || card.kind || 'Assistant').slice(
      0,
      160
    );
    followLatest();
  }
  function scheduleStreamPaint(card) {
    if (card.renderFrame === null) card.renderFrame = requestAnimationFrame(() => paintStream(card));
  }
  /** The run ended: render the streamed Markdown once while waiting for the recorded items. */
  function finalizeSessionStreams() {
    for (const [key, card] of state.streams) {
      if (card.renderFrame !== null) cancelAnimationFrame(card.renderFrame);
      card.renderFrame = null;
      renderCardBody(card.body, card.content, key === 'assistant');
      card.summaryText.textContent = (card.content.trim().split('\n')[0] || key).slice(0, 160);
    }
    state.streams.clear();
  }
  function stopStreams() {
    for (const card of state.streams.values())
      if (card.renderFrame !== null && card.renderFrame !== undefined) cancelAnimationFrame(card.renderFrame);
    state.streams.clear();
  }
  function clearLiveCards() {
    stopStreams();
    for (const card of state.liveCards.splice(0)) card.details.remove();
  }
  /** Forget all live state; the caller replaces the transcript. */
  function discardStreams() {
    stopStreams();
    state.liveCards = [];
    state.bashCards.clear();
  }
  function extensionRequest(sessionKey, ev, timestamp) {
    if ($(`extension-request-${ev.requestId}`)) return;
    $('messages').querySelector('.empty')?.remove();
    const card = addCard(
      ev.title || `Extension ${ev.kind}`,
      ev.message || ev.placeholder || ev.prefill || '',
      'dialog',
      true,
      timestamp
    );
    const controls = document.createElement('div');
    controls.className = 'dialog-actions';
    controls.id = `extension-request-${ev.requestId}`;
    const send = async value => {
      try {
        await postSession(sessionKey, '/extension-response', {requestId: ev.requestId, value});
        controls.replaceChildren(document.createTextNode('已响应'));
      } catch (e) {
        toast(e.message);
      }
    };
    if (ev.kind === 'select')
      for (const option of ev.options || []) {
        const b = document.createElement('button');
        b.textContent = option;
        b.onclick = () => send(option);
        controls.append(b);
      }
    else if (ev.kind === 'confirm') {
      for (const [label, value] of [
        ['否', false],
        ['是', true]
      ]) {
        const b = document.createElement('button');
        b.textContent = label;
        b.onclick = () => send(value);
        controls.append(b);
      }
    } else {
      const input =
        ev.kind === 'editor' ? document.createElement('textarea') : document.createElement('input');
      input.value = ev.prefill || '';
      input.placeholder = ev.placeholder || '';
      const b = document.createElement('button');
      b.textContent = '提交';
      b.onclick = () => send(input.value);
      controls.append(input, b);
    }
    card.body.append(controls);
  }
  /** Steering and follow-up messages Pi has queued for the running turn. */
  function setSessionQueue(sessionKey, queue) {
    const value = {steering: queue?.steering || [], followUp: queue?.followUp || []};
    if (value.steering.length || value.followUp.length) state.queues.set(sessionKey, value);
    else state.queues.delete(sessionKey);
    if (state.selectedKind === 'session' && state.session?.sessionKey === sessionKey) renderQueueBar();
  }
  function renderQueueBar() {
    const queue = state.session ? state.queues.get(state.session.sessionKey) : null,
      bar = $('queueBar');
    if (!queue) {
      bar.hidden = true;
      $('queueItems').replaceChildren();
      return;
    }
    const parts = [];
    if (queue.steering.length) parts.push(`Steer ${queue.steering.length}`);
    if (queue.followUp.length) parts.push(`Follow-up ${queue.followUp.length}`);
    const preview = [...queue.steering, ...queue.followUp][0] || '';
    $('queueText').textContent =
      `排队中：${parts.join(' · ')}${preview ? ` — ${preview.replace(/\s+/g, ' ').slice(0, 60)}` : ''}`;
    const items = $('queueItems');
    items.replaceChildren();
    for (const [from, label, target] of [
      ['steering', 'Steer', 'Follow-up'],
      ['followUp', 'Follow-up', 'Steer']
    ]) {
      queue[from].forEach((text, index) => {
        const row = document.createElement('div');
        row.className = 'queue-item';
        const preview = document.createElement('span');
        preview.textContent = `${label}: ${text}`;
        preview.title = text;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = `改为 ${target}`;
        button.onclick = async () => {
          const sessionKey = state.session.sessionKey;
          button.disabled = true;
          try {
            await postSession(sessionKey, '/queue/move', {from, index, expected: text});
          } catch (error) {
            toast(`切换失败：${error.message}`);
            try {
              setSessionQueue(sessionKey, await requestSession(sessionKey, '/queue'));
            } catch {}
          } finally {
            button.disabled = false;
          }
        };
        row.append(preview, button);
        items.append(row);
      });
    }
    bar.hidden = false;
  }
  // Follow-up advice: what the server's decision model thinks should happen after a run settled.
  const ADVICE_OUTCOMES = {
    done: ['✅', '已完成，无需跟进'],
    continue: ['▶️', 'AI 可以直接继续'],
    needs_user: ['💬', '需要你回复']
  };
  const percent = value => `${Math.round(Number(value) * 100)}%`;
  /** Icon and one-line description of an advice, for the bar and the session list. */
  function adviceSummary(advice) {
    if (advice.state === 'analyzing') return ['🤔', '正在判断是否需要跟进…'];
    if (advice.state === 'error') return ['⚠️', advice.error || '跟进判断失败'];
    return ADVICE_OUTCOMES[advice.outcome] || ['❔', advice.outcome];
  }
  function setSessionAdvice(sessionKey, advice) {
    if (advice) state.advice.set(sessionKey, advice);
    else if (!state.advice.delete(sessionKey)) return;
    renderListItem('session', sessionKey);
    if (state.session?.sessionKey === sessionKey) renderAdviceBar();
  }
  // ---- Unseen results: a finished run whose session no device has shown since.
  /**
   * The session's transcript is on screen: selected, its snapshot rendered (not loading, failed or from
   * before a reconnect), the page visible, and on a phone its view open.
   */
  function sessionInView(sessionKey) {
    return (
      state.selectedKind === 'session' &&
      state.session?.sessionKey === sessionKey &&
      state.timeline?.sessionKey === sessionKey &&
      state.timeline.ready &&
      document.visibilityState === 'visible' &&
      (!isMobile() || state.mobileView === 'session')
    );
  }
  function setUnseen(sessionKey, result) {
    if (result) state.unseen.set(sessionKey, result);
    else if (!state.unseen.delete(sessionKey)) return;
    renderListItem('session', sessionKey);
    renderUnseenPanel();
    if (result) markViewedSeen();
  }
  function markSeen(sessionKey) {
    if (!state.unseen.has(sessionKey)) return;
    const {backendId, remoteId} = splitResourceKey(sessionKey),
      backend = backendOf(backendId);
    if (backend?.ws?.readyState !== WebSocket.OPEN) return;
    // Which result was seen: one that finishes while this is under way must stay new.
    const {settledAt} = state.unseen.get(sessionKey);
    backend.ws.send(JSON.stringify({type: 'mark_seen', sessionId: remoteId, settledAt}));
    setUnseen(sessionKey, null);
  }
  function markViewedSeen() {
    const sessionKey = state.session?.sessionKey;
    if (sessionKey && state.unseen.has(sessionKey) && sessionInView(sessionKey)) markSeen(sessionKey);
  }
  const unseenTime = time => {
    const date = new Date(time),
      clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    return date.toDateString() === new Date().toDateString()
      ? clock
      : `${date.getMonth() + 1}/${date.getDate()} ${clock}`;
  };
  /** The 待查看 list above the sessions: every unseen result of a listed session, newest first. */
  function renderUnseenPanel() {
    const panel = $('unseenResults');
    if (!panel) return;
    const items = state.sessions
      .filter(session => state.unseen.has(session.sessionKey))
      .filter(session => !state.backendFilter || session.backendId === state.backendFilter)
      .map(session => ({session, result: state.unseen.get(session.sessionKey)}))
      .sort((a, b) => b.result.settledAt - a.result.settledAt);
    panel.hidden = !items.length;
    $('unseenCount').textContent = String(items.length);
    $('unseenItems').replaceChildren(
      ...items.map(({session, result}) => {
        const row = el(
          'div',
          {
            className: `unseen-item unseen-${result.outcome}`,
            title: '打开 Session 查看结果',
            onclick: () => selectSession(session).catch(error => toast(error.message))
          },
          el(
            'div',
            {className: 'unseen-head'},
            el('span', {textContent: result.outcome === 'error' ? '⚠️' : '✅'}),
            el('b', {textContent: sessionLabel(session)}),
            el('small', {textContent: unseenTime(result.settledAt)})
          ),
          el('div', {className: 'unseen-preview', textContent: result.preview})
        );
        const actions = unseenActions(session);
        if (actions.length) row.querySelector('.unseen-head').append(...actions);
        return row;
      })
    );
  }
  /** Extra buttons of an unseen row (the call feature adds one). */
  let unseenActions = () => [];
  function markAllSeen() {
    for (const sessionKey of [...state.unseen.keys()])
      if (!state.backendFilter || splitResourceKey(sessionKey).backendId === state.backendFilter)
        markSeen(sessionKey);
  }
  async function dismissAdvice(sessionKey) {
    setSessionAdvice(sessionKey, null);
    try {
      await requestSession(sessionKey, '/follow-up-advice', {method: 'DELETE'});
    } catch (error) {
      console.warn('Unable to dismiss follow-up advice', error);
    }
  }
  /** Fill the composer with a suggestion; send it only when the composer had nothing of its own. */
  function useSuggestion(text, send) {
    const empty = !$('input').value.trim();
    putInComposer(text);
    if (!send) return;
    if (empty) $('prompt').requestSubmit();
    else toast('输入框里已有内容：建议已插入，请确认后发送');
  }
  function renderAdviceBar() {
    const bar = $('adviceBar'),
      session = state.selectedKind === 'session' ? state.session : null,
      advice = session && state.advice.get(session.sessionKey);
    if (!advice) {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    const sessionKey = session.sessionKey,
      [icon, label] = adviceSummary(advice),
      meta = [];
    if (advice.state === 'ready') {
      if (Number.isFinite(advice.probability)) meta.push(`把握 ${percent(advice.probability)}`);
      if (Number.isFinite(advice.complete)) meta.push(`回答完整度 ${percent(advice.complete)}`);
    }
    const button = (text, onclick, title = '') =>
      el('button', {type: 'button', textContent: text, title, onclick});
    const head = el(
      'div',
      {className: 'advice-head'},
      el('b', {textContent: `${icon} ${label}`}),
      el('small', {textContent: meta.join(' · ')})
    );
    const actions = el('span', {className: 'advice-actions'});
    if (advice.state === 'ready' && advice.outcome === 'continue')
      actions.append(
        button('填入「继续」', () => useSuggestion('继续', false)),
        button('发送「继续」', () => useSuggestion('继续', true))
      );
    const suggestion = advice.suggestion;
    if (suggestion) {
      // A template with $1/$@ placeholders needs editing before it can be sent.
      const sendable = !(suggestion.source === 'template' && promptLibrary.usesArguments(suggestion.text));
      actions.append(button('填入', () => useSuggestion(suggestion.text, false)));
      if (sendable) actions.append(button('发送', () => useSuggestion(suggestion.text, true)));
    }
    actions.append(button('×', () => void dismissAdvice(sessionKey), '忽略这条建议'));
    head.append(actions);
    const nodes = [head];
    if (suggestion) {
      const source =
        suggestion.source === 'template'
          ? `匹配模板 /${suggestion.name}（${percent(suggestion.probability)}）`
          : `草拟回复 · ${suggestion.model}`;
      nodes.push(
        el('small', {className: 'advice-source', textContent: source}),
        el('div', {className: 'advice-text', textContent: suggestion.text, title: suggestion.text})
      );
    }
    if (advice.state === 'ready' && advice.error)
      nodes.push(el('small', {className: 'advice-error', textContent: advice.error}));
    bar.className = `advice-${advice.state === 'ready' ? advice.outcome : advice.state}`;
    bar.replaceChildren(...nodes);
    bar.hidden = false;
  }
  function restoreExtensionRequests(sessionKey, activity) {
    if (
      state.selectedKind !== 'session' ||
      state.session?.sessionKey !== sessionKey ||
      !activity?.dialogRequests
    )
      return;
    const requests = activity.dialogRequests,
      ids = new Set(requests.map(request => `extension-request-${request.requestId}`));
    for (const controls of $('messages').querySelectorAll('.dialog-actions')) {
      if (!ids.has(controls.id)) controls.replaceChildren(document.createTextNode('已结束'));
    }
    for (const request of requests) extensionRequest(sessionKey, request);
  }
  function stopVoiceAudio() {
    state.voiceAudio.generation++;
    for (const source of state.voiceAudio.sources) {
      try {
        source.stop();
      } catch {}
    }
    state.voiceAudio.sources.clear();
    state.voiceAudio.nextTime = 0;
    state.voiceAudio.playbackId = null;
    state.voiceAudio.backendId = null;
  }
  async function ensureAudioContext() {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) throw Error('当前浏览器不支持音频播放');
    state.voiceAudio.context ??= new AudioContext();
    if (state.voiceAudio.context.state === 'suspended') await state.voiceAudio.context.resume();
    return state.voiceAudio.context;
  }
  function playVoiceChunk(event, backendId) {
    if (!state.voicePlaybackEnabled || !event.audio) return;
    const generation = state.voiceAudio.generation;
    state.voiceAudio.decodeChain = state.voiceAudio.decodeChain
      .then(async () => {
        const context = await ensureAudioContext();
        if (generation !== state.voiceAudio.generation) return;
        state.voiceAudio.playbackId = event.playbackId;
        state.voiceAudio.backendId = backendId;
        const raw = atob(event.audio),
          bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
        let buffer;
        if (event.encoding === 'mp3') buffer = await context.decodeAudioData(bytes.buffer.slice(0));
        else {
          const samples = new Float32Array(Math.floor(bytes.length / 2));
          for (let i = 0; i < samples.length; i++) {
            let value = bytes[i * 2] | (bytes[i * 2 + 1] << 8);
            if (value & 0x8000) value -= 0x10000;
            samples[i] = value / 32768;
          }
          const rate = Number(event.sampleRate || 24000);
          buffer = context.createBuffer(1, samples.length, rate);
          buffer.copyToChannel(samples, 0);
        }
        if (generation !== state.voiceAudio.generation || state.voiceAudio.playbackId !== event.playbackId)
          return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const start = Math.max(context.currentTime + 0.03, state.voiceAudio.nextTime || 0);
        source.start(start);
        state.voiceAudio.nextTime = start + buffer.duration;
        state.voiceAudio.sources.add(source);
        source.onended = () => state.voiceAudio.sources.delete(source);
      })
      .catch(error => toast(`语音播放失败：${error.message}`));
  }
  function handleVoiceEvent(message) {
    const ev = message.event || {},
      selected = state.selectedKind === 'session' && state.session?.sessionKey === message.sessionKey,
      key = `voice-${resourceKey(message.backendId, ev.playbackId || message.sessionKey)}`;
    if (ev.type === 'voice_start') {
      if (state.voicePlaybackEnabled) void ensureAudioContext().catch(() => {});
      if (selected) {
        const c = ensureStream(key, '语音摘要', 'voice');
        c.content = '';
        renderCardBody(c.body, '正在生成语音摘要…', false);
      }
    } else if (ev.type === 'voice_summary_delta') {
      if (selected) {
        const c = ensureStream(key, '语音摘要', 'voice');
        c.content += ev.text || '';
        renderCardBody(c.body, c.content, false);
        c.summaryText.textContent = '语音摘要';
      }
    } else if (ev.type === 'voice_audio_chunk')
      playVoiceChunk({...ev, playbackId: resourceKey(message.backendId, ev.playbackId)}, message.backendId);
    else if (ev.type === 'voice_cancelled') {
      stopVoiceAudio();
    } else if (ev.type === 'voice_error') {
      if (selected) addCard('语音服务', ev.message || '语音生成失败', 'error', true);
    } else if (ev.type === 'voice_end') {
      if (selected) state.streams.delete(key);
    }
  }
  function updateVoiceButton() {
    const button = $('voicePlayback');
    button.textContent = state.voicePlaybackEnabled ? '语音已启用' : '启用语音';
    button.title = state.voicePlaybackEnabled ? '点击关闭 Agent 语音摘要' : '点击启用 Agent 语音摘要播放';
  }
  async function toggleVoicePlayback() {
    state.voicePlaybackEnabled = !state.voicePlaybackEnabled;
    localStorage.rpVoicePlayback = String(state.voicePlaybackEnabled);
    updateVoiceButton();
    if (state.voicePlaybackEnabled) {
      try {
        await ensureAudioContext();
        toast('Agent 完成后将播放语音摘要');
      } catch (error) {
        state.voicePlaybackEnabled = false;
        localStorage.rpVoicePlayback = 'false';
        updateVoiceButton();
        toast(error.message);
      }
    } else stopVoiceAudio();
  }
  function updateSottoDraft(voice) {
    if (state.voiceStream !== voice) return;
    const input = voice.input,
      text = [...voice.finals.values(), voice.partial].filter(Boolean).join(' ');
    if (text === voice.inserted) return;
    if (input.value.slice(voice.at, voice.at + voice.inserted.length) !== voice.inserted) {
      finishSottoStream(voice, true);
      toast('输入框内容已被修改，语音输入已停止；现有文字不会覆盖');
      return;
    }
    input.setRangeText(text, voice.at, voice.at + voice.inserted.length, 'end');
    voice.inserted = text;
    state.voiceCorrection?.observe(voice, text);
  }
  function finishSottoStream(voice, abort = false, reason = '') {
    if (state.voiceStream !== voice) return;
    state.voiceStream = null;
    clearTimeout(voice.timer);
    clearTimeout(voice.idleTimer);
    voice.stream?.getTracks().forEach(track => {
      track.onended = null;
      track.stop();
    });
    voice.node?.disconnect();
    voice.source?.disconnect();
    voice.sink?.disconnect();
    if (voice.node?.port) voice.node.port.onmessage = null;
    if (voice.node) voice.node.onaudioprocess = null;
    if (voice.context) void voice.context.close().catch(() => {});
    if (voice.socket?.readyState === WebSocket.OPEN || voice.socket?.readyState === WebSocket.CONNECTING)
      voice.socket.close();
    $('voiceInput').disabled = false;
    $('voiceInput').classList.remove('recording');
    $('voiceInput').textContent = '🎙';
    $('voiceInput').title = '开始语音输入（Space；输入框内 Alt+Shift+V）';
    if (
      abort &&
      voice.partial &&
      voice.input.value.slice(voice.at, voice.at + voice.inserted.length) === voice.inserted
    ) {
      const text = [...voice.finals.values()].filter(Boolean).join(' ');
      voice.input.setRangeText(text, voice.at, voice.at + voice.inserted.length, 'end');
      voice.inserted = text;
    }
    state.voiceCorrection?.end(voice, voice.inserted);
    if (reason) toast(reason);
  }
  function finishSottoAudio(voice) {
    if (state.voiceStream !== voice || voice.phase !== 'draining') return;
    if (voice.socket.readyState !== WebSocket.OPEN)
      return finishSottoStream(voice, true, '语音连接已断开，无法完成识别');
    voice.phase = 'finishing';
    voice.node?.disconnect();
    voice.socket.send(JSON.stringify({type: 'stop'}));
    clearTimeout(voice.timer);
    voice.timer = setTimeout(() => finishSottoStream(voice, true, '等待语音识别结果超时'), 12000);
  }
  function stopSottoStream(voice) {
    if (state.voiceStream !== voice) return;
    if (voice.phase === 'starting') return finishSottoStream(voice, true);
    if (voice.phase !== 'recording') return;
    voice.phase = 'draining';
    clearTimeout(voice.idleTimer);
    voice.source?.disconnect();
    voice.stream.getTracks().forEach(track => {
      track.onended = null;
      track.stop();
    });
    $('voiceInput').classList.remove('recording');
    $('voiceInput').textContent = '…';
    $('voiceInput').disabled = true;
    // Keep accepting queued PCM until the worklet confirms that its final buffer was sent.
    if (voice.node?.port) {
      voice.timer = setTimeout(() => finishSottoStream(voice, true, '麦克风尾部音频处理超时'), 3000);
      voice.node.port.postMessage({type: 'flush'});
    } else finishSottoAudio(voice);
  }
  function sendSottoPcm(voice, pcm) {
    if (state.voiceStream !== voice || !['recording', 'draining'].includes(voice.phase)) return;
    if (voice.socket.readyState !== WebSocket.OPEN || voice.socket.bufferedAmount >= 500000)
      return finishSottoStream(voice, true, '实时语音连接中断或处理不过来，录音已停止');
    voice.socket.send(pcm);
  }
  // Dictation survives switching views and sessions; it ends when the user stops it or nothing new is recognised.
  const SOTTO_IDLE_MS = 60000;
  function touchSottoIdle(voice) {
    clearTimeout(voice.idleTimer);
    voice.idleTimer = setTimeout(() => {
      if (state.voiceStream !== voice || voice.phase !== 'recording') return;
      toast('1 分钟没有新的识别文字，语音输入已自动停止');
      stopSottoStream(voice);
    }, SOTTO_IDLE_MS);
  }
  async function startSottoStream() {
    if (state.voiceStream) return;
    if (!navigator.mediaDevices?.getUserMedia) return toast('当前浏览器不支持麦克风录音');
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return toast('当前浏览器不支持实时音频采集');
    const sessionKey = state.session.sessionKey,
      speechBackend = transcriptionBackend(),
      input = $('input');
    // One owner from permission acquisition through final result. Cancelling invalidates pending awaits.
    const voice = {
      sessionKey,
      transcribeBackendId: speechBackend.id,
      input,
      at: input.selectionStart,
      inserted: '',
      finals: new Map(),
      partial: '',
      phase: 'starting',
      stream: null,
      context: null,
      socket: null,
      timer: null,
      idleTimer: null,
      node: null,
      source: null,
      sink: null
    };
    state.voiceStream = voice;
    state.voiceCorrection?.begin(voice);
    $('voiceInput').textContent = '…';
    $('voiceInput').title = '正在启动语音输入，点击取消';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      if (state.voiceStream !== voice) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      voice.stream = stream;
      stream.getTracks().forEach(track => {
        track.onended = () => finishSottoStream(voice, true, '麦克风已断开或录音权限被撤销');
      });
      const context = (voice.context = new Audio());
      voice.timer = setTimeout(() => finishSottoStream(voice, true, '启动实时语音服务超时'), 30000);
      if (context.audioWorklet && window.AudioWorkletNode)
        await context.audioWorklet.addModule('/voice-pcm.js');
      if (state.voiceStream !== voice) return;
      const backend = backendOf(voice.transcribeBackendId);
      if (backend?.status !== 'connected' || !backend.statusInfo?.sottoStt?.enabled)
        throw Error('语音识别 Backend 已断开');
      const url = backend.base.replace(/^http/, 'ws') + '/api/v1/transcribe/ws';
      const socket = (voice.socket = new WebSocket(
        url,
        backend.token ? ['access-token.' + backend.token] : []
      ));
      socket.onmessage = event => {
        if (state.voiceStream !== voice) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          if (voice.phase !== 'starting') return;
          try {
            socket.send(JSON.stringify({type: 'start', sample_rate: context.sampleRate, format: 'float32'}));
            voice.source = context.createMediaStreamSource(stream);
            voice.sink = context.createGain();
            voice.sink.gain.value = 0;
            if (context.audioWorklet && window.AudioWorkletNode) {
              voice.node = new AudioWorkletNode(context, 'voice-pcm');
              voice.node.port.onmessage = e =>
                e.data?.type === 'flushed' ? finishSottoAudio(voice) : sendSottoPcm(voice, e.data);
            } else {
              voice.node = context.createScriptProcessor(4096, 1, 1);
              voice.node.onaudioprocess = e =>
                sendSottoPcm(voice, new Float32Array(e.inputBuffer.getChannelData(0)).buffer);
            }
            voice.phase = 'recording';
            voice.source.connect(voice.node);
            voice.node.connect(voice.sink);
            voice.sink.connect(context.destination);
            void context
              .resume()
              .catch(error => finishSottoStream(voice, true, `无法启动麦克风：${error.message}`));
            clearTimeout(voice.timer);
            touchSottoIdle(voice);
            $('voiceInput').textContent = '■';
            $('voiceInput').title = '正在录音，点击停止（停顿不会结束录音）';
            $('voiceInput').classList.add('recording');
          } catch (error) {
            finishSottoStream(voice, true, `无法采集音频：${error.message}`);
          }
        } else if (msg.type === 'partial' && voice.phase === 'recording') {
          const text = String(msg.text || '');
          if (text && text !== voice.partial) touchSottoIdle(voice);
          voice.partial = text;
          updateSottoDraft(voice);
        } else if (msg.type === 'final') {
          // A final ends one sentence, not the recording. Only the user's stop ends capture.
          const text = String(msg.text || '');
          if (text && voice.phase === 'recording') touchSottoIdle(voice);
          voice.finals.set(msg.segment, text);
          voice.partial = '';
          updateSottoDraft(voice);
        } else if (msg.type === 'error') {
          finishSottoStream(voice, true, `Sotto 语音识别：${msg.message || '未知错误'}`);
        }
      };
      socket.onerror = () => finishSottoStream(voice, true, '无法连接 Sotto 实时语音服务');
      socket.onclose = event => {
        const expected = voice.phase === 'finishing' && event.code === 1000;
        finishSottoStream(voice, !expected, expected ? '' : `实时语音连接意外断开（${event.code}）`);
      };
    } catch (error) {
      finishSottoStream(voice, true, `无法开始语音输入：${error.message}`);
    }
  }
  async function toggleVoiceInput() {
    // Stopping a recording is always possible; a call only keeps new ones from starting.
    if (state.voiceStream) return stopSottoStream(state.voiceStream);
    if (state.mediaRecorder) {
      if (state.mediaRecorder.state === 'recording') {
        $('voiceInput').disabled = true;
        state.mediaRecorder.stop();
      }
      return;
    }
    if (agentCalls.micBusy()) return toast('通话中，麦克风由来电使用');
    if ($('voiceInput').disabled) return;
    if (!state.voiceSttEnabled) return toast('服务端未启用语音识别');
    if (!state.session) return toast('请先选择 Session');
    if (transcriptionBackend()?.statusInfo?.sottoStt?.enabled) return startSottoStream();
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
      return toast('当前浏览器不支持麦克风录音');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true}),
        preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(type =>
          MediaRecorder.isTypeSupported(type)
        );
      state.mediaStream = stream;
      state.mediaChunks = [];
      state.mediaRecorder = new MediaRecorder(stream, preferred ? {mimeType: preferred} : undefined);
      state.mediaRecorder.ondataavailable = event => {
        if (event.data.size) state.mediaChunks.push(event.data);
      };
      state.voiceCorrection?.clear();
      state.mediaSessionKey = state.session.sessionKey;
      state.mediaBackendId = transcriptionBackend()?.id;
      state.mediaRecorder.onstop = () => void transcribeVoice();
      state.mediaRecorder.start(250);
      $('voiceInput').textContent = '■';
      $('voiceInput').title = '停止并识别';
      $('voiceInput').classList.add('recording');
      state.mediaTimer = setTimeout(() => {
        if (state.mediaRecorder?.state === 'recording') {
          $('voiceInput').disabled = true;
          state.mediaRecorder.stop();
        }
      }, 60000);
    } catch (error) {
      state.mediaStream?.getTracks().forEach(track => track.stop());
      state.mediaStream = null;
      state.mediaRecorder = null;
      state.mediaChunks = [];
      state.mediaSessionKey = null;
      state.mediaBackendId = null;
      $('voiceInput').disabled = false;
      toast(`无法录音：${error.message}`);
    }
  }
  async function transcribeVoice() {
    clearTimeout(state.mediaTimer);
    const recorder = state.mediaRecorder,
      mime = recorder?.mimeType || 'audio/webm',
      blob = new Blob(state.mediaChunks, {type: mime}),
      sessionKey = state.mediaSessionKey,
      speechBackendId = state.mediaBackendId;
    state.mediaStream?.getTracks().forEach(track => track.stop());
    state.mediaRecorder = null;
    state.mediaStream = null;
    state.mediaChunks = [];
    state.mediaSessionKey = null;
    state.mediaBackendId = null;
    $('voiceInput').textContent = '…';
    $('voiceInput').disabled = true;
    $('voiceInput').classList.remove('recording');
    if (!sessionKey) {
      $('voiceInput').textContent = '🎙';
      $('voiceInput').disabled = false;
      return;
    }
    const transcribeBackend = backendOf(speechBackendId);
    if (transcribeBackend?.status !== 'connected') {
      $('voiceInput').textContent = '🎙';
      $('voiceInput').disabled = false;
      return toast('语音识别 Backend 已断开');
    }
    const pending = {
      sessionKey,
      transcribeBackendId: speechBackendId,
      controller: new AbortController()
    };
    state.pendingTranscription = pending;
    try {
      const response = await fetch(transcribeBackend.base + '/api/v1/transcribe', {
        method: 'POST',
        headers: {
          ...(transcribeBackend.token ? {Authorization: `Bearer ${transcribeBackend.token}`} : {}),
          'Content-Type': mime,
          'X-Audio-Filename': mime.includes('mp4') ? 'recording.m4a' : 'recording.webm'
        },
        body: blob,
        signal: pending.controller.signal
      });
      const body = await response.json().catch(() => ({}));
      if (state.pendingTranscription !== pending) return;
      if (!response.ok) throw Error(body.error?.message || `HTTP ${response.status}`);
      const text = body.data?.text?.trim();
      if (text) {
        // The composer is shared, so the text is kept even if another session is selected by now.
        const input = $('input'),
          prefix = input.value && !/\s$/.test(input.value) ? ' ' : '',
          at = input.value.length + prefix.length;
        input.value += prefix + text;
        const owner = {sessionKey, transcribeBackendId: speechBackendId, input, at};
        state.voiceCorrection?.begin(owner);
        state.voiceCorrection?.end(owner, text);
        // From the keyboard the next key (e.g. `s` to send) must stay a shortcut, not text.
        if (!shortcuts.inNormalMode()) input.focus();
        toast('语音已转换为文字');
      } else toast('没有识别到语音');
    } catch (error) {
      if (state.pendingTranscription === pending) toast(`语音识别失败：${error.message}`);
    } finally {
      if (state.pendingTranscription === pending) {
        state.pendingTranscription = null;
        $('voiceInput').textContent = '🎙';
        $('voiceInput').disabled = false;
        $('voiceInput').title = '开始语音输入（Space；输入框内 Alt+Shift+V）';
      }
    }
  }
  const handledDrafts = new Set();
  function handleDraftEvent(message) {
    const draft = message.draft,
      backend = backendOf(message.backendId);
    if (!draft || typeof draft.text !== 'string' || !backend) return;
    const ack = () => {
      handledDrafts.add(draft.id);
      if (handledDrafts.size > 200) handledDrafts.delete(handledDrafts.values().next().value);
      if (backend.ws?.readyState === WebSocket.OPEN)
        backend.ws.send(JSON.stringify({type: 'draft_ack', id: draft.id}));
    };
    if (handledDrafts.has(draft.id)) {
      ack();
      return;
    }
    try {
      // The voice client cannot select a session: only the input currently shown on this backend is changed.
      if (state.selectedKind !== 'session' || !state.session || state.session.backendId !== backend.id)
        return;
      const input = $('input'),
        prefix = input.value && !/\s$/.test(input.value) ? ' ' : '',
        at = draft.mode === 'replace' ? 0 : input.value.length + prefix.length;
      if (draft.mode === 'replace') input.value = draft.text;
      else input.value += prefix + draft.text;
      // One voice source owns the preview. External text is still inserted and acknowledged, not queued.
      if (
        state.voiceCorrection &&
        !state.voiceStream &&
        !state.mediaRecorder &&
        !state.pendingTranscription
      ) {
        const owner = {
          sessionKey: state.session.sessionKey,
          transcribeBackendId: localBackend()?.id,
          input,
          at
        };
        state.voiceCorrection.begin(owner);
        state.voiceCorrection.end(owner, draft.text);
      }
      if (!shortcuts.inNormalMode()) input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      input.scrollTop = input.scrollHeight;
      toast('语音输入已写入输入框');
      ack();
    } catch (error) {
      toast(`语音输入失败：${error.message}`);
    }
  }
  function handleSessionEvent(message) {
    if (agentCalls.handleMessage(message)) return;
    if (message.type === 'draft_event') {
      handleDraftEvent(message);
      return;
    }
    if (message.type === 'subscribed_drafts') return;
    if (message.type === 'voice_event') {
      handleVoiceEvent(message);
      return;
    }
    if (message.type === 'subscribed_all') {
      const backend = backendOf(message.backendId);
      if (backend && Number.isFinite(message.serverTime))
        backend.clockOffset = message.serverTime - Date.now();
      return;
    }
    if (message.type === 'follow_up_advice') {
      setSessionAdvice(message.sessionKey, message.advice || null);
      return;
    }
    if (message.type === 'result_unseen') {
      setUnseen(message.sessionKey, message.result || null);
      return;
    }
    if (message.type === 'session_watches') {
      setSessionWatches(message.sessionKey, message.watches || []);
      return;
    }
    if (message.type === 'schedule_event') {
      handleScheduleEvent(message.event, message.backendId);
      return;
    }
    if (message.type === 'session_state') {
      // subscribe_all resends every current advice, watch list and unseen result right after the states.
      setSessionAdvice(message.sessionKey, null);
      setSessionWatches(message.sessionKey, []);
      setUnseen(message.sessionKey, null);
      sessionKeyboard.updateSession({...message.state, sessionKey: message.sessionKey});
      setSessionStatus(message.sessionKey, message.state.status);
      // The switch may have changed on another device while this socket was disconnected.
      setSessionCrossAgent(message.sessionKey, message.state.crossAgent === true);
      setSessionQueue(message.sessionKey, message.state.activity?.queue);
      setSessionActivity(message.sessionKey, message.state.activity);
      restoreExtensionRequests(message.sessionKey, message.state.activity);
      return;
    }
    // The focused session's detail stream; see handleDetail.
    if (
      ['focus_state', 'focus_error', 'delta', 'items', 'timeline_reset', 'tool_output'].includes(message.type)
    ) {
      handleDetail(message);
      return;
    }
    if (message.type !== 'session_event') return;
    const ev = message.event || {},
      selected = state.selectedKind === 'session' && state.session?.sessionKey === message.sessionKey;
    let eventSession = state.sessions.find(x => x.sessionKey === message.sessionKey);
    // Only the start of a run moves a session up the list, as on the server (never back, e.g. on replay).
    if (
      eventSession &&
      ev.type === 'agent_start' &&
      Number(message.timestamp) > recentTime(eventSession.lastActiveAt, eventSession.createdAt)
    ) {
      eventSession.lastActiveAt = new Date(Number(message.timestamp)).toISOString();
      renderSessionList();
    }
    // Every event carries the authoritative status, including dialog waits.
    if (message.status) eventSession = setSessionStatus(message.sessionKey, message.status) || eventSession;
    if (ev.type === 'queue_update') {
      setSessionQueue(message.sessionKey, ev);
      return;
    }
    if (ev.type === 'activity_changed') {
      setSessionActivity(message.sessionKey, ev.activity);
      return;
    }
    if (ev.type === 'cross_agent_changed') {
      setSessionCrossAgent(message.sessionKey, ev.enabled === true);
      return;
    }
    if (ev.type === 'safe_pause') {
      if (selected && ev.state === 'paused') toast('已安全暂停：工具结果已保存，发送消息即可继续');
      else if (selected && ev.state === 'finished') toast('运行已结束，未到达暂停点');
      return;
    }
    if (ev.type === 'session_unloaded') {
      setSessionStatus(message.sessionKey, 'unloaded');
      setSessionQueue(message.sessionKey, null);
      setSessionActivity(message.sessionKey, null);
      restoreExtensionRequests(message.sessionKey, {dialogRequests: []});
      return;
    }
    if (ev.type === 'agent_end') {
      if (!ev.willRetry) {
        if (selected) finalizeSessionStreams();
        notifyComplete(
          eventSession || {sessionKey: message.sessionKey},
          Math.floor(Number(message.timestamp) / 1000)
        );
        if (eventSession) void loadSessionContexts([eventSession]);
      }
    } else if (ev.type === 'agent_settled') {
      if (eventSession) void loadSessionContexts([eventSession]);
    } else if (ev.type === 'session_info_changed') {
      if (eventSession) eventSession.sessionName = ev.name || undefined;
      if (selected) state.session.sessionName = ev.name || undefined;
      if (String(state.sessionFilter || '').trim()) renderSessionList();
      else renderListItem('session', message.sessionKey);
      if (selected) updateSessionHeader();
    }
    if (selected) handleDetail(message);
  }
  /** The part of a session event shown in the transcript of the session being viewed. */
  function renderTranscriptEvent(message) {
    const ev = message.event || {};
    if (ev.type === 'agent_start') $('messages').querySelector('.empty')?.remove();
    else if (
      ev.type === 'bash_execution_start' ||
      ev.type === 'bash_execution_update' ||
      ev.type === 'bash_execution_end'
    )
      updateBashCard(ev, message.timestamp);
    else if (ev.type === 'auto_retry_start' || ev.type === 'auto_retry_end')
      addCard(
        'Retry',
        ev.errorMessage || ev.finalError || `${ev.type}${ev.attempt ? ` · attempt ${ev.attempt}` : ''}`,
        'system',
        false,
        message.timestamp
      );
    else if (String(ev.type).startsWith('summarization_retry'))
      addCard(
        'Summarization Retry',
        ev.errorMessage || `${ev.type}${ev.attempt ? ` · ${ev.attempt}/${ev.maxAttempts}` : ''}`,
        'system',
        false,
        message.timestamp
      );
    else if (ev.type === 'extension_ui_request') extensionRequest(message.sessionKey, ev, message.timestamp);
    else if (ev.type === 'extension_ui_response')
      $(`extension-request-${ev.requestId}`)?.replaceChildren(document.createTextNode('已结束'));
    else if (ev.type === 'extension_ui_notify')
      addCard(ev.notificationType || '通知', ev.message, 'system', false, message.timestamp);
    else if (ev.type === 'extension_ui_status') {
      ev.text ? state.extensionStatus.set(ev.key, ev.text) : state.extensionStatus.delete(ev.key);
      renderExtensionStatus();
    } else if (ev.type === 'extension_ui_widget') {
      ev.content ? state.widgets.set(ev.key, ev.content) : state.widgets.delete(ev.key);
      renderWidgets();
    } else if (ev.type === 'extension_ui_title') {
      state.session.sessionName = ev.title;
      updateSessionHeader();
    } else if (ev.type === 'extension_ui_working_message') {
      ev.message ? state.extensionStatus.set('working', ev.message) : state.extensionStatus.delete('working');
      renderExtensionStatus();
    }
  }
  function renderExtensionStatus() {
    let row = $('extensionStatus');
    if (!state.extensionStatus.size) {
      row?.remove();
      return;
    }
    if (!row) {
      row = document.createElement('div');
      row.id = 'extensionStatus';
      row.className = 'status-row';
      $('widgets').after(row);
    }
    row.textContent = [...state.extensionStatus.values()].join(' · ');
  }
  function renderWidgets() {
    $('widgets').replaceChildren(
      ...[...state.widgets.entries()].map(([key, value]) => {
        const el = document.createElement('div');
        el.className = 'widget';
        el.dataset.key = key;
        el.textContent = Array.isArray(value)
          ? value.map(x => (typeof x === 'string' ? x : x.text || '')).join('\n')
          : String(value);
        return el;
      })
    );
  }

  /**
   * Tell each backend which of its sessions this page views, so only that one streams details.
   * `force` resends it for the viewed session, which answers with a fresh focus_state. Returns whether
   * the viewed session's backend was told.
   */
  function sendFocus(force = false) {
    const session = state.selectedKind === 'session' ? state.session : null;
    let sent = false;
    for (const backend of connectedBackends()) {
      const target = session?.backendId === backend.id ? session.remoteId : null;
      if (backend.ws?.readyState !== WebSocket.OPEN) continue;
      if (backend.focused !== target || (force && target)) {
        backend.ws.send(JSON.stringify({type: 'focus', sessionId: target}));
        backend.focused = target;
      }
      if (target) sent = true;
    }
    return sent;
  }
  function sendFocused(message) {
    const backend = backendOf(state.session?.backendId);
    if (backend?.ws?.readyState === WebSocket.OPEN) backend.ws.send(JSON.stringify(message));
  }
  function connectSocket(backend) {
    if (!backend || backend.status !== 'connected') return;
    clearTimeout(backend.reconnectTimer);
    backend.manuallyClosed = true;
    const previous = backend.ws;
    backend.ws = null;
    previous?.close();
    backend.manuallyClosed = false;
    const ws = new WebSocket(backend.base.replace(/^http/, 'ws') + '/api/v1/ws', [
      'access-token.' + backend.token
    ]);
    backend.ws = ws;
    ws.onopen = () => {
      if (ws !== backend.ws) return;
      backend.reconnectAttempt = 0;
      backend.reconnecting = false;
      updateHeaderStatus();
      ws.send(JSON.stringify({type: 'subscribe_all'}));
      ws.send(JSON.stringify({type: 'subscribe_drafts'}));
      // Nothing is replayed: refocus and reload what may have changed while disconnected.
      backend.focused = undefined;
      if (state.selectedKind === 'session' && state.session?.backendId === backend.id)
        reconnectTimeline(state.session);
      else sendFocus();
    };
    ws.onmessage = event => {
      if (ws !== backend.ws) return;
      try {
        const message = JSON.parse(event.data);
        if (typeof message.sessionId === 'string')
          message.sessionKey = resourceKey(backend.id, message.sessionId);
        message.backendId = backend.id;
        handleSessionEvent(message);
      } catch (error) {
        console.error(error);
      }
    };
    ws.onclose = () => {
      if (backend.ws !== ws || backend.manuallyClosed) return;
      // A call belongs to the socket that answered it: the server hung up, the reconnect cannot resume it.
      agentCalls.backendGone(backend.id, '连接已断开，通话已结束');
      backend.reconnecting = true;
      updateHeaderStatus();
      const delays = [1000, 2000, 4000, 8000, 15000, 30000],
        delay = delays[Math.min(backend.reconnectAttempt++, delays.length - 1)];
      backend.reconnectTimer = setTimeout(() => connectSocket(backend), delay);
    };
    ws.onerror = () => {};
  }
  function notificationUnavailableReason() {
    if (!window.isSecureContext) return '浏览器通知需要 HTTPS；仅 localhost 可使用 HTTP';
    if (!('Notification' in window) || typeof Notification.requestPermission !== 'function')
      return '当前浏览器不支持系统通知';
    return '';
  }
  function updateNotificationButton() {
    const button = $('notifications'),
      status = $('browserNotificationStatus'),
      unavailable = notificationUnavailableReason();
    // Keep the button clickable so unsupported/denied states can explain how to
    // fix the problem instead of silently ignoring the user's click.
    button.disabled = false;
    if (unavailable) {
      button.textContent = '通知不可用';
      button.title = unavailable;
      status.textContent = unavailable;
      return;
    }
    button.textContent =
      Notification.permission === 'granted'
        ? '通知已启用'
        : Notification.permission === 'denied'
          ? '通知已禁用'
          : '启用通知';
    button.title =
      Notification.permission === 'denied'
        ? '通知权限已被浏览器阻止，点击查看处理方式'
        : '启用所有 Session 的完成通知';
    status.textContent =
      Notification.permission === 'granted'
        ? 'Session 完成后会显示浏览器系统通知。'
        : Notification.permission === 'denied'
          ? '通知权限已被浏览器阻止。'
          : '尚未授予浏览器通知权限。';
  }
  async function enableNotifications() {
    const unavailable = notificationUnavailableReason();
    if (unavailable) return toast(unavailable);
    if (Notification.permission === 'denied')
      return toast('通知权限已被阻止，请在地址栏的网站权限中允许通知后刷新页面');
    try {
      const permission = await Notification.requestPermission();
      updateNotificationButton();
      toast(
        permission === 'granted'
          ? '已启用所有 Session 的完成通知'
          : '未获得通知权限，请在浏览器的网站权限中开启'
      );
    } catch (error) {
      console.error('Unable to request notification permission', error);
      toast(`无法请求通知权限：${error?.message || '请检查浏览器的网站权限'}`);
    }
  }
  function notifyComplete(session, timestamp) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const occurredAt = Number(timestamp) || Math.floor(Date.now() / 1000);
    try {
      new Notification('Session 完成', {
        body: `${sessionLabel(session)} 已转为空闲\n本地时间：${new Date(occurredAt * 1000).toLocaleString()}\nUnix 时间戳：${occurredAt}`,
        timestamp: occurredAt * 1000,
        tag: `remote-pi-${session.sessionKey}`
      });
    } catch (error) {
      console.error('Unable to show notification', error);
    }
  }
  async function loadPrimaryMailSettings() {
    const requestNumber = ++state.mailRequest;
    const backend = primaryBackend();
    state.mailBackendId = null;
    state.mailNotificationsAvailable = false;
    updateMailControls();
    if (!backend) return;

    if (backend.statusInfo?.mailNotificationsConfigured === false) {
      state.mailBackendId = backend.id;
      updateMailControls();
      return;
    }

    try {
      const result = await requestBackend(backend.id, '/api/v1/mail-notifications');
      if (requestNumber !== state.mailRequest || primaryBackend()?.id !== backend.id) return;
      state.mailBackendId = backend.id;
      state.mailNotificationsAvailable = Boolean(result.available);
      if (result.settings) state.mailSettings = {...state.mailSettings, ...result.settings};
    } catch (error) {
      if (requestNumber !== state.mailRequest) return;
      console.error('Unable to load mail notification settings', error);
    }
    updateMailControls();
  }

  function updateMailControls() {
    const backend = backendOf(state.mailBackendId);
    const ownsForm = backend?.status === 'connected' && primaryBackend()?.id === backend.id;
    const available = ownsForm && state.mailNotificationsAvailable;
    const settings = state.mailSettings;
    $('mailNotificationEnabled').checked = Boolean(settings.enabled);
    $('mailAggregationDelay').value = String(settings.aggregationDelaySeconds ?? 0);
    $('mailIncludeResponse').checked = Boolean(settings.includeResponse);
    $('mailIncludeSessionDetails').checked = Boolean(settings.includeSessionDetails);
    for (const id of [
      'mailNotificationEnabled',
      'mailAggregationDelay',
      'mailIncludeResponse',
      'mailIncludeSessionDetails',
      'configSave'
    ]) {
      $(id).disabled = !available;
    }
    $('mailNotificationAvailability').textContent = !hasConnection()
      ? '连接服务后可以配置邮件通知。'
      : !ownsForm
        ? '正在读取主 Backend 的邮件通知设置…'
        : available
          ? `MailDispatch 已在「${backend.name}」配置。设置对该 Backend 的所有 Session 和客户端生效。`
          : `Backend「${backend.name}」未配置 MailDispatch endpoint、API key 和通知邮箱。`;
  }

  function sottoConfigBackend() {
    return localBackend();
  }
  async function loadSottoSettings() {
    const backend = sottoConfigBackend();
    const requestId = ++state.sottoSettingsRequest;
    state.sottoBackendId = null;
    if (!backend) {
      $('sottoSettingsStatus').textContent = '请先连接提供当前页面的本机 Backend';
      return;
    }
    $('sottoSettingsStatus').textContent = `正在读取「${backend.name}」的设置…`;
    try {
      const settings = await requestBackend(backend.id, '/api/v1/sotto-stt');
      if (requestId !== state.sottoSettingsRequest || !$('configDialog').open) return;
      state.sottoBackendId = backend.id;
      $('sottoEnabled').checked = settings.enabled;
      $('sottoEndpoint').value = settings.endpoint;
      $('sottoSettingsStatus').textContent = `本机 Backend：${backend.name}`;
    } catch (error) {
      if (requestId === state.sottoSettingsRequest)
        $('sottoSettingsStatus').textContent = `读取失败：${error.message}`;
    }
  }
  /** Resolves to whether the save succeeded; failures are reported here. */
  async function saveSottoSettings() {
    const backendId = state.sottoBackendId;
    try {
      const settings = await requestBackend(backendId, '/api/v1/sotto-stt', {
        method: 'PUT',
        body: JSON.stringify({enabled: $('sottoEnabled').checked, endpoint: $('sottoEndpoint').value.trim()})
      });
      const owner = backendOf(backendId);
      if (owner) applyVoiceStatus(owner, {...owner.statusInfo, sottoStt: settings});
      const statusInfo = await requestBackend(backendId, '/api/v1/system/status');
      const backend = backendOf(backendId);
      if (backend) applyVoiceStatus(backend, statusInfo);
      updateVoiceAvailability();
      $('sottoSettingsStatus').textContent = settings.enabled
        ? 'Sotto 已连通，麦克风可用。'
        : 'Sotto 已关闭。';
      return true;
    } catch (error) {
      $('sottoSettingsStatus').textContent = `Sotto 保存失败：${error.message}`;
      toast(`Sotto 设置失败：${error.message}`);
      return false;
    }
  }
  function applyVoiceCorrectionSettings(backend, settings) {
    const previous = backend.statusInfo?.voiceCorrection;
    backend.statusInfo = {...backend.statusInfo, voiceCorrection: settings};
    if (
      previous?.enabled === settings.enabled &&
      previous?.includeContext === settings.includeContext &&
      previous?.baseUrl === settings.baseUrl &&
      previous?.model === settings.model
    )
      return;
    state.voiceCorrection?.configure(backend);
    const voice = state.voiceStream;
    if (settings.enabled && voice?.transcribeBackendId === backend.id) {
      state.voiceCorrection?.begin(voice);
      state.voiceCorrection?.observe(voice, voice.inserted);
    }
  }
  async function loadVoiceCorrectionSettings() {
    const backend = localBackend(),
      requestId = ++state.voiceCorrectionSettingsRequest;
    state.voiceCorrectionBackendId = null;
    if (!backend) {
      $('voiceCorrectionSettingsStatus').textContent = '请先连接提供当前页面的本机 Backend。';
      return;
    }
    try {
      const data = await requestBackend(backend.id, '/api/v1/voice-correction');
      if (requestId !== state.voiceCorrectionSettingsRequest || !$('configDialog').open) return;
      applyVoiceCorrectionSettings(backend, data.settings);
      state.voiceCorrectionBackendId = backend.id;
      $('voiceCorrectionEnabled').checked = data.settings.enabled;
      $('voiceCorrectionIncludeContext').checked = !!data.settings.includeContext;
      $('voiceCorrectionBaseUrl').value = data.settings.baseUrl;
      $('voiceCorrectionModel').value = data.settings.model;
      $('voiceCorrectionSettingsStatus').textContent = data.apiKeyConfigured
        ? '已配置 API key。'
        : '如需 API key，用 --voice-correction-api-key-env 配置。';
    } catch (error) {
      if (requestId === state.voiceCorrectionSettingsRequest)
        $('voiceCorrectionSettingsStatus').textContent = `读取失败：${error.message}`;
    }
  }
  /** Resolves to whether the save succeeded; failures are reported here. */
  async function saveVoiceCorrectionSettings() {
    const backendId = state.voiceCorrectionBackendId;
    try {
      const data = await requestBackend(backendId, '/api/v1/voice-correction', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: $('voiceCorrectionEnabled').checked,
          includeContext: $('voiceCorrectionIncludeContext').checked,
          baseUrl: $('voiceCorrectionBaseUrl').value.trim(),
          model: $('voiceCorrectionModel').value.trim()
        })
      });
      const backend = backendOf(backendId);
      if (backend) applyVoiceCorrectionSettings(backend, data.settings);
      return true;
    } catch (error) {
      toast(`保存语音纠错设置失败：${error.message}`);
      return false;
    }
  }
  /** Sotto and model correction are separate Backend settings, saved together from one section. */
  async function saveVoiceInputSettings() {
    const backendId = state.sottoBackendId;
    if (!backendId || backendId !== state.voiceCorrectionBackendId || localBackend()?.id !== backendId)
      return toast('请先连接本机 Backend 并读取设置');
    $('saveVoiceInput').disabled = true;
    try {
      // Not in parallel: the full status refresh after the Sotto save would carry the old correction settings.
      const sottoSaved = await saveSottoSettings();
      if ((await saveVoiceCorrectionSettings()) && sottoSaved) toast('语音输入设置已保存');
    } finally {
      $('saveVoiceInput').disabled = false;
    }
  }
  /** Follow-up settings belong to a backend: the selected session's, otherwise the primary one. */
  function followUpConfigBackend() {
    const selected = backendOf(libraryBackendId());
    return selected?.status === 'connected' ? selected : primaryBackend();
  }
  function fillFollowUpForm(settings) {
    $('followUpEnabled').checked = !!settings.enabled;
    $('followUpBaseUrl').value = settings.baseUrl || '';
    $('followUpDecisionModel').value = settings.decisionModel || '';
    $('followUpDraftModel').value = settings.draftModel || '';
  }
  async function loadFollowUpSettings() {
    const backend = followUpConfigBackend(),
      request = ++state.followUpRequest;
    state.followUpBackendId = null;
    $('saveFollowUp').disabled = true;
    if (!backend) {
      $('followUpStatus').textContent = '连接 Backend 后可以配置跟进建议。';
      return;
    }
    $('followUpStatus').textContent = `正在读取「${backend.name}」的跟进建议设置…`;
    try {
      const data = await requestBackend(backend.id, '/api/v1/follow-up-advisor');
      if (request !== state.followUpRequest || !$('configDialog').open) return;
      state.followUpBackendId = backend.id;
      fillFollowUpForm(data.settings);
      $('saveFollowUp').disabled = false;
      $('followUpStatus').textContent = `设置保存在 Backend「${backend.name}」，对它的所有 Session 生效${
        data.apiKeyConfigured ? '；已通过 --follow-up-api-key-env 配置 API key' : ''
      }。`;
    } catch (error) {
      if (request === state.followUpRequest)
        $('followUpStatus').textContent = `读取失败：${error.message}（Backend 可能版本过旧）`;
    }
  }
  async function saveFollowUpSettings() {
    const backendId = state.followUpBackendId;
    if (!backendId) return toast('请先连接 Backend 并读取设置');
    $('saveFollowUp').disabled = true;
    try {
      const data = await requestBackend(backendId, '/api/v1/follow-up-advisor', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: $('followUpEnabled').checked,
          baseUrl: $('followUpBaseUrl').value.trim(),
          decisionModel: $('followUpDecisionModel').value.trim(),
          draftModel: $('followUpDraftModel').value.trim()
        })
      });
      // The form keeps what was typed: by now it may show another backend, which a late reply must not overwrite.
      toast(data.settings.enabled ? '跟进建议已启用' : '跟进建议已关闭');
    } catch (error) {
      toast(`保存跟进设置失败：${error.message}`);
    } finally {
      $('saveFollowUp').disabled = !backendOf(backendId);
    }
  }
  /** Call settings belong to a backend, like the follow-up settings; the voice to this browser. */
  async function loadCallSettings() {
    const backend = followUpConfigBackend(),
      request = ++state.callSettingsRequest;
    state.callBackendId = null;
    $('saveCalls').disabled = true;
    if (!backend) {
      $('callsStatus').textContent = '连接 Backend 后可以配置来电。';
      return;
    }
    $('callsStatus').textContent = `正在读取「${backend.name}」的来电设置和 Pi 模型列表…`;
    void loadCallVoices();
    try {
      const [data, capabilities] = await Promise.all([
        requestBackend(backend.id, '/api/v1/agent-calls'),
        requestBackend(backend.id, '/api/v1/agent-calls/models').catch(error => ({error}))
      ]);
      if (request !== state.callSettingsRequest || !$('configDialog').open) return;
      const settings = data.settings,
        models = capabilities.models || [],
        key = model =>
          `${encodeURIComponent(model.provider)}/${encodeURIComponent(model.id ?? model.modelId)}`,
        saved = settings.model ? key(settings.model) : '';
      const options = [
        el('option', {
          value: '',
          textContent: capabilities.model
            ? `Pi 默认模型（${capabilities.model.name || capabilities.model.id}）`
            : 'Pi 默认模型'
        }),
        ...models.map(model =>
          el('option', {value: key(model), textContent: `${model.name || model.id} · ${model.provider}`})
        )
      ];
      if (saved && !models.some(model => key(model) === saved))
        options.push(
          el('option', {
            value: saved,
            textContent: `${settings.model.provider}/${settings.model.modelId}（当前不可用）`
          })
        );
      $('callsModel').replaceChildren(...options);
      $('callsModel').value = saved;
      $('callsEnabled').checked = !!settings.enabled;
      $('callsThinking').value = settings.thinkingLevel || 'off';
      state.callBackendId = backend.id;
      $('saveCalls').disabled = false;
      $('callsStatus').textContent = `设置保存在 Backend「${backend.name}」，对它的所有 Session 生效${
        capabilities.error ? `；读取模型列表失败：${capabilities.error.message}` : ''
      }。`;
    } catch (error) {
      if (request === state.callSettingsRequest)
        $('callsStatus').textContent = `读取失败：${error.message}（Backend 可能版本过旧）`;
    }
  }
  async function loadCallVoices() {
    const select = $('callsVoice'),
      backend = localBackend(),
      chosen = localStorage.rpCallVoice || '';
    const keep = [el('option', {value: '', textContent: 'Sotto 默认'})];
    if (!backend?.statusInfo?.sottoStt?.enabled) {
      select.replaceChildren(
        ...keep,
        el('option', {value: '', textContent: '（本机 Sotto 未启用）', disabled: true})
      );
      return;
    }
    try {
      const voices = await requestBackend(backend.id, '/api/v1/speech/voices');
      select.replaceChildren(
        ...keep,
        ...voices.map(voice => el('option', {value: voice.id, textContent: voice.label}))
      );
      if (chosen && !voices.some(voice => voice.id === chosen))
        select.append(el('option', {value: chosen, textContent: `${chosen}（未安装）`}));
      select.value = chosen;
    } catch (error) {
      select.replaceChildren(
        ...keep,
        el('option', {value: '', disabled: true, textContent: `读取失败：${error.message}`})
      );
    }
  }
  async function saveCallSettings() {
    const backendId = state.callBackendId;
    if (!backendId) return toast('请先连接 Backend 并读取设置');
    const [provider, modelId] = $('callsModel').value.split('/').map(decodeURIComponent);
    $('saveCalls').disabled = true;
    try {
      const data = await requestBackend(backendId, '/api/v1/agent-calls', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: $('callsEnabled').checked,
          model: $('callsModel').value ? {provider, modelId} : null,
          thinkingLevel: $('callsThinking').value
        })
      });
      localStorage.rpCallVoice = $('callsVoice').value;
      toast(data.settings.enabled ? 'Agent 来电已开启' : '来电设置已保存（不自动来电）');
    } catch (error) {
      toast(`保存来电设置失败：${error.message}`);
    } finally {
      $('saveCalls').disabled = !backendOf(backendId);
    }
  }
  function updateConfigUi() {
    const connected = connectedBackends().length;
    $('configConnectionStatus').textContent = connected ? `已连接 ${connected} 个 backend` : '当前未配对';
    $('disconnectAll').hidden = !connected;
    updateNotificationButton();
    updateVoiceButton();
    updateMailControls();
    renderBackendList();
  }

  function openConfig() {
    updateConfigUi();
    renderKeyboardBindings();
    if (!$('configDialog').open) $('configDialog').showModal();
    void loadSottoSettings();
    void loadVoiceCorrectionSettings();
    void loadFollowUpSettings();
    void loadCallSettings();
  }

  async function saveMailSettings() {
    if (!requireConnection()) return;
    const backend = backendOf(state.mailBackendId);
    if (!backend || primaryBackend()?.id !== backend.id)
      return toast('主 Backend 已变化，请等待邮件设置重新加载');
    if (!state.mailNotificationsAvailable) return toast('服务端未配置 MailDispatch');
    const delay = Number($('mailAggregationDelay').value);
    if (!Number.isInteger(delay) || delay < 0 || delay > 86400)
      return toast('聚合时间必须是 0 到 86400 之间的整数秒');
    $('configSave').disabled = true;
    try {
      const result = await postBackend(backend.id, '/api/v1/mail-notifications', {
        enabled: $('mailNotificationEnabled').checked,
        aggregationDelaySeconds: delay,
        includeResponse: $('mailIncludeResponse').checked,
        includeSessionDetails: $('mailIncludeSessionDetails').checked
      });
      if (primaryBackend()?.id !== backend.id || state.mailBackendId !== backend.id) return;
      state.mailSettings = result.settings;
      updateMailControls();
      toast('邮件通知设置已保存');
    } catch (error) {
      toast(error.message);
    } finally {
      updateMailControls();
    }
  }

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  /**
   * `focusOk` opens the dialog on its confirm button so Enter confirms, and on mobile no field is
   * focused that would raise the soft keyboard. Otherwise the browser focuses the first field.
   */
  function modal(title, build, okText = '确定', {focusOk = false} = {}) {
    const dialog = $('modal'),
      body = $('modalBody');
    $('modalTitle').textContent = title;
    $('modalOk').textContent = okText;
    // `autofocus` decides the initial focus before showModal() could put it on a field.
    $('modalOk').autofocus = focusOk;
    body.replaceChildren();
    const value = build(body);
    return new Promise(resolve => {
      const done = () => {
        dialog.removeEventListener('close', done);
        resolve(dialog.returnValue === 'default' ? (typeof value === 'function' ? value() : value) : null);
      };
      dialog.addEventListener('close', done);
      dialog.showModal();
    });
  }
  const field = (body, label, value = '', type = 'text') => {
    const l = document.createElement('label');
    l.textContent = label;
    const input = document.createElement('input');
    input.type = type;
    input.value = value;
    l.append(input);
    body.append(l);
    return input;
  };
  let sessionContextTarget = null;
  function showItemContextMenu(event, kind, item) {
    event.preventDefault();
    event.stopPropagation();
    sessionContextTarget = {kind, item};
    const archive = $('menuArchiveSession'),
      active =
        kind === 'session' && ['starting', 'streaming', 'waiting_for_user', 'stopping'].includes(item.status),
      binding = kind === 'session' && sessionKeyboard.getBinding(item.sessionKey);
    $('menuForkSession').hidden = kind !== 'session';
    $('menuForkLatest').hidden = kind !== 'session';
    $('menuCallAgent').hidden = kind !== 'session';
    const noDirectory = kind === 'session' && !item.workspaceId;
    $('menuCrossAgent').hidden = kind !== 'session';
    $('menuCrossAgent').textContent = item.crossAgent ? '关闭跨 Agent 通信' : '开启跨 Agent 通信';
    $('menuNewSessionHere').hidden = noDirectory;
    $('menuNewTerminalHere').hidden = noDirectory;
    archive.hidden = kind !== 'session';
    archive.disabled = active;
    archive.title = active ? 'Session 运行期间不能 Archive' : '';
    $('menuBindKeyboard').hidden = kind !== 'session' || !!binding;
    $('menuBindKeyboard').disabled = !binding && sessionKeyboard.getBindings().length >= 6;
    $('menuBindKeyboard').title = $('menuBindKeyboard').disabled ? '六个按键均已绑定' : '';
    $('menuKeyboardColor').hidden = kind !== 'session' || !binding;
    $('menuUnbindKeyboard').hidden = kind !== 'session' || !binding;
    $('menuCloseTerminal').hidden = kind !== 'terminal';
    const menu = $('sessionContextMenu'),
      margin = 8;
    menu.hidden = false;
    menu.style.left = `${Math.max(margin, Math.min(event.clientX, innerWidth - menu.offsetWidth - margin))}px`;
    menu.style.top = `${Math.max(margin, Math.min(event.clientY, innerHeight - menu.offsetHeight - margin))}px`;
  }
  async function bindKeyboard({sessionKey, slot} = {}) {
    const free = sessionKeyboard.getFreeSlots();
    const sessions = state.sessions.filter(session => !sessionKeyboard.getBinding(session.sessionKey));
    if (!free.length) return toast('六个键盘按键均已绑定');
    if (!sessions.length) return toast('没有可绑定的 Session');
    const result = await modal(
      '绑定键盘按键',
      body => {
        const sessionField = document.createElement('label');
        sessionField.textContent = 'Session';
        const sessionSelect = document.createElement('select');
        for (const session of sessions) {
          const option = document.createElement('option');
          option.value = session.sessionKey;
          option.textContent =
            connectedBackends().length > 1
              ? `${session.backendName} · ${sessionLabel(session)}`
              : sessionLabel(session);
          option.selected = session.sessionKey === sessionKey;
          sessionSelect.append(option);
        }
        sessionField.append(sessionSelect);
        body.append(sessionField);
        const slotLabel = document.createElement('label');
        slotLabel.textContent = '按键';
        const keys = document.createElement('select');
        for (const key of free) {
          const option = document.createElement('option');
          option.value = String(key);
          option.textContent = `按键 ${key + 1} / AG0${key}`;
          option.selected = key === slot;
          keys.append(option);
        }
        slotLabel.append(keys);
        body.append(slotLabel);
        const color = field(body, '灯光颜色', sessionKeyboard.nextColor(), 'color');
        return () => ({sessionKey: sessionSelect.value, slot: Number(keys.value), color: color.value});
      },
      '绑定',
      {focusOk: true}
    );
    if (!result) return;
    sessionKeyboard.bind(result.sessionKey, result.slot, result.color);
    toast(`已绑定到按键 ${result.slot + 1}`);
  }
  async function changeKeyboardColor(session) {
    const binding = sessionKeyboard.getBinding(session.sessionKey);
    if (!binding) return;
    const color = await modal(
      '更换按键颜色',
      body => {
        const input = field(body, `按键 ${binding.slot + 1} 的颜色`, binding.color, 'color');
        return () => input.value;
      },
      '应用',
      {focusOk: true}
    );
    if (color) {
      sessionKeyboard.setColor(session.sessionKey, color);
      toast(`按键 ${binding.slot + 1} 颜色已更新`);
    }
  }
  function setSessionWatches(sessionKey, watches) {
    if (Array.isArray(watches) && watches.length) state.watches.set(sessionKey, watches);
    else state.watches.delete(sessionKey);
    if (state.selectedKind === 'session' && state.session?.sessionKey === sessionKey) renderWatchBar();
  }
  function renderWatchBar() {
    const bar = $('watchBar');
    if (!bar) return;
    const session = state.selectedKind === 'session' ? state.session : null;
    const watches = session ? state.watches.get(session.sessionKey) || [] : [];
    if (!watches.length) {
      bar.replaceChildren();
      bar.hidden = true;
      return;
    }
    const label = el('span', {textContent: `等待完成通知（${watches.length}）：`});
    const chips = watches.map(watch => {
      const targetKey = resourceKey(session.backendId, watch.targetId);
      const target = state.sessions.find(item => item.sessionKey === targetKey);
      const name = watch.label || target?.sessionName || watch.targetName || watch.targetId.slice(0, 14);
      const statusText = watch.settled
        ? `已结束:${watch.settled.outcome}`
        : target?.status || watch.targetStatus || 'running';
      const groupText = watch.group ? ` [${watch.group}]` : '';
      const chip = el('span', {className: 'watch-chip'});
      const jump = el('button', {
        type: 'button',
        textContent: `${name} · ${statusText}${groupText}`,
        title: `跳转到 ${watch.targetId}`
      });
      jump.onclick = () => {
        const current = state.sessions.find(item => item.sessionKey === targetKey);
        if (current) void selectSession(current);
        else toast('目标 Session 不在当前列表中');
      };
      const cancel = el('button', {
        type: 'button',
        className: 'watch-cancel',
        textContent: '×',
        title: '取消此完成通知监听'
      });
      cancel.onclick = async () => {
        try {
          const data = await requestSession(session.sessionKey, `/watches/${encodeURIComponent(watch.id)}`, {
            method: 'DELETE'
          });
          setSessionWatches(session.sessionKey, data?.watches || []);
        } catch (error) {
          toast(`取消监听失败：${error.message}`);
        }
      };
      chip.append(jump, cancel);
      return chip;
    });
    const actions = el('span', {className: 'watch-bar-actions'});
    const clearAll = el('button', {type: 'button', textContent: '全部取消'});
    clearAll.onclick = async () => {
      try {
        await requestSession(session.sessionKey, '/watches', {method: 'DELETE'});
        setSessionWatches(session.sessionKey, []);
      } catch (error) {
        toast(`取消监听失败：${error.message}`);
      }
    };
    actions.append(clearAll);
    bar.replaceChildren(label, ...chips, actions);
    bar.hidden = false;
  }

  /** Pick which connected Backend to use for backend-scoped features (scheduled tasks). */
  function targetBackend() {
    if (state.backendFilter) {
      const filtered = backendOf(state.backendFilter);
      if (filtered?.status === 'connected') return filtered;
    }
    const active = state.selectedKind === 'terminal' ? state.terminal : state.session;
    if (active) {
      const b = backendOf(active.backendId);
      if (b?.status === 'connected') return b;
    }
    if (state.workspace) {
      const b = backendOf(state.workspace.backendId);
      if (b?.status === 'connected') return b;
    }
    return primaryBackend();
  }

  /**
   * Cross-agent communication: the session sees the pi2web_* tools. It can change at any time; a running
   * turn gets the tools from its next model request. The list follows the backend's cross_agent_changed,
   * also for a change made here: a late response must not undo a newer change from another device.
   */
  async function toggleCrossAgent(session) {
    const enabled = !session.crossAgent;
    try {
      await postSession(session.sessionKey, '/cross-agent', {enabled});
    } catch (error) {
      return toast(error.message);
    }
    const running = ['starting', 'streaming', 'waiting_for_user'].includes(session.status);
    toast(
      enabled
        ? `已开启跨 Agent 通信${running ? '，从下一次模型请求起可用' : ''}`
        : '已关闭跨 Agent 通信，它等待中的完成通知已取消'
    );
  }
  function setSessionCrossAgent(sessionKey, enabled) {
    const session = state.sessions.find(item => item.sessionKey === sessionKey);
    if (session) session.crossAgent = enabled;
    if (state.session?.sessionKey === sessionKey) state.session.crossAgent = enabled;
    renderListItem('session', sessionKey);
  }

  function handleScheduleEvent(event, backendId) {
    if (!event || event.type !== 'run_finished') return;
    const run = event.run || {};
    // Transient scheduled sessions are archived right before `run_finished` is emitted; drop any stale
    // card from the sidebar immediately instead of leaving an unloaded card that 404s when clicked.
    if (run.sessionId && backendId) {
      const backend = backendOf(backendId);
      const compositeId = resourceKey(backendId, run.sessionId);
      if (backend && backend.sessions.some(item => item.sessionKey === compositeId)) {
        backend.sessions = backend.sessions.filter(item => item.sessionKey !== compositeId);
        syncSessionLists();
      }
    }
    if (run.status === 'timed_out') {
      const msg = `定时任务「${event.taskName || event.taskId}」超时已中止：${run.error || '超出单次运行时间上限'}`;
      toast(msg);
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('Remote Pi · 定时任务超时中止', {body: msg});
        } catch {}
      }
      state.scheduleAlerts.push({
        backendId: backendId || '',
        taskId: event.taskId,
        taskName: event.taskName,
        runId: run.id,
        error: run.error
      });
      renderScheduleBadge();
    }
  }
  function renderScheduleBadge() {
    const button = $('openSchedules');
    if (!button) return;
    const count = state.scheduleAlerts.length;
    button.textContent = count ? `定时任务 (${count} 超时)` : '定时任务';
    button.classList.toggle('danger-action', count > 0);
  }
  const scheduleStatusText = status =>
    ({
      running: '运行中',
      completed: '已完成',
      error: '失败',
      aborted: '已中止',
      timed_out: '超时中止',
      skipped: '已跳过'
    })[status] || status;

  async function openSchedulesManager() {
    if (!requireConnection()) return;
    const backend = targetBackend();
    if (!backend) return toast('没有已连接的 Backend');
    let tasks = [],
      runs = [];
    const reloadData = async () => {
      const [taskRes, runRes] = await Promise.all([
        requestBackend(backend.id, '/api/v1/schedules'),
        requestBackend(backend.id, '/api/v1/schedule-runs?limit=30')
      ]);
      tasks = taskRes.tasks || [];
      runs = runRes.runs || [];
    };
    try {
      await reloadData();
    } catch (error) {
      return toast(`读取定时任务失败：${error.message}`);
    }
    // Clear only this backend's alerts, and only after its history actually loaded.
    state.scheduleAlerts = state.scheduleAlerts.filter(
      alert => alert.backendId && alert.backendId !== backend.id
    );
    renderScheduleBadge();

    const editTaskModal = async (existing = null) => {
      const workspaces = backend.workspaces || [];
      // Results are pushed only to sessions with cross-agent communication on (the backend checks it too).
      const recipients = state.sessions.filter(a => a.crossAgent && a.backendId === backend.id);
      const result = await modal(
        existing ? `编辑定时任务 · ${existing.name}` : '新建定时任务',
        body => {
          const name = field(body, '任务名称', existing?.name || '');
          const kindLabel = el('label', {textContent: '调度方式'});
          const kind = el('select');
          kind.innerHTML =
            '<option value="cron">Cron（本地时间 5 段，如 0 9 * * 1-5）</option><option value="interval">固定间隔（如 30m / 6h / 1d）</option><option value="once">单次（ISO 时间，如 2026-05-01T09:00:00+08:00）</option>';
          kind.value = existing?.scheduleKind || 'cron';
          kindLabel.append(kind);
          body.append(kindLabel);
          const expr = field(body, '调度表达式', existing?.scheduleExpr || '0 9 * * *');
          const wsLabel = el('label', {textContent: '工作目录 Workspace（可选；不选则运行在任务专属目录）'});
          const wsSelect = el('select');
          wsSelect.innerHTML =
            '<option value="">不绑定 Workspace（使用任务专属历史目录）</option>' +
            workspaces
              .map(w => `<option value="${esc(w.id)}">${esc(w.label)} (${esc(w.rootPath)})</option>`)
              .join('');
          wsSelect.value = existing?.workspaceId || '';
          wsLabel.append(wsSelect);
          body.append(wsLabel);
          const relCwd = field(body, '相对路径（绑定 Workspace 时生效）', existing?.relativeCwd || '.');
          const timeoutInput = field(
            body,
            '单次超时保护（秒，默认 1800 即 30 分钟；填 0 关闭超时）',
            String(existing?.timeoutSeconds ?? 1800),
            'number'
          );
          timeoutInput.min = '0';
          timeoutInput.max = '86400';
          const notifyLabel = el('label', {textContent: '完成后通知（超时中止时会强制邮件/页面告警）'});
          const notifyMode = el('select');
          notifyMode.innerHTML =
            '<option value="none">不主动通知（仅归档到历史目录）</option><option value="mail">发送邮件（需配置 MailDispatch）</option><option value="session">推送给 Session（需开启跨 Agent 通信）</option>';
          notifyMode.value = existing?.notifyMode || 'none';
          notifyLabel.append(notifyMode);
          body.append(notifyLabel);
          const recipientLabel = el('label', {textContent: '接收通知的 Agent（已开启跨 Agent 通信的）'});
          const recipientSelect = el('select');
          recipientSelect.innerHTML =
            '<option value="">请选择 Session</option>' +
            recipients
              .map(a => `<option value="${esc(a.remoteId)}">${esc(sessionLabel(a))}</option>`)
              .join('');
          recipientSelect.value = existing?.notifySessionId || recipients[0]?.remoteId || '';
          recipientLabel.append(recipientSelect);
          body.append(recipientLabel);
          const syncRecipientVisibility = () => {
            recipientLabel.hidden = notifyMode.value !== 'session';
          };
          notifyMode.onchange = syncRecipientVisibility;
          syncRecipientVisibility();
          const promptArea = el('textarea', {
            className: 'prompt-editor',
            value: existing?.prompt || '',
            placeholder: '每次运行都会开启全新空上下文，可提示 Agent 按需读取 latest.md / memory.md'
          });
          body.append(el('label', {textContent: '任务 Prompt'}, promptArea));
          const enabledRow = el('label', {className: 'toggle-row'});
          const enabled = el('input', {type: 'checkbox', checked: existing ? existing.enabled : true});
          enabledRow.append(enabled, document.createTextNode('启用此定时任务'));
          body.append(enabledRow);
          return () => {
            const rawTimeout = timeoutInput.value.trim();
            const parsedTimeout = rawTimeout === '' ? 1800 : Math.trunc(Number(rawTimeout));
            return {
              name: name.value.trim(),
              scheduleKind: kind.value,
              scheduleExpr: expr.value.trim(),
              // Explicit empty string clears an existing Workspace binding on PUT.
              workspaceId: wsSelect.value || '',
              relativeCwd: wsSelect.value ? relCwd.value.trim() || '.' : '',
              timeoutSeconds: Number.isFinite(parsedTimeout) && parsedTimeout >= 0 ? parsedTimeout : 1800,
              notifyMode: notifyMode.value,
              notifySessionId: notifyMode.value === 'session' ? recipientSelect.value || '' : '',
              prompt: promptArea.value.trim(),
              enabled: enabled.checked
            };
          };
        },
        existing ? '保存' : '创建'
      );
      if (!result) return false;
      try {
        if (existing) {
          await requestBackend(backend.id, `/api/v1/schedules/${encodeURIComponent(existing.id)}`, {
            method: 'PUT',
            body: JSON.stringify(result)
          });
          toast('定时任务已更新');
        } else {
          await postBackend(backend.id, '/api/v1/schedules', result);
          toast('定时任务已创建');
        }
        return true;
      } catch (error) {
        toast(`保存失败：${error.message}`);
        return false;
      }
    };

    const showListModal = async () => {
      let reopen = false;
      await modal(
        `定时任务${connectedBackends().length > 1 ? ` · ${backend.name || backend.id}` : ''}`,
        body => {
          body.append(
            el('p', {
              className: 'muted',
              textContent:
                '每次触发都会以全新空上下文执行固定 Prompt，并将结果自动归档到该任务的专属历史目录（runs/ 与 latest.md），不占用主侧栏。也可以用自然语言让开启了跨 Agent 通信的 Agent 帮你创建和管理。'
            })
          );
          const toolbar = el('div', {className: 'config-actions', style: 'margin-bottom:10px'});
          const addBtn = el('button', {type: 'button', textContent: '＋ 新建定时任务'});
          addBtn.onclick = () => {
            reopen = 'create';
            $('modal').close('cancel');
          };
          const refreshBtn = el('button', {type: 'button', textContent: '↻ 刷新'});
          refreshBtn.onclick = () => {
            reopen = 'refresh';
            $('modal').close('cancel');
          };
          toolbar.append(addBtn, refreshBtn);
          body.append(toolbar);

          const taskBox = el('section', {className: 'config-section'});
          taskBox.append(el('h3', {textContent: `任务列表（${tasks.length}）`}));
          if (!tasks.length) {
            taskBox.append(el('p', {className: 'muted', textContent: '暂无定时任务'}));
          } else {
            for (const task of tasks) {
              const row = el('div', {className: `schedule-row${task.enabled ? '' : ' disabled'}`});
              const info = el('div', {className: 'schedule-info'});
              info.append(
                el('b', {
                  textContent: `${task.enabled ? '● ' : '○ '}${task.name} · ${task.scheduleKind}: ${task.scheduleExpr}`
                }),
                el('small', {
                  textContent: `下次运行：${task.nextRunAt ? new Date(task.nextRunAt).toLocaleString() : '无'} · 超时：${task.timeoutSeconds ? `${task.timeoutSeconds}s` : '不限'} · 上次：${task.lastRunStatus ? scheduleStatusText(task.lastRunStatus) : '未运行'}${task.lastRunAt ? ` (${new Date(task.lastRunAt).toLocaleString()})` : ''}\n历史目录：${task.historyDir}`
                })
              );
              const actions = el('div', {className: 'schedule-actions'});
              const runBtn = el('button', {type: 'button', textContent: '立即运行'});
              runBtn.onclick = async () => {
                runBtn.disabled = true;
                try {
                  await postBackend(backend.id, `/api/v1/schedules/${encodeURIComponent(task.id)}/run`);
                  toast(`已启动定时任务「${task.name}」`);
                  reopen = 'refresh';
                  $('modal').close('cancel');
                } catch (error) {
                  runBtn.disabled = false;
                  toast(`启动失败：${error.message}`);
                }
              };
              const toggleBtn = el('button', {
                type: 'button',
                textContent: task.enabled ? '暂停' : '启用'
              });
              toggleBtn.onclick = async () => {
                try {
                  await requestBackend(backend.id, `/api/v1/schedules/${encodeURIComponent(task.id)}`, {
                    method: 'PUT',
                    body: JSON.stringify({enabled: !task.enabled})
                  });
                  reopen = 'refresh';
                  $('modal').close('cancel');
                } catch (error) {
                  toast(error.message);
                }
              };
              const editBtn = el('button', {type: 'button', textContent: '编辑'});
              editBtn.onclick = () => {
                reopen = task;
                $('modal').close('cancel');
              };
              const delBtn = el('button', {
                type: 'button',
                className: 'danger-action',
                textContent: '删除'
              });
              delBtn.onclick = async () => {
                if (!confirm(`删除定时任务「${task.name}」？磁盘上的历史归档文件不会被删除。`)) return;
                try {
                  await requestBackend(backend.id, `/api/v1/schedules/${encodeURIComponent(task.id)}`, {
                    method: 'DELETE'
                  });
                  reopen = 'refresh';
                  $('modal').close('cancel');
                } catch (error) {
                  toast(error.message);
                }
              };
              actions.append(runBtn, toggleBtn, editBtn, delBtn);
              row.append(info, actions);
              taskBox.append(row);
            }
          }
          body.append(taskBox);

          const runBox = el('section', {className: 'config-section'});
          runBox.append(el('h3', {textContent: `最近执行记录（${runs.length}）`}));
          if (!runs.length) {
            runBox.append(el('p', {className: 'muted', textContent: '暂无执行记录'}));
          } else {
            for (const run of runs) {
              const row = el('div', {
                className: `schedule-run-row${run.status === 'timed_out' || run.status === 'error' ? ' schedule-run-alert' : ''}`
              });
              const info = el('div', {className: 'schedule-run-info'});
              info.append(
                el('b', {
                  textContent: `${run.taskName} · ${scheduleStatusText(run.status)} · ${new Date(run.startedAt).toLocaleString()}`
                }),
                el('small', {
                  textContent: run.error || run.summary || run.outputFile || '(无摘要)'
                })
              );
              row.append(info);
              if (run.sessionFile || run.sessionId) {
                const openBtn = el('button', {type: 'button', textContent: '打开会话'});
                openBtn.onclick = async () => {
                  try {
                    const data = await postBackend(
                      backend.id,
                      `/api/v1/schedule-runs/${encodeURIComponent(run.id)}/open`
                    );
                    const session = stampNewItem(backend.id, data.session);
                    $('modal').close('cancel');
                    await refreshSessions();
                    await selectSession(session);
                  } catch (error) {
                    toast(`打开失败：${error.message}`);
                  }
                };
                row.append(openBtn);
              }
              runBox.append(row);
            }
          }
          body.append(runBox);
          return null;
        },
        '关闭'
      );
      if (reopen === 'create') {
        await editTaskModal(null);
        await reloadData();
        return showListModal();
      }
      if (reopen === 'refresh') {
        await reloadData();
        return showListModal();
      }
      if (reopen && typeof reopen === 'object') {
        await editTaskModal(reopen);
        await reloadData();
        return showListModal();
      }
    };
    await showListModal();
  }

  async function createSession({workspace = state.workspace, cwd = state.treePath || '.'} = {}) {
    if (!workspace) return toast('请先选择 Workspace');
    const preferenceKey = `rpLastTemplate:${workspace.backendId}`;
    let templates = [],
      modelCatalog;
    try {
      [templates, modelCatalog] = await Promise.all([
        // Older backends have no templates endpoint; they simply offer Pi's default prompt.
        requestBackend(workspace.backendId, '/api/v1/agent-templates?includeBuiltIn=true')
          .then(templateChoices)
          .catch(() => []),
        requestBackend(
          workspace.backendId,
          `/api/v1/models?workspaceId=${encodeURIComponent(workspace.id)}&relativeCwd=${encodeURIComponent(cwd)}`
        ).catch(() => null)
      ]);
    } catch (error) {
      return toast(error.message);
    }
    const result = await modal(
      '新建 Session',
      body => {
        const c = field(body, '工作路径', cwd);
        const modelLabel = document.createElement('label');
        modelLabel.textContent = '模型';
        const modelSelect = document.createElement('select');
        const renderModels = (catalog, selected = modelSelect.value) => {
          modelSelect.replaceChildren();
          const fallback = document.createElement('option');
          fallback.value = '';
          fallback.textContent = 'Pi 默认模型';
          modelSelect.append(fallback);
          for (const model of catalog?.models || []) {
            const option = document.createElement('option');
            option.value = JSON.stringify([model.provider, model.id]);
            option.textContent = `${model.provider} / ${model.name || model.id}`;
            modelSelect.append(option);
          }
          if (selected && [...modelSelect.options].some(option => option.value === selected))
            modelSelect.value = selected;
          else if (catalog?.model) {
            const current = JSON.stringify([catalog.model.provider, catalog.model.id]);
            if ([...modelSelect.options].some(option => option.value === current))
              modelSelect.value = current;
          }
          if (selected && modelSelect.value !== selected)
            toast('所选模型在新工作路径不可用，已改用当前默认模型；请确认选择。');
        };
        renderModels(modelCatalog);
        modelLabel.append(modelSelect);
        body.append(modelLabel);
        let modelRequest = 0;
        const submit = $('modalOk');
        $('modal').addEventListener(
          'close',
          () => {
            ++modelRequest;
            submit.disabled = false;
          },
          {once: true}
        );
        c.addEventListener('change', async () => {
          const request = ++modelRequest;
          const selected = modelSelect.value;
          submit.disabled = true;
          modelSelect.disabled = true;
          try {
            const catalog = await requestBackend(
              workspace.backendId,
              `/api/v1/models?workspaceId=${encodeURIComponent(workspace.id)}&relativeCwd=${encodeURIComponent(c.value.trim() || '.')}`
            );
            if (request === modelRequest) {
              modelCatalog = catalog;
              renderModels(catalog, selected);
            }
          } catch (error) {
            if (request === modelRequest) {
              modelCatalog = null;
              renderModels(null, '');
              toast(`读取模型失败：${error.message}；模型选择已重置，请确认后创建。`);
            }
          } finally {
            if (request === modelRequest) {
              modelSelect.disabled = false;
              submit.disabled = false;
            }
          }
        });
        const crossAgentRow = el('label', {className: 'toggle-row'});
        const crossAgent = el('input', {type: 'checkbox'});
        crossAgentRow.append(
          crossAgent,
          document.createTextNode(
            '开启跨 Agent 通信（可查看、创建并调度其他 Agent，管理定时任务；之后也可在右键菜单中切换）'
          )
        );
        body.append(crossAgentRow);
        const t = templateSelect(body, templates);
        const preferred = globalThis.localStorage?.getItem(preferenceKey);
        if (preferred && [...t.options].some(option => option.value === preferred)) t.value = preferred;
        else if (preferred) {
          globalThis.localStorage?.removeItem(preferenceKey);
          toast('上次使用的 System Prompt 模板已删除，改用 Pi 默认');
        }
        const preview = promptPreviewBox(body, () => ({
          backendId: workspace.backendId,
          workspaceId: workspace.id,
          relativeCwd: c.value.trim() || '.',
          templateId: t.value,
          crossAgent: crossAgent.checked
        }));
        c.addEventListener('input', () => preview.reset());
        t.onchange = () => preview.reset();
        crossAgent.onchange = () => preview.reset();
        return () => ({
          cwd: c.value.trim() || '.',
          templateId: t.value || undefined,
          model: modelSelect.value ? JSON.parse(modelSelect.value) : null,
          crossAgent: crossAgent.checked
        });
      },
      '创建',
      {focusOk: true}
    );
    if (!result) return;
    try {
      const created = await postBackend(workspace.backendId, '/api/v1/sessions', {
        workspaceId: workspace.id,
        relativeCwd: result.cwd,
        templateId: result.templateId,
        ...(result.crossAgent ? {crossAgent: true} : {}),
        ...(result.model ? {model: {provider: result.model[0], modelId: result.model[1]}} : {})
      });
      localStorage.setItem(preferenceKey, result.templateId || '');
      const session = stampNewItem(workspace.backendId, created);
      const binding = autoBindNewSession(session);
      await refreshSessions();
      await selectSession(session);
      if (binding) toast(`新 Session 已自动绑定到按键 ${binding.slot + 1}`);
    } catch (error) {
      toast(error.message);
    }
  }
  /** The item may live on another Backend than the browsed Workspace, so resolve its own Workspace. */
  function resolveItemLocation(item) {
    const backend = backendOf(item.backendId);
    const workspace = backend?.status === 'connected' && matchWorkspace(backend.workspaces, item.cwd);
    if (!workspace) {
      toast('这个目录不在已连接 Backend 的任何 Workspace 中');
      return null;
    }
    return {workspace, cwd: relativeTo(clean(item.cwd), clean(workspace.rootPath))};
  }
  function createSessionBeside(item) {
    const location = resolveItemLocation(item);
    return location ? createSession(location) : undefined;
  }
  function openTerminalBeside(item) {
    const location = resolveItemLocation(item);
    return location ? openTerminal(location.cwd, location.workspace) : undefined;
  }
  /** The templates to choose from: the backend's own, and the built-in ones it does not override. */
  function templateChoices(catalog) {
    const custom = catalog.templates || [],
      customIds = new Set(custom.map(item => item.id));
    return [...(catalog.builtIn || []).filter(item => !customIds.has(item.id)), ...custom];
  }
  const templateModeText = mode => (mode === 'replace' ? '替换 Pi 基础 Prompt' : '追加到 Pi Prompt 之后');
  /** Template picker for the create-session dialog. The choice is copied onto the session and cannot change later. */
  function templateSelect(body, templates) {
    const label = document.createElement('label');
    label.textContent = 'System Prompt 模板';
    const select = document.createElement('select');
    select.innerHTML =
      '<option value="">Pi 默认（SYSTEM.md / APPEND_SYSTEM.md 或 Pi 内置）</option>' +
      templates
        .map(
          x =>
            `<option value="${esc(x.id)}">${esc(x.name)} · ${esc(templateModeText(x.mode))}${x.description ? ` — ${esc(x.description)}` : ''}</option>`
        )
        .join('');
    const hint = document.createElement('small');
    hint.className = 'muted';
    hint.textContent =
      '创建后不可更改；Fork 出的 Session 沿用同一模板。模板内容在创建时复制，之后修改模板文件不影响已有 Session。';
    label.append(select, hint);
    body.append(label);
    return select;
  }
  function promptSourcesText(info) {
    const parts = [];
    if (info.template)
      parts.push(
        `模板：${info.template.name || info.template.id}（${templateModeText(info.template.mode)}）`
      );
    if (info.template?.mode !== 'replace')
      parts.push(info.systemFile ? `基础 Prompt：${info.systemFile}` : '基础 Prompt：Pi 内置');
    if (info.appendFiles?.length) parts.push(`追加：${info.appendFiles.join(', ')}`);
    if (info.contextFiles?.length) parts.push(`上下文文件：${info.contextFiles.join(', ')}`);
    if (info.cwd) parts.push(`cwd：${info.cwd}`);
    if (typeof info.systemPrompt === 'string') parts.push(`${info.systemPrompt.length} 字符`);
    return parts.join(' · ');
  }
  /** Collapsible, on-demand preview of the system prompt a session would start with. */
  function promptPreviewBox(body, target, title = '预览 System Prompt') {
    const box = document.createElement('details');
    box.className = 'prompt-preview';
    const summary = document.createElement('summary');
    summary.textContent = title;
    const meta = document.createElement('small');
    meta.className = 'muted';
    const pre = document.createElement('pre');
    pre.className = 'prompt-text';
    box.append(summary, meta, pre);
    body.append(box);
    let loaded = false,
      request = 0;
    const load = async () => {
      const {backendId, workspaceId, relativeCwd, templateId, source, crossAgent} = target(),
        current = ++request;
      pre.textContent = '';
      if (!workspaceId) {
        meta.textContent = '需要先选择该 Backend 上的 Workspace 才能预览（Prompt 与工作目录有关）。';
        return;
      }
      meta.textContent = '正在生成…';
      try {
        const query = new URLSearchParams({workspaceId, relativeCwd: relativeCwd || '.'});
        if (templateId) query.set('templateId', templateId);
        if (source) query.set('source', source);
        if (crossAgent) query.set('crossAgent', 'true');
        const data = await requestBackend(backendId, `/api/v1/system-prompt/preview?${query}`);
        if (current !== request) return;
        meta.textContent = promptSourcesText(data);
        pre.textContent = data.systemPrompt;
        loaded = true;
      } catch (error) {
        if (current === request) meta.textContent = `预览失败：${error.message}`;
      }
    };
    box.addEventListener('toggle', () => {
      if (box.open && !loaded) void load();
    });
    return {
      reset() {
        ++request;
        loaded = false;
        if (box.open) void load();
      }
    };
  }
  async function showSessionSystemPrompt() {
    if (!state.session) return toast('请选择 Session');
    const info = await requestSession(state.session.sessionKey, '/system-prompt');
    await modal(
      'Session System Prompt',
      body => {
        const head = document.createElement('p');
        head.textContent = info.template
          ? `模板：${info.template.name || info.template.id}（${templateModeText(info.template.mode)}）。模板在创建 Session 时选定并固定，不能更改。`
          : '未使用模板：Pi 默认 System Prompt（含 ~/.pi/agent 与受信任项目 .pi 下的 SYSTEM.md / APPEND_SYSTEM.md）。模板只能在创建 Session 时选择。';
        const meta = document.createElement('small');
        meta.className = 'muted';
        meta.textContent = promptSourcesText(info);
        const pre = document.createElement('pre');
        pre.className = 'prompt-text';
        pre.textContent = info.systemPrompt;
        body.append(head, meta, pre);
        if (info.template) {
          const details = document.createElement('details');
          details.className = 'prompt-preview';
          const summary = document.createElement('summary');
          summary.textContent = '模板原文（创建时快照）';
          const raw = document.createElement('pre');
          raw.className = 'prompt-text';
          raw.textContent = info.template.systemPrompt;
          details.append(summary, raw);
          body.append(details);
        }
        return null;
      },
      '关闭'
    );
  }
  async function switchSessionPrompt() {
    const session = state.session;
    if (!session) return toast('请先选择 Session');
    const [tree, catalog] = await Promise.all([
      requestSession(session.sessionKey, '/tree'),
      requestBackend(session.backendId, '/api/v1/agent-templates?includeBuiltIn=true')
    ]);
    if (tree.entries?.some(entry => entry.type === 'message'))
      return toast('会话开始后不能切换 System Prompt，请新建会话');
    const available = templateChoices(catalog);
    const choice = await modal(
      '切换 System Prompt（仅首次对话前）',
      body => {
        const picker = templateSelect(body, available);
        picker.value = session.template?.id || '';
        return () => picker.value;
      },
      '切换'
    );
    if (choice === null) return;
    await postSession(session.sessionKey, '/system-prompt', {templateId: choice});
    localStorage.setItem(`rpLastTemplate:${session.backendId}`, choice);
    session.template = available.find(item => item.id === choice) || undefined;
    await refreshSessions(true);
    toast('System Prompt 已切换');
  }
  /** Manage Pi's global prompt files and the shareable session templates of one backend. */
  async function systemPromptManager() {
    if (!requireConnection()) return;
    const workspaceBackend =
      state.workspace && backendOf(state.workspace.backendId)?.status === 'connected'
        ? state.workspace.backendId
        : null;
    const backendId = workspaceBackend || primaryBackend()?.id;
    if (!backendId) return toast('没有已连接的 Backend');
    const backend = backendOf(backendId),
      workspace = state.workspace?.backendId === backendId ? state.workspace : null,
      relativeCwd = () => state.treePath || '.';
    const send = (url, method = 'GET', body) =>
      requestBackend(backendId, url, {method, ...(body ? {body: JSON.stringify(body)} : {})});
    let files, catalog;
    try {
      [files, catalog] = await Promise.all([send('/api/v1/system-prompt'), send('/api/v1/agent-templates')]);
    } catch (error) {
      return toast(`读取失败：${error.message}（Backend 可能版本过旧）`);
    }
    if ($('configDialog').open) $('configDialog').close();
    const section = (title, note) =>
      el(
        'section',
        {className: 'config-section'},
        el('h3', {textContent: title}),
        el('p', {className: 'muted', textContent: note})
      );
    await modal(
      `System Prompt · ${backend.name || backendId}`,
      body => {
        // Effective prompt preview ---------------------------------------------------------------
        const previewSection = section(
          '查看当前 System Prompt',
          workspace
            ? `基于 Workspace「${workspace.label}」的工作路径「${relativeCwd()}」生成，包含项目上下文、skills 与 cwd。`
            : '先在左侧选择该 Backend 上的 Workspace 才能预览（Prompt 与工作目录有关）。'
        );
        const sourceSelect = el('select');
        sourceSelect.innerHTML =
          '<option value="">当前生效（含 SYSTEM.md / APPEND_SYSTEM.md）</option><option value="pi-default">Pi 内置（忽略 SYSTEM.md / APPEND_SYSTEM.md）</option>';
        previewSection.append(el('label', {textContent: '来源'}, sourceSelect));
        const preview = promptPreviewBox(previewSection, () => ({
          backendId,
          workspaceId: workspace?.id,
          relativeCwd: relativeCwd(),
          source: sourceSelect.value
        }));
        sourceSelect.onchange = () => preview.reset();
        // Pi's global prompt files ----------------------------------------------------------------
        const fileSection = section(
          'Pi 全局 System Prompt',
          `位于 ${files.agentDir}，对所有 Pi 会话（包括 Pi CLI）生效；受信任项目的 .pi/SYSTEM.md、.pi/APPEND_SYSTEM.md 优先。留空保存即删除文件（恢复 Pi 内置）。对之后加载的 Session 生效。`
        );
        const fileEditor = (kind, title, placeholder) => {
          const area = el('textarea', {className: 'prompt-editor', value: files[kind].content, placeholder});
          const status = el('small', {className: 'muted'});
          const showStatus = () =>
            (status.textContent = files[kind].exists ? files[kind].path : `${files[kind].path}（不存在）`);
          showStatus();
          const save = el('button', {type: 'button', textContent: '保存'});
          save.onclick = async () => {
            if (
              kind === 'system' &&
              area.value.trim() &&
              !confirm('SYSTEM.md 会替换 Pi 的整个基础 Prompt（包括工具说明、规则与文档段落），确定保存？')
            )
              return;
            save.disabled = true;
            try {
              files = await send('/api/v1/system-prompt', 'PUT', {kind, content: area.value});
              area.value = files[kind].content;
              showStatus();
              preview.reset();
              toast(files[kind].exists ? `${title} 已保存` : `${title} 已删除`);
            } catch (error) {
              toast(`保存失败：${error.message}`);
            } finally {
              save.disabled = false;
            }
          };
          fileSection.append(
            el('label', {textContent: title}, area),
            el('div', {className: 'config-actions'}, save, status)
          );
        };
        fileEditor('system', 'SYSTEM.md（替换 Pi 内置基础 Prompt）', '留空 = 使用 Pi 内置 Prompt');
        fileEditor('append', 'APPEND_SYSTEM.md（追加到基础 Prompt 之后）', '留空 = 不追加');
        // Shareable session templates ---------------------------------------------------------------
        const templateSection = section(
          'Agent 模板',
          `每个模板是 ${catalog.dir} 下的一个 .md 文件（YAML front matter：name、description、mode），可直接复制分享，手动放入的文件会立即出现。新建 Session 时选择，之后不可更改。`
        );
        const list = el('div', {className: 'template-list'}),
          errors = el('div'),
          editor = el('div', {className: 'template-editor', hidden: true});
        const idInput = el('input', {placeholder: '例如 reviewer（即文件名；字母、数字、. _ -）'}),
          nameInput = el('input', {placeholder: '显示名称'}),
          descInput = el('input', {placeholder: '一行说明（可选）'}),
          modeSelect = el('select'),
          promptArea = el('textarea', {className: 'prompt-editor', placeholder: 'System Prompt 内容'}),
          saveTemplate = el('button', {type: 'button', textContent: '保存模板'}),
          cancelTemplate = el('button', {type: 'button', textContent: '取消'});
        modeSelect.innerHTML =
          '<option value="append">append：追加到 Pi Prompt 之后（保留 Pi 的工具说明与规则）</option><option value="replace">replace：替换 Pi 基础 Prompt（等同 SYSTEM.md）</option>';
        editor.append(
          el('label', {textContent: 'ID'}, idInput),
          el('label', {textContent: '名称'}, nameInput),
          el('label', {textContent: '说明'}, descInput),
          el('label', {textContent: '模式'}, modeSelect),
          el('label', {textContent: 'System Prompt'}, promptArea),
          el('div', {className: 'config-actions'}, saveTemplate, cancelTemplate)
        );
        const templatePreview = promptPreviewBox(
          editor,
          () => ({
            backendId,
            workspaceId: workspace?.id,
            relativeCwd: relativeCwd(),
            templateId: idInput.value.trim()
          }),
          '预览已保存版本生成的 System Prompt'
        );
        const openEditor = (template = null) => {
          editor.hidden = false;
          idInput.value = template?.id || '';
          idInput.disabled = !!template;
          nameInput.value = template?.name || '';
          descInput.value = template?.description || '';
          modeSelect.value = template?.mode || 'append';
          promptArea.value = template?.systemPrompt || '';
          templatePreview.reset();
          (template ? promptArea : idInput).focus();
        };
        const reload = async () => {
          catalog = await send('/api/v1/agent-templates');
          renderList();
        };
        const renderList = () => {
          list.replaceChildren();
          if (!catalog.templates.length)
            list.append(el('p', {className: 'muted', textContent: '还没有模板。'}));
          for (const template of catalog.templates) {
            const edit = el('button', {type: 'button', textContent: '编辑'});
            edit.onclick = () => openEditor(template);
            const remove = el('button', {type: 'button', textContent: '删除', className: 'danger-action'});
            remove.onclick = async () => {
              if (!confirm(`删除模板「${template.name}」？已用它创建的 Session 不受影响。`)) return;
              try {
                await send(`/api/v1/agent-templates/${encodeURIComponent(template.id)}`, 'DELETE');
                if (idInput.disabled && idInput.value === template.id) editor.hidden = true;
                await reload();
                toast('模板已删除');
              } catch (error) {
                toast(`删除失败：${error.message}`);
              }
            };
            const info = el(
              'div',
              {className: 'template-info'},
              el('b', {textContent: template.name}),
              el('small', {
                className: 'muted',
                textContent: `${template.id}.md · ${templateModeText(template.mode)}${template.description ? ` · ${template.description}` : ''}`
              })
            );
            list.append(el('div', {className: 'template-row'}, info, edit, remove));
          }
          errors.replaceChildren(
            ...(catalog.errors || []).map(text => el('p', {className: 'mcp-error', textContent: text}))
          );
        };
        cancelTemplate.onclick = () => (editor.hidden = true);
        saveTemplate.onclick = async () => {
          const id = idInput.value.trim();
          if (!id) return toast('请填写模板 ID');
          if (!promptArea.value.trim()) return toast('System Prompt 不能为空');
          if (
            !idInput.disabled &&
            catalog.templates.some(x => x.id === id) &&
            !confirm(`模板 ${id} 已存在，覆盖？`)
          )
            return;
          saveTemplate.disabled = true;
          try {
            const saved = await send(`/api/v1/agent-templates/${encodeURIComponent(id)}`, 'PUT', {
              name: nameInput.value.trim() || id,
              description: descInput.value.trim(),
              mode: modeSelect.value,
              systemPrompt: promptArea.value
            });
            await reload();
            openEditor(saved);
            toast('模板已保存');
          } catch (error) {
            toast(`保存失败：${error.message}`);
          } finally {
            saveTemplate.disabled = false;
          }
        };
        const addTemplate = el('button', {type: 'button', textContent: '新建模板'});
        addTemplate.onclick = () => openEditor();
        templateSection.append(list, errors, el('div', {className: 'config-actions'}, addTemplate), editor);
        renderList();
        body.append(previewSection, fileSection, templateSection);
        return null;
      },
      '关闭'
    );
  }
  async function navigateSession(entryId) {
    const session = state.session;
    if (!session) return;
    cancelVoiceRecording();
    const result = await postSession(session.sessionKey, '/navigate', {entryId});
    // Fill the composer while it is this session's, not after awaiting: the user may switch meanwhile.
    const opening = selectSession(session);
    if (result.editorText !== undefined) $('input').value = result.editorText;
    await opening;
    toast(result.editorText !== undefined ? '已回退到该用户输入，可编辑后重新发送' : '已回退到所选输出');
  }
  const performanceTime = ms =>
    ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  function coveredTime(spans) {
    const intervals = spans.map(span => [span.start, span.end]).sort((a, b) => a[0] - b[0]);
    let total = 0,
      end = -Infinity;
    for (const [from, to] of intervals) {
      total += Math.max(0, to - Math.max(end, from));
      end = Math.max(end, to);
    }
    return total;
  }
  async function showSessionPerformance() {
    const session = state.session;
    if (!session) return toast('请选择 Session');
    const {runs, legacyTools} = await requestSession(session.sessionKey, '/performance');
    await modal(
      '会话耗时分析',
      body => {
        const info = document.createElement('p');
        info.className = 'muted';
        info.textContent =
          '横轴为每轮运行的实际时间；同一时间段的工具调用可能并行。模型耗时包含首响应等待与输出；网络、排队和其他开销可能落在空白时间。实际输出 token 可能包含思考 token。';
        body.append(info);
        if (!runs.length && !legacyTools.length) {
          body.append(el('p', {textContent: '当前分支没有可分析的耗时记录；新运行结束后会记录精确时间。'}));
          return null;
        }
        const list = el('div', {className: 'performance-list'});
        const allSpans = runs.flatMap(run => run.spans || []);
        const total = runs.reduce((sum, run) => sum + Math.max(0, run.end - run.start), 0);
        const tools = allSpans.filter(span => span.kind === 'tool');
        const models = allSpans.filter(span => span.kind === 'model');
        const head = el('p', {
          textContent: `${runs.length} 轮 · 总运行 ${performanceTime(total)} · 模型 ${performanceTime(coveredTime(models))} · 工具占用 ${performanceTime(coveredTime(tools))}（调用时长累计 ${performanceTime(tools.reduce((n, s) => n + s.end - s.start, 0))}，可能并行）`
        });
        list.append(head);
        const legend = el('p', {
          className: 'muted',
          textContent: '蓝色：模型 · 黄色：工具 · 紫色：压缩/重试；空白：其他等待'
        });
        list.append(legend);
        for (const run of [...runs].reverse()) {
          const duration = Math.max(1, run.end - run.start);
          const spans = [...(run.spans || [])].sort((a, b) => a.start - b.start || a.end - b.end);
          const modelTime = coveredTime(spans.filter(span => span.kind === 'model'));
          const toolTime = coveredTime(spans.filter(span => span.kind === 'tool'));
          const summary = el('summary', {
            textContent: `${new Date(run.start).toLocaleString()} · ${performanceTime(duration)} · 模型 ${performanceTime(modelTime)} · 工具 ${performanceTime(toolTime)}${run.incomplete ? ' · 已中断' : ''}`
          });
          const details = el('details', {className: 'performance-run'}, summary);
          for (const span of spans) {
            const length = Math.max(0, span.end - span.start);
            const first =
              span.kind === 'model' && span.firstResponse !== undefined
                ? ` · 首响应 ${performanceTime(span.firstResponse - span.start)} · 响应 ${performanceTime(span.end - span.firstResponse)}`
                : '';
            const tokens =
              span.kind === 'model' && span.outputTokens !== undefined
                ? ` · 输出 ${span.outputTokens} token${span.firstResponse !== undefined && span.end > span.firstResponse ? ` · 均速 ${((span.outputTokens * 1000) / (span.end - span.firstResponse)).toFixed(1)} token/s` : ''}`
                : '';
            const label =
              span.kind === 'model'
                ? '模型调用'
                : span.kind === 'tool'
                  ? `工具 ${span.name || ''}`
                  : span.kind === 'retry'
                    ? '重试等待'
                    : '上下文压缩';
            const row = el('div', {className: 'performance-row'});
            const text = el('span', {
              className: 'performance-label',
              textContent: `${label} · +${performanceTime(span.start - run.start)} · ${performanceTime(length)}${first}${tokens}${span.incomplete ? ' · 未完成' : ''}`
            });
            const track = el('div', {className: 'performance-track'});
            const bar = el('i', {className: `performance-${span.kind}`});
            bar.style.left = `${Math.max(0, Math.min(100, ((span.start - run.start) / duration) * 100))}%`;
            bar.style.width = `${Math.max(0.35, Math.min(100 - parseFloat(bar.style.left), (length / duration) * 100))}%`;
            track.append(bar);
            row.append(text, track);
            details.append(row);
          }
          list.append(details);
        }
        if (legacyTools.length) {
          const old = el('details', {className: 'performance-run'});
          old.append(
            el('summary', {
              textContent: `旧会话：${legacyTools.length} 次工具调用（仅有工具耗时；缺少模型请求数据）`
            })
          );
          for (const span of legacyTools.sort((a, b) => b.end - a.end))
            old.append(
              el('div', {
                className: 'performance-row',
                textContent: `${new Date(span.end).toLocaleString()} · ${span.name} · ${performanceTime(span.end - span.start)}`
              })
            );
          list.append(old);
        }
        body.append(list);
        return null;
      },
      '关闭'
    );
  }
  /** Pi forks only before a user message: the current branch's, newest first. */
  async function forkPoints(session) {
    const messages = await requestSession(session.sessionKey, '/fork-points');
    if (!messages.length) toast('这个 Session 还没有用户消息，无法 Fork');
    return messages;
  }
  /** The new Session holds the conversation before the user message; the message goes back to the input. */
  async function forkSession(source, entryId) {
    const result = await postSession(source.sessionKey, '/fork', {entryId});
    const forked = stampNewItem(source.backendId, result.session);
    const binding = autoBindNewSession(forked);
    await refreshSessions();
    // Put the message back as the fork is shown, not after awaiting: the user may switch meanwhile.
    const opening = selectSession(forked);
    if (result.selectedText) prependInput(result.selectedText);
    await opening;
    toast(
      `已 Fork 新 Session${result.selectedText ? '，所选消息已放回输入框' : ''}${binding ? `；已自动绑定到按键 ${binding.slot + 1}` : ''}`
    );
  }
  async function forkLatest(session) {
    const [latest] = await forkPoints(session);
    if (latest) await forkSession(session, latest.entryId);
  }
  async function showForkDialog(session) {
    const messages = await forkPoints(session);
    if (!messages.length) return;
    const entryId = await modal(
      'Fork 新 Session',
      body => {
        const note = document.createElement('p');
        note.className = 'muted';
        note.textContent =
          '新 Session 保留所选消息之前的对话，所选消息放回输入框，可修改后发送；原 Session 不变。';
        body.append(note);
        const list = document.createElement('div');
        list.className = 'modal-list';
        let value = messages[0].entryId;
        messages.forEach((point, index) => {
          const time = point.timestamp ? new Date(point.timestamp).toLocaleString() : '';
          const b = document.createElement('button');
          b.type = 'button';
          b.className = index ? 'choice' : 'choice selected';
          b.innerHTML = `${esc(point.preview || '(无文字内容)')}<small>${esc([time, index ? '' : '最新'].filter(Boolean).join(' · '))}</small>`;
          b.onclick = () => {
            value = point.entryId;
            list.querySelectorAll('button').forEach(x => x.classList.remove('selected'));
            b.classList.add('selected');
          };
          list.append(b);
        });
        body.append(list);
        return () => value;
      },
      'Fork',
      {focusOk: true}
    );
    if (entryId) await forkSession(session, entryId);
  }
  async function revert() {
    if (!state.session) return toast('请选择 Session');
    const tree = await requestSession(state.session.sessionKey, '/tree');
    const messages = (tree.entries || []).filter(
      e => e.type === 'message' && ['user', 'assistant'].includes(e.message?.role)
    );
    if (!messages.length) return toast('当前 Session 没有可回退的消息');
    // Preselect your message that starts the round of the focused transcript block, found up the session
    // tree from the block's entry (its message may not be loaded); without a focused block, the newest of
    // the current branch. Undo + Enter takes back that round, or the last one, and puts the message back
    // into the composer. Entries of abandoned branches are newer in the file.
    const parents = new Map((tree.entries || []).map(e => [e.id, e.parentId])),
      branch = new Set();
    for (let id = tree.leafId; id && !branch.has(id); id = parents.get(id)) branch.add(id);
    const users = new Map(
      messages.filter(e => e.message.role === 'user' && branch.has(e.id)).map(e => [e.id, e])
    );
    // A block's item id is its entry's id, or `<entry id>.<part>` for a part of an assistant message.
    let round = shortcuts.focusedItemId();
    if (round && !parents.has(round)) round = entryOf(round);
    while (round && branch.has(round) && !users.has(round)) round = parents.get(round);
    const preselected = users.get(round) || [...users.values()].at(-1);
    const selected = await modal(
      'Undo（Session Tree）',
      body => {
        const note = document.createElement('p');
        note.className = 'muted';
        note.textContent =
          '选择用户输入会回到输入前并恢复文字；选择 Agent 输出会保留该输出、移除后续上下文。文件改动不会撤销。';
        body.append(note);
        const list = document.createElement('div');
        list.className = 'modal-list';
        let value = preselected?.id ?? null;
        for (const e of [...messages].reverse()) {
          const role = e.message.role === 'user' ? 'You' : 'Agent',
            text = textContent(e.message.content) || '(空消息)';
          const b = document.createElement('button');
          b.type = 'button';
          b.className = e === preselected ? 'choice selected' : 'choice';
          b.innerHTML = `<b>${role}</b> ${esc(text.slice(0, 160))}<small>${esc(e.id)}${e.id === tree.leafId ? ' · 当前' : ''}</small>`;
          b.onclick = () => {
            value = e.id;
            list.querySelectorAll('button').forEach(x => x.classList.remove('selected'));
            b.classList.add('selected');
          };
          list.append(b);
        }
        body.append(list);
        return () => value;
      },
      '回退',
      {focusOk: true}
    );
    if (selected) await navigateSession(selected);
  }
  async function modelControls() {
    if (!state.session) return toast('请选择 Session');
    const cap = await requestSession(state.session.sessionKey, '/capabilities');
    const result = await modal('模型与 Thinking', body => {
      const ml = document.createElement('label');
      ml.textContent = '模型';
      const m = document.createElement('select');
      for (const x of cap.models || []) {
        const o = document.createElement('option');
        o.value = JSON.stringify([x.provider, x.id]);
        o.textContent = `${x.provider} / ${x.name || x.id}`;
        o.selected = x.provider === cap.model?.provider && x.id === cap.model?.id;
        m.append(o);
      }
      ml.append(m);
      body.append(ml);
      const tl = document.createElement('label');
      tl.textContent = 'Thinking level';
      const t = document.createElement('select');
      for (const x of cap.thinkingLevels || []) {
        const o = document.createElement('option');
        o.value = x;
        o.textContent = x;
        o.selected = x === cap.thinkingLevel;
        t.append(o);
      }
      tl.append(t);
      body.append(tl);
      return () => ({model: m.value ? JSON.parse(m.value) : null, thinking: t.value});
    });
    if (result) {
      if (result.model)
        await postSession(state.session.sessionKey, '/model', {
          provider: result.model[0],
          modelId: result.model[1]
        });
      if (result.thinking) await postSession(state.session.sessionKey, '/thinking', {level: result.thinking});
      toast('设置已更新');
    }
  }

  /** MCP servers Pi reads from mcp.json. Toggling writes the config; a session picks it up when it loads. */
  async function mcpControls() {
    if (!state.session) return toast('请选择 Session');
    const sessionKey = state.session.sessionKey;
    const render = (overview, list) => {
      list.replaceChildren();
      if (!overview.servers.length) {
        const empty = document.createElement('p');
        empty.className = 'muted';
        empty.textContent = '没有配置 MCP 服务器。在 mcp.json 中添加后会显示在这里。';
        list.append(empty);
      }
      for (const server of overview.servers) {
        const row = document.createElement('div');
        row.className = `mcp-row${server.enabled ? '' : ' mcp-off'}`;
        const info = document.createElement('div');
        info.className = 'mcp-info';
        const name = document.createElement('b');
        name.textContent = server.name;
        const detail = document.createElement('small');
        detail.className = 'muted';
        detail.textContent = `${server.transport} · ${server.exposure} · ${server.scope === 'project' ? '项目' : '全局'}${server.override ? '（项目覆盖）' : ''}\n${server.description || server.target}`;
        info.append(name, detail);
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = server.enabled ? '停用' : '启用';
        toggle.onclick = async () => {
          toggle.disabled = true;
          try {
            render(
              await postSession(sessionKey, '/mcp', {name: server.name, enabled: !server.enabled}),
              list
            );
            toast('已保存，重新加载 Session 后生效');
          } catch (error) {
            toast(`修改失败：${error.message}`);
            toggle.disabled = false;
          }
        };
        row.append(info, toggle);
        list.append(row);
      }
      for (const error of overview.errors || []) {
        const line = document.createElement('p');
        line.className = 'mcp-error';
        line.textContent = error;
        list.append(line);
      }
      if (!overview.projectTrusted) {
        const note = document.createElement('p');
        note.className = 'muted';
        note.textContent = '项目未被信任，因此忽略 .pi/mcp.json，修改会写入全局配置。';
        list.append(note);
      }
    };
    const overview = await requestSession(sessionKey, '/mcp');
    await modal(
      'MCP 服务器',
      body => {
        const list = document.createElement('div');
        list.className = 'mcp-list';
        render(overview, list);
        body.append(list);
        return null;
      },
      '关闭'
    );
  }

  $('pairCancel').onclick = () => $('pairDialog').close();
  $('modalCancel').onclick = () => $('modal').close('cancel');
  $('pairForm').onsubmit = async event => {
    event.preventDefault();
    $('pairSubmit').disabled = true;
    try {
      const base = $('pairBase').value.trim().replace(/\/$/, '');
      const token = $('pairToken').value;
      let name = $('pairName').value.trim();
      if (!name) {
        try {
          name = new URL(base).hostname;
        } catch {}
      }
      const editingId = $('pairDialog').dataset.backendId;
      const existing = backendOf(editingId) || backendRegistry.findByBase(base);
      const entry = {
        id: existing?.id || createBackendId(),
        name,
        base,
        token,
        saved: existing?.saved || false
      };
      await connectBackend(entry, {confirmSave: true});
      $('pairDialog').close();
    } catch (error) {
      updateHeaderStatus();
      toast(error.message);
    } finally {
      $('pairSubmit').disabled = false;
    }
  };
  state.voiceCorrection = new window.RemotePiVoiceCorrection.VoiceCorrection({
    $,
    getBackend: backendOf,
    getContext: (sessionKey, options) => requestSession(sessionKey, '/voice-correction-context', options),
    request: requestBackend,
    toast,
    onWrite: edit => {
      resetHistoryNav();
      shiftMentionAfterWrite(edit);
    }
  });
  $('openConfig').onclick = openConfig;
  $('configClose').onclick = () => $('configDialog').close();
  $('configSave').onclick = saveMailSettings;
  $('saveVoiceInput').onclick = () => void saveVoiceInputSettings();
  $('saveFollowUp').onclick = () => void saveFollowUpSettings();
  $('saveCalls').onclick = () => void saveCallSettings();
  $('callsVoice').onchange = () => {
    localStorage.rpCallVoice = $('callsVoice').value;
  };
  $('connect').onclick = () => openPair();
  $('keyboardConnect').onclick = async () => {
    try {
      $('keyboardConnect').disabled = true;
      await sessionKeyboard.connect();
    } catch (error) {
      toast(`键盘连接失败：${error.message}`);
    } finally {
      $('keyboardConnect').disabled = false;
    }
  };
  $('keyboardDisconnect').onclick = () =>
    sessionKeyboard.disconnect().catch(error => toast(`键盘断开失败：${error.message}`));
  $('notifications').onclick = enableNotifications;
  $('voicePlayback').onclick = toggleVoicePlayback;
  $('voiceInput').onclick = toggleVoiceInput;
  $('disconnectAll').onclick = () => void disconnectAll();
  $('backendFilter').onchange = () => {
    state.backendFilter = $('backendFilter').value;
    if (state.backendFilter) localStorage.rpBackendFilter = state.backendFilter;
    else localStorage.removeItem('rpBackendFilter');
    renderWorkspaces().catch(() => {});
    renderSessionList();
  };
  $('refreshWs').onclick = () => refreshWs().catch(e => toast(e.message));
  $('addWs').onclick = async () => {
    if (!requireConnection()) return;
    const result = await modal(
      '添加 Workspace',
      body => {
        const n = field(body, '名称');
        const p = field(body, '主机绝对路径');
        return () => ({label: n.value.trim(), rootPath: p.value.trim()});
      },
      '添加'
    );
    if (result?.label && result.rootPath) {
      const target = state.backendFilter || state.workspace?.backendId || primaryBackend()?.id;
      if (!target) return toast('没有可用的 Backend');
      await postBackend(target, '/api/v1/workspaces', result);
      await refreshWs();
    }
  };
  $('workspaces').onchange = () => void selectWorkspace();
  function applyEnterSendMode() {
    $('enterSendMode').value = state.enterSendMode;
    $('input').placeholder = `输入 @ 引用文件，/ 使用命令，! 执行 Shell；${
      state.enterSendMode === 'enter' ? 'Enter 发送，Shift+Enter 换行' : 'Ctrl/⌘+Enter 发送'
    }`;
  }
  applyEnterSendMode();
  $('enterSendMode').onchange = () => {
    state.enterSendMode = $('enterSendMode').value === 'enter' ? 'enter' : 'ctrl-enter';
    localStorage.rpEnterSendMode = state.enterSendMode;
    applyEnterSendMode();
  };
  $('sessionFilter').oninput = () => {
    state.sessionFilter = $('sessionFilter').value;
    state.sessionVisibleCount = state.sessionPageSize;
    renderSessionList();
  };
  $('sessionFilter').onkeydown = event => {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key !== 'Enter' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    $('sessionFilter').blur();
    if (!shortcuts.focusList({preferFirst: true}) && !sessionEntries().length) toast('没有匹配的 Session');
  };
  $('clearSessionFilter').onclick = () => {
    $('sessionFilter').value = '';
    state.sessionFilter = '';
    state.sessionVisibleCount = state.sessionPageSize;
    renderSessionList();
    $('sessionFilter').focus();
  };
  $('sessionPageSize').value = String(state.sessionPageSize);
  $('sessionPageSize').onchange = () => {
    state.sessionPageSize = Number($('sessionPageSize').value) || 10;
    state.sessionVisibleCount = state.sessionPageSize;
    localStorage.rpSessionPageSize = String(state.sessionPageSize);
    renderSessionList();
  };
  // ---- Agent 来电 (web/agent-call.js): this page's side of calls, with speech through the local Sotto.
  const agentCalls = window.RemotePiAgentCalls.createAgentCalls({
    send(backendId, message) {
      const backend = backendOf(backendId);
      if (backend?.ws?.readyState !== WebSocket.OPEN) return false;
      backend.ws.send(JSON.stringify(message));
      return true;
    },
    // Like dictation: microphone audio and speech never go to a remote Backend.
    speechBackend: () => {
      const backend = localBackend();
      return backend?.statusInfo?.sottoStt?.enabled ? backend : null;
    },
    voice: () => localStorage.rpCallVoice || '',
    session: sessionKey => state.sessions.find(session => session.sessionKey === sessionKey),
    keyOf: resourceKey,
    splitKey: splitResourceKey,
    label: sessionLabel,
    openSession: sessionKey => {
      const session = state.sessions.find(item => item.sessionKey === sessionKey);
      if (session) selectSession(session).catch(error => toast(error.message));
    },
    stopDictation: () => {
      if (state.voiceStream) finishSottoStream(state.voiceStream, true, '来电接通，语音输入已停止');
    },
    toast,
    notify(title, body, tag) {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      try {
        // Same tag as the session's completion notice: it replaces that one instead of alerting twice.
        new Notification(title, {body, tag});
      } catch (error) {
        console.error('Unable to show notification', error);
      }
    }
  });
  unseenActions = session => [
    el('button', {
      type: 'button',
      textContent: '📞',
      title: '让它来电汇报',
      onclick: event => {
        event.stopPropagation();
        void agentCalls.request(session.sessionKey);
      }
    })
  ];
  $('callPill').onclick = () => agentCalls.expand();
  $('menuCallAgent').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session) void agentCalls.request(session.sessionKey);
  };
  $('menuCrossAgent').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session) void toggleCrossAgent(session);
  };
  $('markAllSeen').onclick = event => {
    // The button sits in the panel's summary: do not also fold the panel.
    event.preventDefault();
    event.stopPropagation();
    markAllSeen();
  };
  $('loadMoreSessions').onclick = () => {
    state.sessionVisibleCount += state.sessionPageSize;
    renderSessionList();
  };
  $('treeRoot').onclick = () => openDirectory('.');
  $('treeUp').onclick = () => openDirectory(parentPath(state.treePath));
  $('mentionCurrent').onclick = () => insertMention(state.treePath);
  $('terminalCurrent').onclick = () => openTerminal(state.treePath);
  $('treePath').oncontextmenu = e => showContextMenu(e, {relativePath: state.treePath, type: 'directory'});
  enableLongPressMenu($('treePath'), e =>
    showContextMenu(e, {relativePath: state.treePath, type: 'directory'})
  );
  $('filePrev').onclick = () =>
    openFile(state.filePath, Math.max(0, state.fileOffset - state.fileLimit), false);
  $('fileNext').onclick = () => openFile(state.filePath, state.fileOffset + state.fileLimit, false);
  $('menuStartSession').onclick = () => startSession(state.contextTarget.relativePath);
  $('menuOpenTerminal').onclick = () => openTerminal(state.contextTarget.relativePath);
  $('menuMention').onclick = () => {
    insertMention(state.contextTarget.relativePath);
    $('contextMenu').hidden = true;
  };
  $('menuForkSession').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session) void showForkDialog(session).catch(error => toast(error.message));
  };
  $('menuForkLatest').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session) void forkLatest(session).catch(error => toast(error.message));
  };
  $('menuNewSessionHere').onclick = () => {
    const item = sessionContextTarget?.item;
    $('sessionContextMenu').hidden = true;
    if (item) void createSessionBeside(item);
  };
  $('menuNewTerminalHere').onclick = () => {
    const item = sessionContextTarget?.item;
    $('sessionContextMenu').hidden = true;
    if (item) void openTerminalBeside(item);
  };
  $('menuBindKeyboard').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session) void bindKeyboard({sessionKey: session.sessionKey}).catch(error => toast(error.message));
  };
  $('menuKeyboardColor').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session) void changeKeyboardColor(session).catch(error => toast(error.message));
  };
  $('menuUnbindKeyboard').onclick = () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (session && sessionKeyboard.unbind(session.sessionKey)) toast('已取消键盘按键绑定');
  };
  $('menuCloseTerminal').onclick = () => {
    const terminal = sessionContextTarget?.kind === 'terminal' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (terminal && confirm('关闭这个 Terminal？正在运行的进程会被终止。')) void closeTerminal(terminal);
  };
  $('menuArchiveSession').onclick = async () => {
    const session = sessionContextTarget?.kind === 'session' ? sessionContextTarget.item : null;
    $('sessionContextMenu').hidden = true;
    if (!session || !confirm('Archive 这个 Session？Pi 会话文件不会被修改。')) return;
    try {
      await postSession(session.sessionKey, '/archive');
      sessionKeyboard.unbind(session.sessionKey);
      if (state.session?.sessionKey === session.sessionKey) clearSessionSelection();
      await refreshSessions();
      toast('Session 已 Archive');
    } catch (e) {
      toast(e.message);
    }
  };
  document.addEventListener('click', e => {
    if (!$('contextMenu').contains(e.target)) $('contextMenu').hidden = true;
    if (!$('sessionContextMenu').contains(e.target)) $('sessionContextMenu').hidden = true;
  });
  $('openSchedules').onclick = () => void openSchedulesManager();
  $('newSession').onclick = () => createSession();
  $('newTerminal').onclick = () => openTerminal(state.treePath || '.');
  $('abort').onclick = () => {
    if (!state.session) return;
    const id = state.session.sessionKey;
    Promise.all([postSession(id, '/abort'), postSession(id, '/bash-abort')]).catch(e => toast(e.message));
  };
  $('safePause').onclick = () => {
    if (!state.session) return;
    const id = state.session.sessionKey,
      pause = state.activities.get(id)?.pauseRequested;
    if (pause?.reached) return;
    requestSession(id, '/pause', {method: pause ? 'DELETE' : 'POST'}).catch(e => toast(e.message));
  };
  $('stop').onclick = async () => {
    if (state.session && confirm('停止这个 Session？之后再次使用时会按需启动。')) {
      await requestSession(state.session.sessionKey, '', {method: 'DELETE'});
      setSessionStatus(state.session.sessionKey, 'unloaded');
    }
  };
  $('sessionName').onclick = async () => {
    if (!state.session) return;
    const result = await modal('Session 名称', body => {
      const n = field(body, '名称', state.session.sessionName || '');
      return () => n.value.trim();
    });
    if (result) {
      const s = await postSession(state.session.sessionKey, '/name', {name: result});
      state.session.sessionName = s.sessionName || result;
      updateSessionHeader();
      await refreshSessions();
    }
  };
  $('mcp').onclick = () => mcpControls().catch(e => toast(e.message));
  $('systemPrompt').onclick = () => showSessionSystemPrompt().catch(e => toast(e.message));
  $('switchPrompt').onclick = () => switchSessionPrompt().catch(e => toast(e.message));
  $('openSystemPrompts').onclick = () => systemPromptManager().catch(e => toast(e.message));
  $('sessionPerformance').onclick = () => showSessionPerformance().catch(e => toast(e.message));
  $('undo').onclick = () => revert().catch(e => toast(e.message));
  $('controls').onclick = () => modelControls().catch(e => toast(e.message));
  $('compact').onclick = async () => {
    if (!state.session) return;
    const instructions = await modal(
      'Compact',
      body => {
        const n = field(body, '可选指令');
        return () => n.value;
      },
      '开始'
    );
    if (instructions !== null) {
      await postSession(state.session.sessionKey, '/compact', {instructions: instructions || undefined});
      toast('Compact 完成');
    }
  };
  function prependInput(text) {
    $('input').value = text + ($('input').value ? `\n${$('input').value}` : '');
  }
  function showUncertainSend(sessionKey, text) {
    const card = addCard(
      '送达状态未知',
      `连接中断，以下消息可能已送达。请先核对会话和队列，不要直接重复发送。\n\n${text}`,
      'error',
      true
    );
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = '已核对，关闭提示';
    dismiss.onclick = () => {
      const pending = state.uncertainSends.get(sessionKey) || [],
        index = pending.indexOf(text);
      if (index >= 0) pending.splice(index, 1);
      if (!pending.length) state.uncertainSends.delete(sessionKey);
      removeCard(card);
    };
    card.details.append(dismiss);
  }
  $('prompt').onsubmit = async event => {
    event.preventDefault();
    if (!state.session) return toast('请先创建或选择 Session');
    const text = $('input').value.trim();
    if (!text) return;
    state.voiceCorrection?.clear();
    closeCommandPicker();
    closeLibrary();
    rememberPrompt(text);
    resetHistoryNav();
    const selectedMode = $('sendMode').value,
      mode =
        state.session.status === 'streaming' || state.session.status === 'waiting_for_user'
          ? selectedMode === 'steer'
            ? 'steer'
            : 'follow-up'
          : 'prompt',
      sessionKey = state.session.sessionKey;
    $('messages').querySelector('.empty')?.remove();
    // Whoever sends wants to see what comes back.
    followLatest(true);
    // `!cmd` runs inside the session session (output is recorded in the Session); `!!cmd` keeps the output out of the model context.
    if (text.startsWith('!')) {
      const excludeFromContext = text.startsWith('!!'),
        command = text.slice(excludeFromContext ? 2 : 1).trim();
      if (!command) return toast('请输入要执行的命令');
      state.optimistic.push(addCard(null, text, 'user'));
      $('input').value = '';
      try {
        await postSession(sessionKey, '/bash', {command, excludeFromContext});
      } catch (e) {
        toast(`命令失败：${e.message}`);
      }
      return;
    }
    // A prompt shows at once; steering and follow-ups appear in the queue bar until the run takes them.
    if (mode === 'prompt') state.optimistic.push(addCard(null, text, 'user'));
    $('input').value = '';
    try {
      const sent = await postSession(sessionKey, `/${mode}`, {message: text});
      if (mode !== 'prompt' && sent?.disposition)
        toast(sent.disposition === 'queued' ? '已排队，等待当前回合' : '已送达当前回合');
    } catch (e) {
      // A lost response (including a gateway timeout) says nothing about whether Pi accepted the
      // input. Keep the text for review, but never turn it back into a sendable draft automatically.
      if (!e.status || e.status === 408 || e.status >= 500) {
        const pending = state.uncertainSends.get(sessionKey) || [];
        pending.push(text);
        state.uncertainSends.set(sessionKey, pending);
        if (state.selectedKind === 'session' && state.session?.sessionKey === sessionKey)
          showUncertainSend(sessionKey, text);
        else toast('消息送达状态未知；切回该会话后请核对会话和队列');
        return;
      }
      // The composer is shared: only restore into it while the failed session is still selected.
      if (state.session?.sessionKey === sessionKey) {
        prependInput(text);
        addCard('发送失败', e.message, 'error', true);
      } else {
        const pending = state.failedSends.get(sessionKey);
        state.failedSends.set(sessionKey, pending === undefined ? text : `${text}\n${pending}`);
        const session = state.sessions.find(item => item.sessionKey === sessionKey);
        toast(
          `发送到「${session ? sessionLabel(session) : sessionKey}」失败：${e.message}；切回该会话时会放回输入框`
        );
      }
    }
  };
  /**
   * Whether a keydown in the prompt sends it. Ctrl/⌘+Enter always sends; in 'enter' mode a plain Enter
   * does too. Enter that confirms an IME composition never sends.
   */
  function isSendKey(event, mode) {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return false;
    if (event.ctrlKey || event.metaKey) return true;
    return mode === 'enter' && !event.shiftKey && !event.altKey;
  }
  $('input').onkeydown = event => {
    if (event.altKey && event.shiftKey && event.key.toLowerCase() === 'v' && !event.isComposing) {
      event.preventDefault();
      if (!event.repeat) void toggleVoiceInput();
      return;
    }
    if (!$('commandPicker').hidden) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setCommandSelection(state.commandIndex + (event.key === 'ArrowDown' ? 1 : -1));
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.ctrlKey && !event.metaKey)) {
        event.preventDefault();
        chooseCommand(state.commandFiltered[state.commandIndex]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeCommandPicker();
        return;
      }
    }
    if (!$('mentionPicker').hidden) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionSelection(state.mentionIndex + (event.key === 'ArrowDown' ? 1 : -1));
        return;
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault();
        chooseMention(state.mentionFiltered[state.mentionIndex], event.key === 'Enter');
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMention();
        return;
      }
    }
    if (event.key === 'Escape' && !$('libraryPicker').hidden) {
      event.preventDefault();
      closeLibrary();
      return;
    }
    // Shell-like history: ↑ on the first line recalls older inputs, ↓ on the last line newer ones.
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.isComposing
    ) {
      const input = $('input'),
        step = promptLibrary.historyStep(
          {
            items: state.promptHistory.backendId === libraryBackendId() ? state.promptHistory.items : [],
            nav: state.historyNav,
            value: input.value,
            selectionStart: input.selectionStart,
            selectionEnd: input.selectionEnd
          },
          event.key === 'ArrowUp' ? 'up' : 'down'
        );
      if (step) {
        event.preventDefault();
        state.historyNav = step.nav;
        input.value = step.value;
        input.setSelectionRange(step.caret, step.caret);
        return;
      }
    }
    if (isSendKey(event, state.enterSendMode)) {
      event.preventDefault();
      $('prompt').requestSubmit();
    }
  };
  $('input').oninput = () => {
    state.voiceCorrection?.render();
    // Editing a recalled entry makes it the new draft; the next ↑ starts again from the newest entry.
    resetHistoryNav();
    const command = commandContext();
    if (command) {
      if (!$('mentionPicker').hidden) closeMention();
      void openCommandPicker(command.query);
      return;
    }
    if (!$('commandPicker').hidden) closeCommandPicker();
    const context = mentionContext();
    if (!context) {
      if (!$('mentionPicker').hidden) closeMention();
      return;
    }
    syncMention();
  };
  // Clearing hands the queued messages back, so nothing typed is lost when a run is redirected.
  $('messages').addEventListener('scroll', onMessagesScroll, {passive: true});
  new ResizeObserver(onMessagesResize).observe($('messages'));
  $('jumpToLatest').onclick = () => followLatest(true);
  $('queueClear').onclick = async () => {
    if (!state.session) return;
    const sessionKey = state.session.sessionKey;
    try {
      // The server's queue_update event clears the banner; applying an empty queue here would hide a
      // message queued in the meantime.
      const cleared = await requestSession(sessionKey, '/queue', {method: 'DELETE'});
      const restored = [...(cleared.steering || []), ...(cleared.followUp || [])].join('\n');
      // The composer is shared, so restoring into another session's input would send the text there.
      if (restored && state.session?.sessionKey !== sessionKey)
        return toast('队列已清空，但已切换 Session，内容未放回输入框');
      if (restored) {
        const input = $('input');
        input.value = input.value.trim() ? `${restored}\n${input.value}` : restored;
        input.focus();
      }
      toast(restored ? '队列已清空，内容已放回输入框' : '队列已清空');
    } catch (error) {
      toast(`清空队列失败：${error.message}`);
    }
  };
  $('commandClose').onclick = closeCommandPicker;
  $('libraryToggle').onclick = () => ($('libraryPicker').hidden ? openLibrary() : closeLibrary());
  $('libraryClose').onclick = () => {
    closeLibrary();
    $('input').focus();
  };
  $('librarySave').onclick = () => void editPromptTemplate(null, $('input').value.trim());
  $('libraryPicker')
    .querySelectorAll('.library-tabs button')
    .forEach(button => {
      button.onclick = () => {
        setLibraryTab(button.dataset.tab);
        renderLibraryItems();
      };
    });
  $('libraryFilter').oninput = () => renderLibraryItems();
  $('libraryFilter').onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setLibrarySelection(state.library.index + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter') {
      // The picker sits inside the composer form: Enter must choose, never submit the prompt.
      event.preventDefault();
      chooseLibraryItem(state.library.filtered[state.library.index]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeLibrary();
      $('input').focus();
    }
  };
  $('mentionUp').onclick = mentionParent;
  $('mentionClose').onclick = closeMention;
  $('workspaceBack').onclick = () => mobileBack('home');
  $('fileBack').onclick = () => mobileBack('workspace');
  $('sessionBack').onclick = () => mobileBack('home');
  $('terminalBack').onclick = () => mobileBack('home');
  $('terminalClear').onclick = () => state.terminalEmulator?.clear();
  $('terminalClose').onclick = () => {
    if (state.terminal && confirm('关闭这个 Terminal？正在运行的进程会被终止。')) void closeTerminal();
  };
  $('mobileSessionActions').onclick = () =>
    $('mobileSessionActions').closest('.toolbar').classList.toggle('actions-open');
  document
    .querySelectorAll('.session-action')
    .forEach(button =>
      button.addEventListener('click', () => button.closest('.toolbar').classList.remove('actions-open'))
    );
  window.addEventListener('popstate', event => setMobileView(event.state?.rpView || 'home'));
  mobileMedia.addEventListener?.('change', event => {
    if (event.matches) setMobileView('home', {replace: true});
  });
  window.addEventListener('beforeunload', () => {
    for (const backend of state.backends) closeBackendSocket(backend);
    state.terminalWs?.close();
    cancelVoiceRecording();
    stopVoiceAudio();
  });
  window.addEventListener('focus', updateNotificationButton);
  // A result that finished while the page was in the background is seen once the page is shown again.
  document.addEventListener('visibilitychange', markViewedSeen);
  // Another device of the same backend may have sent something since. Not while ↑/↓ browses the list:
  // a shifted list would make the recalled entry look edited and lose the saved draft.
  window.addEventListener('focus', () => {
    if (state.historyNav.index < 0) void loadPromptHistory();
  });
  // ---- Keyboard shortcuts (web/shortcuts.js). This adapter is all the shortcuts see of the app.
  const entryKey = ({kind, item}) => listKey(kind, kind === 'session' ? item.sessionKey : item.terminalId);
  /** Waiting for the user: a question or dialog, or follow-up advice that a reply or "continue" is due. */
  function needsAttention({kind, item}) {
    if (kind !== 'session') return false;
    if (item.status === 'waiting_for_user' || state.activities.get(item.sessionKey)?.dialogs?.length)
      return true;
    if (state.unseen.has(item.sessionKey)) return true;
    const advice = state.advice.get(item.sessionKey);
    return advice?.state === 'ready' && ['needs_user', 'continue'].includes(advice.outcome);
  }
  /**
   * The open session's newest recorded text output in the loaded transcript. Text still being streamed is
   * not recorded yet, so it is never included: a copy is always of finished text.
   */
  async function latestOutput() {
    const items = (state.selectedKind === 'session' && state.timeline?.items) || [],
      item = items.findLast(item => item.kind === 'assistant');
    if (!item) return null;
    const text = item.body ?? (await loadItemBody(item));
    return {text: text.trim(), streaming: state.session?.status === 'streaming'};
  }
  /** Transcript blocks for j/k: its cards, and inside an expanded activity group, the group's cards. */
  const TRANSCRIPT_BLOCKS =
    ':scope > details.msg, :scope > details.activity-group[open] > .activity-items > details.msg';
  /** The text `y` copies from a block: a message's Markdown, or what an expanded tool card shows. */
  async function blockText(el) {
    const card = el.dataset.itemId ? state.timeline?.cards.get(el.dataset.itemId) : null;
    if (!card)
      throw Error(
        el.classList.contains('activity-group')
          ? '活动组不能整体复制：展开后选中其中一项'
          : '这一块还没有记录到会话里（可能还在生成），不能复制'
      );
    if (!card.call) return card.item.body ?? (await loadItemBody(card.item));
    await loadToolBodies(card);
    return toolBodyText(card);
  }
  const shortcutSession = entry => ({...entry, key: entryKey(entry), attention: needsAttention(entry)});
  const shortcuts = window.RemotePiShortcuts.create({
    sessions: () => sessionEntries().map(shortcutSession),
    allSessions: () => sessionEntries({applyFilter: false}).map(shortcutSession),
    reveal: index => {
      if (index < state.sessionVisibleCount) return;
      state.sessionVisibleCount = Math.ceil((index + 1) / state.sessionPageSize) * state.sessionPageSize;
      renderSessionList();
    },
    selectedKey: currentKey,
    open: entry => {
      // Opening the open session again would reload it; on a phone it only has to come into view.
      if (entry.key === currentKey()) {
        shortcuts.noteSelection(entry.key);
        return navigateMobile('session');
      }
      return entry.kind === 'terminal' ? selectTerminal(entry.item, true, false) : selectSession(entry.item);
    },
    renderCursor: keys => {
      for (const key of keys) {
        const card = listCards.get(key);
        if (card?.item) updateListCard(card, card.item);
      }
    },
    scrollToCursor: key => listCards.get(key)?.el.scrollIntoView({block: 'nearest'}),
    openSlot: slot => {
      const binding = sessionKeyboard.getSlot(slot);
      if (!binding) return toast(`按键 ${slot + 1} 还没有绑定 Session`);
      openBoundSession(binding);
      // An already open session is not selected again; the highlight still comes to rest on it.
      const key = listKey('session', binding.sessionKey);
      if (currentKey() === key) shortcuts.noteSelection(key);
    },
    bind: ({kind, item}) => {
      if (kind !== 'session') return toast('Terminal 不能绑定键盘按键');
      const binding = sessionKeyboard.getBinding(item.sessionKey);
      if (binding) return toast(`「${sessionLabel(item)}」已绑定按键 ${binding.slot + 1}；按 x 清除`);
      return bindKeyboard({sessionKey: item.sessionKey});
    },
    unbind: ({kind, item}) => {
      const binding = kind === 'session' && sessionKeyboard.getBinding(item.sessionKey),
        label = kind === 'session' ? sessionLabel(item) : item.title || 'Terminal';
      if (!binding) return toast(`「${label}」没有绑定键盘按键`);
      sessionKeyboard.unbind(item.sessionKey);
      toast(`已清除「${label}」的按键 ${binding.slot + 1} 绑定`);
    },
    toggleVoice: toggleVoiceInput,
    latestOutput,
    blocks: () => [...$('messages').querySelectorAll(TRANSCRIPT_BLOCKS)],
    following: () => state.followOutput,
    blockText,
    focusTerminal: () => state.terminalEmulator?.focus(),
    toast
  });
  // The focused block follows the transcript: new output, re-rendered cards, activity groups opened.
  new MutationObserver(() => shortcuts.transcriptChanged()).observe($('messages'), {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open']
  });
  $('messages').addEventListener('click', event => {
    const el = event.target.closest?.('details.msg');
    if (el) shortcuts.focusBlock(el);
  });
  function currentKey() {
    const item = state.selectedKind === 'session' ? state.session : state.terminal;
    return item ? entryKey({kind: state.selectedKind, item}) : null;
  }
  setMobileView('home', {replace: true});
  updateConfigUi();
  updateKeyboardUi();
  renderBackendFilter();
  updateHeaderStatus();
  void sessionKeyboard.restoreAuthorized();
  // Backends whose pairing code was explicitly saved reconnect on their own, and so do codeless
  // backends because a --no-auth server needs none; the pairing dialog is only for first-time
  // or failed connections.
  void (async () => {
    const candidates = state.backends.filter(backend => backend.base && (backend.saved || !backend.token));
    if (!candidates.length) {
      openPair(state.backends[0] || null);
      return;
    }
    const results = await Promise.allSettled(
      candidates.map(backend => connectBackend(backend, {confirmSave: false, pair: false}))
    );
    if (!hasConnection()) {
      const error = results.find(result => result.status === 'rejected')?.reason;
      if (error) toast(`自动连接失败：${error.message}`);
      openPair(state.backends[0] || null);
    }
  })();
})();
