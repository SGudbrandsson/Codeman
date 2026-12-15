/**
 * @fileoverview Project/session picker helpers in src/web/public/app.js.
 *
 * Runs the REAL code extracted from app.js (imported as text), not copies:
 * - projectFilterMatches(): substring + `*` / `?` glob filter over name and path fields
 * - sortCasesByName(): case-insensitive, numeric-aware, non-mutating sort
 * - abbreviateHomePath() / expandHomePath(): `~` handling with and without app._homeDir
 * - SessionDrawer._sessionMatchesQuery(): drawer search matches name, dir, project name, agent
 * - SessionSwitcher._scoreSession(): name 2 > project name 1.5 > dir 1 > fuzzy dir 0.5
 *
 * Run: npx vitest run test/project-picker-helpers.test.ts
 */

import { describe, it, expect } from 'vitest';
// @ts-expect-error — ?raw is a Vite loader suffix, not typed by tsc.
import appSource from '../src/web/public/app.js?raw';

const APP_JS = appSource as string;

// ─── Real-source extraction ─────────────────────────────────────────────────

/** Source of a top-level `function name(...) { ... }` in app.js. */
function functionSource(name: string): string {
  const start = APP_JS.indexOf(`\nfunction ${name}(`);
  if (start === -1) throw new Error(`${name}() not found in app.js`);
  const end = APP_JS.indexOf('\n}', start + 1);
  return APP_JS.slice(start + 1, end + 2);
}

/** Source of a 2-space-indented method inside a top-level object literal (`const Obj = {`). */
function objectMethodSource(objectName: string, signature: string): string {
  const objStart = APP_JS.indexOf(`\nconst ${objectName} = {`);
  if (objStart === -1) throw new Error(`${objectName} not found in app.js`);
  const start = APP_JS.indexOf(`\n  ${signature}`, objStart);
  if (start === -1) throw new Error(`${objectName}.${signature} not found in app.js`);
  const end = APP_JS.indexOf('\n  },', start);
  return APP_JS.slice(start + 1, end + 4); // through the closing `}` (comma dropped)
}

type Case = { name: string; path?: string };

const helpers = new Function(
  'window',
  'app',
  [
    functionSource('sortCasesByName'),
    functionSource('projectFilterMatches'),
    functionSource('abbreviateHomePath'),
    functionSource('expandHomePath'),
    'return { sortCasesByName, projectFilterMatches, abbreviateHomePath, expandHomePath };',
  ].join('\n')
);

function loadHelpers(app?: { _homeDir?: string }) {
  return helpers({ app }, app) as {
    sortCasesByName: (cases: unknown) => Case[];
    projectFilterMatches: (query: unknown, ...fields: unknown[]) => boolean;
    abbreviateHomePath: (p: string | null | undefined) => string;
    expandHomePath: (p: string) => string;
  };
}

const { sortCasesByName, projectFilterMatches } = loadHelpers();

type Session = {
  id: string;
  name?: string;
  workingDir?: string;
  worktreeOriginId?: string;
  agentProfile?: { displayName?: string; role?: string };
};

function makeApp(cases: Case[]) {
  return {
    cases,
    sessions: new Map<string, Session>(),
    getSessionName: (s: Session) => s.name || s.id,
  };
}

function loadSessionDrawer(app: ReturnType<typeof makeApp>) {
  return new Function(
    'app',
    `return {\n${[
      objectMethodSource('SessionDrawer', '_sessionMatchesQuery(s, q,'),
      objectMethodSource('SessionDrawer', '_resolveCase(s) {'),
    ].join(',\n')}\n};`
  )(app) as {
    _sessionMatchesQuery: (s: Session, q: string, opts?: { includeAgent?: boolean }) => boolean;
    _resolveCase: (s: Session) => Case | null;
  };
}

function loadSessionSwitcher(app: ReturnType<typeof makeApp>) {
  const drawer = loadSessionDrawer(app);
  return new Function(
    'window',
    'app',
    'SessionDrawer',
    `return {\n${[
      objectMethodSource('SessionSwitcher', '_projectName(s) {'),
      objectMethodSource('SessionSwitcher', '_scoreSession(s, query) {'),
    ].join(',\n')}\n};`
  )({ app }, app, drawer) as { _scoreSession: (s: Session, query: string) => number };
}

// ─── projectFilterMatches ───────────────────────────────────────────────────

describe('projectFilterMatches', () => {
  it('matches everything for an empty or whitespace query', () => {
    expect(projectFilterMatches('', 'Codeman')).toBe(true);
    expect(projectFilterMatches('   ', 'Codeman')).toBe(true);
    expect(projectFilterMatches(null, 'Codeman')).toBe(true);
  });

  it('is a case-insensitive substring match', () => {
    expect(projectFilterMatches('DEMA', 'Codeman')).toBe(true);
    expect(projectFilterMatches('  code ', 'Codeman')).toBe(true);
  });

  it('matches on the path field when the name does not match', () => {
    expect(projectFilterMatches('sources/keep', 'Keeps', '/home/u/sources/keeps')).toBe(true);
  });

  it('treats * as an unanchored glob', () => {
    expect(projectFilterMatches('co*man', 'Codeman')).toBe(true);
    expect(projectFilterMatches('man*', 'Codeman')).toBe(true);
    expect(projectFilterMatches('*deman', 'Codeman')).toBe(true);
    expect(projectFilterMatches('co*xyz', 'Codeman')).toBe(false);
  });

  it('treats ? as exactly one character', () => {
    expect(projectFilterMatches('c?deman', 'Codeman')).toBe(true);
    expect(projectFilterMatches('c?eman', 'Codeman')).toBe(false);
  });

  it('escapes regex metacharacters in glob queries', () => {
    // `.` must be literal, not "any char"
    expect(projectFilterMatches('a.b*', 'a.bc')).toBe(true);
    expect(projectFilterMatches('a.b*', 'axbc')).toBe(false);
    // `+`, `(`, `[` must not throw or be interpreted
    expect(projectFilterMatches('c++*', 'my-c++-lib')).toBe(true);
    expect(projectFilterMatches('(x*', 'foo(xy)')).toBe(true);
    expect(projectFilterMatches('[ab*', 'arr[abc]')).toBe(true);
    expect(projectFilterMatches('[ab*', 'ab')).toBe(false);
  });

  it('skips null and empty fields', () => {
    expect(projectFilterMatches('x', null, undefined, '')).toBe(false);
    expect(projectFilterMatches('*', null, '')).toBe(false);
    expect(projectFilterMatches('code', null, 'Codeman')).toBe(true);
  });

  it('returns false when no field matches', () => {
    expect(projectFilterMatches('zzz', 'Codeman', '/home/u/sources/Codeman')).toBe(false);
  });
});

// ─── sortCasesByName ────────────────────────────────────────────────────────

describe('sortCasesByName', () => {
  it('sorts case-insensitively', () => {
    const sorted = sortCasesByName([{ name: 'beta' }, { name: 'Alpha' }, { name: 'charlie' }, { name: 'Bravo' }]);
    expect(sorted.map((c) => c.name)).toEqual(['Alpha', 'beta', 'Bravo', 'charlie']);
  });

  it('orders numbers numerically', () => {
    const sorted = sortCasesByName([{ name: 'proj10' }, { name: 'proj2' }, { name: 'proj1' }]);
    expect(sorted.map((c) => c.name)).toEqual(['proj1', 'proj2', 'proj10']);
  });

  it('does not mutate the input array', () => {
    const input = [{ name: 'b' }, { name: 'a' }];
    const sorted = sortCasesByName(input);
    expect(input.map((c) => c.name)).toEqual(['b', 'a']);
    expect(sorted).not.toBe(input);
  });

  it('handles null/undefined input and entries without names', () => {
    expect(sortCasesByName(null)).toEqual([]);
    expect(sortCasesByName(undefined)).toEqual([]);
    const sorted = sortCasesByName([{ name: 'b' }, {}, null, { name: 'a' }]);
    expect(sorted).toHaveLength(4);
    expect(sorted.filter((c) => c?.name).map((c) => c.name)).toEqual(['a', 'b']);
  });
});

// ─── abbreviateHomePath / expandHomePath ────────────────────────────────────

describe('abbreviateHomePath / expandHomePath with app._homeDir', () => {
  const { abbreviateHomePath, expandHomePath } = loadHelpers({ _homeDir: '/home/user' });

  it('abbreviates the home dir and paths under it', () => {
    expect(abbreviateHomePath('/home/user')).toBe('~');
    expect(abbreviateHomePath('/home/user/sources/x')).toBe('~/sources/x');
  });

  it('leaves a path that only shares a prefix with home alone', () => {
    expect(abbreviateHomePath('/home/userX/sources')).toBe('/home/userX/sources');
    expect(abbreviateHomePath('/srv/work')).toBe('/srv/work');
    expect(abbreviateHomePath('')).toBe('');
  });

  it('expands ~ and ~/x', () => {
    expect(expandHomePath('~')).toBe('/home/user');
    expect(expandHomePath('~/sources')).toBe('/home/user/sources');
    expect(expandHomePath('/srv/work')).toBe('/srv/work');
    expect(expandHomePath('~other/x')).toBe('~other/x');
  });
});

describe('abbreviateHomePath / expandHomePath without app._homeDir', () => {
  const { abbreviateHomePath, expandHomePath } = loadHelpers(undefined);

  it('falls back to recognising /home/<u>, /Users/<u> and /root', () => {
    expect(abbreviateHomePath('/home/alice/sources/x')).toBe('~/sources/x');
    expect(abbreviateHomePath('/home/alice')).toBe('~');
    expect(abbreviateHomePath('/Users/bob/dev')).toBe('~/dev');
    expect(abbreviateHomePath('/root/proj')).toBe('~/proj');
    expect(abbreviateHomePath('/srv/work')).toBe('/srv/work');
  });

  it('passes input through unchanged when home is unknown', () => {
    expect(expandHomePath('~/sources')).toBe('~/sources');
    expect(expandHomePath('~')).toBe('~');
  });
});

// ─── SessionDrawer._sessionMatchesQuery ─────────────────────────────────────

describe('SessionDrawer._sessionMatchesQuery', () => {
  const app = makeApp([{ name: 'Alpha', path: '/srv/repo' }]);
  const drawer = loadSessionDrawer(app);
  const session: Session = {
    id: 's1',
    name: 'my-session',
    workingDir: '/srv/repo/sub',
    agentProfile: { displayName: 'Reviewer Bot', role: 'qa-lead' },
  };

  it('returns true for an empty query', () => {
    expect(drawer._sessionMatchesQuery(session, '')).toBe(true);
  });

  it('matches the display name', () => {
    expect(drawer._sessionMatchesQuery(session, 'my-sess')).toBe(true);
  });

  it('matches the working dir', () => {
    expect(drawer._sessionMatchesQuery(session, 'repo/sub')).toBe(true);
  });

  it('matches the resolved project name when name and dir do not', () => {
    expect(drawer._resolveCase(session)?.name).toBe('Alpha');
    expect(drawer._sessionMatchesQuery(session, 'alpha')).toBe(true);
  });

  it('matches agent displayName/role only with includeAgent', () => {
    expect(drawer._sessionMatchesQuery(session, 'reviewer')).toBe(false);
    expect(drawer._sessionMatchesQuery(session, 'qa-lead')).toBe(false);
    expect(drawer._sessionMatchesQuery(session, 'reviewer', { includeAgent: true })).toBe(true);
    expect(drawer._sessionMatchesQuery(session, 'qa-lead', { includeAgent: true })).toBe(true);
  });

  it('returns false when nothing matches', () => {
    expect(drawer._sessionMatchesQuery(session, 'nomatch', { includeAgent: true })).toBe(false);
  });
});

// ─── SessionSwitcher._scoreSession ──────────────────────────────────────────

describe('SessionSwitcher._scoreSession', () => {
  const app = makeApp([{ name: 'Alpha', path: '/srv/repo' }]);
  const switcher = loadSessionSwitcher(app);
  const inProject: Session = { id: 's1', name: 'worker', workingDir: '/srv/repo/sub' };
  const dirOnly: Session = { id: 's2', name: 'other', workingDir: '/opt/alphabet' };

  it('scores a name match 2', () => {
    expect(switcher._scoreSession(inProject, 'WORK')).toBe(2);
  });

  it('scores a project-name match 1.5, above a workingDir-only match (1)', () => {
    expect(switcher._scoreSession(inProject, 'alpha')).toBe(1.5);
    expect(switcher._scoreSession(dirOnly, 'alpha')).toBe(1);
  });

  it('scores a fuzzy (in-order chars) dir match 0.5 and no match 0', () => {
    expect(switcher._scoreSession(dirOnly, 'otbt')).toBe(0.5);
    expect(switcher._scoreSession(dirOnly, 'zzz')).toBe(0);
  });

  it('scores 1 for an empty query', () => {
    expect(switcher._scoreSession(inProject, '')).toBe(1);
  });
});
