import {describe, expect, it, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const unseenSource = source.slice(
  source.indexOf('  function agentInView('),
  source.indexOf('  const unseenTime =')
);

function setup() {
  const sent: any[] = [];
  const backend = {ws: {readyState: 1, send: (message: string) => sent.push(JSON.parse(message))}};
  const state: any = {
    selectedKind: 'agent',
    agent: {agentId: 'bk:a'},
    unseen: new Map(),
    mobileView: 'agent'
  };
  const api = runInNewContext(`${unseenSource}\n({setUnseen, markSeen})`, {
    state,
    document: {visibilityState: 'visible'},
    isMobile: () => false,
    backendOf: () => backend,
    splitResourceKey: (key: string) => ({backendId: key.split(':')[0], remoteId: key.split(':')[1]}),
    WebSocket: {OPEN: 1},
    renderListItem: vi.fn(),
    renderUnseenPanel: vi.fn()
  });
  return {api, state, sent};
}

describe('marking a result seen', () => {
  it('names the result the page showed, so a newer one is not cleared with it', () => {
    const h = setup();
    // The open session finishes: it is on screen, so it is seen at once.
    h.api.setUnseen('bk:a', {settledAt: 1000, outcome: 'completed', preview: 'done'});
    expect(h.sent).toEqual([{type: 'mark_seen', agentId: 'a', settledAt: 1000}]);
    expect(h.state.unseen.has('bk:a')).toBe(false);
    h.state.agent = null;
    h.api.setUnseen('bk:a', {settledAt: 2000, outcome: 'completed', preview: 'again'});
    h.api.markSeen('bk:a');
    expect(h.sent.at(-1)).toEqual({type: 'mark_seen', agentId: 'a', settledAt: 2000});
  });
});
