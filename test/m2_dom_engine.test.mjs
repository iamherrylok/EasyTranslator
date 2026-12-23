import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import * as esbuild from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-dom-test-'));

async function importTs(relPath) {
  const outFile = path.join(tmpDir, path.basename(relPath, '.ts') + '.mjs');
  await esbuild.build({
    entryPoints: [path.resolve(relPath)],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
  });
  return import(pathToFileURL(outFile).href);
}

test('Smart Main Content skips short nav/header/footer while preserving prose inside aside', async () => {
  const { DomClassifier } = await importTs('src/content/classifier.ts');
  const { walkDocument } = await importTs('src/content/walker.ts');

  const dom = new JSDOM(`
    <body>
      <header><nav><a href="#">Home</a><a href="#">Docs</a><a href="#">Pricing</a></nav></header>
      <main>
        <article>
          <h1>Modern DOM Translation</h1>
          <p>This is a real article paragraph with enough content to be translated cleanly.</p>
        </article>
      </main>
      <aside id="prose-aside">
        <p>Some websites mistakenly place long editorial callouts and explanatory prose inside an aside element with more than twelve English words.</p>
      </aside>
      <footer><p>Copyright 2026 EasyTranslator</p></footer>
    </body>
  `);

  const classifier = new DomClassifier(dom.window);
  const paragraphs = await walkDocument(dom.window.document.body, classifier);
  const texts = paragraphs.map((p) => p.sourceText);

  assert.equal(texts.some((t) => t.includes('Home') || t.includes('Pricing')), false);
  assert.equal(texts.some((t) => t.includes('Copyright')), false);
  assert.equal(texts.includes('Modern DOM Translation'), true);
  assert.equal(texts.some((t) => t.includes('real article paragraph')), true);
  assert.equal(texts.some((t) => t.includes('long editorial callouts')), true);
});

test('Mixed container splits cleanly with exact LCA and contiguous rootNodes + <br> lines', async () => {
  const { DomClassifier } = await importTs('src/content/classifier.ts');
  const { walkDocument } = await importTs('src/content/walker.ts');
  const { BilingualRenderer } = await importTs('src/content/renderer.ts');

  const dom = new JSDOM(`
    <body>
      <div id="mix">
        First <b>inline bold</b> lead text
        <p id="inner-p">Middle paragraph<br/>Second line after break</p>
        Trailing text after block
      </div>
    </body>
  `);

  const classifier = new DomClassifier(dom.window);
  const paragraphs = await walkDocument(dom.window.document.body, classifier);
  const texts = paragraphs.map((p) => p.sourceText);

  assert.deepEqual(texts, [
    'First inline bold lead text',
    'Middle paragraph',
    'Second line after break',
    'Trailing text after block',
  ]);

  // Mount translation for first paragraph: must sit BEFORE <p id="inner-p">, inside #mix
  const renderer = new BilingualRenderer();
  const mixDiv = dom.window.document.getElementById('mix');
  const innerP = dom.window.document.getElementById('inner-p');
  const firstWrapper = renderer.mountTranslation(paragraphs[0], '第一段加粗引导文本', 'zh-CN');

  assert.ok(firstWrapper);
  assert.equal(firstWrapper.parentElement, mixDiv);
  assert.equal(firstWrapper.nextElementSibling, innerP);

  // Restore removes all injected wrappers cleanly
  renderer.restoreAll(dom.window.document);
  assert.equal(dom.window.document.querySelectorAll('.et-wrapper').length, 0);
});

test('Inline <code> stays original via <et0></et0> placeholder and restores via safe cloneNode', async () => {
  const { DomClassifier } = await importTs('src/content/classifier.ts');
  const { walkDocument } = await importTs('src/content/walker.ts');
  const { BilingualRenderer } = await importTs('src/content/renderer.ts');

  const dom = new JSDOM(`
    <body>
      <article>
        <p id="p1">Use <code class="hl">TreeWalker</code> and <code class="hl">getComputedStyle()</code> safely in production.</p>
      </article>
    </body>
  `);

  const classifier = new DomClassifier(dom.window);
  const paragraphs = await walkDocument(dom.window.document.body, classifier);
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].sourceText, 'Use <et0></et0> and <et1></et1> safely in production.');
  assert.deepEqual(paragraphs[0].placeholderIds, [0, 1]);
  assert.equal(paragraphs[0].isInline, false);

  const renderer = new BilingualRenderer();
  const wrapper = renderer.mountTranslation(
    paragraphs[0],
    '在生产环境中安全使用 <et0></et0> 和 <et1></et1>。<script>alert(1)</script>',
    'zh-CN'
  );

  assert.ok(wrapper);
  // Cloned <code> elements exist with original class preserved
  const clonedCodes = wrapper.querySelectorAll('code.hl');
  assert.equal(clonedCodes.length, 2);
  assert.equal(clonedCodes[0].textContent, 'TreeWalker');
  assert.equal(clonedCodes[1].textContent, 'getComputedStyle()');
  // Injected <script> string was rendered strictly as literal text (no executable script node!)
  assert.equal(wrapper.querySelectorAll('script').length, 0);
  assert.ok(wrapper.textContent.includes('<script>alert(1)</script>'));
});

test('Drop-cap first letter merges with paragraph & short text vs body picks inline vs block', async () => {
  const { DomClassifier } = await importTs('src/content/classifier.ts');
  const { walkDocument } = await importTs('src/content/walker.ts');
  const { BilingualRenderer } = await importTs('src/content/renderer.ts');

  const dom = new JSDOM(`
    <body>
      <main>
        <button id="short-btn">Get started</button>
        <p id="dropcap"><span style="display: block; font-size: 48px; float: left;">T</span>he minimalist architecture keeps every detail intentional and readable.</p>
      </main>
    </body>
  `);

  const classifier = new DomClassifier(dom.window);
  const paragraphs = await walkDocument(dom.window.document.body, classifier);

  assert.equal(paragraphs.length, 2);
  // Short button -> inline mode
  assert.equal(paragraphs[0].sourceText, 'Get started');
  assert.equal(paragraphs[0].isInline, true);

  // Drop-cap merged into single paragraph (not split into "T" + "he ...") -> block mode
  assert.ok(paragraphs[1].sourceText.startsWith('The minimalist'));
  assert.equal(paragraphs[1].isInline, false);

  const renderer = new BilingualRenderer();
  const inlineW = renderer.mountTranslation(paragraphs[0], '开始使用', 'zh-CN');
  const blockW = renderer.mountTranslation(paragraphs[1], '极简架构让每个细节都恰到好处且清晰易读。', 'zh-CN');

  assert.ok(inlineW.classList.contains('et-inline'));
  assert.equal(inlineW.querySelectorAll('br').length, 0);
  assert.ok(blockW.classList.contains('et-block'));
  assert.equal(blockW.querySelectorAll('br').length, 1);
});

test('Skips pure numbers, URLs, emails, @mentions, #hashtags, and <pre> blocks', async () => {
  const { DomClassifier } = await importTs('src/content/classifier.ts');
  const { walkDocument } = await importTs('src/content/walker.ts');

  const dom = new JSDOM(`
    <body>
      <main>
        <pre><code>const x = 42; console.log("do not translate");</code></pre>
        <p>https://example.com/docs</p>
        <p>user@example.com</p>
        <p>@openai</p>
        <p>#minimalism</p>
        <p>2026-12-23 10:30</p>
        <p>Actual readable sentence that should be translated.</p>
      </main>
    </body>
  `);

  const classifier = new DomClassifier(dom.window);
  const paragraphs = await walkDocument(dom.window.document.body, classifier);
  assert.deepEqual(
    paragraphs.map((p) => p.sourceText),
    ['Actual readable sentence that should be translated.']
  );
});
