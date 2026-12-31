import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanRows } from '../../src/pdf/scan-detail';

// The halvings PDFium makes for a bitmap of this size.
const halvings = (scan: number[], width: number, rows: number, most = 3) => {
  const [w = 0, h = 0] = scan;
  const ratio = Math.min(Math.floor(w / width), Math.floor(h / rows));
  return Math.min(most, Math.floor(Math.log2(Math.max(1, ratio))));
};
const scan = (size: number[], jpeg: boolean, zoom = 1) => {
  const [width = 0, height = 0] = size;
  return { width, height, jpeg, across: width * zoom, down: height * zoom };
};
const crops: [number, number][] = [
  [1024, 683],
  [2100, 1400],
  [3600, 600],
  [4096, 2731],
];

test('zoomed JPEG crops get full detail up to 30 × 42 inches at 600 dpi', () => {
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

test('added rows and JPEG 2000 decodes stay within the limit, and no scan gets less detail', () => {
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
            assert
              .equal((rows - height) * width * 4)
              .toBeLessThanOrEqual(160e6);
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

test('a 200 dpi JPEG 2000 sheet gets full detail and a 300 dpi one half', () => {
  for (const [width, height] of crops.slice(0, 3)) {
    const small = [7200, 4800],
      large = [10800, 7200];
    const rows = (size: number[]) =>
      scanRows([scan(size, false)], width, height);
    expect(halvings(small, width, rows(small)), 0);
    assert.equal(halvings(large, width, rows(large)), 1);
  }
});

test('crops without a scan that needs more keep their bitmap', () => {
  assert.equal(scanRows([], 1024, 683), 683);
  assert.equal(scanRows([scan([7200, 4800], true, 1 / 7)], 1029, 686), 686);
  assert.equal(scanRows([scan([7200, 4800], true)], 4096, 2731), 2731);
});
