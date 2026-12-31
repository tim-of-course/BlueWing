import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { components, scanRows } from '../../src/pdf/scan-detail';

// The halvings PDFium makes for a bitmap of this size.
const halvings = (scan: number[], width: number, rows: number, most = 3) => {
  const [w = 0, h = 0] = scan;
  const ratio = Math.min(Math.floor(w / width), Math.floor(h / rows));
  return Math.min(most, Math.floor(Math.log2(Math.max(1, ratio))));
};
const scan = (size: number[], jpeg: boolean, zoom = 1, depth = 1) => {
  const [width = 0, height = 0] = size;
  return {
    width,
    height,
    jpeg,
    depth,
    across: width * zoom,
    down: height * zoom,
  };
};
const crops: [number, number][] = [
  [1024, 683],
  [2100, 1400],
  [3600, 600],
  [4096, 2731],
];

void test('zoomed JPEG crops get full detail up to 30 × 42 inches at 600 dpi', () => {
  for (const size of [
    [7200, 4800],
    [10800, 7200],
    [25200, 18000],
  ])
    for (const [width, height] of crops) {
      const rows = scanRows([scan(size, true)], width, height);
      assert.equal(halvings(size, width, rows), 0);
    }
});

void test('added rows and JPEG 2000 decodes stay within the limit, and no scan gets less detail', () => {
  for (const jpeg of [true, false])
    for (const size of [
      [7200, 4800],
      [10800, 7200],
      [43200, 28800],
      [60000, 60000],
    ])
      for (const zoom of [0.1, 0.3, 1, 4])
        for (const [width, height] of crops) {
          // A small JPEG beside the scan must not take it past its limit.
          for (const others of [[], [scan([9000, 9000], true, 4)]]) {
            const rows = scanRows(
              [scan(size, jpeg, zoom), ...others],
              width,
              height,
            );
            assert.ok((rows - height) * width * 4 <= 160e6);
            const most = jpeg ? 3 : 32;
            const before = halvings(size, width, height, most);
            const after = halvings(size, width, rows, most);
            assert.ok(after <= before);
            const [w = 0, h = 0] = size;
            if (!jpeg && after < before)
              assert.ok((w * h) / 4 ** after <= 40e6);
          }
        }
});

void test('a JPEG 2000 sheet gets the most detail whose decode can be kept', () => {
  const sheets: [number, number[], number][] = [
    [1, [7200, 4800], 0],
    [1, [10800, 7200], 1],
    [3, [5400, 3600], 0],
    [3, [7200, 4800], 1],
  ];
  for (const [width, height] of crops.slice(0, 2))
    for (const [depth, size, expected] of sheets) {
      const rows = scanRows([scan(size, false, 1, depth)], width, height);
      assert.equal(halvings(size, width, rows), expected);
    }
});

void test('crops without a scan that needs more keep their bitmap', () => {
  assert.equal(scanRows([], 1024, 683), 683);
  assert.equal(scanRows([scan([7200, 4800], true, 1 / 7)], 1029, 686), 686);
  assert.equal(scanRows([scan([7200, 4800], true)], 4096, 2731), 2731);
});

void test('a JPEG 2000 header gives its color components, or 3 when unreadable', () => {
  const gray = readFileSync(new URL('../fixtures/scan.jp2', import.meta.url));
  assert.equal(components(gray), 1);
  const color = Uint8Array.from(gray);
  color[gray.indexOf('ff4fff51', 0, 'hex') + 41] = 3;
  assert.equal(components(color), 3);
  assert.equal(components(gray.subarray(0, 60)), 3);
});
