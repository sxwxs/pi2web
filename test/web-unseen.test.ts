import {describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const unseenSource = source.slice(
  source.indexOf('  function sessionInView('),
  source.indexOf('  const unseenTime =')
);
const snapshotSource = source.slice(
  source.indexOf('  function showSnapshot('),
  source.indexOf('  async function loadOlderItems(')
);

function setup() {
  const sent: any[] = [];
  const backend = {ws: {readyState: 1, send: (message: string) => sent.push(JSON.parse(message))}};
  const state: any = {
    selectedKind: 'session',
    session: {sessionKey: 'bk:a'},
    // The open session's snapshot has been rendered.
    timeline: {sessionKey: 'bk:a', ready: true},
    unseen: new Map(),
    mobileView: 'session',
    uncertainSends: new Map(),
    followOutput: false
  };
  const api = runInNewContext(`${unseenSource}\n${snapshotSource}\n({setUnseen, markSeen, showSnapshot})`, {
    state,
    document: {visibilityState: 'visible'},
    isMobile: () => false,
    backendOf: () => backend,
    splitResourceKey: (key: string) => ({backendId: key.split(':')[0], remoteId: key.split(':')[1]}),
    WebSocket: {OPEN: 1},
    renderListItem: vi.fn(),
    renderUnseenPanel: vi.fn(),
    renderTimelinePage: vi.fn(),
    applyLive: vi.fn(),
    restoreExtensionRequests: vi.fn(),
    saveTimelineCache: vi.fn(),
    followLatest: vi.fn(),
    showUncertainSend: vi.fn()
  });
  return {api, state, sent};
}

describe('marking a result seen', () => {
  it('names the result the page showed, so a newer one is not cleared with it', () => {
    const h = setup();
    // The open session finishes: it is on screen, so it is seen at once.
    h.api.setUnseen('bk:a', {settledAt: 1000, outcome: 'completed', preview: 'done'});
    expect(h.sent).toEqual([{type: 'mark_seen', sessionId: 'a', settledAt: 1000}]);
    expect(h.state.unseen.has('bk:a')).toBe(false);
    h.state.session = null;
    h.api.setUnseen('bk:a', {settledAt: 2000, outcome: 'completed', preview: 'again'});
    h.api.markSeen('bk:a');
    expect(h.sent.at(-1)).toEqual({type: 'mark_seen', sessionId: 'a', settledAt: 2000});
  });

  it('waits until the session’s content is on screen: not while it loads, fails, or predates a reconnect', () => {
    const h = setup();
    // Selected, but the snapshot is still on its way (just opened, or reconnecting).
    h.state.timeline = {sessionKey: 'bk:a', ready: false};
    h.api.setUnseen('bk:a', {settledAt: 1000, outcome: 'completed', preview: 'done'});
    expect(h.sent).toEqual([]);
    // A snapshot that never comes (focus_error) leaves it unseen; the one that is rendered marks it.
    h.api.showSnapshot({sessionKey: 'bk:a', sessionId: 's', page: {items: []}, live: null});
    expect(h.sent).toEqual([{type: 'mark_seen', sessionId: 'a', settledAt: 1000}]);
  });
});
