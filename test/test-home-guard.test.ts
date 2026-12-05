/**
 * @fileoverview Guards against tests touching the user's REAL ~/.codeman.
 *
 * 1. test/setup.ts moves HOME to a temp dir for every test file.
 * 2. assertNotRealCodemanPath() makes ~/.codeman writers throw under vitest if they still
 *    resolve to the real home (setup bypassed). It must fire BEFORE any fs access.
 *
 * Every assertion that names a real-home path only constructs objects that must throw
 * first; none of them is allowed to read or write the real file.
 */

import { describe, it, expect, vi } from 'vitest';
import { existsSync, statSync, mkdtempSync, rmSync, symlinkSync, lstatSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join, sep } from 'node:path';
import { assertNotRealCodemanPath } from '../src/utils/test-home-guard.js';
import { StateStore } from '../src/state-store.js';
import { SessionLifecycleLog } from '../src/session-lifecycle-log.js';
import { WorktreeStore } from '../src/worktree-store.js';
import { openDb, closeDb } from '../src/work-items/db.js';

const REAL_HOME = userInfo().homedir;
const REAL_CODEMAN = join(REAL_HOME, '.codeman');

function mtimeOf(p: string): number | null {
  return existsSync(p) ? statSync(p).mtimeMs : null;
}

describe('test/setup.ts HOME isolation', () => {
  it('points HOME at a temp dir, not the real home', () => {
    expect(homedir()).not.toBe(REAL_HOME);
    expect(homedir().startsWith(tmpdir() + sep)).toBe(true);
    expect(process.env.CODEMAN_TEST_REAL_HOME).toBe(REAL_HOME);
    expect(process.env.TMUX).toBeUndefined();
    expect(process.env.TMUX_TMPDIR?.startsWith(tmpdir() + sep)).toBe(true);
  });

  it('points CODEX_HOME and PI_CODING_AGENT_DIR under the temp HOME', () => {
    expect(process.env.CODEX_HOME?.startsWith(homedir() + sep)).toBe(true);
    expect(process.env.PI_CODING_AGENT_DIR?.startsWith(homedir() + sep)).toBe(true);
  });

  it('keeps Playwright browsers pointing at a real cache', () => {
    expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBeTruthy();
    expect(process.env.PLAYWRIGHT_BROWSERS_PATH!.startsWith(homedir())).toBe(false);
  });

  it('default StateStore resolves under the temp HOME', () => {
    const store = new StateStore();
    const p = (store as unknown as { filePath: string }).filePath;
    expect(p).toBe(join(homedir(), '.codeman', 'state.json'));
    expect(p.startsWith(REAL_CODEMAN)).toBe(false);
  });
});

describe('assertNotRealCodemanPath', () => {
  it('throws for the real ~/.codeman and anything under it', () => {
    expect(() => assertNotRealCodemanPath(REAL_CODEMAN, 'x')).toThrow(/\[test-guard\] x/);
    expect(() => assertNotRealCodemanPath(join(REAL_CODEMAN, 'state.json'), 'x')).toThrow(/REAL/);
    expect(() => assertNotRealCodemanPath(join(REAL_CODEMAN, 'a', '..', 'state.json'), 'x')).toThrow();
    expect(() => assertNotRealCodemanPath(join(REAL_HOME, 'codeman-cases', 'foo'), 'x')).toThrow();
  });

  it('allows temp paths, :memory:, and look-alike siblings', () => {
    expect(() => assertNotRealCodemanPath(join(homedir(), '.codeman', 'state.json'), 'x')).not.toThrow();
    expect(() => assertNotRealCodemanPath(':memory:', 'x')).not.toThrow();
    expect(() => assertNotRealCodemanPath(REAL_CODEMAN + '-other/state.json', 'x')).not.toThrow();
  });

  it('allows a .codemanX look-alike with no separator', () => {
    expect(() => assertNotRealCodemanPath(REAL_CODEMAN + 'X', 'x')).not.toThrow();
    expect(() => assertNotRealCodemanPath(join(REAL_CODEMAN + 'X', 'state.json'), 'x')).not.toThrow();
  });

  it('throws for a temp symlink that points at the real ~/.codeman', () => {
    // The link lives only in a temp dir; nothing is ever written through it.
    const dir = mkdtempSync(join(tmpdir(), 'guard-link-'));
    const link = join(dir, 'link');
    try {
      symlinkSync(REAL_CODEMAN, link);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(() => assertNotRealCodemanPath(link, 'x')).toThrow(/\[test-guard\] x/);
      expect(() => assertNotRealCodemanPath(join(link, 'state.json'), 'x')).toThrow(/REAL/);
    } finally {
      // Removes the link itself (not its target) and the temp dir.
      rmSync(link, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op outside vitest (production behaviour unchanged)', () => {
    const saved = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect(() => assertNotRealCodemanPath(join(REAL_CODEMAN, 'state.json'), 'x')).not.toThrow();
    } finally {
      process.env.VITEST = saved;
    }
  });
});

describe('~/.codeman writers refuse the real home before touching it', () => {
  it('StateStore', () => {
    const p = join(REAL_CODEMAN, 'state.json');
    const before = mtimeOf(p);
    expect(() => new StateStore(p)).toThrow(/\[test-guard\] StateStore/);
    expect(mtimeOf(p)).toBe(before);
  });

  it('SessionLifecycleLog', () => {
    const p = join(REAL_CODEMAN, 'session-lifecycle.jsonl');
    const before = mtimeOf(p);
    expect(() => new SessionLifecycleLog(p)).toThrow(/\[test-guard\] SessionLifecycleLog/);
    expect(mtimeOf(p)).toBe(before);
  });

  it('WorktreeStore', () => {
    expect(() => new WorktreeStore(join(REAL_CODEMAN, 'worktrees.json'))).toThrow(/\[test-guard\] WorktreeStore/);
  });

  it('work-items openDb', () => {
    expect(() => openDb(join(REAL_CODEMAN, 'work-items.db'))).toThrow(/\[test-guard\] work-items openDb/);
  });

  it('StateStore default path throws when HOME is the real home', () => {
    const savedHome = process.env.HOME;
    process.env.HOME = REAL_HOME;
    try {
      expect(homedir()).toBe(REAL_HOME);
      expect(() => new StateStore()).toThrow(/\[test-guard\] StateStore/);
      expect(() => new SessionLifecycleLog()).toThrow(/\[test-guard\]/);
    } finally {
      process.env.HOME = savedHome;
    }
    expect(homedir()).toBe(savedHome);
  });

  it('PushSubscriptionStore throws when HOME is the real home', async () => {
    const keys = join(REAL_CODEMAN, 'push-keys.json');
    const subs = join(REAL_CODEMAN, 'push-subscriptions.json');
    const beforeKeys = mtimeOf(keys);
    const beforeSubs = mtimeOf(subs);
    const savedHome = process.env.HOME;
    process.env.HOME = REAL_HOME;
    try {
      // DATA_DIR is a module-level const, so re-import the module with HOME=real.
      vi.resetModules();
      const { PushSubscriptionStore } = await import('../src/push-store.js');
      expect(() => new PushSubscriptionStore()).toThrow(/\[test-guard\] PushSubscriptionStore/);
    } finally {
      process.env.HOME = savedHome;
      vi.resetModules();
    }
    expect(mtimeOf(keys)).toBe(beforeKeys);
    expect(mtimeOf(subs)).toBe(beforeSubs);
  });

  it('work-items openDb refuses the real data dir even for a temp db path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-db-'));
    const savedHome = process.env.HOME;
    closeDb();
    process.env.HOME = REAL_HOME;
    try {
      // Throws before mkdirSync(~/.codeman) and before opening the temp db.
      expect(() => openDb(join(dir, 'w.db'))).toThrow(/work-items openDb \(data dir\)/);
      expect(existsSync(join(dir, 'w.db'))).toBe(false);
    } finally {
      process.env.HOME = savedHome;
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('default openDb() and WorktreeStore() throw when HOME is the real home', () => {
    // work-items.db mtime is not compared in-test: production's WAL checkpoints may touch it.
    const wt = join(REAL_CODEMAN, 'worktrees.json');
    const beforeWt = mtimeOf(wt);
    const savedHome = process.env.HOME;
    closeDb();
    process.env.HOME = REAL_HOME;
    try {
      expect(() => openDb()).toThrow(/\[test-guard\] work-items openDb/);
      expect(() => new WorktreeStore()).toThrow(/\[test-guard\] WorktreeStore/);
    } finally {
      process.env.HOME = savedHome;
      closeDb();
    }
    expect(mtimeOf(wt)).toBe(beforeWt);
  });

  it('openDb on a temp path still works', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guard-db-'));
    try {
      const db = openDb(join(dir, 'w.db'));
      expect(db).toBeTruthy();
      closeDb();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
