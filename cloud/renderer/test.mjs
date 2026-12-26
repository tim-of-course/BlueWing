import { pdfFile } from '../tests/studio-plan.mjs';
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';

export function provide(range, bytes) {
  const ready = new Int32Array(range.buffer, 0, 1);
  new Uint8Array(range.buffer, 4).set(bytes);
  Atomics.store(ready, 0, 1);
  Atomics.notify(ready, 0);
}
const pdf = readFileSync(
  new URL('../../tests/fixtures/sheet-name-plan.pdf', import.meta.url),
);
const sheet = {
  id: 'sheet',
  name: 'A',
  width: 612,
  height: 396,
  assetId: 'asset',
  pageIndex: 0,
};
const bounds = { x: 350, y: 255, width: 200, height: 120 };
for (const large of [false, true]) {
  test(
    large ? 'Range-backed PDFium' : 'Small PDFium file',
    { timeout: 20000 },
    async (t) => {
      const worker = new Worker(new URL('./build/engine.mjs', import.meta.url));
      t.after(() => worker.terminate());
      const start = pdf.indexOf('xref');
      const pad = 8 * 1024 * 1024;
      const bytes = large
        ? Buffer.concat([
            pdf.subarray(0, start),
            Buffer.alloc(pad, 32),
            Buffer.from(
              pdf
                .subarray(start)
                .toString()
                .replace('667', String(start + pad)),
            ),
          ])
        : pdf;
      let requests = 0;
      function run(task) {
        return new Promise((resolve, reject) => {
          const receive = (reply) => {
            if (reply.range) {
              ++requests;
              const { begin, end } = reply.range;
              assert.ok(end > begin && end - begin <= 4194304);
              provide(reply.range, bytes.subarray(begin, end));
              return;
            }
            worker.off('message', receive);
            if (reply.error) reject(new Error(reply.error));
            else resolve(Buffer.from(reply.bytes));
          };
          worker.on('message', receive);
          worker.postMessage({
            task: { sheet, bounds, mode: 'plan', dimension: 1000, ...task },
            size: bytes.length,
          });
        });
      }
      const text = JSON.parse(await run({ kind: 'text' }));
      assert.match(text.text, /FLOOR PLAN/);
      const hits = JSON.parse(
        await run({ kind: 'text', needle: 'floor plan' }),
      );
      assert.equal(hits.hasText, true);
      assert.equal(hits.matches.length, 1);
      const first = hits.matches[0];
      assert.ok(
        first.x > 350 &&
          first.x < 550 &&
          first.y > 255 &&
          first.y < 375 &&
          first.width > 0 &&
          first.height > 0,
      );
      const rotated = JSON.parse(
        await run({
          kind: 'text',
          needle: 'floor plan',
          sheet: {
            ...sheet,
            width: 396,
            height: 612,
            pdfToPage: [0, 1, 1, 0, 0, 0],
          },
        }),
      );
      assert.equal(rotated.matches.length, 1);
      assert.ok(
        Math.abs(rotated.matches[0].x - (396 - first.y - first.height)) < 0.01,
      );
      assert.ok(Math.abs(rotated.matches[0].y - first.x) < 0.01);
      const cropped = await run({ kind: 'image' });
      const warm = requests;
      assert.equal(cropped.readUInt32BE(16), 1000);
      assert.equal(cropped.readUInt32BE(20), 600);
      assert.deepEqual(await run({ kind: 'image' }), cropped);
      const overlay = await run({
        kind: 'image',
        mode: 'combined',
        overlay: {
          geometries: [
            {
              id: 'g',
              kind: 'path',
              points: [
                { x: 355, y: 265 },
                { x: 503, y: 348 },
              ],
            },
          ],
          colors: {},
          highlights: [],
          deductions: [],
          annotations: [],
        },
      });
      assert.notDeepEqual(overlay, cropped);
      assert.equal(requests, warm);
      console.log(
        'Rendered 1000 × 600 twice, with text and overlay.',
        requests,
        'source reads.',
      );
    },
  );
}

test('vector probe composes a nested form, object and display matrix, ignoring fills and curves', async (t) => {
  const form =
    'q 1 0 0 1 5 6 cm 0 0 m 40 0 l S 3 2 36 10 re f 0 0 m 3 6 18 14 28 24 c S Q\n';
  const contents = 'q 2 0 0 2 10 20 cm /Fm1 Do Q\n';
  const pdf = pdfFile([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + contents.length + ' >>\nstream\n' + contents + 'endstream',
    '<< /Type /XObject /Subtype /Form /Length ' +
      form.length +
      ' /BBox [0 0 100 100] /Matrix [1 0 0 1 3 4] /Resources << >> >>\nstream\n' +
      form +
      'endstream',
  ]);
  const worker = new Worker(new URL('./build/engine.mjs', import.meta.url));
  t.after(() => worker.terminate());
  const query = (sheet, bounds) =>
    new Promise((resolve, reject) => {
      const receive = (message) => {
        if (message.range) {
          provide(message.range, pdf);
          return;
        }
        worker.off('message', receive);
        if (message.error) reject(new Error(message.error));
        else resolve(JSON.parse(Buffer.from(message.bytes)));
      };
      worker.on('message', receive);
      worker.postMessage({
        task: {
          sheet,
          kind: 'lines',
          probe: { limit: 20, axis: 'any', minLength: 0, bounds },
        },
        size: pdf.length,
      });
    });
  const page = { ...sheet, width: 300, height: 200 };
  const hit = await query(page, { x: 40, y: 155, width: 10, height: 10 });
  assert.deepEqual(hit.segments, [[26, 160, 106, 160]]);
  assert.equal(hit.scanLimited, false);
  const miss = await query(page, { x: 40, y: 100, width: 50, height: 20 });
  assert.deepEqual(miss.segments, []);
  const rotated = await query(
    { ...page, width: 200, height: 300, pdfToPage: [0, 1, 1, 0, 0, 0] },
    { x: 0, y: 0, width: 200, height: 300 },
  );
  assert.deepEqual(rotated.segments, [[40, 26, 40, 106]]);
  const warm = await query(page, { x: 96, y: 159, width: 40, height: 2 });
  assert.deepEqual(warm.segments, hit.segments);
});
