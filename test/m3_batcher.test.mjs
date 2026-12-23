import assert from 'node:assert/strict';
import test from 'node:test';
import * as esbuild from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-batch-test-'));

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

test('chunkItemsIntoBatches respects maxItems and maxChars budgets', async () => {
  const batcher = await importTs('src/background/batcher.ts');
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: String(i + 1),
    text: 'a'.repeat(300),
    placeholderIds: [],
  }));

  // 300 * 5 = 1500 <= 1600, 6th would be 1800 > 1600 -> 2 batches of 5
  const batches = batcher.chunkItemsIntoBatches(items, 8, 1600);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 5);
  assert.equal(batches[1].length, 5);
});

test('parseBatchXmlResponse maps IDs accurately and flags broken placeholders as missing', async () => {
  const batcher = await importTs('src/background/batcher.ts');
  const items = [
    { id: 'p1', text: 'Use <et0></et0> here.', placeholderIds: [0] },
    { id: 'p2', text: 'Contains "quotes" & </p> literal.', placeholderIds: [] },
    { id: 'p3', text: 'Keep <et0></et0> intact.', placeholderIds: [0] },
  ];

  const xmlInput = batcher.buildBatchXmlInput(items);
  assert.ok(xmlInput.includes('&lt;/p&gt;'));

  const mockModelOutput = [
    '<p id="0">在此处使用 <et0></et0>。</p>',
    '<p id="1">包含 "引号" 与 &lt;/p&gt; 字面量。</p>',
    '<p id="2">模型不小心删掉了占位符。</p>',
  ].join('\n');

  const { matched, missing } = batcher.parseBatchXmlResponse(mockModelOutput, items);
  assert.deepEqual(matched, [
    { id: 'p1', translatedText: '在此处使用 <et0></et0>。' },
    { id: 'p2', translatedText: '包含 "引号" 与 </p> 字面量。' },
  ]);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].id, 'p3');
});

test('runWithConcurrency bounds simultaneous workers', async () => {
  const batcher = await importTs('src/background/batcher.ts');
  let active = 0;
  let peak = 0;
  const done = [];

  await batcher.runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    done.push(n);
    active--;
  });

  assert.equal(peak, 2);
  assert.equal(done.length, 6);
});

test('IncrementalXmlParser emits paragraphs live as each </p> streams in', async () => {
  const batcher = await importTs('src/background/batcher.ts');
  const items = [
    { id: 'a', text: 'First <et0></et0>', placeholderIds: [0] },
    { id: 'b', text: 'Second', placeholderIds: [] },
    { id: 'c', text: 'Third <et0></et0>', placeholderIds: [0] },
  ];
  const parser = new batcher.IncrementalXmlParser(items);

  // Partial chunk without closing </p> emits nothing
  let acc = '<p id="0">第一段 <et0></et0>';
  assert.deepEqual(parser.feed(acc), []);

  // Closing </p> arrives -> item 'a' emits immediately while item 'b' is still streaming
  acc += '</p>\n<p id="1">第二';
  assert.deepEqual(parser.feed(acc), [{ id: 'a', translatedText: '第一段 <et0></et0>' }]);

  // Next closing </p> arrives -> item 'b' emits; item 'c' drops placeholder so finish() reports it missing
  acc += '段</p>\n<p id="2">第三段丢失占位符</p>';
  assert.deepEqual(parser.feed(acc), [{ id: 'b', translatedText: '第二段' }]);

  const { matched, missing } = parser.finish(acc);
  assert.deepEqual(matched, []);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].id, 'c');
});

test('chunkItemsProgressive keeps initial viewport batches compact and scales bulk batches', async () => {
  const batcher = await importTs('src/background/batcher.ts');
  const items = Array.from({ length: 24 }, (_, i) => ({
    id: String(i + 1),
    text: 'Hello world paragraph.',
    placeholderIds: [],
  }));
  const batches = batcher.chunkItemsProgressive(items);
  assert.equal(batches[0].length, 5);
  assert.equal(batches[1].length, 5);
  assert.equal(batches[2].length, 12);
  assert.equal(batches[3].length, 2);
});
