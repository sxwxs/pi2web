import path from 'node:path';
import {realpathSync, statSync} from 'node:fs';
import type {Dirent} from 'node:fs';
import {lstat, open, realpath, readdir, stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
export type Workspace = {id: string; label: string; rootPath: string; createdAt: string};
/**
 * Session and Terminal cwds come from `realpath`, and clients find a cwd's Workspace by prefix, so
 * roots must use the same canonical form: on Windows `c:\src` would otherwise never contain
 * `C:\src\app`. A root that is gone keeps its resolved path so old Workspaces still load.
 */
const canonicalRoot = (rootPath: string) => {
  const resolved = path.resolve(rootPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
};
/**
 * Names and types in any absolute directory of this machine, for the composer's @ path picker, which
 * may leave every Workspace (another drive, `/`): an authenticated client can already add any
 * directory as a Workspace or open a Terminal. No sizes or times, because stat fails on some system
 * files (C:\pagefile.sys is always busy) and would fail the whole listing. A link counts as a
 * directory when its target is one.
 */
export async function listDirectory(dir: string) {
  if (!path.isAbsolute(dir))
    throw Object.assign(new Error('Path must be absolute'), {code: 'INVALID_REQUEST'});
  const resolved = path.resolve(dir);
  let entries: Dirent[];
  try {
    entries = await readdir(resolved, {withFileTypes: true});
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw Object.assign(new Error('Path does not exist'), {code: 'PATH_NOT_FOUND'});
    if (code === 'ENOTDIR') throw new Error('Not a directory');
    throw error;
  }
  const directory = async (entry: Dirent) =>
    entry.isDirectory() ||
    (entry.isSymbolicLink() &&
      (await stat(path.join(resolved, entry.name)).then(
        s => s.isDirectory(),
        () => false
      )));
  const items = await Promise.all(
    entries.map(async entry => ({
      name: entry.name,
      type: (await directory(entry)) ? 'directory' : 'file'
    }))
  );
  return {
    path: resolved,
    entries: items.sort(
      (a, b) =>
        Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name)
    )
  };
}

export class WorkspaceStore {
  constructor(private items: Workspace[] = []) {}
  list() {
    return this.items.map(x => ({...x}));
  }
  replace(items: Workspace[]) {
    this.items = items.map(item => ({...item, rootPath: canonicalRoot(item.rootPath)}));
  }
  add(label: string, rootPath: string) {
    let root = path.resolve(rootPath);
    let rootStat;
    try {
      rootStat = statSync(root);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' ||
        (error as NodeJS.ErrnoException).code === 'ENOTDIR'
      )
        throw Object.assign(new Error('Workspace root does not exist'), {code: 'WORKSPACE_ROOT_NOT_FOUND'});
      throw error;
    }
    if (!rootStat.isDirectory())
      throw Object.assign(new Error('Workspace root is not a directory'), {
        code: 'WORKSPACE_ROOT_NOT_DIRECTORY'
      });
    root = canonicalRoot(root);
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    if (
      this.items.some(
        item => (process.platform === 'win32' ? item.rootPath.toLowerCase() : item.rootPath) === key
      )
    )
      throw Object.assign(new Error('Workspace root already exists'), {code: 'WORKSPACE_ALREADY_EXISTS'});
    const item = {id: randomUUID(), label, rootPath: root, createdAt: new Date().toISOString()};
    this.items.push(item);
    return item;
  }
  get(id: string) {
    return this.items.find(x => x.id === id);
  }
  /**
   * Find the deepest Workspace that contains `targetPath` (resolving symlinks and Windows drive casing).
   * Returns both the Workspace and the canonical directory path.
   */
  async matchDirectory(targetPath: string): Promise<{workspace: Workspace; cwd: string} | undefined> {
    const resolved = path.resolve(targetPath);
    let actual: string;
    try {
      actual = await realpath(resolved);
    } catch {
      throw Object.assign(new Error('Path does not exist'), {code: 'PATH_NOT_FOUND'});
    }
    if (!(await stat(actual)).isDirectory()) throw new Error('cwd is not a directory');
    const fold = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
    const target = fold(actual);
    let best: {workspace: Workspace; rootLength: number} | undefined;
    for (const workspace of this.items) {
      const root = fold(canonicalRoot(workspace.rootPath));
      if (target !== root && !target.startsWith(root + path.sep)) continue;
      if (!best || root.length > best.rootLength) best = {workspace, rootLength: root.length};
    }
    return best ? {workspace: best.workspace, cwd: actual} : undefined;
  }
  async resolve(ws: Workspace, relative = '.') {
    const candidate = path.resolve(ws.rootPath, relative);
    const root = await realpath(ws.rootPath);
    let actual: string;
    try {
      actual = await realpath(candidate);
    } catch {
      throw Object.assign(new Error('Path does not exist'), {code: 'PATH_NOT_FOUND'});
    }
    if (actual !== root && !actual.startsWith(root + path.sep))
      throw Object.assign(new Error('Path is outside the workspace root'), {
        code: 'WORKSPACE_PATH_OUTSIDE_ROOT'
      });
    return actual;
  }
  async tree(id: string, relative = '.') {
    const ws = this.get(id);
    if (!ws) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
    const dir = await this.resolve(ws, relative);
    if (!(await stat(dir)).isDirectory()) throw new Error('Not a directory');
    const entries = await readdir(dir, {withFileTypes: true});
    return Promise.all(
      entries
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .map(async e => {
          const p = path.join(dir, e.name);
          const s = await lstat(p);
          return {
            name: e.name,
            type: e.isDirectory() ? 'directory' : 'file',
            size: s.size,
            modifiedAt: s.mtime.toISOString()
          };
        })
    );
  }
  async stat(id: string, relative = '.') {
    const ws = this.get(id);
    if (!ws) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
    const p = await this.resolve(ws, relative);
    const s = await lstat(p);
    return {
      path: relative,
      type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other',
      size: s.size,
      modifiedAt: s.mtime.toISOString()
    };
  }
  async file(id: string, relative: string, offset = 0, limit = 1024 * 1024) {
    const ws = this.get(id);
    if (!ws) throw Object.assign(new Error('Workspace not found'), {code: 'WORKSPACE_NOT_FOUND'});
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw Object.assign(new Error('Invalid file range'), {code: 'INVALID_REQUEST'});
    if (limit > 1024 * 1024) throw Object.assign(new Error('File limit exceeded'), {code: 'FILE_TOO_LARGE'});
    const p = await this.resolve(ws, relative),
      s = await stat(p);
    if (!s.isFile()) throw new Error('Not a file');
    if (s.size > 10 * 1024 * 1024)
      throw Object.assign(new Error('File limit exceeded'), {code: 'FILE_TOO_LARGE'});
    const length = Math.min(limit, Math.max(0, s.size - offset)),
      handle = await open(p, 'r');
    let chunk: Buffer;
    try {
      const buffer = Buffer.alloc(length),
        result = await handle.read(buffer, 0, length, offset);
      chunk = buffer.subarray(0, result.bytesRead);
    } finally {
      await handle.close();
    }
    const binary = chunk.includes(0);
    return {
      path: relative,
      size: s.size,
      modifiedAt: s.mtime.toISOString(),
      binary,
      content: binary ? undefined : chunk.toString('utf8'),
      offset,
      limit: chunk.length
    };
  }
}
