import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  generateCeilingGrid,
  type CeilingGridInput,
} from '../../src/core/ceiling-grid';
import { polygonArea, pointInPolygon } from '../../src/core/geometry';
import type { Point } from '../../src/core/types';
import { memberFaces, surfaceFaces } from '../../src/three/scene';

const points = (values: [number, number][]): Point[] =>
  values.map(([x, y]) => ({ x: x, y: y }));

function fixture(width = 8, height = 8): CeilingGridInput {
  const spec = { width: 0.024, depth: 0.038 };
  return {
    id: 'ceiling',
    geometryId: 'room',
    boundary: points([
      [0, 0],
      [width, 0],
      [width, height],
      [0, height],
    ]),
    elevation: 9,
    system: '2x2',
    origin: { x: 0, y: 0 },
    rotation: 0,
    main: { ...spec, materialId: 'main', stockLength: 12 },
    crossTee4: { ...spec, materialId: 'tee-4' },
    crossTee2: { ...spec, materialId: 'tee-2' },
    wallAngle: { ...spec, materialId: 'angle', stockLength: 12 },
    tile: {
      materialId: 'tile',
      thickness: 0.016,
      wastePercent: 10,
      packageSize: 64,
    },
  };
}

function close(actual: number, expected: number) {
  assert.ok(
    Math.abs(actual - expected) < 1e-7,
    `${String(actual)} != ${String(expected)}`,
  );
}

function checked(input: CeilingGridInput) {
  const result = generateCeilingGrid(input);
  assert.equal(result.complete, true, JSON.stringify(result.diagnostics));
  for (const piece of result.pieces) {
    close(
      piece.cutLength,
      Math.hypot(
        piece.end.x - piece.start.x,
        piece.end.y - piece.start.y,
        piece.end.z - piece.start.z,
      ),
    );
    close(piece.start.z - piece.depth / 2, input.elevation);
    close(piece.end.z - piece.depth / 2, input.elevation);
    assert.ok(piece.cutLength > 0);
    assert.ok(
      piece.stockLength !== undefined &&
        piece.cutLength <= piece.stockLength + 1e-8,
    );
  }
  for (const surface of result.surfaces) {
    close(surface.area, polygonArea(surface.points));
    close(surface.area, surface.geometricArea);
    assert.ok(
      surface.points.every(
        (point) =>
          Math.abs(point.z - (surface.thickness ?? 0) / 2 - input.elevation) <
          1e-8,
      ),
    );
  }
  close(
    result.surfaces.reduce((sum, surface) => sum + surface.area, 0),
    polygonArea(input.boundary),
  );
  return result;
}

void test('2x2 grid emits independently countable members and 64 SF of actual tile footprints', () => {
  const result = checked(fixture());
  const count = (materialId: string) =>
    result.pieces.filter((piece) => piece.materialId === materialId).length;
  assert.equal(count('main'), 1);
  assert.equal(count('tee-4'), 6);
  assert.equal(count('tee-2'), 8);
  assert.equal(count('angle'), 4);
  assert.equal(result.surfaces.length, 16);
  for (const surface of result.surfaces) close(surface.area, 4);
  close(
    result.pieces.find((piece) => piece.materialId === 'main')?.cutLength ?? 0,
    8,
  );
  assert.deepEqual(generateCeilingGrid(fixture()), result);
});

void test('2x4 grid changes actual tile footprints and omits 2 ft cross tees', () => {
  const input = fixture();
  input.system = '2x4';
  delete input.crossTee2;
  const result = checked(input);
  assert.equal(result.surfaces.length, 8);
  assert.equal(
    result.pieces.filter((piece) => piece.materialId === 'tee-4').length,
    6,
  );
  assert.equal(
    result.pieces.filter((piece) => piece.role === 'ceiling-tee-2ft').length,
    0,
  );
  for (const surface of result.surfaces) close(surface.area, 8);
});

void test('ceiling elevation is the rendered finished underside for different member depths and tile thicknesses', () => {
  const input = fixture();
  input.main.depth = 0.08;
  input.crossTee4.depth = 0.06;
  assert.ok(input.crossTee2);
  input.crossTee2.depth = 0.03;
  input.wallAngle.depth = 0.02;
  const result = checked(input);
  for (const piece of result.pieces) {
    const vertices = memberFaces({
      ...piece,
      geometryId: input.geometryId,
    }).flatMap((face) => face.points);
    close(Math.min(...vertices.map((point) => point.z)), input.elevation);
    close(
      Math.max(...vertices.map((point) => point.z)),
      input.elevation + piece.depth,
    );
  }
  for (const surface of result.surfaces) {
    const vertices = surfaceFaces({
      ...surface,
      geometryId: input.geometryId,
      role: 'ceiling',
    }).flatMap((face) => face.points);
    close(Math.min(...vertices.map((point) => point.z)), input.elevation);
    close(
      Math.max(...vertices.map((point) => point.z)),
      input.elevation + (input.tile.thickness ?? 0),
    );
  }
  const measuredOnly = checked({
    ...input,
    tile: { materialId: 'unknown-thickness-tile' },
  });
  for (const surface of measuredOnly.surfaces) {
    assert.equal(surface.thickness, undefined);
    assert.ok(surface.points.every((point) => point.z === input.elevation));
  }
});

void test('border tiles and cross tees clip to the room, rather than keeping area-factor counts', () => {
  const result = checked(fixture(5, 7));
  assert.equal(result.surfaces.length, 12);
  const fourFoot = result.pieces.filter(
    (piece) => piece.materialId === 'tee-4',
  );
  const twoFoot = result.pieces.filter((piece) => piece.materialId === 'tee-2');
  assert.equal(fourFoot.length, 4);
  assert.equal(twoFoot.length, 6);
  assert.deepEqual(
    fourFoot.map((piece) => Math.round(piece.cutLength)).sort(),
    [3, 3, 4, 4],
  );
  assert.deepEqual(
    twoFoot.map((piece) => Math.round(piece.cutLength)).sort(),
    [1, 1, 2, 2, 2, 2],
  );
  close(
    result.surfaces.reduce((sum, surface) => sum + surface.area, 0),
    35,
  );
});

void test('mains and wall angle are segmented into explicit stock-limited pieces', () => {
  const result = checked(fixture(26, 8));
  assert.deepEqual(
    result.pieces
      .filter((piece) => piece.materialId === 'main')
      .map((piece) => Math.round(piece.cutLength)),
    [12, 12, 2],
  );
  const angles = result.pieces.filter((piece) => piece.materialId === 'angle');
  assert.equal(angles.length, 8);
  close(
    angles.reduce((sum, piece) => sum + piece.cutLength, 0),
    68,
  );
});

void test('concave boundaries do not create members or tiles across an excluded corner', () => {
  const input = fixture();
  input.boundary = points([
    [0, 0],
    [8, 0],
    [8, 4],
    [4, 4],
    [4, 8],
    [0, 8],
  ]);
  const result = checked(input);
  assert.equal(result.surfaces.length, 12);
  assert.equal(
    result.pieces.filter((piece) => piece.materialId === 'tee-4').length,
    4,
  );
  assert.equal(
    result.pieces.filter((piece) => piece.materialId === 'tee-2').length,
    6,
  );
  close(
    result.pieces
      .filter((piece) => piece.materialId === 'main')
      .reduce((sum, piece) => sum + piece.cutLength, 0),
    4,
  );
  for (const piece of result.pieces)
    assert.ok(
      pointInPolygon(
        {
          x: (piece.start.x + piece.end.x) / 2,
          y: (piece.start.y + piece.end.y) / 2,
        },
        input.boundary,
      ),
    );
});

void test('tile columns resume across a notch in order, including at the budget limit', () => {
  const input = fixture();
  input.boundary = points([
    [0, 0],
    [12, 0],
    [12, 8],
    [4, 8],
    [4, 16],
    [12, 16],
    [12, 24],
    [0, 24],
  ]);
  const { pieces, surfaces } = checked(input);
  const column = surfaces.filter((tile) =>
    tile.id.startsWith('ceiling/tile/4/'),
  );
  assert.deepEqual(
    column.map((tile) => tile.id),
    [0, 1, 2, 3, 8, 9, 10, 11].map((row) => `ceiling/tile/4/${String(row)}/0`),
  );
  assert.deepEqual(column[5]?.points, [
    { x: 8, y: 18, z: 9.008 },
    { x: 10, y: 18, z: 9.008 },
    { x: 10, y: 20, z: 9.008 },
    { x: 8, y: 20, z: 9.008 },
  ]);
  const limit = surfaces.findIndex((tile) => tile.id === 'ceiling/tile/4/10/0');
  const partial = generateCeilingGrid({
    ...input,
    maxElements: pieces.length + limit,
  });
  assert.equal(partial.diagnostics[0]?.code, 'generation-budget');
  assert.deepEqual(partial.surfaces, surfaces.slice(0, limit));
});

void test('a notch can split one tile cell into separate material patches without bridging the gap', () => {
  const input = fixture(2, 4);
  input.boundary = points([
    [0, 0],
    [2, 0],
    [2, 4],
    [1.25, 4],
    [1.25, 1],
    [0.75, 1],
    [0.75, 4],
    [0, 4],
  ]);
  const result = checked(input);
  const upperCell = result.surfaces.filter((surface) =>
    surface.id.includes('/tile/0/1/'),
  );
  assert.equal(upperCell.length, 2);
  for (const surface of upperCell) {
    assert.ok(
      surface.points.every((point) => point.x <= 0.75 + 1e-8) ||
        surface.points.every((point) => point.x >= 1.25 - 1e-8),
    );
    close(surface.area, 1.5);
  }
});

void test('a notch wall along part of a tile edge keeps every tile', () => {
  const input = fixture(12, 6);
  // The notch floor covers the middle of one tile edge and half of the next.
  input.boundary = points([
    [0, 0],
    [12, 0],
    [12, 6],
    [5, 6],
    [5, 2],
    [2.5, 2],
    [2.5, 6],
    [0, 6],
  ]);
  const result = checked(input);
  const tiles = (cell: string) =>
    result.surfaces
      .filter((tile) => tile.id.startsWith(`ceiling/tile/${cell}/`))
      .map((tile) => [tile.id, tile.area]);
  assert.deepEqual(tiles('1/0'), [['ceiling/tile/1/0/0', 4]]);
  assert.deepEqual(tiles('1/1'), [['ceiling/tile/1/1/0', 1]]);
  assert.deepEqual(tiles('2/1'), [['ceiling/tile/2/1/0', 2]]);
  assert.equal(result.surfaces.length, 18);

  // Both sides of the notch share the tile above its floor.
  input.boundary = points([
    [0, 0],
    [2, 0],
    [2, 4],
    [1.25, 4],
    [1.25, 2],
    [0.75, 2],
    [0.75, 4],
    [0, 4],
  ]);
  assert.deepEqual(
    checked(input).surfaces.map((tile) => [tile.id, tile.area]),
    [
      ['ceiling/tile/0/0/0', 4],
      ['ceiling/tile/0/1/0', 1.5],
      ['ceiling/tile/0/1/1', 1.5],
    ],
  );
});

void test('notched rooms on whole feet cover their exact area', () => {
  const shapes = (a: number, b: number): [number, number][][] => [
    // L
    [
      [0, 0],
      [12, 0],
      [12, b],
      [a, b],
      [a, 12],
      [0, 12],
    ],
    // U
    [
      [0, 0],
      [12, 0],
      [12, 12],
      [12 - a, 12],
      [12 - a, b],
      [a, b],
      [a, 12],
      [0, 12],
    ],
    // T
    [
      [a, 0],
      [12 - a, 0],
      [12 - a, b],
      [12, b],
      [12, 12],
      [0, 12],
      [0, b],
      [a, b],
    ],
    // Plus
    [
      [a, 0],
      [12 - a, 0],
      [12 - a, b],
      [12, b],
      [12, 12 - b],
      [12 - a, 12 - b],
      [12 - a, 12],
      [a, 12],
      [a, 12 - b],
      [0, 12 - b],
      [0, b],
      [a, b],
    ],
  ];
  const turn = (point: Point, rotation: number) => ({
    x: 40 + point.x * Math.cos(rotation) - point.y * Math.sin(rotation),
    y: 9 + point.x * Math.sin(rotation) + point.y * Math.cos(rotation),
  });
  for (const system of ['2x2', '2x4'] as const)
    for (const rotation of [0, 0.3])
      for (const offset of [0, 1])
        for (let a = 1; a < 6; a++)
          for (let b = 1; b < 6; b++)
            for (const shape of shapes(a, b)) {
              const boundary = points(shape).map((p) => turn(p, rotation));
              const input: CeilingGridInput = {
                ...fixture(),
                system,
                rotation,
                origin: turn({ x: offset, y: offset }, rotation),
                boundary,
              };
              const tiles = checked(input).surfaces;
              const reversed = checked({
                ...input,
                boundary: [...boundary].reverse(),
              }).surfaces;
              assert.deepEqual(
                reversed.map((tile) => tile.id),
                tiles.map((tile) => tile.id),
              );
            }
});

void test('rotation and translated grid origin preserve exact quantities and move generated geometry', () => {
  const original = fixture(5, 7);
  const expected = checked(original);
  const rotation = Math.PI / 5;
  const origin = { x: -10, y: 20 };
  const transform = (point: Point) => ({
    x: origin.x + point.x * Math.cos(rotation) - point.y * Math.sin(rotation),
    y: origin.y + point.x * Math.sin(rotation) + point.y * Math.cos(rotation),
  });
  const input = {
    ...original,
    rotation,
    origin,
    boundary: original.boundary.map(transform),
    elevation: 11,
  };
  const result = checked(input);
  assert.equal(result.pieces.length, expected.pieces.length);
  assert.equal(result.surfaces.length, expected.surfaces.length);
  for (const [index, piece] of result.pieces.entries())
    close(piece.cutLength, expected.pieces[index]?.cutLength ?? 0);
  const reverse = checked({
    ...input,
    boundary: [...input.boundary].reverse(),
  });
  close(
    reverse.surfaces.reduce((sum, surface) => sum + surface.area, 0),
    35,
  );
  assert.equal(reverse.pieces.length, result.pieces.length);
});

void test('grid origin changes border cuts and quantities while preserving room area', () => {
  const input = fixture();
  input.origin = { x: 1, y: 1 };
  const result = checked(input);
  assert.equal(
    result.pieces.filter((piece) => piece.materialId === 'main').length,
    2,
  );
  assert.equal(
    result.pieces.filter((piece) => piece.materialId === 'tee-4').length,
    12,
  );
  assert.equal(result.surfaces.length, 25);
});

void test('diagonal boundary clips polygons and grid lengths without rectangular fill', () => {
  const input = fixture();
  input.boundary = points([
    [0, 0],
    [8, 0],
    [0, 8],
  ]);
  const result = checked(input);
  close(
    result.surfaces.reduce((sum, surface) => sum + surface.area, 0),
    32,
  );
  assert.ok(result.surfaces.some((surface) => surface.points.length === 3));
});

void test('missing specifications and invalid boundaries do not invent geometry', () => {
  const missing = fixture();
  delete missing.crossTee2;
  for (const input of [
    missing,
    { ...fixture(), main: { ...fixture().main, width: 0 } },
    {
      ...fixture(),
      boundary: points([
        [0, 0],
        [8, 8],
        [8, 0],
        [0, 8],
      ]),
    },
  ]) {
    const result = generateCeilingGrid(input);
    assert.equal(result.complete, false);
    assert.equal(result.pieces.length, 0);
    assert.equal(result.surfaces.length, 0);
    assert.equal(result.diagnostics[0]?.code, 'invalid-ceiling-grid');
  }
});

void test('generation limit reports incomplete instead of silently presenting a complete ceiling', () => {
  const result = generateCeilingGrid({ ...fixture(), maxElements: 10 });
  assert.equal(result.complete, false);
  assert.ok(result.pieces.length + result.surfaces.length <= 10);
  assert.equal(result.diagnostics[0]?.code, 'generation-budget');
});
