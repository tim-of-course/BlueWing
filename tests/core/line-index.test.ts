import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Sheet } from '../../src/core/types';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import {
  indexLines,
  queryLines,
  type LineIndex,
} from '../../src/pdf/vector-lines';
import { pathsPdf } from '../browser/pdf-fixtures';

const check = () => {};
const open = (contents: string[], form?: string) =>
  PdfiumDocument.open({ bytes: pathsPdf(contents, form) }, check, check, check);
/** Load a page and hand its native handle to a scan. */
async function page(
  document: PdfiumDocument,
  sheet: Sheet,
  run: (scan: (check: () => void, heap?: object) => LineIndex) => void,
) {
  const { fn } = document.runtime;
  const load = fn.EPDFDoc_StartLoadPageByObjectNumber;
  let handle: ReturnType<typeof load> | undefined;
  fn.EPDFDoc_StartLoadPageByObjectNumber = (...args) =>
    (handle = load(...args));
  // The document keeps this page open for the next request.
  await document.text(sheet, check);
  fn.EPDFDoc_StartLoadPageByObjectNumber = load;
  const native = handle;
  assert.ok(native);
  run((check, heap = document.heap) =>
    indexLines({ runtime: document.runtime, heap }, native, sheet, check),
  );
}
function random(seed: number) {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}
function path(next: () => number) {
  const at = () => `${(next() * 900).toFixed(2)} ${(next() * 700).toFixed(2)}`;
  let value = `${at()} m`;
  for (let i = next() * 12; i > 0; i--) {
    const kind = next();
    value +=
      kind < 0.6
        ? ` ${at()} l`
        : kind < 0.7
          ? ` ${at()} ${at()} ${at()} c`
          : kind < 0.8
            ? ' h'
            : kind < 0.9
              ? ` ${at()} m`
              : ` ${at()} 40 30 re`;
  }
  return `${value} ${['S', 's', 'f', 'B', 'W n'][Math.floor(next() * 5)] ?? 'S'}`;
}

void test('lines are read exactly through nested transforms, curves and closed paths', async () => {
  const document = await open(
    [
      '10 20 m 110 20 l 110 70 l h S 0 0 m 1 1 2 2 9 9 c 9 19 l S 5 5 m 6 6 l f q 2 0 0 2 100 50 cm /X Do Q',
    ],
    '1 0 0 1 10 0 cm 0 0 m 20 5 l S',
  );
  const [sheet] = await document.import('asset', 'Plan', check);
  assert.ok(sheet);
  await page(document, sheet, (scan) => {
    assert.deepEqual(scan(check), {
      values: Float64Array.of(
        ...[10, 780, 110, 780],
        ...[110, 780, 110, 730],
        ...[110, 730, 10, 780],
        ...[9, 791, 9, 781],
        ...[120, 750, 160, 740],
      ),
      scanLimited: false,
    });
  });
});

void test('a module without the exports, or with moved memory, gives the same lines', async () => {
  const next = random(7);
  const contents = Array.from({ length: 40 }, () =>
    Array.from({ length: next() * 60 }, () =>
      next() < 0.2
        ? `q ${(next() * 2 - 1).toFixed(3)} 0.2 -0.3 ${next().toFixed(3)} 9 9 cm ${path(next)} /X Do Q`
        : path(next),
    ).join('\n'),
  );
  // Reach the segment limit in the middle of a path.
  contents.push(`0 0 m ${'5 9 l 7 1 l 2 2 l h '.repeat(67_000)} S`);
  const document = await open(contents, path(next));
  const { mem } = document.runtime;
  let limited = 0,
    grown = 0;
  for (const sheet of await document.import('asset', 'Plan', check))
    await page(document, sheet, (scan) => {
      const { wasmExports } = document.heap;
      assert.ok(wasmExports);
      let expectedChecks = 0,
        checks = 0;
      const expected = scan(() => expectedChecks++, {});
      const own = scan(() => checks++);
      assert.deepEqual(own, expected);
      assert.equal(checks, expectedChecks);
      const lacking = {
        HEAP32: document.heap.HEAP32,
        HEAPF32: document.heap.HEAPF32,
        wasmExports: { ...wasmExports, FPDFPathSegment_GetClose: undefined },
      };
      assert.deepEqual(scan(check, lacking), expected);
      if (!expected.scanLimited) return;
      limited++;
      const views = document.heap.HEAPU8;
      let calls = 0;
      const moved = scan(() => {
        if (++calls === 3) mem.free(mem.alloc(views.length));
      });
      if (document.heap.HEAPU8 !== views) grown++;
      assert.deepEqual(moved, expected);
    });
  assert.deepEqual([limited, grown], [1, 1]);
});

void test('a cancelled scan frees its memory and keeps nothing', async () => {
  const document = await open([`0 0 m ${'5 9 l 7 1 l '.repeat(2000)} S`]);
  const [sheet] = await document.import('asset', 'Plan', check);
  assert.ok(sheet);
  const { mem } = document.runtime;
  const alloc = mem.alloc.bind(mem),
    free = mem.free.bind(mem);
  let held = 0;
  mem.alloc = (size) => {
    held++;
    return alloc(size);
  };
  mem.free = (pointer) => {
    held--;
    free(pointer);
  };
  await page(document, sheet, (scan) => {
    let checks = 0;
    assert.throws(
      () =>
        scan(() => {
          if (++checks === 4) throw new Error('cancelled');
        }),
      /cancelled/,
    );
    assert.equal(checks, 4);
    assert.equal(held, 0);
    assert.equal(scan(check).values.length, 4000 * 4);
  });
});

void test('a dropped line index is read again with the same answer', async () => {
  // Each index takes 3.2 MB of the 12 MiB that a PDF keeps.
  const content = `0 0 m ${'5 9 l 7 1 l '.repeat(50_000)} S`;
  const document = await open([content, content, content, content]);
  const sheets = await document.import('asset', 'Plan', check);
  const { mem } = document.runtime;
  const alloc = mem.alloc.bind(mem);
  let scans = 0;
  mem.alloc = (size) => {
    if (size === 24) scans++;
    return alloc(size);
  };
  const query = (index: number) =>
    document.lines(
      sheets[index] ?? assert.fail(),
      {
        bounds: { x: 0, y: 795, width: 6, height: 5 },
        axis: 'any',
        minLength: 1,
        limit: 3,
      },
      check,
    );
  const expected = await query(0);
  assert.equal(expected.matched, 100_000);
  for (const index of [0, 1, 2, 0]) await query(index);
  assert.equal(scans, 3);
  // The fourth sheet replaces the one used longest ago.
  await query(3);
  for (const index of [2, 0, 3]) await query(index);
  assert.equal(scans, 4);
  assert.deepEqual(await query(1), expected);
  assert.equal(scans, 5);
});

void test('a crop finds strokes that cross it, touch it or lie flat on its edge', () => {
  const inside = [
    [0, 0, 300, 300],
    [100, 50, 100, 250],
    [50, 200, 100, 200],
    [120, 130, 140, 130],
  ];
  const outside = [
    [0, 150, 99, 150],
    [201, 0, 201, 300],
    [0, 190, 110, 310],
    [0, 99, 300, 99],
    [150, 201, 150, 300],
  ];
  const { segments, matched } = queryLines(
    {
      values: Float64Array.of(...[...outside, ...inside].flat()),
      scanLimited: false,
    },
    {
      bounds: { x: 100, y: 100, width: 100, height: 100 },
      axis: 'any',
      minLength: 1,
      limit: 10,
    },
    check,
  );
  assert.equal(matched, inside.length);
  assert.deepEqual(new Set(segments.map(String)), new Set(inside.map(String)));
});
