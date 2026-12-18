import Database from 'better-sqlite3';
import {chmodSync, mkdirSync, statSync} from 'node:fs';
import path from 'node:path';
import type {SessionRecord} from './sessions.js';
import type {AgentTemplateSnapshot} from './agent-templates.js';
import type {Workspace} from './workspaces.js';
import {METADATA_DB_FILE} from './paths.js';

type SessionListItem = {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  parentSessionPath?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
  allMessagesText: string;
};
type SessionSummary = {
  sessionId?: unknown;
  sessionFile?: unknown;
  sessionName?: unknown;
  stats?: {totalMessages?: unknown};
};
const asTime = (value: string | Date | number | undefined) => {
  const time =
    value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(time) ? time : Date.now();
};

/** A Pi session file the index knows, whether or not it is open in pi2web. */
export type SessionFileRow = {
  id: string;
  path: string;
  workspaceId?: string;
  cwd: string;
  name?: string;
  parentSessionPath?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
};
const SESSION_FILE_COLUMNS =
  'session_file AS path,session_id AS id,workspace_id AS workspaceId,cwd,name,parent_session_path AS parentSessionPath,created_at,last_active_at,message_count AS messageCount,first_message AS firstMessage';
const sessionFileRow = (row: any): SessionFileRow => ({
  id: row.id as string,
  path: row.path as string,
  workspaceId: (row.workspaceId ?? undefined) as string | undefined,
  cwd: row.cwd as string,
  name: (row.name ?? undefined) as string | undefined,
  parentSessionPath: (row.parentSessionPath ?? undefined) as string | undefined,
  created: new Date(row.created_at).toISOString(),
  modified: new Date(row.last_active_at).toISOString(),
  messageCount: Number(row.messageCount) || 0,
  firstMessage: String(row.firstMessage ?? '')
});

export const PROMPT_HISTORY_LIMIT = 500;
export const PROMPT_HISTORY_MAX_CHARS = 20_000;

const parseTemplate = (value: unknown): AgentTemplateSnapshot | undefined => {
  if (typeof value !== 'string' || !value) return;
  try {
    const parsed = JSON.parse(value);
    if (
      parsed &&
      typeof parsed.id === 'string' &&
      typeof parsed.systemPrompt === 'string' &&
      (parsed.mode === 'replace' || parsed.mode === 'append')
    )
      return {
        id: parsed.id,
        name: String(parsed.name ?? parsed.id),
        mode: parsed.mode,
        systemPrompt: parsed.systemPrompt
      };
  } catch {}
  return;
};

/** SQLite-backed pi2web metadata. Pi conversation JSONL files remain the source of truth. */
export class MetadataStore {
  private db?: Database.Database;
  private pendingSessions = new Map<string, SessionRecord>();
  private archivedSessions = new Set<string>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly dataDir: string) {}
  get file() {
    return path.join(this.dataDir, METADATA_DB_FILE);
  }
  init() {
    if (this.db) return;
    mkdirSync(this.dataDir, {recursive: true});
    try {
      chmodSync(this.dataDir, 0o700);
    } catch {}
    const db = (this.db = new Database(this.file));
    try {
      chmodSync(this.file, 0o600);
    } catch {}
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_state (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT,
        session_file TEXT,
        session_name TEXT,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        cross_agent INTEGER NOT NULL DEFAULT 0,
        template TEXT,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        archived_at INTEGER,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        session_file TEXT NOT NULL UNIQUE,
        workspace_id TEXT,
        cwd TEXT NOT NULL,
        name TEXT,
        parent_session_path TEXT,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        first_message TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL DEFAULT 0,
        file_mtime INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER,
        FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS prompt_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL UNIQUE,
        used_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS prompt_history_recent ON prompt_history(used_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS session_state_open_recent ON session_state(last_active_at DESC,session_id DESC) WHERE archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS sessions_active_recent ON sessions(last_active_at DESC,session_id DESC) WHERE archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS sessions_workspace_active_recent ON sessions(workspace_id,last_active_at DESC,session_id DESC) WHERE archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS sessions_cwd_active_recent ON sessions(cwd,last_active_at DESC,session_id DESC) WHERE archived_at IS NULL;
    `);
    this.migrateAgents(db);
    // Only stamp the initial version: keep existing user_version upgrades intact on restart.
    if (Number(db.pragma('user_version', {simple: true})) < 1) db.pragma('user_version = 1');
    this.archivedSessions = new Set(
      (
        db.prepare('SELECT session_id FROM session_state WHERE archived_at IS NOT NULL').all() as {
          session_id: string;
        }[]
      ).map(row => row.session_id)
    );
  }
  /**
   * Databases from before sessions were keyed by their Pi id kept the state of open sessions in an
   * `agents` table, which also has each session's Pi id. Its rows are read once by that id (the newest
   * open row of a session wins) and the table is kept, renamed, as a backup.
   */
  private migrateAgents(db: Database.Database) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(agents)').all() as {name: string}[]).map(column => column.name)
    );
    if (!columns.size) return;
    const template = columns.has('template') ? 'template' : 'NULL',
      crossAgent = columns.has('cross_agent') ? 'cross_agent' : '0';
    db.transaction(() => {
      db.exec(`
        INSERT OR IGNORE INTO session_state(session_id,workspace_id,session_file,session_name,cwd,status,cross_agent,template,created_at,last_active_at,archived_at)
          SELECT session_id,workspace_id,session_file,session_name,cwd,status,cross_agent,template,created_at,last_active_at,archived_at FROM (
            SELECT session_id,workspace_id,session_file,session_name,cwd,status,${crossAgent} AS cross_agent,${template} AS template,
              created_at,last_active_at,archived_at,
              ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY archived_at IS NULL DESC, last_active_at DESC) AS rank
            FROM agents
          ) WHERE rank = 1;
        ALTER TABLE agents RENAME TO agents_before_sessions;
      `);
    })();
  }
  private get database() {
    if (!this.db) throw new Error('Metadata store is not initialized');
    return this.db;
  }
  /** Shared handle so server feature tables live in the same SQLite file and backup. */
  get connection() {
    return this.database;
  }
  getSetting<T>(key: string): T | undefined {
    const row = this.database.prepare('SELECT value FROM settings WHERE key=?').get(key) as
      | {value: string}
      | undefined;
    if (!row) return;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return;
    }
  }
  setSetting(key: string, value: unknown) {
    this.database
      .prepare(
        'INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at'
      )
      .run(key, JSON.stringify(value), Date.now());
  }
  /**
   * Remember what a person typed into a composer, like a shell history shared by every browser of this
   * backend. Re-entering a text moves it to the front instead of adding a duplicate. Very long inputs
   * are pastes rather than something to recall, and are not kept.
   */
  recordPrompt(text: string, usedAt = Date.now()) {
    const value = text.trim();
    if (!value || value.length > PROMPT_HISTORY_MAX_CHARS) return;
    const db = this.database;
    db.transaction(() => {
      db.prepare(
        'INSERT INTO prompt_history(text,used_at) VALUES(?,?) ON CONFLICT(text) DO UPDATE SET used_at=excluded.used_at'
      ).run(value, usedAt);
      db.prepare(
        'DELETE FROM prompt_history WHERE id NOT IN (SELECT id FROM prompt_history ORDER BY used_at DESC,id DESC LIMIT ?)'
      ).run(PROMPT_HISTORY_LIMIT);
    })();
  }
  /** Newest first. */
  listPromptHistory(limit = PROMPT_HISTORY_LIMIT): {text: string; usedAt: string}[] {
    const bounded = Math.min(PROMPT_HISTORY_LIMIT, Math.max(1, Math.trunc(limit) || PROMPT_HISTORY_LIMIT));
    return (
      this.database
        .prepare('SELECT text,used_at FROM prompt_history ORDER BY used_at DESC,id DESC LIMIT ?')
        .all(bounded) as {text: string; used_at: number}[]
    ).map(row => ({text: row.text, usedAt: new Date(row.used_at).toISOString()}));
  }
  listWorkspaces(): Workspace[] {
    return (
      this.database
        .prepare('SELECT id,label,root_path,created_at FROM workspaces ORDER BY created_at,id')
        .all() as any[]
    ).map(row => ({
      id: row.id,
      label: row.label,
      rootPath: row.root_path,
      createdAt: new Date(row.created_at).toISOString()
    }));
  }
  saveWorkspace(workspace: Workspace) {
    this.database
      .prepare(
        `INSERT INTO workspaces(id,label,root_path,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,root_path=excluded.root_path`
      )
      .run(workspace.id, workspace.label, workspace.rootPath, asTime(workspace.createdAt));
  }
  /** Sessions open in pi2web (not archived), most recently active first. */
  listOpenSessions(): SessionRecord[] {
    return (
      this.database
        .prepare(
          'SELECT * FROM session_state WHERE archived_at IS NULL ORDER BY last_active_at DESC,session_id DESC'
        )
        .all() as any[]
    ).map(row => this.recordOf(row));
  }
  /** The saved state of an archived session, so opening it again keeps its settings. */
  archivedSession(sessionId: string): SessionRecord | undefined {
    const row = this.database
      .prepare('SELECT * FROM session_state WHERE session_id=? AND archived_at IS NOT NULL')
      .get(sessionId);
    return row ? this.recordOf(row) : undefined;
  }
  /** An archived session is open again: its saves count again. */
  reopenSession(sessionId: string) {
    this.archivedSessions.delete(sessionId);
  }
  private recordOf(row: any): SessionRecord {
    return {
      sessionId: row.session_id,
      ...(row.workspace_id ? {workspaceId: row.workspace_id} : {}),
      sessionFile: row.session_file ?? undefined,
      sessionName: row.session_name ?? undefined,
      cwd: row.cwd,
      status: row.status,
      crossAgent: row.cross_agent === 1,
      ...(parseTemplate(row.template) ? {template: parseTemplate(row.template)} : {}),
      createdAt: new Date(row.created_at).toISOString(),
      lastActiveAt: new Date(row.last_active_at).toISOString()
    };
  }
  private writeSession(record: SessionRecord, archivedAt: number | null) {
    this.database
      .prepare(
        // Ordinary state/index writes must not overwrite the conversation's template snapshot.
        // Only commitSessionTemplate may change it after creation.
        `INSERT INTO session_state(session_id,workspace_id,session_file,session_name,cwd,status,cross_agent,template,created_at,last_active_at,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET workspace_id=excluded.workspace_id,session_file=excluded.session_file,session_name=excluded.session_name,cwd=excluded.cwd,status=excluded.status,cross_agent=excluded.cross_agent,last_active_at=excluded.last_active_at,archived_at=excluded.archived_at`
      )
      .run(
        record.sessionId,
        record.workspaceId ?? null,
        record.sessionFile ?? null,
        record.sessionName ?? null,
        record.cwd,
        record.status,
        record.crossAgent ? 1 : 0,
        record.template ? JSON.stringify(record.template) : null,
        asTime(record.createdAt),
        asTime(record.lastActiveAt),
        archivedAt
      );
  }
  saveSession(record: SessionRecord) {
    if (this.archivedSessions.has(record.sessionId)) return;
    this.pendingSessions.delete(record.sessionId);
    this.writeSession(record, null);
  }
  /** Commit the validated pre-conversation choice and its session identity together. */
  commitSessionTemplate(record: SessionRecord) {
    this.database.transaction(() => {
      const updated = this.database
        .prepare('UPDATE session_state SET template=? WHERE session_id=? AND archived_at IS NULL')
        .run(record.template ? JSON.stringify(record.template) : null, record.sessionId);
      if (!updated.changes) throw Object.assign(new Error('Session not found'), {code: 'SESSION_NOT_FOUND'});
      this.writeSession(record, null);
    })();
    this.pendingSessions.delete(record.sessionId);
  }
  scheduleSession(record: SessionRecord) {
    if (this.archivedSessions.has(record.sessionId)) return;
    this.pendingSessions.set(record.sessionId, {...record});
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 1000);
  }
  archiveSession(record: SessionRecord) {
    this.archivedSessions.add(record.sessionId);
    this.pendingSessions.delete(record.sessionId);
    this.writeSession(record, Date.now());
  }
  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.pendingSessions.size) return;
    const records = [...this.pendingSessions.values()];
    this.pendingSessions.clear();
    this.database.transaction((items: SessionRecord[]) => {
      for (const item of items) this.writeSession(item, null);
    })(records);
  }
  syncSessionFiles(workspaceId: string, cwd: string, sessions: SessionListItem[]) {
    const db = this.database,
      upsert = db.prepare(
        `INSERT INTO sessions(session_id,session_file,workspace_id,cwd,name,parent_session_path,created_at,last_active_at,message_count,first_message,file_size,file_mtime,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(session_id) DO UPDATE SET session_file=excluded.session_file,workspace_id=excluded.workspace_id,cwd=excluded.cwd,name=excluded.name,parent_session_path=excluded.parent_session_path,last_active_at=excluded.last_active_at,message_count=excluded.message_count,first_message=excluded.first_message,file_size=excluded.file_size,file_mtime=excluded.file_mtime,archived_at=NULL`
      );
    const remove = db.prepare('DELETE FROM sessions WHERE session_file=?');
    db.transaction(() => {
      const paths = new Set<string>();
      for (const session of sessions) {
        paths.add(session.path);
        let size = 0,
          mtime = asTime(session.modified);
        try {
          const stat = statSync(session.path);
          size = stat.size;
          mtime = stat.mtimeMs;
        } catch {}
        upsert.run(
          session.id,
          session.path,
          workspaceId,
          cwd,
          session.name ?? null,
          session.parentSessionPath ?? null,
          asTime(session.created),
          asTime(session.modified),
          session.messageCount,
          session.firstMessage,
          size,
          mtime
        );
      }
      for (const row of db
        .prepare('SELECT session_file FROM sessions WHERE cwd=? AND archived_at IS NULL')
        .all(cwd) as any[])
        if (!paths.has(row.session_file)) remove.run(row.session_file);
    })();
  }
  upsertSessionFile(record: SessionRecord, summary: SessionSummary) {
    const sessionFile = typeof summary.sessionFile === 'string' ? summary.sessionFile : record.sessionFile;
    if (!sessionFile) return;
    let size = 0,
      mtime = asTime(record.lastActiveAt);
    try {
      const stat = statSync(sessionFile);
      size = stat.size;
      mtime = stat.mtimeMs;
    } catch {
      return;
    }
    const sessionId = typeof summary.sessionId === 'string' ? summary.sessionId : record.sessionId,
      name = typeof summary.sessionName === 'string' ? summary.sessionName : record.sessionName,
      messageCount = Number(summary.stats?.totalMessages) || 0;
    this.database
      .prepare(
        `INSERT INTO sessions(session_id,session_file,workspace_id,cwd,name,created_at,last_active_at,message_count,first_message,file_size,file_mtime,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(session_id) DO UPDATE SET session_file=excluded.session_file,workspace_id=excluded.workspace_id,cwd=excluded.cwd,name=excluded.name,last_active_at=excluded.last_active_at,message_count=excluded.message_count,file_size=excluded.file_size,file_mtime=excluded.file_mtime,archived_at=NULL`
      )
      .run(
        sessionId,
        sessionFile,
        record.workspaceId ?? null,
        record.cwd,
        name ?? null,
        asTime(record.createdAt),
        Math.max(asTime(record.lastActiveAt), mtime),
        messageCount,
        '',
        size,
        mtime
      );
  }
  listSessionFiles(cwd: string, limit?: number, offset = 0) {
    const bounded = limit === undefined ? undefined : Math.min(200, Math.max(1, Math.trunc(limit)));
    const sql = `SELECT session_file AS path,session_id AS id,cwd,name,parent_session_path AS parentSessionPath,created_at,last_active_at,message_count AS messageCount,first_message AS firstMessage FROM sessions WHERE cwd=? AND archived_at IS NULL ORDER BY last_active_at DESC,session_id DESC${bounded === undefined ? '' : ' LIMIT ? OFFSET ?'}`;
    const rows = (
      bounded === undefined
        ? this.database.prepare(sql).all(cwd)
        : this.database.prepare(sql).all(cwd, bounded, Math.max(0, Math.trunc(offset)))
    ) as any[];
    return rows.map(row => ({
      ...row,
      created: new Date(row.created_at).toISOString(),
      modified: new Date(row.last_active_at).toISOString(),
      allMessagesText: ''
    }));
  }
  /** Search indexed session files across all Workspaces (or narrowed by workspace/cwd/query). */
  searchSessionFiles(
    options: {
      query?: string;
      workspaceId?: string;
      cwd?: string;
      limit?: number;
      /** Sessions to leave out, such as the open ones, before the limit applies. */
      excludeIds?: Iterable<string>;
    } = {}
  ): SessionFileRow[] {
    const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&');
    const where = ['archived_at IS NULL'],
      params: unknown[] = [];
    if (options.excludeIds) {
      where.push('session_id NOT IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...options.excludeIds]));
    }
    if (options.workspaceId) {
      where.push('workspace_id = ?');
      params.push(options.workspaceId);
    }
    if (options.cwd) {
      where.push("(cwd = ? OR cwd LIKE ? ESCAPE '\\')");
      params.push(options.cwd, `${escapeLike(options.cwd)}%`);
    }
    const query = options.query?.trim().toLowerCase();
    if (query) {
      const pattern = `%${escapeLike(query)}%`;
      where.push(
        "(LOWER(COALESCE(name, '')) LIKE ? ESCAPE '\\' OR LOWER(cwd) LIKE ? ESCAPE '\\' OR LOWER(first_message) LIKE ? ESCAPE '\\' OR LOWER(session_id) LIKE ? ESCAPE '\\')"
      );
      params.push(pattern, pattern, pattern, pattern);
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 30) || 30));
    const rows = this.database
      .prepare(
        `SELECT ${SESSION_FILE_COLUMNS} FROM sessions WHERE ${where.join(' AND ')} ORDER BY last_active_at DESC,session_id DESC LIMIT ?`
      )
      .all(...params, limit) as any[];
    return rows.map(sessionFileRow);
  }
  /** The indexed file of a session, by Pi session id. */
  findSessionFile(sessionId: string): SessionFileRow | undefined {
    const row = this.database
      .prepare(`SELECT ${SESSION_FILE_COLUMNS} FROM sessions WHERE session_id=? AND archived_at IS NULL`)
      .get(sessionId);
    return row ? sessionFileRow(row) : undefined;
  }
  hasSessionFile(cwd: string, sessionFile: string) {
    return !!this.database
      .prepare('SELECT 1 FROM sessions WHERE cwd=? AND session_file=? AND archived_at IS NULL')
      .get(cwd, sessionFile);
  }
  close() {
    if (!this.db) return;
    this.flush();
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    this.db.close();
    this.db = undefined;
  }
}
