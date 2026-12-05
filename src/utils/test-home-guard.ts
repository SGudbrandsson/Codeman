/**
 * @fileoverview Loud guard against tests touching the user's REAL ~/.codeman.
 *
 * Under vitest (`process.env.VITEST` set), any persistence writer that resolves to a path
 * inside the real `~/.codeman` (or `~/codeman-cases`) throws instead of reading or writing
 * production state. `test/setup.ts` already points HOME at a temp dir for every test file;
 * this is the defence in depth for when that isolation is bypassed (another vitest config,
 * a `pool: 'threads'` switch where `os.homedir()` ignores `$HOME`, a script, ...).
 *
 * The real home comes from the passwd entry (`os.userInfo().homedir`), which ignores
 * `$HOME`, so moving HOME cannot hide the real directory from the guard.
 *
 * No-op in production (VITEST unset).
 *
 * @module utils/test-home-guard
 */

import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';

// Load fs/os through require so the guard sees the REAL modules even in test files that
// vi.mock('node:fs') / vi.mock('node:os') with factories lacking realpathSync/userInfo.
const nodeRequire = createRequire(import.meta.url);
const { realpathSync } = nodeRequire('node:fs') as typeof import('node:fs');
const { userInfo } = nodeRequire('node:os') as typeof import('node:os');

/** The real user's home directory, independent of `$HOME`. */
function realHome(): string | null {
  try {
    const h = userInfo().homedir;
    if (typeof h === 'string' && h) return h;
  } catch {
    // userInfo() can throw (no passwd entry) or be mocked away; fall through.
  }
  return process.env.CODEMAN_TEST_REAL_HOME || null;
}

function realpathOr(p: string): string {
  try {
    const r = realpathSync(p);
    return typeof r === 'string' && r ? r : p;
  } catch {
    return p;
  }
}

function isInside(p: string, root: string): boolean {
  return p === root || p.startsWith(root + sep);
}

/**
 * Throw when running under vitest and `p` resolves inside the real `~/.codeman` or
 * `~/codeman-cases`. `who` names the caller in the error message.
 */
export function assertNotRealCodemanPath(p: string, who: string): void {
  if (!process.env.VITEST) return;
  if (!p || p === ':memory:') return;
  const home = realHome();
  if (!home) return;

  const roots = [join(home, '.codeman'), join(home, 'codeman-cases')];
  const target = resolve(p);
  const targetReal = realpathOr(target);
  for (const root of roots) {
    const rootReal = realpathOr(root);
    if (isInside(target, root) || isInside(targetReal, rootReal) || isInside(target, rootReal)) {
      throw new Error(
        `[test-guard] ${who} resolved to the REAL ${root} (${p}) under vitest — isolate HOME ` +
          `(test/setup.ts does this; do not bypass it)`
      );
    }
  }
}
