import { pdfFile } from '../tests/studio-plan.mjs';
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { SourceReads } from './src/reads.ts';
import { encodePng } from './src/png.ts';
import { fitJpeg, validJpeg } from '../../src/cloud/jpeg.ts';
import { createCanvas, loadImage } from '@napi-rs/canvas';

test('budgeted JPEGs require valid dimensions and byte counts, and bound encoder work', async () => {
  const expected = { width: 200, height: 100 };
  const jpeg = async (w, h) =>
    Uint8Array.from(await createCanvas(w, h).encode('jpeg', 82)).buffer;
  const full = await jpeg(200, 100);
  const half = await jpeg(100, 50);
  assert.ok(validJpeg(full, expected));
  assert.equal(validJpeg(half, expected), false);
  assert.ok(validJpeg(half, expected, half.byteLength));
  assert.equal(validJpeg(half, expected, half.byteLength - 1), false);
  assert.equal(validJpeg(await jpeg(100, 40), expected, 16384), false);
  assert.equal(validJpeg(await jpeg(300, 150), expected, 16384), false);
  assert.equal(validJpeg(await jpeg(10, 5), expected, 16384), false);
  assert.equal(validJpeg(full.slice(0, -1), expected, 16384), false);
  const sizes = [];
  await assert.rejects(
    fitJpeg({ width: 3000, height: 2000 }, 16384, (w, h) => {
      sizes.push([w, h]);
      return Promise.resolve(Buffer.alloc(17000));
    }),
    /maxImageBytes/,
  );
  assert.equal(sizes.length, 4);
  for (let i = 1; i < sizes.length; i++) {
    assert.ok(sizes[i][0] < sizes[i - 1][0] && sizes[i][1] < sizes[i - 1][1]);
  }
});

const pixelsOf = async (bytes) => {
  const image = await loadImage(bytes);
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext('2d').drawImage(image, 0, 0);
  return canvas.data();
};
const gray = 0;
const rgb = 2;
test('PNG crops drop color and alpha they do not use, and keep every pixel', async () => {
  for (const [width, height] of [
    [1, 1],
    [1, 7],
    [2, 3],
    [7, 1],
    [333, 101],
    [4097, 4097],
  ])
    for (const type of [gray, rgb]) {
      const canvas = createCanvas(width, height);
      const ctx = canvas.getContext('2d');
      const paint = ctx.createLinearGradient(0, 0, width, height);
      paint.addColorStop(0, type === rgb ? '#fe0180' : '#fefefe');
      paint.addColorStop(1, type === rgb ? '#10c0ff' : '#010101');
      ctx.fillStyle = paint;
      ctx.fillRect(0, 0, width, height);
      const png = await encodePng(canvas, Infinity);
      const name = [width, height, type].join(' ');
      assert.equal(png.readUInt32BE(16), width, name);
      assert.equal(png.readUInt32BE(20), height, name);
      assert.equal(png[25], type, name);
      assert.ok((await pixelsOf(png)).equals(canvas.data()), name);
    }
});

test('one colored pixel keeps color, and one transparent pixel leaves the crop to Skia', async () => {
  const last = (style) => {
    const canvas = createCanvas(31, 9);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 31, 9);
    ctx.clearRect(30, 8, 1, 1);
    ctx.fillStyle = style;
    ctx.fillRect(30, 8, 1, 1);
    return canvas;
  };
  for (const style of ['#fffffe', '#feffff', '#fffeff']) {
    const canvas = last(style);
    const png = await encodePng(canvas, Infinity);
    assert.equal(png[25], rgb);
    assert.ok((await pixelsOf(png)).equals(canvas.data()));
  }
  assert.equal(await encodePng(last('rgba(0,0,0,.99)'), Infinity), undefined);
});

test('a grainy photograph stays as small as Skia makes it', async () => {
  const canvas = createCanvas(900, 600);
  const ctx = canvas.getContext('2d');
  const photo = ctx.createImageData(900, 600);
  let seed = 1;
  for (let i = 0; i < photo.data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const x = (i >> 2) % 900;
    const y = Math.floor((i >> 2) / 900);
    const wave = Math.sin(x / 180 + y / 200 + (i % 4)) * 90;
    photo.data[i] = i % 4 === 3 ? 255 : 130 + wave + (seed >>> 29);
  }
  ctx.putImageData(photo, 0, 0);
  const png = await encodePng(canvas, Infinity);
  assert.ok(png.length < (await canvas.encode('png')).length * 1.05);
  assert.ok((await encodePng(canvas, png.length)).equals(png));
  assert.equal(await encodePng(canvas, png.length - 1), undefined);
});

test('source reads isolate equal-sized PDFs, join in-flight reads and recover from incomplete results', async () => {
  const cache = new SourceReads();
  let loads = 0;
  const read = (id, value) =>
    cache.get(
      id + ':0:3',
      () => {
        ++loads;
        return Promise.resolve(Buffer.from(value));
      },
      3,
    );
  const attempts = await Promise.allSettled([
    read('one', 'x'),
    read('one', 'abc'),
  ]);
  assert.deepEqual(
    attempts.map((r) => r.status),
    ['rejected', 'rejected'],
  );
  assert.equal(loads, 1);
  const [one, duplicate, other] = await Promise.all([
    read('one', 'abc'),
    read('one', 'xxx'),
    read('two', 'def'),
  ]);
  assert.equal(one.toString(), 'abc');
  assert.equal(one, duplicate);
  assert.equal(other.toString(), 'def');
  assert.equal(await read('one', 'xxx'), one);
  assert.equal(loads, 3);
  await assert.rejects(
    cache.get('index', () => Promise.reject(new Error('retry'))),
    /retry/,
  );
  assert.equal(
    (await cache.get('index', () => Promise.resolve(Buffer.alloc(0)))).length,
    0,
  );
  assert.equal(
    (
      await cache.get('index', () => Promise.resolve(Buffer.from('fresh')))
    ).toString(),
    'fresh',
  );
  for (let i = 0; i < 64; i++) await read(String(i), 'abc');
  assert.notEqual(await read('one', 'abc'), one);
});

test('the source read cache retains at most 16 MiB of completed bytes', async () => {
  const cache = new SourceReads();
  const read = (n) =>
    cache.get(String(n), () => Promise.resolve(Buffer.alloc(4 * 1024 * 1024)));
  const oldest = await read(0);
  for (let i = 1; i < 4; i++) await read(i);
  assert.equal(await read(0), oldest);
  const second = await read(1);
  await read(2);
  await read(3);
  await read(4);
  assert.notEqual(await read(0), oldest);
  assert.notEqual(await read(1), second);
});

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
      assert.equal(cropped[25], gray);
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
      assert.equal(overlay[25], rgb);
      assert.equal(requests, warm);
      console.log(
        'Rendered 1000 × 600 twice, with text and overlay.',
        requests,
        'source reads.',
      );
    },
  );
}

test('a zoomed crop of a scan matches the whole sheet at that zoom', async (t) => {
  const canvas = createCanvas(1200, 800);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 1200, 800);
  for (let i = 0; i < 150; i++) {
    ctx.beginPath();
    ctx.moveTo((i * 97) % 1200, 0);
    ctx.lineTo((i * 61) % 1200, 800);
    ctx.stroke();
  }
  const scans = {
    DCTDecode: ['DeviceRGB', await canvas.encode('jpeg', 90)],
    JPXDecode: [
      'DeviceGray',
      readFileSync(new URL('../../tests/fixtures/scan.jp2', import.meta.url)),
    ],
  };
  for (const [filter, [space, scan]] of Object.entries(scans)) {
    const form = 'q 600 0 0 400 0 0 cm /Scan Do Q';
    const bytes = pdfFile([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [50 20 650 420] /Resources << /XObject << /Form 5 0 R >> >> /Contents 4 0 R >>',
      '<< /Length 29 >>\nstream\nq 1 0 0 1 50 20 cm /Form Do Q\nendstream',
      `<< /Type /XObject /Subtype /Form /BBox [0 0 600 400] /Resources << /XObject << /Scan 6 0 R >> >> /Length ${form.length} >>\nstream\n${form}\nendstream`,
      `<< /Type /XObject /Subtype /Image /Width 1200 /Height 800 /ColorSpace /${space} /BitsPerComponent 8 /Filter [/ASCIIHexDecode /${filter}] /Length ${scan.length * 2} >>\nstream\n${scan.toString('hex')}\nendstream`,
    ]);
    const worker = new Worker(new URL('./build/engine.mjs', import.meta.url));
    t.after(() => worker.terminate());
    const draw = async (bounds, dimension) => {
      const png = await new Promise((resolve, reject) => {
        const receive = (reply) => {
          if (reply.range) {
            const { begin, end } = reply.range;
            provide(reply.range, bytes.subarray(begin, end));
            return;
          }
          worker.off('message', receive);
          if (reply.error) reject(new Error(reply.error));
          else resolve(Buffer.from(reply.bytes));
        };
        worker.on('message', receive);
        worker.postMessage({
          task: {
            kind: 'image',
            mode: 'plan',
            sheet: { ...sheet, width: 600, height: 400 },
            bounds,
            dimension,
          },
          size: bytes.length,
        });
      });
      const image = await loadImage(png);
      const context = createCanvas(image.width, image.height).getContext('2d');
      context.drawImage(image, 0, 0);
      return context;
    };
    const whole = await draw({ x: 0, y: 0, width: 600, height: 400 }, 1200);
    const crop = await draw({ x: 200, y: 100, width: 100, height: 75 }, 200);
    assert.ok(
      Buffer.from(crop.getImageData(0, 0, 200, 150).data).equals(
        Buffer.from(whole.getImageData(400, 200, 200, 150).data),
      ),
      filter,
    );
  }
});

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

test('crops of a scan are the same from a used thread as from a new one', async (t) => {
  const canvas = createCanvas(2400, 1600);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 2400, 1600);
  for (let i = 0; i < 300; i++) {
    ctx.strokeStyle = `hsl(${i * 37}, 90%, 40%)`;
    ctx.beginPath();
    ctx.moveTo((i * 97) % 2400, 0);
    ctx.lineTo((i * 61) % 2400, 1600);
    ctx.stroke();
  }
  const jpeg = await canvas.encode('jpeg', 90);
  const contents =
    'q 600 0 0 400 0 0 cm /Scan Do Q q 200 0 0 100 300 200 cm /Scan Do Q\n';
  const pdf = pdfFile([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${contents.length} >>\nstream\n${contents}endstream`,
    `<< /Type /XObject /Subtype /Image /Width 2400 /Height 1600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] /Length ${jpeg.length * 2} >>\nstream\n${jpeg.toString('hex')}\nendstream`,
  ]);
  const thread = () => {
    const worker = new Worker(new URL('./build/engine.mjs', import.meta.url));
    t.after(() => worker.terminate());
    return ([x, y, width, height, dimension]) =>
      new Promise((resolve, reject) => {
        const receive = (reply) => {
          if (reply.range) {
            const { begin, end } = reply.range;
            provide(reply.range, pdf.subarray(begin, end));
            return;
          }
          worker.off('message', receive);
          if (reply.error) reject(new Error(reply.error));
          else resolve(Buffer.from(reply.bytes));
        };
        worker.on('message', receive);
        worker.postMessage({
          task: {
            kind: 'image',
            mode: 'plan',
            sheet: { ...sheet, width: 600, height: 400 },
            bounds: { x, y, width, height },
            dimension,
          },
          size: pdf.length,
        });
      });
  };
  // Large crops decode the scan in full and small ones at a reduced size.
  const crops = [
    [0, 0, 600, 400, 1250],
    [250, 100, 300, 200, 300],
    [250, 100, 300, 200, 900],
    [100, 50, 60, 40, 300],
  ];
  const fresh = await Promise.all(crops.map((crop) => thread()(crop)));
  const used = thread();
  for (let i = 0; i < 8; i++)
    assert.ok((await used(crops[i % 4])).equals(fresh[i % 4]), `crop ${i}`);
});
