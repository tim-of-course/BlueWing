import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedPaths, mergeProjects } from '../../src/core/merge';
import type { Project } from '../../src/core/types';
import { fixture } from '../fixtures/quantity-project';

function sides() {
  const base = fixture();
  return {
    base,
    incoming: structuredClone(base),
    live: { ...structuredClone(base), revision: 4 },
  };
}
function trace(project: Project, id: string) {
  const source = project.geometries.g;
  assert.ok(source);
  project.geometries[id] = { ...source, id };
  project.groups.group?.geometryIds.push(id);
}

void test('one-sided changes combine field by field and ID lists merge', () => {
  const { base, incoming, live } = sides();
  const incomingGroup = incoming.groups.group;
  const liveGroup = live.groups.group;
  assert.ok(incomingGroup && liveGroup);
  incomingGroup.name = 'Ceiling grid';
  liveGroup.color = '#123456';
  trace(incoming, 'h');
  trace(live, 'k');
  live.name = 'Live name';
  const { project, conflicts } = mergeProjects(base, incoming, live);
  assert.deepEqual(conflicts, []);
  assert.equal(project.revision, 4);
  assert.equal(project.name, 'Live name');
  assert.deepEqual(project.groups.group, {
    id: 'group',
    name: 'Ceiling grid',
    color: '#123456',
    geometryIds: ['g', 'k', 'h'],
  });
  assert.ok(project.geometries.h && project.geometries.k);
  const merged = project.groups.group;
  assert.ok(merged);
  merged.name = 'Changed result';
  assert.equal(incomingGroup.name, 'Ceiling grid');
  assert.equal(liveGroup.name, 'Ceiling');
});

void test('ID list removals apply alongside additions from the other side', () => {
  const { base, incoming, live } = sides();
  const group = incoming.groups.group;
  assert.ok(group);
  group.geometryIds = [];
  trace(live, 'k');
  assert.deepEqual(
    mergeProjects(base, incoming, live).project.groups.group?.geometryIds,
    ['k'],
  );
});

void test('fields changed differently on both sides conflict', () => {
  const { base, incoming, live } = sides();
  const [incomingTrace, liveTrace] = [incoming.geometries.g, live.geometries.g];
  assert.ok(incomingTrace && liveTrace);
  incomingTrace.points = [{ x: 1, y: 1 }];
  liveTrace.points = [{ x: 2, y: 2 }];
  Reflect.deleteProperty(incoming.assignments, 'a');
  const liveAssignment = live.assignments.a;
  assert.ok(liveAssignment);
  liveAssignment.inputs = { cut: 3 };
  // The same change on both sides is not a conflict.
  incoming.name = live.name = 'Same name';
  const keep = mergeProjects(base, incoming, live);
  const paths = keep.conflicts.map((conflict) => conflict.path.join('.'));
  assert.deepEqual(paths.sort(), ['assignments.a', 'geometries.g.points']);
  assert.deepEqual(
    keep.conflicts.find((conflict) => conflict.path[0] === 'geometries'),
    {
      path: ['geometries', 'g', 'points'],
      base: [{ x: 0, y: 0 }],
      incoming: [{ x: 1, y: 1 }],
      live: [{ x: 2, y: 2 }],
    },
  );
  assert.equal(keep.project.name, 'Same name');
  assert.deepEqual(keep.project.geometries.g?.points, [{ x: 2, y: 2 }]);
  assert.ok(keep.project.assignments.a);
  const prefer = mergeProjects(base, incoming, live, true);
  assert.deepEqual(prefer.project.geometries.g?.points, [{ x: 1, y: 1 }]);
  assert.equal(prefer.project.assignments.a, undefined);
});

void test('ID-list merge keeps live order, then appends distinct incoming additions in order', () => {
  const { base, incoming, live } = sides();
  const start = base.groups.group,
    left = incoming.groups.group,
    right = live.groups.group;
  assert.ok(start && left && right);
  start.geometryIds = ['keep', 'remove-on-branch', 'remove-on-live'];
  left.geometryIds = ['common', 'left-2', 'remove-on-live', 'keep', 'left-1'];
  right.geometryIds = ['right', 'keep', 'common', 'remove-on-branch'];
  const merged = mergeProjects(base, incoming, live);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(merged.project.groups.group?.geometryIds, [
    'right',
    'keep',
    'common',
    'left-2',
    'left-1',
  ]);
});

void test('records created on both sides with one ID merge field by field', () => {
  const { base, incoming, live } = sides();
  trace(incoming, 'new');
  trace(live, 'new');
  assert.deepEqual(mergeProjects(base, incoming, live).conflicts, []);
  const liveTrace = live.geometries.new;
  assert.ok(liveTrace);
  liveTrace.name = 'Different';
  assert.deepEqual(
    mergeProjects(base, incoming, live).conflicts.map((c) => c.path),
    [['geometries', 'new', 'name']],
  );
});

void test('construction both sides added merges level by level', () => {
  const { base, incoming, live } = sides();
  const levels = (id: string) => ({
    openings: {},
    headers: {},
    levels: { [id]: { id, name: id, elevation: 0 } },
    placements: {},
  });
  assert.equal(base.construction, undefined);
  incoming.construction = levels('level-2');
  live.construction = levels('level-1');
  const { project, conflicts } = mergeProjects(base, incoming, live, true);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(Object.keys(project.construction?.levels ?? {}), [
    'level-1',
    'level-2',
  ]);
});

void test('changed paths list records, nested construction records and fields', () => {
  const before = fixture();
  before.construction = {
    openings: {},
    headers: {},
    levels: { floor: { id: 'floor', name: 'Floor', elevation: 0 } },
    placements: {},
  };
  const after = structuredClone(before);
  after.name = 'Renamed';
  Reflect.deleteProperty(after.assignments, 'a');
  trace(after, 'h');
  const level = after.construction?.levels.floor;
  assert.ok(level);
  level.elevation = 10;
  after.revision = 9;
  assert.deepEqual(
    changedPaths(before, after).sort((a, b) =>
      a.path.join('.').localeCompare(b.path.join('.')),
    ),
    [
      { path: ['assignments', 'a'], change: 'removed' },
      { path: ['construction', 'levels', 'floor'], change: 'modified' },
      { path: ['geometries', 'h'], change: 'added' },
      { path: ['groups', 'group'], change: 'modified' },
      { path: ['name'], change: 'modified' },
    ],
  );
});
