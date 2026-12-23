import { performance } from 'node:perf_hooks';
import { JSDOM } from 'jsdom';
import * as esbuild from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-bench-'));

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

/**
 * Generates a realistic long technical documentation / GitHub README page (~4,500 DOM nodes):
 * - Header + multi-level nav (to be smart-excluded)
 * - Sidebar TOC aside (short nav) + editorial callout aside (long prose, anti-false-positive)
 * - 120 sections with headings, prose paragraphs, inline <code> / <a><span> / <b>,
 *   <br> multi-line paragraphs, mixed text+block containers, <pre> code blocks,
 *   short buttons, drop-cap paragraphs, tables, icons, and footer.
 */
function buildRealisticHtml(sectionCount = 120) {
  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    sections.push(`
      <section class="doc-section" data-section="${i}">
        <h2>Section ${i + 1}: Architecture & Performance Considerations</h2>
        <p>When building browser extensions for bilingual reading, combining <code class="hl">TreeWalker</code> with <code class="hl">getComputedStyle()</code> ensures accurate segmentation across modern frameworks like React and Vue without breaking interactive widgets.</p>
        <p><span style="display: block; font-size: 42px; float: left;">A</span>nother critical factor in section ${i + 1} is minimizing forced synchronous layout while traversing deeply nested containers with <a href="#ref-${i}"><span>inline link spans</span></a> and <var>config.timeout</var> parameters.</p>
        <div class="mixed-callout">
          Lead note for block ${i + 1} with <strong>bold emphasis</strong>
          <p>First line inside nested block<br/>Second line after an explicit break element</p>
          Trailing summary text after nested paragraph
        </div>
        <pre class="prism-code"><code>function benchmark_${i}(nodes) { return nodes.filter(Boolean).length; }</code></pre>
        <ul>
          <li>Short item ${i}</li>
          <li>Detailed explanation of how batching reduces round-trip latency and avoids subscription rate limits in production workloads.</li>
        </ul>
        <div class="toolbar" style="display: flex;">
          <button>Copy link</button>
          <span class="material-icons" aria-hidden="true">content_copy</span>
          <span class="sr-only">Hidden screen reader text</span>
        </div>
        <table>
          <tr><th>Metric</th><th>Description</th></tr>
          <tr><td>2026-12-23</td><td>https://example.com/docs/${i}</td></tr>
          <tr><td>Latency</td><td>Measured end-to-end traversal and bilingual DOM mounting overhead.</td></tr>
        </table>
      </section>
    `);
  }

  return `<!doctype html>
  <html lang="en">
    <body>
      <header class="site-header">
        <nav class="top-nav">
          <a href="/">Home</a><a href="/docs">Docs</a><a href="/api">API</a><a href="/blog">Blog</a><a href="/pricing">Pricing</a>
        </nav>
      </header>
      <div class="layout">
        <aside class="sidebar-toc">
          <nav><ul>${Array.from({ length: 20 }, (_, i) => `<li><a href="#s${i}">Chapter ${i}</a></li>`).join('')}</ul></nav>
        </aside>
        <main class="doc-main">
          <article>
            <h1>EasyTranslator Engineering Benchmark Fixture</h1>
            ${sections.join('\n')}
          </article>
        </main>
        <aside class="editorial-note">
          <p>Important architectural guidance: even though this callout lives inside an aside landmark, it contains full multi-sentence editorial prose that exceeds the sidebar text threshold and must still be translated.</p>
        </aside>
      </div>
      <footer>
        <p>Copyright 2026 EasyTranslator Contributors. All rights reserved.</p>
      </footer>
    </body>
  </html>`;
}

const { DomClassifier } = await importTs('src/content/classifier.ts');
const { walkDocument } = await importTs('src/content/walker.ts');
const { BilingualRenderer } = await importTs('src/content/renderer.ts');
const batcher = await importTs('src/background/batcher.ts');
const openai = await importTs('src/background/openai.ts');

const html = buildRealisticHtml(120);

function createFixture() {
  const dom = new JSDOM(html);
  return dom;
}

// Warmup
{
  const dom = createFixture();
  const c = new DomClassifier(dom.window);
  const ps = await walkDocument(dom.window.document.body, c, { maxSliceMs: 1e9 });
  const r = new BilingualRenderer();
  for (const p of ps) r.mountTranslation(p, `译文 ${p.sourceText}`, 'zh-CN');
  r.restoreAll(dom.window.document);
  dom.window.close();
}

const RUNS = 5;
let walkTotal = 0;
let mountTotal = 0;
let restoreTotal = 0;
let batchTotal = 0;
let sseTotal = 0;
let nodeCount = 0;
let paraCount = 0;
let getComputedStyleCalls = 0;
let matchesCalls = 0;
let boundingRectCalls = 0;

for (let run = 0; run < RUNS; run++) {
  const dom = createFixture();
  const doc = dom.window.document;
  nodeCount = doc.body.querySelectorAll('*').length;

  // Instrument expensive DOM APIs on run 0
  if (run === 0) {
    const origGcs = dom.window.getComputedStyle.bind(dom.window);
    dom.window.getComputedStyle = (...args) => {
      getComputedStyleCalls++;
      return origGcs(...args);
    };
    const origMatches = dom.window.Element.prototype.matches;
    dom.window.Element.prototype.matches = function (...args) {
      matchesCalls++;
      return origMatches.apply(this, args);
    };
    const origRect = dom.window.Element.prototype.getBoundingClientRect;
    dom.window.Element.prototype.getBoundingClientRect = function (...args) {
      boundingRectCalls++;
      return origRect.apply(this, args);
    };
  }

  const t0 = performance.now();
  const classifier = new DomClassifier(dom.window);
  const paragraphs = await walkDocument(doc.body, classifier, { maxSliceMs: 1e9 });
  const t1 = performance.now();

  paraCount = paragraphs.length;
  const renderer = new BilingualRenderer();
  const t2 = performance.now();
  for (const p of paragraphs) {
    renderer.mountTranslation(p, `中文译文：${p.sourceText}`, 'zh-CN');
  }
  const t3 = performance.now();

  renderer.restoreAll(doc);
  const t4 = performance.now();

  // Benchmark XML batching + parsing across all extracted paragraphs
  const items = paragraphs.map((p) => ({
    id: p.id,
    text: p.sourceText,
    placeholderIds: p.placeholderIds,
  }));
  const t5 = performance.now();
  const batches = batcher.chunkItemsIntoBatches(items, 8, 1600);
  for (const b of batches) {
    const xml = batcher.buildBatchXmlInput(b);
    batcher.parseBatchXmlResponse(xml, b);
  }
  const t6 = performance.now();

  // Benchmark SSE stream parsing (~2000 delta events)
  const sseChunks = [];
  for (let i = 0; i < 2000; i++) {
    sseChunks.push(`event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"文"}\n\n`);
  }
  const ssePayload = sseChunks.join('');
  const t7 = performance.now();
  const st = openai.createSseParseState();
  for (let offset = 0; offset < ssePayload.length; offset += 256) {
    openai.feedSseChunk(st, ssePayload.slice(offset, offset + 256));
  }
  const t8 = performance.now();

  walkTotal += t1 - t0;
  mountTotal += t3 - t2;
  restoreTotal += t4 - t3;
  batchTotal += t6 - t5;
  sseTotal += t8 - t7;
  dom.window.close();
}

const avg = (x) => +(x / RUNS).toFixed(2);
const domPipelineAvg = avg(walkTotal + mountTotal + restoreTotal);

console.log(
  JSON.stringify(
    {
      fixture: { elements: nodeCount, paragraphs: paraCount, runs: RUNS },
      domApiCallsPerRun: {
        getComputedStyleCalls,
        matchesCalls,
        boundingRectCalls,
      },
      timingsMs: {
        walkAndClassify: avg(walkTotal),
        mountBilingual: avg(mountTotal),
        restoreAll: avg(restoreTotal),
        domPipelineTotal: domPipelineAvg,
        xmlBatchAndParse: avg(batchTotal),
        sseParse2000Deltas: avg(sseTotal),
        grandTotalLocalCpu: avg(walkTotal + mountTotal + restoreTotal + batchTotal + sseTotal),
      },
    },
    null,
    2
  )
);
