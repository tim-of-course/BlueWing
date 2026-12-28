import assert from 'node:assert/strict';
import { test } from 'node:test';
import { navigatorGroups } from '../../src/components/navigator-groups';
import { createProject } from '../../src/core/geometry';
import type { Geometry, Project, Recipe } from '../../src/core/types';

const count = (id: string, sheetId: string): Geometry => ({
  id,
  sheetId,
  name: id,
  kind: 'count',
  points: [{ x: 1, y: 1 }],
});
const recipe = {
  id: 'recipe',
  geometryKinds: ['path'],
} as unknown as Recipe;

function example(): Project {
  const project = createProject('Navigator');
  for (const item of [count('a', 'one'), count('b', 'two'), count('c', 'two')])
    project.geometries[item.id] = item;
  project.groups = {
    first: { id: 'first', name: 'First', geometryIds: ['a', 'b'] },
    second: { id: 'second', name: 'Second', geometryIds: ['b'] },
    empty: { id: 'empty', name: 'Empty', geometryIds: [] },
  };
  project.recipes = { recipe };
  project.assignments = {
    use: {
      id: 'use',
      groupId: 'empty',
      recipeId: 'recipe',
      inputs: {},
      allowances: {},
    },
  };
  return project;
}

void test('an edit that changes no navigator group keeps the same index', () => {
  const project = example();
  const index = navigatorGroups(project);
  for (const edited of [
    { ...project, name: 'Renamed' },
    {
      ...project,
      geometries: { ...project.geometries, c: count('c', 'one') },
    },
    // Empty groups read recipes, but only their drawing kinds.
    {
      ...project,
      recipes: { recipe: { ...recipe, name: 'Renamed' } },
    },
  ])
    assert.equal(navigatorGroups(edited, index), index);
});

void test('navigator group edits replace only the sheets they change', () => {
  const project = example();
  const index = navigatorGroups(project);
  const moved = navigatorGroups(
    { ...project, geometries: { ...project.geometries, a: count('a', 'one') } },
    index,
  );
  assert.notEqual(moved, index);
  assert.notEqual(moved.one, index.one);
  assert.equal(moved.two, index.two);
  assert.equal(moved[''], index['']);

  const kinds = navigatorGroups(
    {
      ...project,
      recipes: { recipe: { ...recipe, geometryKinds: ['area'] } },
    },
    index,
  );
  assert.deepEqual(kinds['']?.[0]?.kinds, ['area']);
  assert.equal(kinds.one, index.one);

  const { second, empty, ...groups } = project.groups;
  assert.ok(second && empty);
  const removed = navigatorGroups({ ...project, groups }, index);
  assert.deepEqual(Object.keys(removed).sort(), ['one', 'two']);
  assert.equal(removed.two?.length, 1);
  assert.deepEqual(navigatorGroups(null, index), {});
});
