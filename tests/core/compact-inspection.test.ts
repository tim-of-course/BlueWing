import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateProject, pieceSchedule } from '../../src/core/calculations';
import { executeCommand } from '../../src/core/commands';
import { ProjectSession } from '../../src/core/session';
import { starterAssemblies } from '../../src/core/assemblies';
import type { Project } from '../../src/core/types';
import { fixture } from '../fixtures/quantity-project';

type Row = ReturnType<typeof pieceSchedule>[number];
interface Page {
  total: number;
  nextOffset: number | null;
  rows: Row[];
}
interface Compact {
  recordType: string;
  role: string;
  sourceCount: number;
  quantity: number;
}

/** Bent walls on two sheets, so pieces, surfaces and diagnostics repeat. */
function walls(): Project {
  const project = fixture();
  const steel = starterAssemblies()['steel-wall'];
  assert.ok(steel?.wallTemplate && project.sheets.s);
  steel.wallTemplate.height = 10;
  project.recipes[steel.id] = steel;
  project.sheets.t = { ...project.sheets.s, id: 't', name: 'Upper plan' };
  const geometryIds = Array.from({ length: 25 }, (_, i) => `wall-${String(i)}`);
  geometryIds.forEach((id, i) => {
    project.geometries[id] = {
      id,
      name: 'Long wall name '.repeat(500),
      sheetId: i ? 's' : 't',
      kind: 'path',
      points: [
        { x: 0, y: i * 4 },
        { x: 12, y: i * 4 },
        { x: 12, y: i * 4 + 3 },
      ],
    };
  });
  project.groups.walls = { id: 'walls', name: 'Walls', geometryIds };
  project.assignments.walls = {
    id: 'walls',
    groupId: 'walls',
    recipeId: steel.id,
    inputs: {},
    allowances: {},
  };
  return project;
}
const read = (project: Project, name: string, payload?: object) =>
  executeCommand(project, { name, ...(payload ? { payload } : {}) }).data;

void test('compact pieces total the full schedule without drawing details', () => {
  const project = walls();
  const full = read(project, 'pieces.inspect') as Row[];
  assert.deepEqual(full, pieceSchedule(project));
  assert.deepEqual(read(project, 'pieces.inspect', {}), full);
  const compact = read(project, 'pieces.inspect', { compact: true });
  const { rows, total, nextOffset } = compact as {
    rows: Compact[];
    total: number;
    nextOffset: null;
  };
  assert.equal(total, rows.length);
  assert.equal(nextOffset, null);
  assert.deepEqual(
    rows.filter((row) => row.recordType === 'stock-purchase').length,
    full.filter((row) => row.recordType === 'stock-purchase').length,
  );
  for (const role of new Set(full.map((row) => row.role))) {
    if (!role) continue;
    const pieces = full.filter((row) => row.role === role);
    const summary = rows.filter((row) => row.role === role);
    assert.equal(
      summary.reduce((sum, row) => sum + row.sourceCount, 0),
      pieces.length,
    );
    assert.equal(
      summary.reduce((sum, row) => sum + row.quantity, 0),
      pieces.reduce((sum, row) => sum + (row.quantity ?? 0), 0),
    );
  }
  assert.ok(!JSON.stringify(compact).includes('Long wall name'));
});

void test('piece pages cover the filtered schedule once and in order', () => {
  const project = walls();
  const own = (row: Row): Row => ({ ...row, diagnostic: '' });
  const expected = pieceSchedule(project)
    .filter((row) => row.assignmentId === 'walls' && row.role === 'stud')
    .map(own);
  const rows: Row[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = read(project, 'pieces.inspect', {
      filter: { assignmentId: 'walls', role: 'stud' },
      offset,
      limit: 70,
    }) as Page;
    assert.equal(page.total, expected.length);
    assert.ok(page.rows.length <= 70);
    rows.push(...page.rows);
    offset = page.nextOffset;
  }
  assert.deepEqual(rows, expected);
  const filter = { geometryId: 'absent' };
  const none = { total: 0, nextOffset: null, rows: [] };
  assert.deepEqual(read(project, 'pieces.inspect', { filter }), none);
  assert.equal(
    (read(project, 'pieces.inspect', { offset: 0 }) as Page).rows.length,
    50,
  );
  for (const payload of [{ limit: 151 }, { limit: 0 }, { offset: 0.5 }])
    assert.throws(() => read(project, 'pieces.inspect', payload));
});

void test('a piece page pinned to an earlier revision is refused', async () => {
  const session = new ProjectSession(walls());
  const page = {
    ...session.observation,
    name: 'pieces.inspect',
    payload: { offset: 50 },
  };
  await session.dispatchWithoutProject(page);
  await session.dispatchWithoutProject({
    ...session.observation,
    name: 'geometry.delete',
    payload: { id: 'wall-0' },
  });
  await assert.rejects(session.dispatchWithoutProject(page), {
    code: 'PROJECT_CONFLICT',
  });
});

void test('compact construction counts the model and geometryIds returns one drawing', () => {
  const project = walls();
  const { model } = calculateProject(project);
  const full = read(project, 'construction.inspect') as typeof model & {
    applications: { walls: Record<string, { geometryId: string }> };
  };
  assert.deepEqual(full.pieces, model.pieces);
  const compact = read(project, 'construction.inspect', {
    compact: true,
  }) as Record<string, unknown> & {
    diagnostics: { count: number; geometryIds: string[] }[];
    purchases: { pieceCount: number }[];
  };
  assert.equal(compact.pieceCount, model.pieces.length);
  assert.equal(compact.surfaceCount, model.surfaces.length);
  assert.equal(compact.complete, model.complete);
  assert.deepEqual(
    compact.purchases.map((row) => row.pieceCount),
    model.purchases.map((row) => row.pieceIds.length),
  );
  assert.equal(
    compact.diagnostics.reduce((sum, row) => sum + row.count, 0),
    model.diagnostics.length,
  );
  assert.equal(compact.diagnostics[0]?.count, 25);
  assert.equal(compact.diagnostics[0].geometryIds.length, 20);
  const one = read(project, 'construction.inspect', {
    geometryIds: ['wall-3'],
  }) as typeof full;
  const mine = (row: { geometryId?: string }) => row.geometryId === 'wall-3';
  assert.ok(one.pieces.length);
  assert.deepEqual(one.pieces, full.pieces.filter(mine));
  assert.deepEqual(one.surfaces, full.surfaces.filter(mine));
  assert.deepEqual(one.diagnostics, full.diagnostics.filter(mine));
  assert.deepEqual(
    Object.values(one.applications.walls),
    Object.values(full.applications.walls).filter(mine),
  );
});

void test('takeoff inspection counts drawings or returns the drawings on chosen sheets', () => {
  const project = walls();
  const full = read(project, 'takeoff.inspect') as Project;
  assert.deepEqual(full.geometries, project.geometries);
  const compact = read(project, 'takeoff.inspect', { compact: true }) as {
    sheets: { id: string; geometryCount: number }[];
    groups: { id: string; geometryCount: number }[];
  };
  assert.deepEqual(
    compact.sheets.map((row) => [row.id, row.geometryCount]),
    [
      ['s', 25],
      ['t', 1],
    ],
  );
  assert.equal(
    compact.groups.find((row) => row.id === 'walls')?.geometryCount,
    25,
  );
  const upper = read(project, 'takeoff.inspect', { sheetIds: ['t'] });
  assert.deepEqual(upper, {
    projectId: project.id,
    revision: project.revision,
    takeoff: { id: 'main', name: 'Main', kind: 'main' },
    sheets: [project.sheets.t],
    geometries: [project.geometries['wall-0']],
    groups: [
      {
        id: 'walls',
        name: 'Walls',
        geometryCount: 25,
        sheetGeometryIds: ['wall-0'],
      },
    ],
  });
  assert.throws(
    () => read(project, 'takeoff.inspect', { sheetIds: ['absent'] }),
    /Unknown sheet absent/,
  );
});
