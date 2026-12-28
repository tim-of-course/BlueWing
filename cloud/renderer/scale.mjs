// Run from the repository root with bun scripts/heavy.ts -- node cloud/renderer/scale.mjs.
import { createPdfRuntime } from '@embedpdf/engine-runtime';
import { partSize } from '../../src/cloud/protocol.ts';
import { customFile } from '../../src/pdf/file-access.ts';
import {
  indexBlock,
  indexHead,
  indexPerPart,
  listPages,
  observeDirectory,
  packIndex,
  pageLimit,
} from '../../src/pdf/seek-index.ts';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import assert from 'node:assert/strict';

import { source } from './scale-source.mjs';

const pdf = source(165);
function record(runtime) {
  const capture = observeDirectory((offset, size) =>
    pdf.read(offset, offset + size),
  );
  const doc = customFile(runtime, pdf.length, capture.read);
  assert.ok(doc);
  capture.pages();
  const buffer = runtime.mem.alloc(48);
  for (let i = 0; i < runtime.fn.FPDF_GetPageCount(doc); i++) {
    assert.ok(runtime.fn.EPDF_GetPageBoxByIndex(doc, i, 0, buffer));
    runtime.fn.FPDF_GetPageLabel(doc, i, 0n, 0);
  }
  const blocks = capture.finish();
  runtime.mem.free(buffer);
  runtime.fn.FPDF_CloseDocument(doc);
  const head = new Set(blocks.slice(0, indexHead));
  const first = [],
    later = [],
    listed = [];
  for (let offset = 0; offset < pdf.length; offset += partSize) {
    const end = Math.min(pdf.length, offset + partSize);
    const requested = blocks
      .filter((b) => b * indexBlock >= offset && b * indexBlock < end)
      .slice(0, indexPerPart);
    const part = pdf.read(offset, end);
    const rest = requested.filter((b) => !head.has(b));
    first.push(
      packIndex(
        part,
        offset,
        requested.filter((b) => head.has(b)),
      ),
    );
    later.push(packIndex(part, offset, rest));
    listed.push(...rest);
  }
  assert.ok(blocks.length <= pageLimit);
  if (listed.length) first.push(listPages(listed));
  return [Buffer.concat(first), Buffer.concat(later)];
}
let directory, pages;
if (process.argv.includes('--index') || process.argv.includes('--pilot')) {
  const runtime = await createPdfRuntime({ prefer: 'wasm' });
  runtime.fn.EPDF_InitThread();
  [directory, pages] = record(runtime);
  console.log('Directory bytes', directory.length, 'pages', pages.length);
}
const worker = new Worker(new URL('./build/engine.mjs', import.meta.url));
let count = 0,
  total = 0;
const seen = new Set();
async function inspect(pageIndex, kind) {
  const start = performance.now(),
    prev = total,
    n = count;
  const task = {
    sheet: {
      pageIndex,
      id: 'sheet',
      assetId: 'plan',
      name: 'A',
      width: 2592,
      height: 1728,
    },
    kind,
    mode: 'plan',
    bounds: { x: 60, y: 100, width: 500, height: 250 },
    dimension: 1024,
  };
  const out = await new Promise((resolve, reject) => {
    const receive = (message) => {
      if (message.range) {
        const { begin, end } = message.range;
        assert.ok(
          begin >= 0 &&
            end > begin &&
            end <= (message.range.pages ? pages : pdf).length &&
            end - begin <= 4 * 1024 * 1024,
        );
        if (!message.range.pages) seen.add(begin);
        count++;
        total += end - begin;
        const bytes = message.range.pages
          ? pages.subarray(begin, end)
          : pdf.read(begin, end);
        const ready = new Int32Array(message.range.buffer, 0, 1);
        new Uint8Array(message.range.buffer, 4).set(bytes);
        Atomics.store(ready, 0, 1);
        Atomics.notify(ready, 0);
        return;
      }
      worker.off('message', receive);
      if (message.error) reject(new Error(message.error));
      else resolve(Buffer.from(message.bytes));
    };
    worker.on('message', receive);
    worker.postMessage({
      task,
      size: pdf.length,
      ...(count === 0 ? { directory } : {}),
    });
  });
  if (kind === 'text')
    assert.equal(JSON.parse(out).text.trim(), 'SHEET ' + (pageIndex + 1));
  else assert.equal(out.readUInt32BE(16), 1024);
  if (
    !process.argv.includes('--text-first') ||
    kind !== 'text' ||
    pageIndex === 0
  )
    console.log(
      'sheet',
      pageIndex + 1,
      kind,
      'ms',
      Math.round(performance.now() - start),
      'requests',
      count - n,
      'bytes',
      total - prev,
      'digest',
      createHash('sha256').update(out).digest('hex').slice(0, 16),
    );
  return out;
}
try {
  console.log('165 sheets. Source bytes', pdf.length);
  if (process.argv.includes('--text-first')) {
    for (let i = 0; i < 165; i++) await inspect(i, 'text');
    console.log(
      'All embedded labels read',
      count,
      'ranges',
      total,
      'source bytes',
    );
  }
  const initialCount = count,
    initialBytes = total;
  const first = await inspect(82, 'image');
  if (directory) {
    assert.ok(
      count - initialCount <= 3,
      'Page discovery should not scan the entire file',
    );
    assert.ok(total - initialBytes + directory.length < 4 * 1024 * 1024);
  }
  assert.deepEqual(await inspect(82, 'image'), first);
  await inspect(82, 'text');
  await inspect(83, 'image');
  await inspect(141, 'image');
  console.log(
    'Total requests',
    count,
    'distinct',
    seen.size,
    'transferred',
    total,
    'process MiB',
    Math.round(process.memoryUsage().rss / 1048576),
  );
  if (process.argv.includes('--pilot')) {
    const { benchmark } = await import('./scale-pilot.mjs');
    await benchmark(pdf, directory, pages, first);
  }
} finally {
  await worker.terminate();
}
