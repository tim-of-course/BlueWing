import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProject } from '../../src/core/geometry';
import { ProjectSession } from '../../src/core/session';
import {
  calculateProject,
  exportQuantities,
} from '../../src/core/calculations';
import {
  mergeTakeoff,
  takeoffProject,
  required,
} from '../../src/core/takeoffs';
import { resolveConstruction } from '../../src/core/applied-assemblies';
import { constructionSceneInput } from '../../src/three/scene';
import { estiMakerTakeoff } from '../../src/core/quantity-presentation';
import { executeCommand } from '../../src/core/commands';
import { importFixture } from '../fixtures/quantity-project';
import type { CommandCall } from '../../src/core/types';

function fixture() {
  const project = createProject('Job');
  project.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'pdf',
    pageIndex: 0,
    width: 100,
    height: 100,
    calibration: { feetPerUnit: 1 },
  };
  project.geometries.g = {
    id: 'g',
    name: 'Wall',
    sheetId: 's',
    kind: 'path',
    points: [
      { x: 0, y: 0 },
      { x: 3, y: 0 },
    ],
  };
  project.groups.group = { id: 'group', name: 'Walls', geometryIds: ['g'] };
  project.recipes.r = {
    id: 'r',
    name: 'Length',
    geometryKinds: ['path'],
    inputs: [],
    outputs: [
      {
        id: 'o',
        name: 'Length',
        materialId: 'steel',
        unit: 'ft',
        formula: 'length',
        allowance: { wastePercent: 10, packageSize: 2 },
      },
    ],
  };
  project.assignments.a = {
    id: 'a',
    groupId: 'group',
    recipeId: 'r',
    inputs: {},
    allowances: {},
  };
  let fail = false;
  const session = new ProjectSession(project, {
    save: () =>
      fail ? Promise.reject(new Error('disk full')) : Promise.resolve(),
  });
  const call = (command: CommandCall) =>
    session.dispatch({ ...command, ...session.observation });
  const report = (id: string) =>
    calculateProject(takeoffProject(session.project, id));
  const create = (id = 'co', kind = 'change-order') =>
    call({ name: 'takeoff.create', payload: { id, name: id, kind } });
  const copy = (direction = 'deduct', geometryIds = ['g']) =>
    call({
      name: 'takeoff.copyItems',
      takeoffId: 'co',
      payload: { sourceTakeoffId: 'main', geometryIds, direction },
    });
  return {
    session,
    call,
    report,
    create,
    copy,
    fail: (value: boolean) => {
      fail = value;
    },
  };
}

void test('geometry drafts share unchanged drawings while isolating takeoff ownership', async () => {
  const f = fixture();
  await f.create();
  const main = f.session.workspaceView();
  const geometry = required(main.geometries.g);
  await f.call({
    name: 'batch',
    takeoffId: 'co',
    payload: {
      commands: ['a', 'b'].map((id) => ({
        name: 'geometry.put',
        payload: { ...geometry, id },
      })),
    },
  });
  assert.deepEqual(main.takeoffs.co?.owned, {});
  assert.equal(f.session.workspaceView().geometries.g, geometry);
  const co = f.session.workspaceView('co');
  assert.deepEqual(co.takeoffs.co?.owned.geometries, ['a', 'b']);
  await f.call({
    name: 'geometry.move',
    takeoffId: 'co',
    payload: { ids: ['a'], dx: 1, dy: 0 },
  });
  const moved = f.session.workspaceView('co');
  assert.equal(moved.geometries.b, co.geometries.b);
  assert.equal(moved.takeoffs, co.takeoffs);
  assert.equal(f.session.lastChange?.changes.records.length, 1);
  await f.call({ name: 'geometry.delete', payload: { id: 'g' } });
  assert.equal(f.session.workspaceView('co').geometries.a, moved.geometries.a);
  assert.deepEqual(main.groups.group?.geometryIds, ['g']);
});

void test('duplicating a count set in a change order keeps its deduction and leaves Main untouched', async () => {
  const f = fixture();
  await f.call({
    name: 'geometry.put',
    payload: {
      id: 'markers',
      name: 'Devices',
      kind: 'count',
      sheetId: 's',
      points: [
        { x: 3, y: 8 },
        { x: 4, y: 8 },
      ],
    },
  });
  await f.call({
    name: 'group.put',
    payload: { id: 'devices', name: 'Devices', geometryIds: ['markers'] },
  });
  await f.call({
    name: 'assignment.put',
    payload: {
      id: 'count',
      recipeId: 'count',
      groupId: 'devices',
      inputs: {},
      allowances: {},
    },
  });
  await f.create();
  await f.copy('deduct', ['markers']);
  const main = takeoffProject(f.session.project, 'main');
  const original = required(
    Object.values(takeoffProject(f.session.project, 'co').geometries)[0],
  );
  await f.call({
    name: 'geometry.copy',
    takeoffId: 'co',
    payload: { id: original.id, newId: 'more' },
  });
  const output = required(f.report('co').outputs[0]);
  assert.equal(output.direction, 'deduct');
  assert.equal(output.baseAmount, 4);
  assert.deepEqual(
    output.sources.map((s) => [s.geometryId, s.value]),
    [
      [original.id, 2],
      ['more', 2],
    ],
  );
  assert.equal(f.report('co').totals[0]?.amount, -4);
  assert.deepEqual(
    takeoffProject(f.session.project, 'main').geometries,
    main.geometries,
  );
});

void test('signed takeoff projection preserves intentional counts and missing-dimension zero rows', () => {
  let project = importFixture();
  project = executeCommand(project, {
    name: 'takeoff.create',
    payload: { id: 'co', name: 'CO count', kind: 'change-order' },
  }).project;
  project = executeCommand(project, {
    name: 'takeoff.copyItems',
    takeoffId: 'co',
    payload: {
      sourceTakeoffId: 'main',
      geometryIds: Object.keys(project.geometries),
      direction: 'deduct',
    },
  }).project;
  const view = takeoffProject(project, 'co');
  const result = estiMakerTakeoff(view, calculateProject(view));
  const count = required(result.rows.find((row) => row.unit === 'count'));
  assert.equal(count.quantity, -75);
  assert.equal(count.grossQuantity, 75);
  assert.equal(count.direction, 'deduct');
  const missing = required(
    result.rows.find((row) => row.description.includes('(missing quantity)')),
  );
  assert.equal(missing.quantity, 0);
  assert.equal(missing.grossQuantity, 0);
  assert.equal(missing.provenance.originalAmount, null);
  assert.equal(missing.direction, 'deduct');
  assert.equal(result.calculationComplete, false);
  assert.ok(!('skipped' in result));
  assert.equal(
    estiMakerTakeoff(project, calculateProject(project)).rows.find(
      (row) => row.unit === 'count',
    )?.quantity,
    75,
  );
});

void test('takeoffs start empty; independent copies round positive purchases before sign and preserve gross zero-net detail', async () => {
  const f = fixture();
  await f.create();
  assert.equal(f.report('co').outputs.length, 0);
  const main = takeoffProject(f.session.project, 'main');
  await f.copy();
  await f.copy('add');
  const result = f.report('co');
  assert.equal(result.outputs.length, 2);
  assert.deepEqual(
    result.outputs.map((o) => [
      o.baseAmount,
      o.packageCount,
      o.purchasedAmount,
      o.direction,
    ]),
    [
      [3, 2, 4, 'deduct'],
      [3, 2, 4, 'add'],
    ],
  );
  assert.deepEqual(
    result.totals.map((t) => [t.amount, t.additions, t.deductions]),
    [[0, 4, 4]],
  );
  assert.equal(result.context?.takeoffId, 'co');
  const purchase = estiMakerTakeoff(
    takeoffProject(f.session.project, 'co'),
    result,
  );
  assert.equal(purchase.takeoff.id, 'co');
  assert.equal(purchase.rows.length, 4);
  assert.equal(purchase.rows[0]?.direction, 'deduct');
  assert.ok(Math.abs(purchase.rows[0].quantity + 3.3) < 1e-12);
  assert.equal(purchase.rows[0].orderQuantity, 4);
  assert.equal(purchase.rows[0].grossQuantity, -purchase.rows[0].quantity);
  const target = takeoffProject(f.session.project, 'co');
  assert.match(exportQuantities(target, 'csv'), /"co","co","deduct"/);
  const g = required(Object.values(target.geometries)[0]);
  await f.call({
    name: 'geometry.move',
    takeoffId: 'co',
    payload: { ids: [g.id], dx: 10, dy: 4 },
  });
  const r = required(Object.values(target.recipes)[0]);
  await f.call({
    name: 'recipe.put',
    takeoffId: 'co',
    payload: {
      ...r,
      name: 'Edited',
      outputs: r.outputs.map((o) => ({ ...o, formula: 'length * 2' })),
    },
  });
  await f.call({
    name: 'sheet.calibrate',
    takeoffId: 'co',
    payload: {
      id: 's',
      start: { x: 0, y: 0 },
      end: { x: 1, y: 0 },
      distance: { value: 2, unit: 'ft' },
    },
  });
  const after = takeoffProject(f.session.project, 'main');
  assert.deepEqual(after.geometries, main.geometries);
  assert.deepEqual(after.recipes, main.recipes);
  assert.equal(after.sheets.s?.calibration?.feetPerUnit, 2);
  assert.equal(f.report('main').totals[0]?.amount, 8);
  await f.copy();
});

void test('shared page calibration invalidates every takeoff and undo restores all quantities', async () => {
  const f = fixture();
  await f.create();
  await f.copy();
  const sheet = required(f.session.project.sheets.s);
  const putScale = (feetPerUnit: number) =>
    f.call({
      name: 'sheet.put',
      takeoffId: 'co',
      payload: { ...sheet, calibration: { feetPerUnit } },
    });
  await putScale(2);
  assert.equal(f.session.calculationFor('co').totals[0]?.amount, -8);
  assert.equal(f.session.calculationFor('main').totals[0]?.amount, 8);
  await putScale(1);
  assert.equal(f.session.calculationFor('co').totals[0]?.amount, -4);
  await f.call({ name: 'history.undo' });
  assert.equal(f.session.calculationFor('co').totals[0]?.amount, -8);
  assert.equal(f.session.calculationFor('main').totals[0]?.amount, 8);
  await f.call({ name: 'history.redo' });
  assert.equal(f.session.calculationFor('co').totals[0]?.amount, -4);
  assert.equal(f.session.calculationFor('main').totals[0]?.amount, 4);
});

void test('copying floor-area to a phase or change order preserves its output ID and allowance', async () => {
  const f = fixture();
  await f.call({
    name: 'geometry.put',
    payload: {
      id: 'room',
      name: 'Room',
      kind: 'area',
      sheetId: 's',
      points: [
        { x: 0, y: 0 },
        { x: 3, y: 0 },
        { x: 3, y: 3 },
        { x: 0, y: 3 },
      ],
    },
  });
  await f.call({
    name: 'group.put',
    payload: { id: 'floor', name: 'Floor', geometryIds: ['room'] },
  });
  await f.call({
    name: 'assignment.put',
    payload: {
      id: 'finish',
      groupId: 'floor',
      recipeId: 'floor-area',
      inputs: {},
      allowances: { 'floor-area': { wastePercent: 10 } },
    },
  });
  for (const [id, kind, direction] of [
    ['phase', 'phase', 'add'],
    ['co', 'change-order', 'deduct'],
  ] as const) {
    await f.create(id, kind);
    await f.call({
      name: 'takeoff.copyItems',
      takeoffId: id,
      payload: { sourceTakeoffId: 'main', geometryIds: ['room'], direction },
    });
    const view = takeoffProject(f.session.project, id);
    const assignment = required(Object.values(view.assignments)[0]);
    assert.notEqual(assignment.recipeId, 'floor-area');
    assert.deepEqual(
      view.recipes[assignment.recipeId]?.outputs,
      f.session.project.recipes['floor-area']?.outputs,
    );
    assert.deepEqual(assignment.allowances, {
      'floor-area': { wastePercent: 10 },
    });
    const output = required(f.report(id).outputs[0]);
    assert.equal(output.direction, direction);
    assert.equal(output.wastePercent, 10);
    assert.ok(Math.abs(output.purchasedAmount - 9 * 1.1) < 1e-9);
  }
});

void test('projection and merge retain record order and assign unlisted records to Main', () => {
  const project = executeCommand(createProject('Job'), {
    name: 'takeoff.create',
    payload: { id: 'phase', name: 'Phase', kind: 'phase' },
  }).project;
  for (const id of ['first', 'phase-group', 'unlisted', 'last']) {
    project.groups[id] = { id, name: id, geometryIds: [] };
  }
  required(project.takeoffs.main).owned.groups = ['last', 'first'];
  required(project.takeoffs.phase).owned.groups = ['phase-group'];

  const before = takeoffProject(project, 'main');
  assert.deepEqual(Object.keys(before.groups), ['first', 'unlisted', 'last']);
  assert.deepEqual(Object.keys(takeoffProject(project, 'phase').groups), [
    'phase-group',
  ]);

  const view = structuredClone(before);
  view.groups = { ...view.groups };
  Reflect.deleteProperty(view.groups, 'first');
  view.groups.new = { id: 'new', name: 'New', geometryIds: [] };
  mergeTakeoff(project, view);

  assert.deepEqual(Object.keys(project.groups), [
    'phase-group',
    'unlisted',
    'last',
    'new',
  ]);
  assert.deepEqual(required(project.takeoffs.main).owned, {});
  assert.deepEqual(Object.keys(takeoffProject(project, 'main').groups), [
    'unlisted',
    'last',
    'new',
  ]);
});

void test('merging a view rejects unsupported top-level changes before applying records', () => {
  const project = createProject('Job');
  const view = takeoffProject(project);
  view.groups = { added: { id: 'added', name: 'Added', geometryIds: [] } };
  Object.assign(view, { newField: true });
  assert.throws(() => {
    mergeTakeoff(project, view);
  }, /Unsupported takeoff field change: newField/);
  assert.deepEqual(project.groups, {});
});

void test('ownership rejects cross-takeoff writes/references and phases reject deductions', async () => {
  const f = fixture();
  await f.create();
  await f.create('phase', 'phase');
  for (const command of [
    { name: 'geometry.move', payload: { ids: ['g'], dx: 1, dy: 0 } },
    { name: 'geometry.put', payload: f.session.project.geometries.g },
    {
      name: 'group.put',
      payload: { id: 'foreign', name: 'Foreign', geometryIds: ['g'] },
    },
    {
      name: 'assignment.put',
      payload: {
        id: 'bad',
        groupId: 'group',
        recipeId: 'r',
        inputs: {},
        allowances: {},
      },
    },
  ])
    await assert.rejects(f.call({ ...command, takeoffId: 'co' }));
  await assert.rejects(
    f.call({
      name: 'takeoff.copyItems',
      takeoffId: 'phase',
      payload: {
        sourceTakeoffId: 'main',
        geometryIds: ['g'],
        direction: 'deduct',
      },
    }),
    /Only change orders/,
  );
  await assert.rejects(
    f.call({ name: 'takeoff.delete', payload: { id: 'main' } }),
    /Main/,
  );
  await f.call({
    name: 'sheet.put',
    takeoffId: 'co',
    payload: {
      ...f.session.project.sheets.s,
      calibration: { feetPerUnit: 2 },
      name: 'Shared name',
    },
  });
  assert.equal(f.session.project.sheets.s?.calibration?.feetPerUnit, 2);
  assert.equal(
    takeoffProject(f.session.project, 'co').sheets.s?.calibration?.feetPerUnit,
    2,
  );
  assert.equal(f.session.project.sheets.s.name, 'Shared name');
  assert.equal(f.session.project.geometries.g?.points[0]?.x, 0);
});

void test('copy/delete, failed saves, batch preview and undo/redo stay atomic in one project revision queue', async () => {
  const f = fixture();
  await f.create();
  const before = f.session.project;
  const grossPreview = await f.call({
    name: 'preview',
    takeoffId: 'co',
    payload: {
      commands: ['deduct', 'add'].map((direction) => ({
        name: 'takeoff.copyItems',
        payload: { sourceTakeoffId: 'main', geometryIds: ['g'], direction },
      })),
    },
  });
  assert.equal(grossPreview.quantityChanges?.[0]?.delta, 0);
  assert.equal(grossPreview.quantityChanges[0].additionDelta, 4);
  assert.equal(grossPreview.quantityChanges[0].deductionDelta, 4);
  await assert.rejects(f.copy('deduct', ['g', 'missing']));
  assert.deepEqual(f.session.project, before);
  f.fail(true);
  await assert.rejects(f.copy(), /disk full/);
  assert.deepEqual(f.session.project, before);
  f.fail(false);
  await f.copy();
  assert.equal(f.report('co').totals[0]?.amount, -4);
  const copied = f.session.project;
  assert.equal(copied.revision, before.revision + 1);
  await f.call({ name: 'history.undo' });
  assert.equal(f.report('co').outputs.length, 0);
  await f.call({ name: 'history.redo' });
  assert.equal(f.report('co').totals[0]?.amount, -4);
  const preview = await f.call({
    name: 'preview',
    takeoffId: 'co',
    payload: {
      commands: [
        {
          name: 'takeoff.copyItems',
          payload: {
            sourceTakeoffId: 'main',
            geometryIds: ['g'],
            direction: 'add',
          },
        },
        { name: 'quantities.inspect' },
      ],
    },
  });
  assert.equal(
    calculateProject(takeoffProject(preview.project, 'co')).totals[0]?.amount,
    0,
  );
  assert.equal(f.report('co').totals[0]?.amount, -4);
  f.fail(true);
  await assert.rejects(
    f.call({ name: 'takeoff.delete', payload: { id: 'co' } }),
  );
  assert.ok(f.session.project.takeoffs.co);
  f.fail(false);
  await f.call({ name: 'takeoff.delete', payload: { id: 'co' } });
  assert.equal(Object.keys(f.session.project.geometries).length, 1);
  await f.call({ name: 'history.undo' });
  assert.equal(f.report('co').totals[0]?.amount, -4);
  const reopened = new ProjectSession(f.session.project, {
    save: () => Promise.resolve(),
  });
  assert.equal(
    calculateProject(takeoffProject(reopened.project, 'co')).totals[0]?.amount,
    -4,
  );
});

void test('sheet deletion preserves survivor order in overlapping groups and keeps empty groups', async () => {
  const f = fixture();
  const { sheets, geometries } = f.session.project;
  await f.call({
    name: 'sheet.put',
    payload: { ...required(sheets.s), id: 'detail', pageIndex: 1 },
  });
  for (const id of ['a', 'b', 'c'])
    await f.call({
      name: 'geometry.put',
      payload: {
        ...required(geometries.g),
        id,
        sheetId: id === 'c' ? 's' : 'detail',
      },
    });
  for (const [id, geometryIds] of Object.entries({
    group: ['a', 'g', 'b', 'c'],
    reverse: ['c', 'b', 'g', 'a'],
    detail: ['b', 'a'],
    empty: [],
  }))
    await f.call({ name: 'group.put', payload: { id, name: id, geometryIds } });

  const before = f.session.project;
  await f.call({ name: 'sheet.delete', payload: { id: 'detail' } });
  const after = f.session.project;
  assert.deepEqual(Object.keys(after.geometries), ['g', 'c']);
  assert.deepEqual(after.groups.group?.geometryIds, ['g', 'c']);
  assert.deepEqual(after.groups.reverse?.geometryIds, ['c', 'g']);
  assert.deepEqual(after.groups.detail?.geometryIds, []);
  assert.deepEqual(after.groups.empty?.geometryIds, []);
  await f.call({ name: 'history.undo' });
  assert.deepEqual(f.session.project.groups, before.groups);
  assert.deepEqual(f.session.project.geometries, before.geometries);
  await f.call({ name: 'history.redo' });
  assert.deepEqual(f.session.project.groups, after.groups);
  assert.deepEqual(f.session.project.geometries, after.geometries);
});

void test('shared sheet deletion leaves all work intact when a change order owns a trace', async () => {
  const f = fixture();
  await f.create();
  await f.copy();
  const before = f.session.project;
  const history = f.session.history;
  await assert.rejects(
    f.call({ name: 'sheet.delete', payload: { id: 's' } }),
    /Remove takeoff work before deleting a shared sheet/,
  );
  assert.deepEqual(f.session.project, before);
  assert.deepEqual(f.session.history, history);
});

void test('deleting a shared sheet prunes phase and change order references and undo restores them', async () => {
  const f = fixture();
  const sheet = {
    ...required(f.session.project.sheets.s),
    id: 'detail',
    name: 'Detail',
    pageIndex: 1,
  };
  const placement = {
    id: 'placement',
    sheetId: sheet.id,
    pageOrigin: { x: 0, y: 0 },
    worldOffset: { x: 1, y: 2, z: 0 },
    rotation: 0,
  };
  const snippet = {
    id: 'snippet',
    name: 'Detail',
    sheetId: sheet.id,
    bounds: { x: 5, y: 5, width: 20, height: 20 },
    geometryIds: [],
    sources: [],
    annotations: [],
    note: '',
  };
  await f.call({ name: 'sheet.put', payload: sheet });
  await f.create('phase', 'phase');
  await f.create();
  for (const takeoffId of ['phase', 'co']) {
    await f.call({ name: 'placement.put', takeoffId, payload: placement });
    await f.call({ name: 'snippet.put', takeoffId, payload: snippet });
  }

  await f.call({ name: 'sheet.delete', payload: { id: sheet.id } });
  assert.equal(f.session.project.sheets[sheet.id], undefined);
  for (const takeoffId of ['phase', 'co']) {
    const takeoff = takeoffProject(f.session.project, takeoffId);
    assert.deepEqual(takeoff.construction?.placements, {});
    assert.deepEqual(takeoff.review?.snippets, {});
  }

  await f.call({ name: 'history.undo' });
  assert.deepEqual(f.session.project.sheets[sheet.id], sheet);
  for (const takeoffId of ['phase', 'co']) {
    const takeoff = takeoffProject(f.session.project, takeoffId);
    assert.deepEqual(takeoff.construction?.placements[placement.id], placement);
    assert.deepEqual(takeoff.review?.snippets[snippet.id], snippet);
  }
});

void test('project notes and category colors remain shared when edited from another takeoff', async () => {
  const f = fixture();
  await f.create();
  await f.copy();
  const cached = f.session.calculationFor('co');
  await f.call({
    name: 'notes.write',
    takeoffId: 'co',
    payload: { markdown: '# Shared project note' },
  });
  await f.call({
    name: 'project.category.put',
    takeoffId: 'co',
    payload: { name: 'Special insulation', color: '#7338D1' },
  });
  assert.equal(f.session.project.notes, '# Shared project note');
  assert.equal(
    takeoffProject(f.session.project, 'main').categoryColors?.[
      'Special insulation'
    ],
    '#7338D1',
  );
  assert.equal(
    takeoffProject(f.session.project, 'co').categoryColors?.[
      'Special insulation'
    ],
    '#7338D1',
  );
  assert.equal(f.session.calculationFor('co'), cached);
  await f.call({ name: 'history.undo' });
  assert.equal(
    f.session.project.categoryColors?.['Special insulation'],
    undefined,
  );
  assert.equal(f.session.project.notes, '# Shared project note');
});

void test('copied wall deductions retain signed exports and openings when reapplied to their trace', async () => {
  const f = fixture();
  await f.call({
    name: 'level.put',
    payload: { id: 'floor', name: 'Floor', elevation: 0 },
  });
  await f.call({
    name: 'placement.put',
    payload: {
      id: 'place',
      sheetId: 's',
      pageOrigin: { x: 0, y: 0 },
      worldOffset: { x: 1, y: 2, z: 0 },
      rotation: 0,
    },
  });
  await f.call({
    name: 'wall.put',
    payload: {
      id: 'wall',
      geometryId: 'g',
      levelId: 'floor',
      baseElevation: 0,
      height: 3,
      studSpacing: 0.5,
      stud: { materialId: 'stud', width: 0.04, depth: 0.09 },
      track: { materialId: 'track', width: 0.04, depth: 0.09 },
    },
  });
  await f.call({
    name: 'header.put',
    payload: {
      id: 'header',
      name: 'Door header',
      components: [
        {
          id: 'channel',
          role: 'header',
          member: { materialId: 'channel', width: 0.09, depth: 0.04 },
          startExtension: 0,
          endExtension: 0,
          verticalOffset: 0.02,
          faceOffset: 0,
        },
      ],
    },
  });
  await f.call({
    name: 'opening.put',
    payload: {
      id: 'door',
      wallId: 'wall',
      distance: 1,
      width: 1,
      sill: 0,
      height: 2,
      jambCount: 1,
      headerId: 'header',
    },
  });
  const baseline = f.report('main');
  await f.create();
  await f.copy();
  const co = takeoffProject(f.session.project, 'co');
  const walls = resolveConstruction(co).walls;
  const opening = required(
    Object.values(required(co.construction).openings)[0],
  );
  assert.notEqual(opening.id, 'door');
  assert.notEqual(opening.wallId, 'wall');
  const wall = walls[opening.wallId];
  assert.ok(wall);
  const signedRows = () => {
    const view = takeoffProject(f.session.project, 'co');
    return estiMakerTakeoff(view, calculateProject(view)).rows.map((row) => [
      row.source.materialId,
      row.unit,
      row.quantity,
      row.subItem.kind,
    ]);
  };
  const before = signedRows();
  assert.ok(before.some(([material]) => material === 'channel'));
  assert.ok(
    before.every(([, , quantity, kind]) =>
      kind === 'rounding' ? Number(quantity) <= 0 : Number(quantity) < 0,
    ),
  );
  const reapply = (geometryId: string) =>
    f.call({
      name: 'wall.fromAssembly',
      takeoffId: 'co',
      payload: { id: wall.id, assemblyId: wall.recipeId, geometryId },
    });
  await reapply(wall.geometryId);
  assert.deepEqual(signedRows(), before);
  await f.call({
    name: 'geometry.put',
    takeoffId: 'co',
    payload: { ...co.geometries[wall.geometryId], id: 'other-trace' },
  });
  await assert.rejects(reapply('other-trace'), /cannot move to another trace/);
  assert.deepEqual(
    takeoffProject(f.session.project, 'co').construction?.openings[opening.id],
    opening,
  );
  assert.ok(f.report('co').model.pieces.every((p) => p.direction === 'deduct'));
  const colored = structuredClone(co);
  for (const recipe of Object.values(colored.recipes))
    recipe.category = 'Insulation';
  colored.categoryColors = { Insulation: '#7338D1' };
  const scene = constructionSceneInput(f.report('co').model, colored);
  assert.ok(scene.members.length > 0);
  assert.ok(
    scene.members.every(
      (member) => member.direction === 'deduct' && member.color === '#7338D1',
    ),
  );
  await f.copy('add');
  assert.equal(
    Object.keys(
      required(takeoffProject(f.session.project, 'co').construction).placements,
    ).length,
    1,
  );
  const recipe = required(
    Object.values(co.recipes).find((r) => r.id !== 'r' && r.wallTemplate),
  );
  const template = { ...required(recipe.wallTemplate) };
  delete template.height;
  await f.call({
    name: 'recipe.put',
    takeoffId: 'co',
    payload: { ...recipe, wallTemplate: template },
  });
  assert.equal(f.report('co').complete, false);
  assert.deepEqual(f.report('main').outputs, baseline.outputs);
});

void test('takeoff caches never cross contexts, invalid deductions stay incomplete, and batch contexts cannot change', async () => {
  const f = fixture();
  await f.create();
  await f.copy();
  const main = f.session.calculationFor('main');
  const co = f.session.calculationFor('co');
  assert.equal(main.totals[0]?.amount, 4);
  assert.equal(co.totals[0]?.amount, -4);
  assert.equal(f.session.calculationFor('co'), co);
  await assert.rejects(
    f.call({
      name: 'batch',
      takeoffId: 'co',
      payload: {
        commands: [{ name: 'quantities.inspect', takeoffId: 'main' }],
      },
    }),
  );
  const view = takeoffProject(f.session.project, 'co');
  const recipe = required(Object.values(view.recipes)[0]);
  await f.call({
    name: 'recipe.put',
    takeoffId: 'co',
    payload: {
      ...recipe,
      outputs: recipe.outputs.map((o) => ({ ...o, formula: 'length / 0' })),
    },
  });
  const incomplete = f.session.calculationFor('co');
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.outputs[0]?.direction, 'deduct');
  assert.throws(
    () => estiMakerTakeoff(takeoffProject(f.session.project, 'co'), incomplete),
    /Cannot export/,
  );
  assert.equal(f.session.calculationFor('main').totals[0]?.amount, 4);
});

void test('batch reads see ordered ownership across deletions, forward references and root edits', async () => {
  const f = fixture();
  await f.create('phase', 'phase');
  const put = (id: string) => ({
    name: 'group.put',
    payload: { id, name: id, geometryIds: [] },
  });
  await f.call({ ...put('foreign'), takeoffId: 'phase' });
  const initial = f.session.project;
  const commands = [
    {
      name: 'group.put',
      payload: { id: 'new', name: 'New', geometryIds: ['later'] },
    },
    { name: 'group.delete', payload: { id: 'group' } },
    put('group'),
    { name: 'geometry.put', payload: { ...initial.geometries.g, id: 'later' } },
    { name: 'construction.inspect' },
    { name: 'project.inspect' },
    { name: 'takeoff.rename', payload: { id: 'main', name: 'Base' } },
    { name: 'group.members', payload: { id: 'new', geometryIds: [] } },
    { name: 'takeoff.inspect' },
  ];
  for (const name of ['preview', 'batch']) {
    const result = await f.call({ name, payload: { commands } });
    const data = result.data as {
      takeoff: { owned: { groups?: string[] }; name: string };
      groups: typeof initial.groups;
    }[];
    // Main owns unlisted records. Check ordering on the projected records
    // without requiring an ID list for every Main trace in each journal entry.
    assert.equal(required(data[4]).takeoff.owned.groups, undefined);
    assert.deepEqual(Object.keys(required(data[8]).groups), ['new', 'group']);
    assert.deepEqual(Object.keys(required(data[5]).groups), [
      'foreign',
      'new',
      'group',
    ]);
    assert.deepEqual(data[5]?.groups.new?.geometryIds, ['later']);
    assert.equal(data[8]?.takeoff.name, 'Base');
    assert.deepEqual(data[8].groups.new?.geometryIds, []);
    assert.equal(
      required(result.project.takeoffs.main).owned.geometries,
      undefined,
    );
    assert.deepEqual(Object.keys(takeoffProject(result.project).geometries), [
      'g',
      'later',
    ]);
    assert.equal(Object.hasOwn(result.project, 'takeoffId'), false);
    if (name === 'preview') assert.deepEqual(f.session.project, initial);
  }
  assert.equal(f.session.project.revision, initial.revision + 1);
});

void test('a batch reports a cross-takeoff copy at the offending child before later errors', async () => {
  const f = fixture();
  await f.create();
  const initial = f.session.project;
  const commands = [
    { name: 'geometry.put', payload: { ...initial.geometries.g, id: 'local' } },
    { name: 'geometry.copy', payload: { id: 'local', newId: 'g' } },
    { name: 'geometry.delete', payload: { id: 'missing' } },
  ];
  for (const name of ['preview', 'batch']) {
    await assert.rejects(
      f.call({ name, takeoffId: 'co', payload: { commands } }),
      {
        index: 1,
        command: 'geometry.copy',
        message:
          'commands[1] (geometry.copy): Entity belongs to another takeoff',
      },
    );
    assert.deepEqual(f.session.project, initial);
  }
});

void test('selection deletes prune memberships before reads and recreation, with one undo', async () => {
  const f = fixture();
  const geometry = required(f.session.project.geometries.g);
  await f.call({
    name: 'batch',
    payload: {
      commands: [
        ...['x', 'y', 'z'].map((id) => ({
          name: 'geometry.put',
          payload: { ...geometry, id },
        })),
        {
          name: 'group.members',
          payload: { id: 'group', geometryIds: ['y', 'x', 'g', 'z'] },
        },
        {
          name: 'group.put',
          payload: { id: 'other', name: 'Other', geometryIds: ['g', 'x'] },
        },
        {
          name: 'assignment.put',
          payload: {
            ...f.session.project.assignments.a,
            geometryInputs: { x: {}, z: {} },
            geometryDetails: { g: {}, y: {} },
          },
        },
      ],
    },
  });
  const initial = f.session.project;
  const remove = (id: string) => ({ name: 'geometry.delete', payload: { id } });
  const deletes = [remove('x'), remove('g')];
  for (const name of ['preview', 'batch']) {
    await assert.rejects(
      f.call({
        name,
        payload: { commands: [...deletes, remove('x'), remove('missing')] },
      }),
      {
        index: 2,
        message: 'commands[2] (geometry.delete): Geometry not found: x',
      },
    );
    assert.deepEqual(f.session.project, initial);
    const result = await f.call({
      name,
      payload: {
        commands: [
          ...deletes,
          { name: 'takeoff.inspect' },
          { name: 'geometry.put', payload: geometry },
        ],
      },
    });
    const data = result.data as (typeof initial)[];
    assert.deepEqual(data.slice(0, 2), [null, null]);
    assert.deepEqual(data[2]?.groups.group?.geometryIds, ['y', 'z']);
    assert.deepEqual(data[2].groups.other?.geometryIds, []);
    assert.deepEqual(result.project.assignments.a?.geometryInputs, { z: {} });
    assert.deepEqual(result.project.assignments.a.geometryDetails, { y: {} });
    assert.equal(
      required(result.project.takeoffs.main).owned.geometries,
      undefined,
    );
    assert.deepEqual(Object.keys(takeoffProject(result.project).geometries), [
      'y',
      'z',
      'g',
    ]);
    if (name === 'preview') assert.deepEqual(f.session.project, initial);
  }
  await f.call({ name: 'history.undo' });
  assert.deepEqual(f.session.project.groups, initial.groups);
  assert.deepEqual(f.session.project.assignments, initial.assignments);
  await f.call({ name: 'history.redo' });
  assert.deepEqual(f.session.project.groups.group?.geometryIds, ['y', 'z']);
});

void test('selection copies can copy an earlier result and keep the failing child index', async () => {
  const f = fixture();
  const copy = (id: string, newId: string) => ({
    name: 'geometry.copy',
    payload: { id, newId, dx: 1, dy: 2 },
  });
  const commands = [copy('g', 'first'), copy('first', 'second')];
  const initial = f.session.project;
  await assert.rejects(
    f.call({
      name: 'batch',
      payload: { commands: [...commands, copy('g', 'first')] },
    }),
    {
      index: 2,
      message: 'commands[2] (geometry.copy): Copy id already exists',
    },
  );
  assert.deepEqual(f.session.project, initial);
  const result = await f.call({
    name: 'batch',
    payload: { commands: [...commands, { name: 'takeoff.inspect' }] },
  });
  const data = result.data as {
    takeoff: typeof initial.takeoffs.main;
    geometries: typeof initial.geometries;
  }[];
  assert.equal(required(required(data[2]).takeoff).owned.geometries, undefined);
  assert.deepEqual(Object.keys(required(data[2]).geometries), [
    'g',
    'first',
    'second',
  ]);
  assert.deepEqual(result.project.groups.group?.geometryIds, [
    'g',
    'first',
    'second',
  ]);
  assert.deepEqual(result.project.geometries.second?.points[0], { x: 2, y: 4 });
});
