import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  emptyConstructionContext,
  resolveConstruction,
} from '../../src/core/applied-assemblies';
import { createProject } from '../../src/core/geometry';
import {
  inspectReview,
  reviewDependencies,
  reviewFingerprint,
  type SourceReference,
} from '../../src/core/review';
import type { Project, WallTemplate } from '../../src/core/types';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

const member = { materialId: 'stud', width: 0.125, depth: 0.25 };
const wallTemplate: WallTemplate = {
  baseElevation: 0,
  height: 9,
  studSpacing: 1.5,
  stud: member,
  track: { ...member, materialId: 'track' },
  finishes: [
    {
      id: 'front',
      materialId: 'board',
      face: 'front',
      layers: 1,
      board: { width: 4, length: 12, hangDirection: 'horizontal' },
    },
    {
      id: 'back',
      materialId: 'batt',
      face: 'back',
      layers: 1,
      battProduct: 'R-11 unfaced 16 x 96',
    },
  ],
};

/** One wall per path. The second shares a corner owned by the first. */
function fixture(count = 2): Project {
  const project = createProject('Review', 'review-project');
  project.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'pdf',
    pageIndex: 0,
    width: 1000,
    height: 1000,
    calibration: { feetPerUnit: 0.5 },
  };
  const paths = Array.from({ length: count }, (_, i) => `g${String(i)}`);
  for (const [i, id] of paths.entries())
    project.geometries[id] = {
      id,
      name: `Wall "${id}"`,
      sheetId: 's',
      kind: 'path',
      points: [
        { x: 0, y: i },
        { x: 40.25, y: i },
      ],
    };
  project.geometries.room = {
    id: 'room',
    name: 'Room',
    sheetId: 's',
    kind: 'area',
    points: [
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: 40, y: 40 },
    ],
  };
  project.recipes.wall = {
    id: 'wall',
    name: 'Partition',
    geometryKinds: ['path'],
    inputs: [],
    outputs: [],
    wallTemplate,
  };
  project.recipes.ceiling = {
    id: 'ceiling',
    name: 'Drywall ceiling',
    geometryKinds: ['area'],
    inputs: [],
    outputs: [],
    ceilingTemplate: {
      elevation: 9,
      materialId: 'board',
      layers: 1,
      board: { width: 4, length: 12 },
    },
  };
  project.recipes.track = {
    id: 'track',
    name: 'Track run',
    geometryKinds: ['path'],
    inputs: [],
    outputs: [],
    materialTemplate: { kind: 'path-surface', height: 4 } as never,
  };
  project.groups.walls = { id: 'walls', name: 'Walls', geometryIds: paths };
  project.groups.rooms = { id: 'rooms', name: 'Rooms', geometryIds: ['room'] };
  const joint = { id: 'j', distance: 0, kind: 'corner' as const, count: 1 };
  project.assignments.walls = {
    id: 'walls',
    groupId: 'walls',
    recipeId: 'wall',
    inputs: {},
    allowances: {},
    geometryDetails: {
      g0: { id: 'w0', wall: { levelId: 'ground', conditions: [joint] } },
      g1: {
        id: 'w1',
        wall: { conditions: [{ ...joint, ownerWallId: 'w0' }] },
      },
    },
  };
  project.assignments.rooms = {
    id: 'rooms',
    groupId: 'rooms',
    recipeId: 'ceiling',
    inputs: {},
    allowances: {},
  };
  project.assignments.tracks = {
    id: 'tracks',
    groupId: 'walls',
    recipeId: 'track',
    inputs: {},
    allowances: {},
  };
  project.construction = {
    ...emptyConstructionContext(),
    openings: {
      door: {
        id: 'door',
        wallId: 'w0',
        distance: 2,
        width: 3,
        sill: 0,
        height: 7,
        jambCount: 1,
        headerId: 'head',
      },
    },
    headers: { head: { id: 'head', name: 'Head', components: [] } },
    levels: { ground: { id: 'ground', name: 'Ground', elevation: 0 } },
    placements: {
      p: {
        id: 'p',
        sheetId: 's',
        pageOrigin: { x: 0, y: 0 },
        worldOffset: { x: 0, y: 0, z: 0 },
        rotation: 0,
      },
    },
  };
  project.review = {
    marks: {},
    snippets: {
      detail: {
        id: 'detail',
        name: 'Detail',
        sheetId: 's',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        sources: [{ kind: 'wall', id: 'w0' }],
        geometryIds: ['g0'],
        annotations: [],
        note: 'Checked',
      },
    },
  };
  return project;
}

const wall = { kind: 'wall', id: 'w1' } as const;
const ceiling = { kind: 'ceiling', id: 'rooms/room' } as const;

function review(project: Project, target: SourceReference) {
  required(project.review).marks[target.id] = {
    id: target.id,
    target,
    status: 'reviewed',
    note: '',
    fingerprint: reviewFingerprint(project, target),
  };
}
const statuses = (project: Project) =>
  Object.fromEntries(
    inspectReview(project).marks.map((mark) => [mark.id, mark.effectiveStatus]),
  );

void test('saved review fingerprints keep their exact text', () => {
  const project = fixture();
  const digest = (target: SourceReference) =>
    createHash('sha256')
      .update(reviewFingerprint(project, target))
      .digest('hex')
      .slice(0, 16);
  // Projects store this text. A different digest marks saved work as changed.
  assert.deepEqual(
    [
      digest(wall),
      digest(ceiling),
      digest({ kind: 'opening', id: 'door' }),
      digest({ kind: 'geometry', id: 'g0' }),
      digest({ kind: 'header', id: 'head' }),
      digest({ kind: 'assembly', id: 'wall' }),
    ],
    [
      '11d654c887152b8b',
      'be0782801a98c519',
      'f1dc11004b731cb1',
      '0d3b83177e93968f',
      '9d855e799b37b636',
      'fe26f91d68406a96',
    ],
  );
  const read = reviewDependencies(project);
  assert.equal(read(wall), reviewFingerprint(project, wall));
  assert.equal(read({ kind: 'wall', id: 'gone' }), null);
});

void test('every review dependency flags the reviewed item as changed', () => {
  const original = fixture();
  review(original, wall);
  review(original, ceiling);
  assert.deepEqual(statuses(original), {
    w1: 'reviewed',
    'rooms/room': 'reviewed',
  });
  const edits: [string, SourceReference, (project: Project) => void][] = [
    ['trace', wall, (p) => (required(p.geometries.g1?.points[0]).x = 1)],
    ['trace name', wall, (p) => (required(p.geometries.g1).name = 'New')],
    ['owner trace', wall, (p) => (required(p.geometries.g0?.points[0]).x = 1)],
    [
      'sheet scale',
      wall,
      (p) => (required(p.sheets.s).calibration = { feetPerUnit: 1 }),
    ],
    [
      'placement',
      wall,
      (p) => (required(p.construction?.placements.p).rotation = 1),
    ],
    [
      'level',
      wall,
      (p) => (required(p.construction?.levels.ground).elevation = 1),
    ],
    [
      'opening',
      wall,
      (p) => (required(p.construction?.openings.door).width = 4),
    ],
    [
      'header',
      wall,
      (p) => (required(p.construction?.headers.head).name = 'New'),
    ],
    [
      'junction',
      wall,
      (p) =>
        (required(
          p.assignments.walls?.geometryDetails?.g0?.wall?.conditions?.[0],
        ).count = 2),
    ],
    [
      'assembly',
      wall,
      (p) => (required(p.recipes.wall?.wallTemplate).height = 10),
    ],
    [
      'assignment',
      wall,
      (p) => (required(p.assignments.walls).wallOverrides = { height: 10 }),
    ],
    [
      'object inputs',
      wall,
      (p) =>
        (required(p.assignments.walls).geometryInputs = { g1: { height: 1 } }),
    ],
    [
      'direction',
      wall,
      (p) => (required(p.assignments.walls).direction = 'deduct'),
    ],
    [
      'other material',
      wall,
      (p) => (required(p.recipes.track).name = 'New track'),
    ],
    [
      'removed assignment',
      wall,
      (p) => Reflect.deleteProperty(p.assignments, 'tracks'),
    ],
    ['stud sizes', wall, (p) => (p.standardSizes.studLengths = [12])],
    ['track sizes', wall, (p) => (p.standardSizes.trackLengths = [8])],
    ['sheet sizes', wall, (p) => p.standardSizes.sheets.splice(3, 1)],
    [
      'batt coverage',
      wall,
      (p) => (required(p.standardSizes.batts[0]).coverage = 1),
    ],
    [
      'special orders',
      wall,
      (p) => (p.allowSpecialOrderStuds = !p.allowSpecialOrderStuds),
    ],
    [
      'special order minimum',
      wall,
      (p) => (p.standardSizes.specialOrderMinimum = 5),
    ],
    [
      'evidence',
      wall,
      (p) => (required(p.review?.snippets.detail).note = 'New'),
    ],
    [
      'boundary',
      ceiling,
      (p) => (required(p.geometries.room?.points[0]).x = 1),
    ],
    [
      'ceiling sheet stock',
      ceiling,
      (p) => p.standardSizes.sheets.splice(3, 1),
    ],
  ];
  for (const [name, target, edit] of edits) {
    const project = structuredClone(original);
    edit(project);
    assert.equal(statuses(project)[target.id], 'changed', name);
    assert.notEqual(
      reviewFingerprint(project, target),
      original.review?.marks[target.id]?.fingerprint,
      name,
    );
  }
  const unrelated = structuredClone(original);
  required(unrelated.standardSizes.batts[1]).coverage = 1;
  unrelated.notes = 'New';
  assert.equal(statuses(unrelated).w1, 'reviewed');
});

void test('a saved fingerprint matches only as a whole', () => {
  const project = fixture();
  review(project, wall);
  const mark = required(project.review?.marks.w1);
  const saved = required(mark.fingerprint);
  for (const text of [
    undefined,
    '',
    '[',
    saved.slice(0, -1),
    saved + ' ',
    saved + ']',
    saved.replace('"w0"', '"w9"'),
    saved.slice(0, -2) + 'x]',
  ]) {
    if (text === undefined) delete mark.fingerprint;
    else mark.fingerprint = text;
    assert.equal(statuses(project).w1, 'changed');
  }
  mark.fingerprint = saved;
  assert.equal(statuses(project).w1, 'reviewed');
});

void test('review reads a shared assembly a fixed number of times', () => {
  const reads = (count: number) => {
    const project = fixture(count);
    for (const id of Object.keys(resolveConstruction(project).walls))
      review(project, { kind: 'wall', id });
    let reads = 0;
    Object.defineProperty(required(project.recipes.wall), 'name', {
      enumerable: true,
      get: () => {
        reads++;
        return 'Partition';
      },
    });
    const result = inspectReview(project);
    assert.ok(result.marks.every((m) => m.effectiveStatus === 'reviewed'));
    return reads;
  };
  assert.equal(reads(40), reads(4));
});

void test('read-only construction shares settings without exposing project records', () => {
  const project = fixture();
  const assignment = required(project.assignments.walls);
  required(assignment.geometryDetails?.g0).wall = {
    levelId: 'ground',
    height: null,
    stud: { stockLength: 10 },
    finishes: [],
  };
  assignment.geometryDetails = { ...assignment.geometryDetails, g1: {} };
  const data = resolveConstruction(project, 'read');
  assert.deepEqual(data, resolveConstruction(project));
  const first = required(data.walls.w0);
  const second = required(data.walls['walls/g1']);
  assert.equal(first.track, second.track);
  assert.notEqual(first.stud, second.stud);
  const template = required(project.recipes.wall?.wallTemplate);
  assert.notEqual(second.stud, template.stud);
  assert.notEqual(
    first.finishes,
    required(assignment.geometryDetails.g0).wall?.finishes,
  );
});
