import {describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
// Exercise the real event handler and dialog renderer without booting unrelated UI.
const dialogSource = source.slice(
  source.indexOf('  function extensionRequest('),
  source.indexOf('  function stopVoiceAudio(')
);
const handlerSource = source.slice(
  source.indexOf('  function handleSessionEvent('),
  source.indexOf('  function renderExtensionStatus(')
);
const recentTimeSource = source.slice(
  source.indexOf('  const recentTime ='),
  source.indexOf('  function renderSessionList(')
);
const keyboardSource = source.slice(
  source.indexOf('  const sessionKeyboard ='),
  source.indexOf('  const formatTokens =')
);

class Element {
  id = '';
  className = '';
  textContent = '';
  value = '';
  placeholder = '';
  scrollTop = 0;
  scrollHeight = 0;
  children: Element[] = [];
  onclick?: () => Promise<void>;
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  descendants(): Element[] {
    return this.children.flatMap(child => [child, ...child.descendants()]);
  }
  querySelectorAll(selector: string) {
    return this.descendants().filter(child => child.className === selector.slice(1));
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0];
  }
}

function setup() {
  const messages = new Element();
  messages.id = 'messages';
  // The composer's queue banner lives outside the transcript in the page; the harness only needs the nodes.
  const queueBar = Object.assign(new Element(), {id: 'queueBar', hidden: true}),
    queueText = Object.assign(new Element(), {id: 'queueText'}),
    queueItems = Object.assign(new Element(), {id: 'queueItems'});
  messages.append(queueBar, queueText, queueItems);
  const $ = (id: string) => [messages, ...messages.descendants()].find(element => element.id === id);
  const session = {sessionKey: 'session-a', status: 'idle'};
  const state = {
    session,
    sessions: [session],
    selectedKind: 'session',
    queues: new Map(),
    advice: new Map(),
    unseen: new Map()
  };
  const postSession = vi.fn(async () => {});
  const addCard = vi.fn(() => {
    const body = new Element();
    messages.append(body);
    return {body};
  });
  // Transcript events of the viewed Agent go through the timeline's queue; it is shown here, so render them.
  const handleDetail = vi.fn(
    message => message.type === 'session_event' && api.renderTranscriptEvent(message)
  );
  const sessionKeyboard = {updateSession: vi.fn(), setActivity: vi.fn()};
  const renderSessionList = vi.fn();
  const setSessionActivity = vi.fn(),
    setSessionStatus = vi.fn(),
    setSessionCrossAgent = vi.fn(),
    selectSession = vi.fn(async () => {}),
    navigateMobile = vi.fn();
  const api = runInNewContext(
    `${recentTimeSource}\n${keyboardSource}\n${dialogSource}\n${handlerSource}\n({handleSessionEvent, renderTranscriptEvent, onKey:sessionKeyboard.onKey})`,
    {
      state,
      $,
      agentCalls: {handleMessage: () => false},
      localStorage: {},
      postSession,
      addCard,
      handleDetail,
      toast: vi.fn(),
      document: {
        createElement: () => new Element(),
        createTextNode: (text: string) => Object.assign(new Element(), {textContent: text})
      },
      window: {
        SessionKeyboardController: function (options: unknown) {
          return Object.assign(sessionKeyboard, options);
        }
      },
      updateKeyboardUi: vi.fn(),
      renderSessionList,
      renderKeyboardBindings: vi.fn(),
      selectSession,
      navigateMobile,
      setSessionStatus,
      setSessionActivity,
      setSessionCrossAgent,
      setSessionWatches: vi.fn(),
      handleScheduleEvent: vi.fn(),
      discardStreams: vi.fn(),
      updateMessageHistoryControl: vi.fn(),
      renderQueueBar: vi.fn(),
      loadSessionContexts: vi.fn(),
      finalizeSessionStreams: vi.fn(),
      notifyComplete: vi.fn()
    },
    {filename: 'web/app.js'}
  );
  return {
    handleSessionEvent: api.handleSessionEvent,
    $,
    messages,
    postSession,
    addCard,
    handleDetail,
    state,
    onKey: api.onKey,
    setSessionStatus,
    setSessionActivity,
    setSessionCrossAgent,
    renderSessionList,
    sessionKeyboard,
    selectSession,
    navigateMobile
  };
}

const request = {
  type: 'extension_ui_request',
  requestId: 'dialog-1',
  kind: 'select',
  title: 'Choose an action',
  options: ['Keep', 'Replace']
};
function baseline(requests: (typeof request)[] = [request], sessionKey = 'session-a') {
  return {
    type: 'session_state',
    sessionKey,
    state: {
      sessionKey,
      status: 'idle',
      activity: {
        run: null,
        phase: {kind: 'idle', since: 1},
        bash: [],
        dialogs: requests.map(request => ({requestId: request.requestId, title: request.title, since: 1})),
        dialogRequests: requests
      }
    }
  };
}

describe('extension dialog recovery', () => {
  it('rebuilds answerable controls from session_state without the original event', async () => {
    const ui = setup();
    ui.handleSessionEvent(baseline());
    const controls = ui.$('extension-request-dialog-1');
    expect(controls).toBeDefined();
    expect(ui.addCard).toHaveBeenCalledWith(request.title, '', 'dialog', true, undefined);
    expect(controls!.children.map(button => button.textContent)).toEqual(request.options);
    await controls!.children[1].onclick!();
    expect(ui.postSession).toHaveBeenCalledWith('session-a', '/extension-response', {
      requestId: request.requestId,
      value: 'Replace'
    });
    expect(controls!.children[0].textContent).toBe('已响应');
  });

  it('deduplicates live and state recovery without losing a draft, and closes requests absent from the baseline', () => {
    const ui = setup(),
      inputRequest = {...request, kind: 'input', placeholder: 'Your answer'};
    ui.handleSessionEvent({
      type: 'session_event',
      sessionKey: 'session-a',
      status: 'idle',
      event: inputRequest
    });
    const controls = ui.$('extension-request-dialog-1')!;
    controls.children[0].value = 'unfinished answer';
    ui.handleSessionEvent(baseline([inputRequest]));
    ui.handleSessionEvent(baseline([inputRequest]));
    expect(ui.$('extension-request-dialog-1')).toBe(controls);
    expect(controls.children[0].value).toBe('unfinished answer');
    expect(ui.addCard).toHaveBeenCalledOnce();
    ui.handleSessionEvent(baseline([]));
    expect(controls.children).toHaveLength(1);
    expect(controls.children[0].textContent).toBe('已结束');
    expect(ui.postSession).not.toHaveBeenCalled();
  });

  it('closes dialogs a reconnect baseline no longer has and handles later completion normally', () => {
    const ui = setup();
    ui.handleSessionEvent({
      type: 'session_event',
      sessionKey: 'session-a',
      status: 'waiting_for_user',
      event: {...request, requestId: 'old'}
    });
    ui.handleSessionEvent(baseline([request]));
    expect(ui.$('extension-request-old')!.children[0].textContent).toBe('已结束');
    expect(ui.$('extension-request-dialog-1')).toBeDefined();
    ui.handleSessionEvent({
      type: 'session_event',
      sessionKey: 'session-a',
      event: {type: 'extension_ui_response', requestId: 'dialog-1'}
    });
    expect(ui.$('extension-request-dialog-1')!.children[0].textContent).toBe('已结束');
  });

  it('applies an unload event to status/lights and closes dialogs without replacing the transcript', () => {
    const ui = setup();
    ui.handleSessionEvent(baseline());
    const controls = ui.$('extension-request-dialog-1')!;
    ui.handleSessionEvent({
      type: 'session_event',
      sessionKey: 'session-a',
      event: {type: 'session_unloaded'}
    });
    expect(ui.setSessionStatus).toHaveBeenLastCalledWith('session-a', 'unloaded');
    expect(ui.setSessionActivity).toHaveBeenLastCalledWith('session-a', null);
    expect(ui.$('extension-request-dialog-1')).toBe(controls);
    expect(controls.children[0].textContent).toBe('已结束');
    expect(ui.addCard).toHaveBeenCalledOnce();
  });

  it('applies activity from state baselines and live changes without adding transcript cards', () => {
    const ui = setup();
    const state = baseline();
    ui.handleSessionEvent(state);
    expect(ui.setSessionActivity).toHaveBeenLastCalledWith('session-a', state.state.activity);
    const activity = {run: {startedAt: 5}, phase: {kind: 'thinking', since: 6}, bash: [], dialogs: []};
    ui.addCard.mockClear();
    ui.handleSessionEvent({
      type: 'session_event',
      sessionKey: 'session-a',
      event: {type: 'activity_changed', activity}
    });
    expect(ui.setSessionActivity).toHaveBeenLastCalledWith('session-a', activity);
    expect(ui.addCard).not.toHaveBeenCalled();
  });

  it('restores the cross-agent switch from a state baseline, e.g. after a reconnect', () => {
    const ui = setup();
    const state = baseline([]);
    ui.handleSessionEvent(state);
    expect(ui.setSessionCrossAgent).toHaveBeenLastCalledWith('session-a', false);
    ui.handleSessionEvent({...state, state: {...state.state, crossAgent: true}});
    expect(ui.setSessionCrossAgent).toHaveBeenLastCalledWith('session-a', true);
  });

  it('applies the status sent with every event', () => {
    const ui = setup();
    const event = (event: Record<string, unknown>, status: string) =>
      ui.handleSessionEvent({
        type: 'session_event',
        sessionKey: 'session-a',
        timestamp: Date.now(),
        status,
        event
      });
    event({type: 'extension_ui_request', ...request}, 'waiting_for_user');
    expect(ui.setSessionStatus).toHaveBeenLastCalledWith('session-a', 'waiting_for_user');
    event({type: 'agent_end', willRetry: true}, 'streaming');
    expect(ui.setSessionStatus).toHaveBeenLastCalledWith('session-a', 'streaming');
    event({type: 'agent_settled'}, 'idle');
    expect(ui.setSessionStatus).toHaveBeenLastCalledWith('session-a', 'idle');
  });

  it('routes detail messages of the focused Agent to the timeline', () => {
    const ui = setup();
    for (const type of ['focus_state', 'delta', 'items', 'timeline_reset', 'tool_output'])
      ui.handleSessionEvent({type, sessionKey: 'session-a'});
    expect(ui.handleDetail.mock.calls.map(([message]: any[]) => message.type)).toEqual([
      'focus_state',
      'delta',
      'items',
      'timeline_reset',
      'tool_output'
    ]);
    expect(ui.addCard).not.toHaveBeenCalled();
  });

  it('pressing the already selected Session key preserves a dialog draft without reloading', () => {
    const ui = setup();
    ui.handleSessionEvent(baseline([{...request, kind: 'input'}]));
    const controls = ui.$('extension-request-dialog-1')!;
    controls.children[0].value = 'unfinished answer';
    ui.onKey({sessionKey: 'session-a', slot: 0});
    expect(ui.selectSession).not.toHaveBeenCalled();
    expect(controls.children[0].value).toBe('unfinished answer');
    expect(ui.navigateMobile).toHaveBeenCalledWith('session');
  });

  it('still switches back from a Terminal even if the last selected Agent matches the key', () => {
    const ui = setup();
    ui.state.selectedKind = 'terminal';
    ui.onKey({sessionKey: 'session-a', slot: 0});
    expect(ui.selectSession).toHaveBeenCalledExactlyOnceWith(ui.state.session);
  });

  it('still switches to a different bound Session', () => {
    const ui = setup(),
      other = {sessionKey: 'session-b', status: 'idle'};
    ui.state.sessions.push(other);
    ui.onKey({sessionKey: 'session-b', slot: 1});
    expect(ui.selectSession).toHaveBeenCalledExactlyOnceWith(other);
  });

  it('does not render another session’s dialogs or change existing controls for older servers', () => {
    const ui = setup();
    ui.handleSessionEvent(baseline([request], 'session-b'));
    expect(ui.addCard).not.toHaveBeenCalled();
    ui.handleSessionEvent({type: 'session_event', sessionKey: 'session-a', status: 'idle', event: request});
    const controls = ui.$('extension-request-dialog-1')!;
    ui.handleSessionEvent({
      type: 'session_state',
      sessionKey: 'session-a',
      state: {sessionKey: 'session-a', status: 'idle'}
    });
    expect(controls.children.map(button => button.textContent)).toEqual(request.options);
  });
});

describe('Agent list order', () => {
  it('moves an Agent up only when a run starts, never back', () => {
    const ui = setup(),
      session = ui.state.sessions[0] as any,
      event = (type: string, timestamp: number) =>
        ui.handleSessionEvent({
          type: 'session_event',
          sessionKey: 'session-a',
          status: 'idle',
          timestamp,
          event: {type}
        });
    session.lastActiveAt = new Date(1000).toISOString();
    for (const type of ['turn_start', 'tool_execution_start', 'agent_end', 'agent_settled'])
      event(type, 5000);
    expect(session.lastActiveAt).toBe(new Date(1000).toISOString());
    expect(ui.renderSessionList).not.toHaveBeenCalled();
    event('agent_start', 6000);
    expect(session.lastActiveAt).toBe(new Date(6000).toISOString());
    expect(ui.renderSessionList).toHaveBeenCalledOnce();
    // A replayed older start does not move it back.
    event('agent_start', 2000);
    expect(session.lastActiveAt).toBe(new Date(6000).toISOString());
    expect(ui.renderSessionList).toHaveBeenCalledOnce();
  });
});
