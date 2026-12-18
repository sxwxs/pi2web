(() => {
  'use strict';

  /**
   * How well a typed query matches a name, best first: 0 prefix with the same case, 1 prefix ignoring
   * case, 2 substring with the same case, 3 substring ignoring case, 4 the query's characters in order
   * ignoring case (`msvc` → `MicrosoftVisualCPP`). -1 when it does not match at all.
   */
  function nameMatchRank(query, name) {
    if (name.startsWith(query)) return 0;
    const lowerName = name.toLocaleLowerCase(),
      lowerQuery = query.toLocaleLowerCase();
    if (lowerName.startsWith(lowerQuery)) return 1;
    if (name.includes(query)) return 2;
    if (lowerName.includes(lowerQuery)) return 3;
    let matched = 0;
    for (let i = 0; i < lowerName.length && matched < lowerQuery.length; i++)
      if (lowerName[i] === lowerQuery[matched]) matched++;
    return matched === lowerQuery.length ? 4 : -1;
  }

  /** Items whose `name` matches the query, best match first; equal matches keep their given order. */
  function rankByName(query, items) {
    return items
      .map(item => ({item, rank: nameMatchRank(query, item.name)}))
      .filter(entry => entry.rank >= 0)
      .sort((a, b) => a.rank - b.rank)
      .map(entry => entry.item);
  }

  /** A Windows path (`C:\…`): `\` separates too, a bare `d:` names a drive and case does not matter. */
  const isWindowsPath = value => /^[A-Za-z]:([\\/]|$)/.test(value);
  const driveOnly = /^[A-Za-z]:/;

  /**
   * Splits what follows `@` into the directory to list and the name to filter it by. `dir` is the text
   * up to and including the last separator (also `\` on Windows) or a bare drive (`d:`); null when
   * there is neither, i.e. a name in the base directory.
   */
  function splitMentionQuery(query, windows) {
    const last = Math.max(query.lastIndexOf('/'), windows ? query.lastIndexOf('\\') : -1);
    if (last >= 0) return {dir: query.slice(0, last + 1), name: query.slice(last + 1)};
    if (windows && driveOnly.test(query)) return {dir: query.slice(0, 2), name: query.slice(2)};
    return {dir: null, name: query};
  }

  /**
   * The absolute directory a typed `dir` names, `/`-separated with `.` and `..` applied: `C:/src`,
   * `C:/` and `/home/me`, `/`. A relative one starts at `base` (the session cwd); on Windows `/x` starts
   * at the root of base's drive.
   */
  function resolveMentionDir(dir, base, windows) {
    const slashes = value => (windows ? value.replace(/\\/g, '/') : value);
    const text = slashes(dir ?? ''),
      from = slashes(base);
    let root = windows ? from.slice(0, 2) : '',
      rest;
    if (windows && driveOnly.test(text)) {
      root = text.slice(0, 2);
      rest = text.slice(2);
    } else rest = text.startsWith('/') ? text : `${from.slice(root.length)}/${text}`;
    const parts = [];
    for (const part of rest.split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    return `${root}/${parts.join('/')}`;
  }

  const sameDir = (a, b, windows) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  const nativePath = (value, windows) => (windows ? value.replace(/\//g, '\\') : value);
  /** The parent of a resolved directory; a root is its own parent. */
  function parentDir(dir) {
    const up = dir.replace(/\/[^/]*$/, '');
    return /^([A-Za-z]:)?$/.test(up) ? `${up}/` : up;
  }

  /**
   * How a @ mention writes `target` (resolved, `/`-separated): '' for `base` itself, relative below
   * it, absolute elsewhere; native separators.
   */
  function mentionText(target, base, windows) {
    const from = resolveMentionDir(null, base, windows),
      prefix = from.endsWith('/') ? from : `${from}/`;
    if (sameDir(target, from, windows)) return '';
    const inside = sameDir(target.slice(0, prefix.length), prefix, windows);
    return nativePath(inside ? target.slice(prefix.length) : target, windows);
  }

  /** `mentionText` for a directory to keep typing in: with a trailing separator unless it is `base`. */
  function mentionDirText(dir, base, windows) {
    const text = mentionText(dir, base, windows);
    return !text || /[\\/]$/.test(text) ? text : `${text}${windows ? '\\' : '/'}`;
  }

  window.MentionPath = {
    nameMatchRank,
    rankByName,
    isWindowsPath,
    splitMentionQuery,
    resolveMentionDir,
    sameDir,
    nativePath,
    parentDir,
    mentionText,
    mentionDirText
  };
})();
