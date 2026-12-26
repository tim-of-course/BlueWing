// Run from the repository root with bun scripts/heavy.ts -- node cloud/renderer/scale.mjs.
import { createPdfRuntime } from '@embedpdf/engine-runtime';
import { customFile } from '../../src/pdf/file-access.ts';
import {
  indexBlock,
  indexLimit,
  indexPerPart,
  observeDirectory,
  packIndex,
} from '../../src/pdf/seek-index.ts';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import assert from 'node:assert/strict';

// A non-linearized drawing set. Each page has its own grayscale image plus
// vector linework and a page-specific label. Generate just the requested
// ranges, so the benchmark driver never holds a second copy of the plan.
function source(pages) {
  const width = 1536,
    height = 1376;
  const objects = [0];
  const pieces = [];
  let length = 0;
  const add = (text) => {
    const bytes = Buffer.from(text);
    pieces.push({ offset: length, bytes });
    length += bytes.length;
  };
  function object(value) {
    const id = objects.length;
    objects.push(length);
    add(`${id} 0 obj\n${value}\nendobj\n`);
  }
  add('%PDF-1.7\n');
  object('<< /Type /Catalog /Pages 2 0 R >>');
  object(
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => 4 + i * 3 + ' 0 R').join(' ')}] >>`,
  );
  object('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 0; i < pages; i++) {
    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2592 1728] /Resources << /Font << /F 3 0 R >> /XObject << /Scan ${6 + 3 * i} 0 R >> >> /Contents ${5 + 3 * i} 0 R >>`,
    );
    const code = `q 2592 0 0 1728 0 0 cm /Scan Do Q\n3 w 80 1500 m 2100 1500 l S\nBT /F 34 Tf 90 1520 Td (SHEET ${i + 1}) Tj ET\n`;
    object(`<< /Length ${code.length} >>\nstream\n${code}endstream`);
    objects.push(length);
    add(
      `${objects.length - 1} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${width * height} >>\nstream\n`,
    );
    length += width * height;
    add('\nendstream\nendobj\n');
  }
  const start = length;
  add(`xref\n0 ${objects.length}\n0000000000 65535 f \n`);
  for (const offset of objects.slice(1))
    add(String(offset).padStart(10, '0') + ' 00000 n \n');
  add(
    `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
  );
  return {
    length,
    read(begin, end) {
      const bytes = Buffer.alloc(end - begin, 247);
      for (const p of pieces) {
        if (p.offset >= end) break;
        if (p.offset + p.bytes.length <= begin) continue;
        p.bytes.copy(
          bytes,
          Math.max(0, p.offset - begin),
          Math.max(0, begin - p.offset),
          Math.min(p.bytes.length, end - p.offset),
        );
      }
      return bytes;
    },
  };
}
const pdf = source(165);
function record(runtime) {
  const capture = observeDirectory((offset, size) =>
    pdf.read(offset, offset + size),
  );
  const doc = customFile(runtime, pdf.length, capture.read);
  assert.ok(doc);
  const buffer = runtime.mem.alloc(48);
  for (let i = 0; i < runtime.fn.FPDF_GetPageCount(doc); i++) {
    assert.ok(runtime.fn.EPDF_GetPageBoxByIndex(doc, i, 0, buffer));
    runtime.fn.FPDF_GetPageLabel(doc, i, 0n, 0);
  }
  const blocks = capture.finish();
  runtime.mem.free(buffer);
  runtime.fn.FPDF_CloseDocument(doc);
  const parts = [];
  for (let offset = 0; offset < pdf.length; offset += 8 * 1024 * 1024) {
    const end = Math.min(pdf.length, offset + 8 * 1024 * 1024);
    const requested = blocks
      .filter((b) => b * indexBlock >= offset && b * indexBlock < end)
      .slice(0, indexPerPart);
    if (requested.length)
      parts.push(packIndex(pdf.read(offset, end), offset, requested));
  }
  assert.ok(blocks.length <= indexLimit);
  return Buffer.concat(parts);
}
let directory;
if (process.argv.includes('--index') || process.argv.includes('--pilot')) {
  const runtime = await createPdfRuntime({ prefer: 'wasm' });
  runtime.fn.EPDF_InitThread();
  directory = record(runtime);
  console.log('Directory bytes', directory.length);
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
            end <= pdf.length &&
            end - begin <= 4 * 1024 * 1024,
        );
        seen.add(begin);
        count++;
        total += end - begin;
        const bytes = pdf.read(begin, end);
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
  const first = await inspect(82, 'image');
  if (directory) {
    assert.ok(count <= 2, 'Page discovery should not scan the entire file');
    assert.ok(total + directory.length < 4 * 1024 * 1024);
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
    await benchmark(pdf, directory, first);
  }
} finally {
  await worker.terminate();
}
