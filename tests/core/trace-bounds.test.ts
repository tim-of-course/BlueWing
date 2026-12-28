import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nearTrace } from '../../src/components/canvas/trace-layer';
import { distance, hitTestGeometry } from '../../src/core/geometry';
import { ProjectSession } from '../../src/core/session';
import { companySizes } from '../../src/core/standard-sizes';
import type { CommandCall, Geometry, Point } from '../../src/core/types';

void test('saved trace bounds match the current shape after edits, undo, scale and alignment', async () => {
  let seed = 7;
  const random = () =>
    (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
  const shape = (id: string): Geometry => {
    const x = random() * 500,
      y = random() * 500;
    return {
      id,
      name: id,
      sheetId: 's',
      kind: (['path', 'area', 'count'] as const)[
        Math.floor(random() * 3)
      ] as Geometry['kind'],
      points: Array.from({ length: 5 }, (_, i) => ({
        x: x + (20 + 15 * random()) * Math.cos(i * 1.2),
        y: y + (20 + 15 * random()) * Math.sin(i * 1.2),
      })),
    };
  };
  const session = new ProjectSession({
    takeoffs: { main: { id: 'main', name: 'Main', kind: 'main', owned: {} } },
    annotations: {},
    formatVersion: 10,
    allowSpecialOrderStuds: true,
    standardSizes: companySizes(),
    id: 'project',
    name: 'Bounds',
    revision: 0,
    sheets: {
      s: {
        id: 's',
        name: 'Plan',
        assetId: 'asset',
        pageIndex: 0,
        width: 600,
        height: 600,
        rotation: 0,
      },
    },
    geometries: Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [
        `g${String(i)}`,
        shape(`g${String(i)}`),
      ]),
    ),
    groups: {},
    recipes: {},
    assignments: {},
  });
  const run = (call: CommandCall) =>
    session.dispatch({ ...call, ...session.observation, origin: 'cli' });
  let checked = 0;
  const check = () => {
    for (const item of Object.values(session.workspaceView().geometries)) {
      // A record that cannot change cannot outlive its bounds.
      assert(Object.isFrozen(item) && Object.isFrozen(item.points));
      assert(item.points.every((point) => Object.isFrozen(point)));
      const corner = item.points[0] as Point;
      for (const at of [
        { x: random() * 600, y: random() * 600 },
        { x: corner.x + 8 * random(), y: corner.y },
      ]) {
        const hit =
          hitTestGeometry(item, at, 7) ||
          item.points.some((point) => distance(point, at) <= 7);
        if (hit) assert(nearTrace(item, at, 7));
        assert.equal(nearTrace(item, at, 7), nearTrace({ ...item }, at, 7));
        checked++;
      }
    }
  };
  check();
  for (let step = 0; step < 150; step++) {
    const ids = Object.keys(session.workspaceView().geometries);
    const id = ids[Math.floor(random() * ids.length)] ?? '';
    const calls: CommandCall[] = [
      { name: 'geometry.put', payload: { ...shape(id) } },
      { name: 'geometry.move', payload: { ids: [id], dx: 40, dy: -25 } },
      {
        name: 'geometry.copy',
        payload: { id, newId: `copy${String(step)}`, dx: 12, dy: 12 },
      },
      { name: 'geometry.delete', payload: { id } },
      {
        name: 'sheet.scale',
        payload: {
          id: 's',
          paper: { value: 0.25, unit: 'in' },
          real: { value: 1 + random(), unit: 'ft' },
        },
      },
      {
        name: 'construction.alignment.put',
        payload: { sheetId: 's', offset: { x: 3, y: 4 }, rotation: random() },
      },
    ];
    if (random() < 0.3 && session.canUndo)
      await run({ name: 'history.undo', payload: {} });
    else if (random() < 0.3 && session.canRedo)
      await run({ name: 'history.redo', payload: {} });
    else await run(calls[Math.floor(random() * calls.length)] as CommandCall);
    check();
  }
  assert(checked > 5000);
});
