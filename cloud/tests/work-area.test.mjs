import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { Problem } from '../src/common.ts';
import { checkWorkArea } from '../src/work.ts';

const sheet = { id: 'plan', width: 100, height: 100 };
const bounds = { x: 0, y: 0, width: 50, height: 50 };
const at = (id, x, sheetId = 'plan') => ({
  id,
  sheetId,
  points: [{ x, y: 10 }],
});
const row = (id, before, after) => ({
  collection: 'geometries',
  id,
  before,
  after,
});
const refusal = (records, work = { bounds }) => {
  try {
    checkWorkArea(work, sheet, { records });
  } catch (error) {
    assert.ok(error instanceof Problem);
    assert.equal(error.status, 409);
    return error;
  }
};
test('a refusal names every trace outside the area, once and in order', () => {
  const { message, details } = refusal([
    row('in', undefined, at('in', 10)),
    row('new', undefined, at('new', 60)),
    row('moved out', at('moved out', 10), at('moved out', 70)),
    row('moved in', at('moved in', 70), at('moved in', 10)),
    row('removed', at('removed', 80), undefined),
    row('both', at('both', 80), at('both', 90)),
    row('other sheet', undefined, at('other sheet', 10, 'b')),
    { collection: 'groups', id: 'g' },
  ]);
  assert.match(message, /^This trace belongs to another area\./);
  assert.deepEqual(details, {
    geometryId: 'new', // Clients written before the list read this one.
    geometryIds: [
      'new',
      'moved out',
      'moved in',
      'removed',
      'both',
      'other sheet',
    ],
    sheetId: 'plan',
    bounds,
  });
});
test('a long list is cut and counted', () => {
  const far = (n) =>
    Array.from({ length: n }, (_, i) => row('t' + i, undefined, at('t', 60)));
  const exact = refusal(far(100)).details;
  assert.equal(exact.geometryIds.length, 100);
  assert.equal(exact.total, undefined);
  const cut = refusal(far(101)).details;
  assert.equal(cut.geometryIds.length, 100);
  assert.equal(cut.geometryIds[0], cut.geometryId);
  assert.equal(cut.total, 101);
});
test('the first bad trace and the verdict match the old check', () => {
  // The rule before the list: stop at the first trace whose center is out.
  const old = (records) =>
    records.find((r) =>
      [r.before, r.after].some((t) => t && t.points[0].x >= 50),
    )?.id;
  for (let i = 0; i < 2000; i++) {
    const place = () =>
      Math.random() < 0.3 ? undefined : at('t', Math.random() * 60);
    const records = Array.from({ length: 1 + (i % 6) }, (_, k) =>
      row('t' + k, place(), place()),
    );
    assert.equal(refusal(records)?.details.geometryId, old(records));
  }
});
test('sheets stay out of reach, and work without an area is not checked', () => {
  const records = [
    row('far', undefined, at('far', 90)),
    { collection: 'sheets', id: 'plan' },
  ];
  assert.match(refusal(records).message, /cannot change a whole sheet/);
  assert.equal(refusal(records, {}), undefined);
});
