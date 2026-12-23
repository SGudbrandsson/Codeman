/**
 * @fileoverview renderMarkdown() list nesting and indented fences (src/web/public/app.js).
 *
 * Regression: the transcript view's renderer only recognised list markers and code
 * fences at column 0. Sub-bullets indented under an ordered item collapsed into one
 * run-on paragraph with literal "- " separators, an indented ```bash fence became a
 * broken inline code span with stray backticks, and the ordered list restarted after
 * each break. List items now own the lines indented to their content column and
 * render them recursively.
 *
 * renderMarkdown() runs inside node:vm with a timeout (same extraction as
 * markdown-pipe-line-hang.test.ts), so a loop regression fails instead of hanging.
 * The HTML is parsed with jsdom for structural assertions.
 *
 * Run: npx vitest run test/markdown-nested-lists.test.ts
 */

import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
// @ts-expect-error — jsdom ships no type declarations in this repo.
import { JSDOM } from 'jsdom';
// @ts-expect-error — ?raw is a Vite loader suffix, not typed by tsc.
import appSource from '../src/web/public/app.js?raw';

const APP_JS_SOURCE = appSource as string;

function functionSource(name: string): string {
  const start = APP_JS_SOURCE.indexOf(`\nfunction ${name}(`);
  expect(start, `${name}() not found in app.js`).toBeGreaterThan(-1);
  const end = APP_JS_SOURCE.indexOf('\n}', start + 1);
  return APP_JS_SOURCE.slice(start + 1, end + 2);
}

function filePathConstantsSource(): string {
  const start = APP_JS_SOURCE.indexOf('var _FILE_PATH_EXTENSIONS =');
  const last = APP_JS_SOURCE.indexOf('var _FILE_PATH_BARE_RE', start);
  return APP_JS_SOURCE.slice(start, APP_JS_SOURCE.indexOf('\n', last));
}

const SANDBOX_SOURCE = [
  filePathConstantsSource(),
  functionSource('looksLikePath'),
  functionSource('parseMarkdownFileLinkTarget'),
  functionSource('inlineMarkdown'),
  functionSource('renderMarkdown'),
].join('\n');

/** Render in a fresh VM context; throws "Script execution timed out" if renderMarkdown loops. */
function render(text: string, timeout = 1000): string {
  const ctx = vm.createContext({ input: text });
  return vm.runInContext(`${SANDBOX_SOURCE}\nrenderMarkdown(input);`, ctx, { timeout }) as string;
}

/** Parse rendered HTML into a detached container. */
const { document } = new JSDOM('').window as unknown as { document: Document };

function dom(html: string): HTMLDivElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
}

/** Direct child elements matching a tag name. */
function kids(el: Element, tag: string): Element[] {
  return Array.from(el.children).filter((c) => c.tagName === tag.toUpperCase());
}

/** The <li>'s own text, excluding nested lists and code blocks. */
function ownText(li: Element): string {
  const clone = li.cloneNode(true) as Element;
  clone.querySelectorAll('ul, ol, .tv-code-block').forEach((n) => n.remove());
  return (clone.textContent ?? '').trim();
}

const REPORTED_INPUT = [
  '1. Go to GitHub settings.',
  '2. Fill in:',
  '   - **GitHub App name:** my-app',
  '   - **Permissions:**',
  '     - Contents: Read and write',
  '     - Pull requests: Read and write',
  '3. Click Create.',
  '6. Copy the key to the server:',
  '   ```bash',
  '   scp key.pem server:/etc/app/',
  '   chmod 600 /etc/app/key.pem',
  '   ```',
  '7. Done.',
].join('\n');

describe('renderMarkdown: nested lists and indented fences (reported transcript)', () => {
  it('nests bullets under an ordered item and deeper bullets under a bullet', () => {
    const root = dom(render(REPORTED_INPUT));
    expect(kids(root, 'ol')).toHaveLength(1);
    const items = kids(kids(root, 'ol')[0], 'li');
    const fillIn = items[1];
    expect(ownText(fillIn)).toBe('Fill in:');

    const sub = kids(fillIn, 'ul');
    expect(sub).toHaveLength(1);
    const subItems = kids(sub[0], 'li');
    expect(subItems).toHaveLength(2);
    expect(subItems[0].querySelector('strong')?.textContent).toBe('GitHub App name:');
    expect(ownText(subItems[0])).toBe('GitHub App name: my-app');

    const deeper = kids(subItems[1], 'ul');
    expect(deeper).toHaveLength(1);
    expect(kids(deeper[0], 'li').map(ownText)).toEqual(['Contents: Read and write', 'Pull requests: Read and write']);

    expect(root.querySelectorAll('p')).toHaveLength(0);
    expect(root.textContent).not.toMatch(/(^|\s)- /);
  });

  it('renders an indented ```bash fence as a code block inside the list item, without stray backticks', () => {
    const html = render(REPORTED_INPUT);
    const root = dom(html);
    const items = kids(kids(root, 'ol')[0], 'li');
    const copyItem = items.find((li) => ownText(li).startsWith('Copy the key'))!;
    expect(copyItem).toBeDefined();

    const block = kids(copyItem, 'div').find((d) => d.classList.contains('tv-code-block'));
    expect(block).toBeDefined();
    const code = block!.querySelector('pre > code.tv-code.language-bash');
    expect(code).not.toBeNull();
    const codeLines = Array.from(code!.querySelectorAll('.tv-code-line')).map((l) => l.textContent);
    expect(codeLines).toEqual(['scp key.pem server:/etc/app/', 'chmod 600 /etc/app/key.pem']);

    expect(html).not.toContain('`');
    expect(root.querySelectorAll(':not(pre) > code')).toHaveLength(0);
  });

  it('keeps ordered numbering in a single <ol> using each item’s literal number', () => {
    const root = dom(render(REPORTED_INPUT));
    expect(root.querySelectorAll('ol')).toHaveLength(1);
    const values = kids(kids(root, 'ol')[0], 'li').map((li) => li.getAttribute('value'));
    expect(values).toEqual(['1', '2', '3', '6', '7']);
  });
});

describe('renderMarkdown: list structure', () => {
  it('continues an ordered list across blank lines with tight items', () => {
    expect(render('1. a\n\n2. b\n\n3. c')).toBe(
      '<ol>\n<li value="1">a</li>\n<li value="2">b</li>\n<li value="3">c</li>\n</ol>'
    );
  });

  it('nests bullets inside bullets three levels deep', () => {
    const root = dom(render('- a\n  - b\n    - c\n- d'));
    const top = kids(root, 'ul');
    expect(top).toHaveLength(1);
    const topItems = kids(top[0], 'li');
    expect(topItems.map(ownText)).toEqual(['a', 'd']);
    const lvl2 = kids(topItems[0], 'ul')[0];
    expect(kids(lvl2, 'li').map(ownText)).toEqual(['b']);
    const lvl3 = kids(kids(lvl2, 'li')[0], 'ul')[0];
    expect(kids(lvl3, 'li').map(ownText)).toEqual(['c']);
  });

  it('wraps a loose item with a continuation paragraph in <p>s, within one <ol>', () => {
    expect(render('1. x\n\n   continuation para\n\n2. y')).toBe(
      '<ol>\n<li value="1"><p>x</p>\n<p>continuation para</p></li>\n<li value="2">y</li>\n</ol>'
    );
  });

  it('accepts "1)" ordered markers', () => {
    expect(render('1) one\n2) two')).toBe('<ol>\n<li value="1">one</li>\n<li value="2">two</li>\n</ol>');
  });

  it('ends the list when switching from bullet to ordered markers', () => {
    expect(render('- a\n1. b')).toBe('<ul>\n<li>a</li>\n</ul>\n<ol>\n<li value="1">b</li>\n</ol>');
  });

  it('lets an indented list interrupt a paragraph', () => {
    expect(render('Intro:\n   - x\n   - y\nend')).toBe(
      '<p>Intro:</p>\n<ul>\n<li>x</li>\n<li>y</li>\n</ul>\n<p>end</p>'
    );
  });

  it('joins an indented continuation line into the item text', () => {
    expect(render('- item\n  more text')).toBe('<ul>\n<li>item more text</li>\n</ul>');
  });

  it('nests tab-indented sub-items under an ordered item', () => {
    const root = dom(render('1. a\n\t- b\n\t- c\n2. d'));
    expect(root.querySelectorAll('ol')).toHaveLength(1);
    const items = kids(kids(root, 'ol')[0], 'li');
    expect(items.map((li) => li.getAttribute('value'))).toEqual(['1', '2']);
    expect(ownText(items[0])).toBe('a');
    const sub = kids(items[0], 'ul');
    expect(sub).toHaveLength(1);
    expect(kids(sub[0], 'li').map(ownText)).toEqual(['b', 'c']);
    expect(ownText(items[1])).toBe('d');
    expect(root.textContent).not.toMatch(/(^|\s)- /);
  });

  it('keeps an item tight when its fenced code contains a blank line', () => {
    const root = dom(render('1. a\n   ```\n   x\n\n   y\n   ```\n2. b'));
    expect(root.querySelectorAll('ol')).toHaveLength(1);
    const items = kids(kids(root, 'ol')[0], 'li');
    expect(items).toHaveLength(2);
    expect(kids(items[0], 'p')).toHaveLength(0);
    expect((items[0].textContent ?? '').startsWith('a')).toBe(true);
    const blocks = items[0].querySelectorAll('.tv-code-block');
    expect(blocks).toHaveLength(1);
    expect(Array.from(blocks[0].querySelectorAll('.tv-code-line')).map((l) => l.textContent)).toEqual(['x', '', 'y']);
    expect(items[1].outerHTML).toBe('<li value="2">b</li>');
  });
});

describe('renderMarkdown: unchanged output for flat content', () => {
  it('tight flat bullet list', () => {
    expect(render('- a\n- b\n- c')).toBe('<ul>\n<li>a</li>\n<li>b</li>\n<li>c</li>\n</ul>');
  });

  it('tight flat ordered list', () => {
    expect(render('1. a\n2. b\n3. c')).toBe(
      '<ol>\n<li value="1">a</li>\n<li value="2">b</li>\n<li value="3">c</li>\n</ol>'
    );
  });

  it('paragraph, list and table side by side', () => {
    expect(render('Intro\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |')).toBe(
      '<p>Intro</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n' +
        '<div class="tv-table-wrap"><table class="tv-table"><thead><tr><th>x</th><th>y</th></tr></thead>' +
        '<tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>'
    );
  });

  it('top-level fence between lists', () => {
    expect(render('- a\n\n```js\nconst x = 1;\n```\n\n1. b')).toBe(
      '<ul>\n<li>a</li>\n</ul>\n' +
        '<div class="tv-code-block"><button class="tv-code-copy" onclick="window._copyCode(this)" title="Copy code">Copy</button>' +
        '<pre><code class="tv-code language-js"><span class="tv-code-line">const x = 1;</span></code></pre></div>\n' +
        '<ol>\n<li value="1">b</li>\n</ol>'
    );
  });
});

describe('renderMarkdown: fences', () => {
  it('renders a top-level fence indented 1-3 spaces as a code block with the indent stripped', () => {
    for (const pad of [' ', '  ', '   ']) {
      const html = render(`${pad}\`\`\`js\n${pad}let a = 1;\n${pad}  b();\n${pad}\`\`\``);
      const root = dom(html);
      const code = root.querySelector('.tv-code-block pre > code.language-js');
      expect(code, `indent ${pad.length}`).not.toBeNull();
      expect(Array.from(code!.querySelectorAll('.tv-code-line')).map((l) => l.textContent)).toEqual([
        'let a = 1;',
        '  b();',
      ]);
      expect(html).not.toContain('`');
    }
  });

  it('does not parse list-like lines inside a fence as a list', () => {
    const root = dom(render('```\n- not a list\n1. nope\n```'));
    expect(root.querySelector('ul, ol')).toBeNull();
    expect(Array.from(root.querySelectorAll('.tv-code-line')).map((l) => l.textContent)).toEqual([
      '- not a list',
      '1. nope',
    ]);
  });
});

describe('renderMarkdown: CRLF line endings', () => {
  it('renders a CRLF bullet list without stray carriage returns', () => {
    expect(render('- a\r\n- b')).toBe('<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
  });

  it('nests a CRLF sub-list under an ordered item', () => {
    expect(render('1. x\r\n   - y\r\n2. z')).toBe(
      '<ol>\n<li value="1">x\n<ul>\n<li>y</li>\n</ul></li>\n<li value="2">z</li>\n</ol>'
    );
  });
});

describe('renderMarkdown: pathological nesting', () => {
  it('a 2000-deep "- - - ..." line finishes and stays one item with literal text', () => {
    const html = render('- '.repeat(2000) + 'x', 5000);
    expect(html).toBe('<ul>\n<li>' + '- '.repeat(1999) + 'x</li>\n</ul>');
  });

  it('a 2000-level staircase list finishes and caps <ul> nesting depth', () => {
    const text = Array.from({ length: 2000 }, (_, n) => ' '.repeat(n * 2) + '- item ' + n).join('\n');
    const html = render(text, 5000);
    expect(html).toContain('item 0');
    expect(html).toContain('item 1999');

    const root = dom(html);
    let maxDepth = 0;
    root.querySelectorAll('ul').forEach((ul) => {
      let d = 0;
      for (let n: Element | null = ul; n && n !== root; n = n.parentElement) if (n.tagName === 'UL') d++;
      maxDepth = Math.max(maxDepth, d);
    });
    expect(maxDepth).toBeGreaterThan(10);
    expect(maxDepth).toBeLessThanOrEqual(17);
  });
});

describe('renderMarkdown: escaping inside nested structure', () => {
  it('escapes HTML in nested list items', () => {
    const html = render('- <script>alert(1)</script>\n  - <img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    const root = dom(html);
    expect(root.querySelector('script, img')).toBeNull();
    expect(root.querySelector('ul ul li')?.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('escapes code and a hostile fence language inside a list item', () => {
    const html = render('1. x\n   ```"><img src=x>\n   <b>bold</b>\n   ```');
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(html).toContain('language-&quot;&gt;&lt;img src=x&gt;');
    const root = dom(html);
    expect(root.querySelector('img, b')).toBeNull();
    expect(root.querySelector('li > .tv-code-block .tv-code-line')?.textContent).toBe('<b>bold</b>');
  });
});
