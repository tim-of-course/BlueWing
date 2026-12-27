import { test } from 'node:test';
import assert from 'node:assert/strict';
import { traceOverlaps } from '../../src/core/trace-overlap';
import type { Geometry } from '../../src/core/types';
const shape = (
  id: string,
  points: number[][],
  kind: Geometry['kind'] = 'path',
  sheetId = 's',
): Geometry => ({
  id,
  name: id,
  kind,
  sheetId,
  points: points.map(([x = 0, y = 0]) => ({ x, y })),
});
void test('shared endpoints and transverse crossings are safe, partial and reversed overlaps are flagged', () => {
  const walls = {
    a: shape('a', [
      [0, 0],
      [10, 0],
    ]),
    b: shape('b', [
      [5, 1],
      [5, 5],
    ]),
    c: shape('c', [
      [5, 8],
      [15, 28],
    ]),
  };
  const proposed = [
    shape('endpoint', [
      [10, 0],
      [11, 0],
    ]),
    shape('crossing', [
      [1, -5],
      [1, 5],
    ]),
    shape(
      'other sheet',
      [
        [0, 0],
        [10, 0],
      ],
      'path',
      's2',
    ),
    shape('partial', [
      [12, 0],
      [9, 0],
    ]),
    shape('vertical', [
      [5, 4],
      [5, -1],
    ]),
    shape('slope', [
      [10, 18],
      [8, 14],
    ]),
  ];
  const found = traceOverlaps(walls, proposed.slice(0, 3), new Set());
  assert.deepEqual(found, []);
  assert.deepEqual(traceOverlaps(walls, proposed.slice(3), new Set()), [
    { id: 'partial', other: 'a' },
    { id: 'vertical', other: 'b' },
    { id: 'slope', other: 'c' },
  ]);
  assert.equal(
    traceOverlaps(
      {},
      [
        walls.a,
        shape('split', [
          [10, 0],
          [3, 0],
          [0, 0],
        ]),
      ],
      new Set(),
    ).length,
    1,
  );
});
void test('counts sharing one point and areas with a shifted start are flagged, replaced records are excluded', () => {
  const existing = {
    count: shape(
      'count',
      [
        [1, 2],
        [2, 3],
      ],
      'count',
    ),
    area: shape(
      'area',
      [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      'area',
    ),
    moved: shape('moved', [
      [10, 0],
      [20, 0],
    ]),
  };
  const head = [
    shape(
      'a',
      [
        [4, 4],
        [4, 0],
        [0, 0],
        [0, 4],
      ],
      'area',
    ),
    shape(
      'b',
      [
        [12, 2],
        [1, 2],
      ],
      'count',
    ),
    shape('c', [
      [20, 0],
      [10, 0],
    ]),
  ];
  assert.deepEqual(traceOverlaps(existing, head, new Set(['moved'])), [
    { id: 'b', other: 'count' },
    { id: 'a', other: 'area' },
  ]);
});
