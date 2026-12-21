/**
 * Regression guards for two Session Creator UI fixes:
 *
 * Bug 1: The "Run with" mode selector (5 buttons) overflowed the Session / Worktree
 *        Creator body horizontally. Fix: `.worktree-mode-selector` wraps on desktop
 *        (styles.css) and becomes a grid with 44px touch targets on mobile
 *        (mobile.css, inside `@media (max-width: 768px)`).
 *
 * Bug 2: The legacy `.btn-case-add` "+" lived in the hidden footer toolbar and was
 *        unreachable at every width. Fix: removed the dead button and added a
 *        "+ New project" button inside the Session Creator (Project label + empty state).
 *
 * Real layout (overflow px, rendered heights) is verified with Playwright; these tests
 * guard the source/CSS that produces it.
 *
 * Run: npx vitest run test/session-creator-run-with-new-project.test.ts
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'src/web/public');

function readPublic(file: string): string {
  return readFileSync(join(publicDir, file), 'utf8');
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Return the text between the `{` at `openIdx` and its matching `}` (exclusive). */
function matchBraces(src: string, openIdx: number): string {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  throw new Error('unbalanced braces');
}

/** Extract the body of a class method in app.js by its declaration prefix. */
function getMethodBody(src: string, decl: string): string {
  const start = src.indexOf(decl);
  expect(start, `${decl} must exist in app.js`).toBeGreaterThan(-1);
  return matchBraces(src, src.indexOf('{', start));
}

interface CssRule {
  selectors: string[];
  body: string;
}

/** Parse flat (non-nested) CSS rules from a stylesheet fragment. Comments are stripped. */
function parseRules(css: string): CssRule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: CssRule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    rules.push({
      selectors: m[1]
        .split(',')
        .map((s) => s.trim().replace(/\s+/g, ' '))
        .filter(Boolean),
      body: m[2],
    });
  }
  return rules;
}

/** Concatenated declarations of every rule whose selector list contains `selector` exactly. */
function declsFor(rules: CssRule[], selector: string): string {
  return rules
    .filter((r) => r.selectors.includes(selector))
    .map((r) => r.body)
    .join(';');
}

function hasDecl(decls: string, prop: string, value: string): boolean {
  const re = new RegExp(`(^|[;{\\s])${prop}\\s*:\\s*${value.replace(/[()]/g, '\\$&')}\\s*(;|$|!)`, 'm');
  return re.test(decls);
}

/** Inner content of every top-level `@media (max-width: 768px)` block in a stylesheet. */
function getMediaBlocks(css: string, query: string): string[] {
  const blocks: string[] = [];
  let idx = css.indexOf(query);
  while (idx !== -1) {
    const open = css.indexOf('{', idx);
    blocks.push(matchBraces(css, open));
    idx = css.indexOf(query, open);
  }
  return blocks;
}

// ─── Bug 2a: "+ New project" button in the Session Creator ─────────────────

describe('_renderSessionCreator "+ New project" button', () => {
  const body = getMethodBody(readPublic('app.js'), '_renderSessionCreator() {');

  it('defines a type="button" .session-creator-new-project-btn that closes the creator then opens the New Project picker', () => {
    // The markup is built from concatenated string literals; join them before matching.
    const joined = body.replace(/'\s*\+\s*'/g, '');
    const btn = joined.match(/<button[^>]*class="session-creator-new-project-btn"[^>]*>\+ New project<\/button>/);
    expect(btn, 'new project button markup must exist').not.toBeNull();
    const tag = btn![0];
    expect(tag).toContain('type="button"');
    const onclick = tag.match(/onclick="([^"]*)"/)?.[1] ?? '';
    const closeIdx = onclick.indexOf('app.closeSessionCreator()');
    const openIdx = onclick.indexOf("app.showMobileCasePicker(\\'new\\')");
    expect(closeIdx, 'onclick must call app.closeSessionCreator()').toBeGreaterThan(-1);
    expect(openIdx, "onclick must call app.showMobileCasePicker('new')").toBeGreaterThan(-1);
    expect(closeIdx).toBeLessThan(openIdx);
  });

  it('places the button in the Project section label when projects exist', () => {
    expect(body).toMatch(
      /class="worktree-section-label session-creator-project-label">Project'\s*\+\s*newProjectBtn\s*\+\s*'<\/div>/
    );
  });

  it('places the button in the empty state so "No projects found" is not a dead end', () => {
    const emptyBranch = body.match(/if \(cases\.length === 0\) \{([\s\S]*?)\} else \{/);
    expect(emptyBranch, 'empty-state branch must exist').not.toBeNull();
    expect(emptyBranch![1]).toContain('session-creator-empty');
    expect(emptyBranch![1]).toContain('No projects found');
    expect(emptyBranch![1]).toMatch(/\+\s*newProjectBtn/);
  });
});

// ─── Bug 1a + 2b: desktop styles.css ──────────────────────────────────────

describe('styles.css session creator rules', () => {
  const rules = parseRules(readPublic('styles.css'));

  it('.worktree-mode-selector wraps instead of overflowing the modal', () => {
    const decls = declsFor(rules, '.worktree-mode-selector');
    expect(hasDecl(decls, 'display', 'flex')).toBe(true);
    expect(hasDecl(decls, 'flex-wrap', 'wrap')).toBe(true);
  });

  it('.session-creator-project-label lays out label and button in a flex row', () => {
    const decls = declsFor(rules, '.session-creator-project-label');
    expect(hasDecl(decls, 'display', 'flex')).toBe(true);
    expect(hasDecl(decls, 'justify-content', 'space-between')).toBe(true);
  });

  it('.session-creator-new-project-btn is a quiet link-style button that resets the uppercase section-label styling', () => {
    const decls = declsFor(rules, '.session-creator-new-project-btn');
    expect(decls, '.session-creator-new-project-btn rule must exist').not.toBe('');
    expect(hasDecl(decls, 'background', 'none')).toBe(true);
    expect(hasDecl(decls, 'text-transform', 'none')).toBe(true);
    expect(hasDecl(decls, 'cursor', 'pointer')).toBe(true);
  });
});

// ─── Bug 1b + 2c: mobile.css (<= 768px) ───────────────────────────────────

describe('mobile.css session creator rules inside @media (max-width: 768px)', () => {
  const blocks = getMediaBlocks(readPublic('mobile.css'), '@media (max-width: 768px)');
  const rules = blocks.flatMap(parseRules);

  it('has at least one @media (max-width: 768px) block', () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  it.each(['#sessionCreatorBody', '#worktreeCreatorBody'])(
    '%s .worktree-mode-selector uses a grid so all mode buttons fit',
    (id) => {
      const decls = declsFor(rules, `${id} .worktree-mode-selector`);
      expect(hasDecl(decls, 'display', 'grid')).toBe(true);
      expect(decls).toMatch(/grid-template-columns\s*:\s*repeat\(auto-fit,\s*minmax\(/);
    }
  );

  it.each(['#sessionCreatorBody', '#worktreeCreatorBody'])('%s .worktree-mode-btn has 44px touch targets', (id) => {
    const decls = declsFor(rules, `${id} .worktree-mode-btn`);
    expect(hasDecl(decls, 'min-height', '44px')).toBe(true);
  });

  it('.session-creator-new-project-btn has a 44px touch target', () => {
    const decls = declsFor(rules, '.session-creator-new-project-btn');
    expect(hasDecl(decls, 'min-height', '44px')).toBe(true);
  });
});

// ─── Bug 2d: dead .btn-case-add removed cleanly ───────────────────────────

describe('dead .btn-case-add removal', () => {
  it.each(['index.html', 'styles.css', 'mobile.css', 'app.js'])('%s no longer references btn-case-add', (file) => {
    expect(readPublic(file)).not.toContain('btn-case-add');
  });

  it('index.html still contains #quickStartCase (app.js depends on it)', () => {
    expect(readPublic('index.html')).toContain('id="quickStartCase"');
  });
});
