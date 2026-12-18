import {afterEach, describe, expect, it} from 'vitest';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {MetadataStore} from '../src/metadata-store.js';
import type {SessionRecord} from '../src/sessions.js';

const stores: MetadataStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
const open = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'remote-pi-db-')),
    store = new MetadataStore(dir);
  store.init();
  stores.push(store);
  return {dir, store};
};
const session = (id: string, workspaceId: string, lastActiveAt: string): SessionRecord => ({
  sessionId: id,
  workspaceId,
  cwd: tmpdir(),
  status: 'unloaded',
  crossAgent: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastActiveAt
});

describe('SQLite metadata store', () => {
  it('persists workspaces and orders active sessions by indexed activity time', async () => {
    const {dir, store} = await open(),
      workspace = {
        id: 'workspace-1',
        label: 'Workspace',
        rootPath: tmpdir(),
        createdAt: '2026-01-01T00:00:00.000Z'
      };
    store.saveWorkspace(workspace);
    store.saveSession(session('older', workspace.id, '2026-01-02T00:00:00.000Z'));
    store.saveSession(session('newer', workspace.id, '2026-01-03T00:00:00.000Z'));
    expect(store.listOpenSessions().map(item => item.sessionId)).toEqual(['newer', 'older']);
    store.archiveSession(session('newer', workspace.id, '2026-01-03T00:00:00.000Z'));
    expect(store.listOpenSessions().map(item => item.sessionId)).toEqual(['older']);
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new MetadataStore(dir);
    reopened.init();
    stores.push(reopened);
    expect(reopened.listWorkspaces()).toMatchObject([{id: workspace.id, label: workspace.label}]);
    expect(reopened.listOpenSessions().map(item => item.sessionId)).toEqual(['older']);
  });
  it('does not resurrect an archived session through a delayed write', async () => {
    const {store} = await open(),
      workspace = {
        id: 'workspace-1',
        label: 'Workspace',
        rootPath: tmpdir(),
        createdAt: '2026-01-01T00:00:00.000Z'
      },
      record = session('archived', workspace.id, '2026-01-03T00:00:00.000Z');
    store.saveWorkspace(workspace);
    store.saveSession(record);
    store.archiveSession(record);
    store.scheduleSession({...record, lastActiveAt: '2026-01-04T00:00:00.000Z'});
    store.flush();
    expect(store.listOpenSessions()).toEqual([]);
  });
  it('keeps the committed template safe from ordinary saves and delayed state writes', async () => {
    const {dir, store} = await open();
    const workspace = {id: 'w', label: 'w', rootPath: dir, createdAt: '2026-01-01T00:00:00.000Z'};
    store.saveWorkspace(workspace);
    const first = {id: 'a', name: 'A', mode: 'append' as const, systemPrompt: 'Original'};
    const second = {id: 'b', name: 'B', mode: 'append' as const, systemPrompt: 'Chosen'};
    const original = {...session('session', workspace.id, '2026-01-02T00:00:00.000Z'), template: first};
    store.saveSession(original);
    store.scheduleSession(original);
    const chosen = {...original, sessionName: 'replacement', template: second};
    store.commitSessionTemplate(chosen);
    store.flush();
    expect(store.listOpenSessions()[0]).toMatchObject({sessionName: 'replacement', template: second});
    store.saveSession(original);
    store.scheduleSession(original);
    store.flush();
    expect(store.listOpenSessions()[0].template).toEqual(second);
    store.commitSessionTemplate({...chosen, template: undefined});
    store.saveSession(original);
    store.scheduleSession(original);
    store.close();
    const reopened = new MetadataStore(dir);
    reopened.init();
    stores.push(reopened);
    expect(reopened.listOpenSessions()[0].template).toBeUndefined();
  });

  it('commits template and session metadata atomically', async () => {
    const {dir, store} = await open();
    const workspace = {id: 'w', label: 'w', rootPath: dir, createdAt: '2026-01-01T00:00:00.000Z'};
    store.saveWorkspace(workspace);
    const original = session('session', workspace.id, '2026-01-02T00:00:00.000Z');
    store.saveSession(original);
    const before = store.listOpenSessions();
    expect(() =>
      store.commitSessionTemplate({
        ...original,
        workspaceId: 'missing',
        template: {id: 'b', name: 'B', mode: 'append', systemPrompt: 'New'}
      })
    ).toThrow();
    expect(store.listOpenSessions()).toEqual(before);
    store.archiveSession(original);
    expect(() => store.commitSessionTemplate(original)).toThrow(
      expect.objectContaining({code: 'SESSION_NOT_FOUND'})
    );
    expect(store.listOpenSessions()).toEqual([]);
  });

  it('indexes session files and returns the newest page through SQL', async () => {
    const {dir, store} = await open(),
      workspace = {
        id: 'workspace-1',
        label: 'Workspace',
        rootPath: dir,
        createdAt: '2026-01-01T00:00:00.000Z'
      };
    store.saveWorkspace(workspace);
    const first = path.join(dir, 'first.jsonl'),
      second = path.join(dir, 'second.jsonl');
    await Promise.all([writeFile(first, '{}\n'), writeFile(second, '{}\n')]);
    store.syncSessionFiles(workspace.id, dir, [
      {
        path: first,
        id: 'first',
        cwd: dir,
        created: new Date('2026-01-01T00:00:00.000Z'),
        modified: new Date('2026-01-02T00:00:00.000Z'),
        messageCount: 1,
        firstMessage: 'first',
        allMessagesText: 'first'
      },
      {
        path: second,
        id: 'second',
        cwd: dir,
        created: new Date('2026-01-01T00:00:00.000Z'),
        modified: new Date('2026-01-03T00:00:00.000Z'),
        messageCount: 2,
        firstMessage: 'second',
        allMessagesText: 'second'
      }
    ]);
    expect(store.listSessionFiles(dir, 1)).toMatchObject([{id: 'second', messageCount: 2}]);
    // Excluded sessions (the open ones) do not use up the limit.
    expect(store.searchSessionFiles({limit: 1, excludeIds: new Set(['second'])})).toMatchObject([
      {id: 'first'}
    ]);
    expect(store.hasSessionFile(dir, first)).toBe(true);
  });

  it('reads the sessions of an older database by their Pi id, once, one row each', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pi2web-metadata-')),
      legacy = new Database(path.join(dir, 'pi2web.db'));
    // Before sessions were keyed by their Pi id: an `agents` table with ids of its own (and each session's
    // Pi id), here with two rows for a session opened again after an archive.
    legacy.exec(`
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, label TEXT NOT NULL, root_path TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, workspace_id TEXT, session_id TEXT NOT NULL, session_file TEXT, session_name TEXT,
        cwd TEXT NOT NULL, status TEXT NOT NULL, profile TEXT NOT NULL DEFAULT 'default', template TEXT,
        created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, archived_at INTEGER
      );
      INSERT INTO agents VALUES('agent-1', NULL, 's-plain', NULL, 'Plain', '/tmp', 'idle', 'collab', NULL, 1000, 3000, NULL);
      INSERT INTO agents VALUES('agent-2', NULL, 's-boss', NULL, 'Boss', '/tmp', 'idle', 'orchestrator', NULL, 1000, 2000, NULL);
      INSERT INTO agents VALUES('agent-3', NULL, 's-boss', NULL, 'Boss before', '/tmp', 'idle', 'orchestrator', NULL, 500, 900, 950);
      INSERT INTO agents VALUES('agent-4', NULL, 's-gone', NULL, 'Gone', '/tmp', 'unloaded', 'default', NULL, 100, 200, 300);
    `);
    legacy.close();
    const reopen = () => {
      const store = new MetadataStore(dir);
      store.init();
      stores.push(store);
      return store;
    };
    const upgraded = reopen();
    // A former orchestrator is a session like any other: cross-agent communication is off until turned on.
    expect(upgraded.listOpenSessions()).toMatchObject([
      {sessionId: 's-plain', sessionName: 'Plain', crossAgent: false},
      {sessionId: 's-boss', sessionName: 'Boss', crossAgent: false}
    ]);
    expect(upgraded.archivedSession('s-gone')).toMatchObject({sessionName: 'Gone'});
    // Once only: the old table stays as a backup and is not read again.
    upgraded.saveSession({...upgraded.listOpenSessions()[1], sessionName: 'Renamed'});
    upgraded.close();
    stores.splice(stores.indexOf(upgraded), 1);
    const again = reopen();
    expect(again.listOpenSessions()[1]).toMatchObject({sessionId: 's-boss', sessionName: 'Renamed'});
    expect(again.connection.prepare('SELECT COUNT(*) AS n FROM agents_before_sessions').get()).toEqual({
      n: 4
    });
  });
});
