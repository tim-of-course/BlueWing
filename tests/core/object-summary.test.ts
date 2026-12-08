import assert from 'node:assert/strict';
import { test } from 'node:test';
import { starterAssemblies } from '../../src/core/assemblies';
import { calculateProject } from '../../src/core/calculations';
import { categoryColor } from '../../src/core/categories';
import { createProject } from '../../src/core/geometry';
import {
  buildObjectSummary,
  indexOutputsByGeometry,
  type ObjectReviewStatus,
} from '../../src/core/object-summary';
import type { Project } from '../../src/core/types';

function fixture() {
  const project = createProject('Object summary');
  project.sheets.sheet = {
    id: 'sheet',
    name: 'Plan',
    assetId: 'pdf',
    pageIndex: 0,
    width: 100,
    height: 100,
    calibration: { feetPerUnit: 1 },
  };
  project.geometries.wall = {
    id: 'wall',
    name: 'North wall',
    kind: 'path',
    sheetId: 'sheet',
    points: [
      { x: 0, y: 0 },
      { x: 24, y: 0 },
    ],
  };
  project.groups.walls = { id: 'walls', name: 'Walls', geometryIds: ['wall'] };
  return project;
}

function assign(project: Project, id: string, recipeId: string, inputs = {}) {
  project.assignments[id] = {
    id,
    groupId: 'walls',
    recipeId,
    inputs,
    allowances: {},
  };
}

function summarize(
  project: Project,
  review?: ReadonlyMap<string, ObjectReviewStatus>,
) {
  const index = indexOutputsByGeometry(calculateProject(project));
  const summary = buildObjectSummary(project, index, 'wall', review);
  assert.ok(summary);
  return summary;
}

void test('projects formula, modeled pieces and surfaces from individual sources', () => {
  const project = fixture();
  Object.assign(project.recipes, starterAssemblies());
  assign(project, 'formula', 'wall-area', { height: 8 });
  assign(project, 'framing', 'steel-framing');
  assign(project, 'finish', 'drywall-wall-surface');
  const framing = project.recipes['steel-framing'];
  const finish = project.recipes['drywall-wall-surface'];
  assert.ok(framing?.wallTemplate);
  assert.ok(finish?.materialTemplate?.kind === 'path-surface');
  framing.wallTemplate.height = 8;
  finish.materialTemplate.height = 8;
  const frameAssignment = project.assignments.framing;
  assert.ok(frameAssignment);
  frameAssignment.geometryDetails = { wall: { id: 'framed-wall' } };

  const summary = summarize(
    project,
    new Map([
      ['geometry:wall', 'reviewed'],
      ['wall:framed-wall', 'changed'],
    ]),
  );
  assert.equal(summary.geometry.name, 'North wall');
  assert.deepEqual(summary.measurement.length, { value: 24, unit: 'ft' });
  assert.deepEqual(
    summary.groups.map((group) => group.name),
    ['Walls'],
  );
  assert.equal(summary.reviewStatus, 'changed');
  assert.equal(summary.assemblies.length, 3);
  const [area, studs, drywall] = summary.assemblies;
  assert.ok(area && studs && drywall);
  const areaRow = area.rows.at(0);
  assert.ok(areaRow);
  assert.equal(areaRow.description, 'Wall area');
  assert.equal(areaRow.value, 192);
  assert.equal(areaRow.modeling, 'estimate');
  assert.equal(studs.color, categoryColor(project, framing.category ?? ''));
  assert.ok(
    studs.rows.some(
      (row) =>
        row.modeling === 'modeled' &&
        row.unit === 'ea' &&
        (row.value ?? 0) > 1 &&
        row.cutLength !== undefined,
    ),
  );
  assert.ok(
    drywall.rows.some(
      (row) =>
        row.modeling === 'modeled' && row.unit === 'ft2' && row.value === 192,
    ),
  );
});

void test('keeps pooled identities separate and propagates nulls, diagnostics and deduction', () => {
  const project = fixture();
  assign(project, 'first', 'wall-area', { height: 8 });
  assign(project, 'second', 'wall-area', { height: 9 });
  const first = project.assignments.first;
  const second = project.assignments.second;
  assert.ok(first && second);
  first.direction = 'deduct';
  second.direction = 'deduct';
  const snapshot = calculateProject(project);
  const [pooled] = snapshot.outputs;
  assert.ok(pooled);
  const source = pooled.sources.find(
    (source) => source.assignmentId === 'first',
  );
  assert.ok(source);
  pooled.sources.push(
    { ...source, value: null, diagnostic: 'Required input: Height' },
    { ...source, value: 3, diagnostic: 'Incomplete source' },
    { ...source, geometryId: '', value: 1000 },
  );
  const index = indexOutputsByGeometry(snapshot);
  assert.equal(index.has(''), false);
  const summary = buildObjectSummary(project, index, 'wall');
  assert.ok(summary);
  assert.equal(summary.deduct, true);
  const [firstBlock, secondBlock] = summary.assemblies;
  assert.ok(firstBlock && secondBlock);
  const firstRow = firstBlock.rows.at(0);
  const secondRow = secondBlock.rows.at(0);
  assert.ok(firstRow && secondRow);
  assert.equal(firstRow.value, null);
  assert.deepEqual(firstRow.diagnostics, [
    'Required input: Height',
    'Incomplete source',
  ]);
  assert.equal(firstRow.direction, 'deduct');
  assert.equal(secondRow.value, 216);
  assert.deepEqual(secondRow.diagnostics, []);
});

void test('reports empty attachments, incompatible assemblies and missing items', () => {
  const project = fixture();
  assert.equal(summarize(project).coverage, 'geometryInUnassignedGroups');
  assert.equal(summarize(project).emptyReason, 'Walls has no assemblies yet.');
  project.groups.finishes = {
    id: 'finishes',
    name: 'Finishes',
    geometryIds: ['wall'],
  };
  assert.equal(
    summarize(project).emptyReason,
    'None of its groups have assemblies yet.',
  );

  assign(project, 'floors', 'floor-area');
  const incompatible = summarize(project);
  assert.equal(incompatible.coverage, 'geometryWithIncompatibleRecipes');
  assert.equal(
    incompatible.emptyReason,
    "Assigned assemblies don't apply to paths.",
  );
  assert.equal(incompatible.assemblies[0]?.applies, false);

  project.groups = {};
  project.assignments = {};
  const ungrouped = summarize(project);
  assert.equal(ungrouped.coverage, 'ungroupedGeometry');
  assert.equal(
    ungrouped.emptyReason,
    'Add this item to a group with an assembly.',
  );
  assert.equal(
    buildObjectSummary(project, indexOutputsByGeometry(null), 'missing'),
    null,
  );
});
