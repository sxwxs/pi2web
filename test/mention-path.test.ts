import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../web/mention-path.js', import.meta.url), 'utf8');
const window = {} as any;
runInNewContext(source, {window}, {filename: 'web/mention-path.js'});
const {
  nameMatchRank,
  rankByName,
  isWindowsPath,
  splitMentionQuery,
  resolveMentionDir,
  sameDir,
  parentDir,
  mentionText,
  mentionDirText
} = window.MentionPath;

describe('@ picker name ranking', () => {
  it('ranks prefix, then substring, case-exact first, then characters in order', () => {
    expect(nameMatchRank('abc', 'abcd')).toBe(0);
    expect(nameMatchRank('abc', 'Abcd')).toBe(1);
    expect(nameMatchRank('abc', 'xxxabc')).toBe(2);
    expect(nameMatchRank('abc', 'xxxABC')).toBe(3);
    expect(nameMatchRank('abc', 'asdbbc')).toBe(4);
    expect(nameMatchRank('msvc', 'MicrosoftVisualCPP')).toBe(4);
    expect(nameMatchRank('abc', 'acb')).toBe(-1);
    const names = ['asdbbc', 'xxxABC', 'xxxabc', 'Abcd', 'other', 'abc-z', 'abc-a'];
    expect(
      rankByName(
        'abc',
        names.map(name => ({name}))
      ).map((item: any) => item.name)
    ).toEqual(['abc-z', 'abc-a', 'Abcd', 'xxxabc', 'xxxABC', 'asdbbc']);
  });
});

describe('@ picker paths', () => {
  const cwd = 'C:\\src\\sxw\\pi2web';

  it('tells Windows paths apart', () => {
    expect(isWindowsPath(cwd)).toBe(true);
    expect(isWindowsPath('d:')).toBe(true);
    expect(isWindowsPath('/home/me')).toBe(false);
  });

  it('splits at the last separator, `\\` and a bare drive only on Windows', () => {
    expect(splitMentionQuery('sxw', true)).toEqual({dir: null, name: 'sxw'});
    expect(splitMentionQuery('C:/src/sxw/sxw', true)).toEqual({dir: 'C:/src/sxw/', name: 'sxw'});
    expect(splitMentionQuery('..\\sxw\\a', true)).toEqual({dir: '..\\sxw\\', name: 'a'});
    expect(splitMentionQuery('d:', true)).toEqual({dir: 'd:', name: ''});
    expect(splitMentionQuery('d:pro', true)).toEqual({dir: 'd:', name: 'pro'});
    expect(splitMentionQuery('a\\b', false)).toEqual({dir: null, name: 'a\\b'});
    expect(splitMentionQuery('/', false)).toEqual({dir: '/', name: ''});
    expect(splitMentionQuery('d:', false)).toEqual({dir: null, name: 'd:'});
  });

  it('resolves typed directories against the cwd, drives and roots', () => {
    expect(resolveMentionDir(null, cwd, true)).toBe('C:/src/sxw/pi2web');
    expect(resolveMentionDir('src/', cwd, true)).toBe('C:/src/sxw/pi2web/src');
    expect(resolveMentionDir('..\\', cwd, true)).toBe('C:/src/sxw');
    expect(resolveMentionDir('./../../..\\..\\', cwd, true)).toBe('C:/');
    expect(resolveMentionDir('c:/src/sxw/', cwd, true)).toBe('c:/src/sxw');
    expect(resolveMentionDir('d:', cwd, true)).toBe('d:/');
    expect(resolveMentionDir('\\Windows\\', cwd, true)).toBe('C:/Windows');
    expect(resolveMentionDir('/', '/home/me', false)).toBe('/');
    expect(resolveMentionDir('../x/', '/home/me', false)).toBe('/home/x');
    expect(sameDir('c:/src/sxw', 'C:/src/SXW', true)).toBe(true);
    expect(sameDir('/a', '/A', false)).toBe(false);
  });

  it('goes up to the root and no further', () => {
    expect(parentDir('C:/src/sxw')).toBe('C:/src');
    expect(parentDir('C:/src')).toBe('C:/');
    expect(parentDir('C:/')).toBe('C:/');
    expect(parentDir('/home')).toBe('/');
    expect(parentDir('/')).toBe('/');
  });

  it('writes a path relative to the cwd when inside it, else absolute, with native separators', () => {
    expect(mentionText('C:/src/sxw/pi2web', cwd, true)).toBe('');
    expect(mentionText('c:/SRC/sxw/pi2web/web/app.js', cwd, true)).toBe('web\\app.js');
    expect(mentionText('C:/src/sxw/pi2web-voice', cwd, true)).toBe('C:\\src\\sxw\\pi2web-voice');
    expect(mentionDirText('C:/src/sxw', cwd, true)).toBe('C:\\src\\sxw\\');
    expect(mentionDirText('C:/', cwd, true)).toBe('C:\\');
    expect(mentionDirText('C:/src/sxw/pi2web', cwd, true)).toBe('');
    expect(mentionDirText('/home', '/home/me', false)).toBe('/home/');
    expect(mentionDirText('/home/me/src', '/', false)).toBe('home/me/src/');
  });
});
