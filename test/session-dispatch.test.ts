import {describe, it, expect, vi} from 'vitest';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Sessions, MockBackend} from '../src/sessions.js';
import {WorkspaceStore} from '../src/workspaces.js';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return {promise, resolve, reject};
};
class HeldBackend extends MockBackend {
  turn = deferred<void>();
  protected override runTurn() {
    return this.turn.promise;
  }
}
async function setup(onCreate?: (backend: HeldBackend, index: number) => Promise<void> | void) {
  const workspaces = new WorkspaceStore();
  await workspaces.add('test', await mkdtemp(path.join(tmpdir(), 'pi2web-dispatch-')));
  const backends: HeldBackend[] = [];
  const sessions = new Sessions(workspaces, async (cwd, options) => {
    const backend = new HeldBackend(cwd, options);
    backends.push(backend);
    await onCreate?.(backend, backends.length - 1);
    return backend;
  });
  const session = await sessions.create(workspaces.list()[0].id);
  return {sessions, id: session.sessionId, backend: backends[0], backends, workspaces};
}
const template = {id: 't', name: 'T', mode: 'append' as const, systemPrompt: 'Review only.'};

describe('Agent command admission', () => {
  it('acknowledges acceptance without releasing the running command or its write admission', async () => {
    const {sessions, id, backend} = await setup();
    const prompt = vi.spyOn(backend, 'prompt');
    await sessions.submitCommand(id, 'prompt', 'one');
    expect(sessions.get(id)).toMatchObject({promptPending: true, writes: 1, record: {status: 'streaming'}});
    expect(await sessions.submitCommand(id, 'prompt', 'two')).toBe('queued');
    expect(prompt).toHaveBeenCalledOnce();
    expect(await sessions.queue(id)).toEqual({steering: [], followUp: ['two']});
    backend.turn.resolve();
    await vi.waitFor(() => expect(sessions.get(id)).toMatchObject({promptPending: false, writes: 0}));
    await sessions.dispose(id);
  });

  it('waits for preflight and rejects a prompt that was not accepted', async () => {
    const {sessions, id, backend} = await setup();
    const preflight = deferred<void>();
    vi.spyOn(backend, 'prompt').mockImplementation(() => preflight.promise);
    const accepted = vi.fn(),
      rejected = vi.fn();
    const pending = sessions.submitCommand(id, 'prompt', 'one');
    void pending.then(accepted, rejected);
    await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce());
    expect(sessions.get(id)).toMatchObject({promptPending: true, writes: 1});
    expect(accepted).not.toHaveBeenCalled();
    expect(rejected).not.toHaveBeenCalled();
    preflight.reject(new Error('No API key'));
    await expect(pending).rejects.toThrow('No API key');
    expect(accepted).not.toHaveBeenCalled();
    expect(sessions.get(id)).toMatchObject({promptPending: false, writes: 0});
    await sessions.dispose(id);
  });

  it('reports an execution failure after acknowledgement as an event, not a failed send', async () => {
    const {sessions, id, backend} = await setup();
    const notify = vi.fn();
    sessions.subscribeAll((_id, published) => {
      if (published.event.type === 'extension_ui_notify') notify(published.event);
    });
    await sessions.submitCommand(id, 'prompt', 'one');
    backend.turn.reject(new Error('Execution failed'));
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith({
        type: 'extension_ui_notify',
        notificationType: 'error',
        message: 'Execution failed'
      })
    );
    expect(sessions.get(id)).toMatchObject({promptPending: false, writes: 0});
    await sessions.dispose(id);
  });

  it.each(['prompt', 'steer', 'follow-up'] as const)(
    'reserves one first turn and queues a concurrent %s',
    async kind => {
      const {sessions, id, backend} = await setup();
      const prompt = vi.spyOn(backend, 'prompt');
      const first = sessions.command(id, 'prompt', 'one');
      expect(await sessions.command(id, kind, 'two')).toBe('queued');
      expect(prompt).toHaveBeenCalledOnce();
      expect(await sessions.queue(id)).toEqual(
        kind === 'steer' ? {steering: ['two'], followUp: []} : {steering: [], followUp: ['two']}
      );
      backend.turn.resolve();
      await first;
      await sessions.dispose(id);
    }
  );

  it('reserves an admitted input before loading/state awaits, so replacement cannot overtake it', async () => {
    const {sessions, id, backend} = await setup();
    const prompt = vi.spyOn(backend, 'prompt');
    const pending = sessions.command(id, 'prompt', 'one');
    const persist = vi.fn();
    await expect(sessions.setTemplate(id, template, persist)).rejects.toMatchObject({
      code: 'SESSION_STARTED'
    });
    expect(persist).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    backend.turn.resolve();
    await pending;
    await sessions.dispose(id);
  });

  it('rejects an input whose state read outlives Stop', async () => {
    const {sessions, id, backend} = await setup();
    const snapshot = await backend.getState(),
      state = deferred<typeof snapshot>();
    vi.spyOn(backend, 'getState').mockReturnValue(state.promise);
    const prompt = vi.spyOn(backend, 'prompt');
    const pending = sessions.command(id, 'prompt', 'one').catch(error => error);
    await Promise.resolve();
    await sessions.dispose(id);
    state.resolve(snapshot);
    expect((await pending).code).toBe('SESSION_BUSY');
    expect(prompt).not.toHaveBeenCalled();
    await sessions.dispose(id);
  });

  it('rejects template replacement while a session write is running', async () => {
    const {sessions, id, backend} = await setup();
    const release = deferred<void>();
    const run = backend.runBash.bind(backend);
    vi.spyOn(backend, 'runBash').mockImplementation(async (...args) => {
      await release.promise;
      return run(...args);
    });
    const bash = sessions.runBash(id, 'mock command');
    const persist = vi.fn();
    await expect(sessions.setTemplate(id, template, persist)).rejects.toMatchObject({
      code: 'SESSION_STARTED'
    });
    expect(persist).not.toHaveBeenCalled();
    release.resolve();
    await bash;
    await expect(sessions.setTemplate(id, template, persist)).rejects.toMatchObject({
      code: 'SESSION_STARTED'
    });
    await sessions.dispose(id);
  });

  it.each(['dispose', 'remove', 'archive'] as const)(
    'invalidates an unfinished template replacement on %s',
    async operation => {
      const {sessions, id, backend} = await setup();
      const entered = deferred<void>(),
        release = deferred<void>();
      const capabilities = backend.getCapabilities.bind(backend);
      vi.spyOn(backend, 'getCapabilities').mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return capabilities();
      });
      const persist = vi.fn();
      const changing = sessions.setTemplate(id, template, persist).catch(error => error);
      await entered.promise;
      const bash = vi.spyOn(backend, 'runBash');
      await expect(sessions.runBash(id, 'mock command')).rejects.toMatchObject({code: 'SESSION_BUSY'});
      expect(bash).not.toHaveBeenCalled();
      await sessions[operation](id);
      release.resolve();
      expect((await changing).code).toBe('SESSION_BUSY');
      expect(persist).not.toHaveBeenCalled();
      if (operation === 'dispose') {
        expect(sessions.isLoaded(id)).toBe(false);
        await sessions.dispose(id);
      } else expect(() => sessions.get(id)).toThrow('Session not found');
    }
  );

  it('releases a candidate that finishes initializing after Stop', async () => {
    const entered = deferred<void>(),
      release = deferred<void>();
    const {sessions, id, backends} = await setup(async (_backend, index) => {
      if (index === 1) {
        entered.resolve();
        await release.promise;
      }
    });
    const persist = vi.fn();
    const changing = sessions.setTemplate(id, template, persist).catch(error => error);
    await entered.promise;
    await sessions.dispose(id);
    release.resolve();
    expect((await changing).code).toBe('SESSION_BUSY');
    expect(persist).not.toHaveBeenCalled();
    for (const candidate of backends.slice(1)) expect((await candidate.getState()).status).toBe('stopped');
    expect(sessions.isLoaded(id)).toBe(false);
  });

  it('blocks new commands while Stop is releasing the backend', async () => {
    const {sessions, id, backend} = await setup();
    const release = deferred<void>();
    const dispose = backend.dispose.bind(backend);
    vi.spyOn(backend, 'dispose').mockImplementation(async () => {
      await release.promise;
      await dispose();
    });
    const stopping = sessions.dispose(id);
    await expect(sessions.runBash(id, 'mock command')).rejects.toMatchObject({code: 'SESSION_BUSY'});
    await expect(sessions.command(id, 'prompt', 'one')).rejects.toMatchObject({code: 'SESSION_BUSY'});
    release.resolve();
    await stopping;
    expect(sessions.isLoaded(id)).toBe(false);
  });

  it('does not attach a lazy load that finishes after Stop was requested', async () => {
    const entered = deferred<void>(),
      release = deferred<void>();
    const {sessions, id, backends} = await setup(async (_backend, index) => {
      if (index === 1) {
        entered.resolve();
        await release.promise;
      }
    });
    await sessions.dispose(id);
    const loading = sessions.command(id, 'prompt', 'one').catch(error => error);
    await entered.promise;
    const stopping = sessions.dispose(id);
    expect(sessions.dispose(id)).toBe(stopping);
    release.resolve();
    await stopping;
    expect((await loading).code).toBe('SESSION_BUSY');
    expect(sessions.isLoaded(id)).toBe(false);
    expect((await backends[1].getState()).status).toBe('stopped');
  });

  it('blocks every session mutation while a replacement is being prepared', async () => {
    const entered = deferred<void>(),
      release = deferred<void>();
    const {sessions, id} = await setup(async (_backend, index) => {
      if (index === 1) {
        entered.resolve();
        await release.promise;
      }
    });
    const changing = sessions.setTemplate(id, template, vi.fn());
    await entered.promise;
    const attempts = [
      () => sessions.command(id, 'prompt', 'one'),
      () => sessions.runBash(id, 'mock'),
      () => sessions.compact(id),
      () => sessions.setModel(id, 'p', 'm'),
      () => sessions.setThinkingLevel(id, 'off'),
      () => sessions.setSessionName(id, 'name'),
      () => sessions.navigate(id, 'entry'),
      () => sessions.fork(id, 'entry'),
      () => sessions.extensionResponse(id, 'request', 'answer'),
      () => sessions.moveQueue(id, 'steering', 0, 'queued'),
      () => sessions.clearQueue(id)
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({code: 'SESSION_BUSY'});
    release.resolve();
    await changing;
    await sessions.dispose(id);
  });

  it('releases write admission after a failed mutation', async () => {
    const {sessions, id, backend} = await setup();
    vi.spyOn(backend, 'runBash').mockRejectedValueOnce(Error('command failed'));
    await expect(sessions.runBash(id, 'mock')).rejects.toThrow('command failed');
    const persist = vi.fn();
    await sessions.setTemplate(id, template, persist);
    expect(persist).toHaveBeenCalledOnce();
    await sessions.dispose(id);
  });

  it('disposes only the candidate when template persistence fails', async () => {
    const {sessions, id, backend, backends} = await setup();
    const original = sessions.get(id).record;
    const persist = vi.fn(() => {
      expect(sessions.get(id).record).toBe(original);
      expect(sessions.get(id).backend).toBe(backend);
      throw Error('save failed');
    });
    await expect(sessions.setTemplate(id, template, persist)).rejects.toThrow('save failed');
    expect(persist).toHaveBeenCalledOnce();
    expect(sessions.get(id).record).toBe(original);
    expect(sessions.get(id).backend).toBe(backend);
    expect((await backend.getState()).status).toBe('idle');
    expect((await backends[1].getState()).status).toBe('stopped');
    expect(sessions.get(id).templateChanging).toBe(false);
    await sessions.dispose(id);
  });

  it('rejects replacement once a prompt owns the turn, without blocking abort', async () => {
    const {sessions, id, backend} = await setup();
    const running = sessions.command(id, 'prompt', 'one');
    await vi.waitFor(() => expect(sessions.get(id).promptPending).toBe(true));
    const persist = vi.fn();
    await expect(sessions.setTemplate(id, template, persist)).rejects.toMatchObject({
      code: 'SESSION_STARTED'
    });
    expect(persist).not.toHaveBeenCalled();
    await sessions.command(id, 'abort');
    expect((await backend.getState()).status).toBe('idle');
    backend.turn.resolve();
    await running;
    await sessions.dispose(id);
  });
});
