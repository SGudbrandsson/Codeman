/**
 * @fileoverview Global test setup for Codeman tests
 *
 * SAFETY:
 * 1. HOME isolation. Every test file runs with HOME pointed at a fresh temp dir, so
 *    StateStore, SessionLifecycleLog, PushSubscriptionStore, work-items, settings,
 *    ~/codeman-cases etc. never touch the user's REAL ~/.codeman. Without this, any test
 *    that does `new WebServer(...)` + `start()` loads the real state.json, and its
 *    cleanupStaleSessions() wipes every live session from it (2026-12-05 incident).
 *    This runs at TOP LEVEL (not in a hook), and this file must NOT statically import
 *    anything from src/: several src modules capture `homedir()` in module-level consts,
 *    and vitest runs setup files before importing each test file (per-file isolation).
 *    `src/utils/test-home-guard.ts` is the loud backstop if this is ever bypassed.
 * 2. TmuxManager has built-in test mode detection (via process.env.VITEST) that makes
 *    ALL shell commands no-ops. TMUX_TMPDIR is also moved and TMUX unset, belt and braces.
 *
 * It also clears mocks/timers between tests.
 */

import { afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

function resolveRealHome(): string {
  try {
    const h = userInfo().homedir;
    if (h) return h;
  } catch {
    // no passwd entry; fall through
  }
  return process.env.CODEMAN_TEST_REAL_HOME || process.env.HOME || homedir();
}

const REAL_HOME = resolveRealHome();
process.env.CODEMAN_TEST_REAL_HOME = REAL_HOME;

// Chromium lives under the REAL home's cache; pin it before HOME moves (~45 files use Playwright).
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(REAL_HOME, '.cache', 'ms-playwright');
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'codeman-test-home-'));
const tmpHome = join(tmpRoot, 'home');
const tmpTmux = join(tmpRoot, 'tmux');
mkdirSync(tmpHome, { mode: 0o700 });
mkdirSync(tmpTmux, { mode: 0o700 });

process.env.HOME = tmpHome;
process.env.TMUX_TMPDIR = tmpTmux;
// A tmux client ignores TMUX_TMPDIR while TMUX is set (it is, inside a Codeman session).
delete process.env.TMUX;
// The codex / pi adapters honour these over homedir(); never let them see the real dirs.
process.env.CODEX_HOME = join(tmpHome, '.codex');
process.env.PI_CODING_AGENT_DIR = join(tmpHome, '.pi', 'agent');

// os.homedir() follows $HOME only on a process main thread (vitest's forks pool). Under
// pool: 'threads' it keeps the real value. Refuse to run rather than touch real state.
if (homedir() !== tmpHome) {
  throw new Error(
    `[test/setup] HOME isolation failed: os.homedir() is ${homedir()}, expected ${tmpHome}. ` +
      `Keep vitest pool: 'forks' (see vitest.config.ts).`
  );
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

afterAll(() => {
  // Best-effort: servers may still be flushing; never fail a test file over cleanup.
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore
  }
});
