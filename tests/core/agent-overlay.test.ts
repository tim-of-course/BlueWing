import assert from 'node:assert/strict';
import { test } from 'node:test';
import { overlayReader } from '../../src/cloud/jobs';
import { fixture } from '../fixtures/quantity-project';

void test('agent crops keep crossing lines, encompassing areas and just-outside marker rings', () => {
  const project = fixture();
  project.geometries.line = {
    id: 'line',
    name: 'Edge',
    kind: 'path',
    sheetId: 's',
    points: [
      { x: 10, y: 50 },
      { x: 90, y: 50 },
    ],
  };
  project.geometries.area = {
    id: 'area',
    name: 'Floor',
    kind: 'area',
    sheetId: 's',
    points: [
      { x: 1, y: 1 },
      { x: 99, y: 1 },
      { x: 99, y: 99 },
      { x: 1, y: 99 },
    ],
  };
  project.geometries.border = {
    id: 'border',
    name: 'Marker',
    kind: 'count',
    sheetId: 's',
    points: [{ x: 44.95, y: 50 }],
  };
  const paint = overlayReader(project);
  const options = {
    sheetId: 's',
    mode: 'combined' as const,
    highlightIds: ['g', 'border', 'area'],
  };
  const inner = paint(options, { x: 45, y: 45, width: 10, height: 10 }, 1000);
  assert.deepEqual(
    inner.geometries.map((g) => g.id),
    ['line', 'area', 'border'],
  );
  assert.deepEqual(
    inner.highlights.map((g) => g.id),
    ['area', 'border'],
  );
  assert.deepEqual(Object.keys(inner.colors), ['line', 'area', 'border']);
  const top = paint(options, { x: 0, y: 0, width: 10, height: 10 }, 1000);
  assert.deepEqual(
    top.geometries.map((g) => g.id),
    ['g', 'area'],
  );
  assert.equal(top.colors.g?.length, 1);
  assert.deepEqual(paint({ ...options, mode: 'plan' }).geometries, []);
  assert.deepEqual(
    paint({ ...options, categories: ['Acoustical ceilings'] }).geometries.map(
      (g) => g.id,
    ),
    ['g'],
  );
  assert.deepEqual(
    paint({ ...options, categories: [null] }).geometries.map((g) => g.id),
    ['line', 'area', 'border'],
  );
});

void test('small combined crops do not copy thousands of distant traces', () => {
  const project = fixture();
  for (let i = 0; i < 3000; i++) {
    const id = 'w' + String(i);
    const y = i / 30;
    project.geometries[id] = {
      id,
      name: 'Wall',
      kind: 'path',
      sheetId: 's',
      points: [
        { x: 10, y },
        { x: 90, y },
      ],
    };
  }
  const paint = overlayReader(project);
  const options = { sheetId: 's', mode: 'combined' as const };
  const whole = JSON.stringify(paint(options));
  const detail = JSON.stringify(
    paint(options, { x: 50, y: 20, width: 1, height: 1 }, 1000),
  );
  assert.ok(detail.length * 60 < whole.length);
});
