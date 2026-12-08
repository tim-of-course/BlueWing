import assert from 'node:assert/strict';
import { test } from 'node:test';
import contract from '../fixtures/estimaker-takeoff-v3.json';
import countsContract from '../fixtures/estimaker-counts-and-missing-v3.json';
import {
  calculateProject,
  exportQuantities,
  exportPieces,
} from '../../src/core/calculations';
import {
  estiMakerTakeoff,
  presentQuantities,
} from '../../src/core/quantity-presentation';
import {
  modeledOutputs,
  summarizeMaterials,
} from '../../src/core/material-results';
import { fixture, importFixture } from '../fixtures/quantity-project';
import type {
  CalculationResult,
  Project,
  RecipeOutput,
} from '../../src/core/types';
import type { ConstructionResult } from '../../src/core/construction-types';
import { componentOutputId } from '../../src/core/systems';

function present<T>(value: T | null | undefined): T {
  assert.ok(value != null);
  return value;
}

const takeoff = (project: Project) =>
  estiMakerTakeoff(
    project,
    calculateProject(project),
    '2026-11-06T12:00:00.000Z',
  );
const near = (value: number | undefined, expected: number) => {
  assert.ok(
    value !== undefined && Math.abs(value - expected) < 1e-8,
    `${String(value)} != ${String(expected)}`,
  );
};
function definition(project: Project): RecipeOutput {
  return present(present(project.recipes.tee).outputs[0]);
}

void test('75 explicit 2ft pieces export 150 LF with quantity-only provenance and formula coverage warning', () => {
  const result = takeoff(fixture());
  assert.deepEqual(result, contract);
  assert.equal(result.kind, 'bluewing.takeoff');
  assert.equal(result.version, 3);
  assert.equal(result.project.revision, '0');
  assert.equal(result.calculationComplete, true);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.estimateOutputs, 1);
  assert.equal(result.coverage.unresolvedOutputs, 0);
  const row = present(result.rows[0]);
  near(row.quantity, 150);
  assert.equal(row.unit, 'LF');
  assert.equal(row.pieceCount, 75);
  assert.ok(row.description.includes('2ft (75pc)'));
  assert.equal(row.baseDescription, 'Tee');
  assert.equal(row.category, 'Acoustical ceilings');
  assert.equal(row.provenance.physicalLengthSource, 'cut');
  assert.equal(row.provenance.basis, 'purchased');
  assert.equal(row.provenance.sourceRefs[0]?.sheetId, 's');
  assert.equal(row.cutSchedule[0]?.count, 75);
  assert.deepEqual(
    Object.keys(result).sort(),
    [
      'kind',
      'version',
      'project',
      'takeoff',
      'exportedAt',
      'calculationComplete',
      'coverage',
      'rows',
    ].sort(),
  );
});

void test('a shared packaged length pools feet and inches in one order', () => {
  const project = fixture();
  const recipe = present(project.recipes.tee);
  recipe.inputs = [
    { name: 'a', type: 'number', unit: 'ft', default: 4 },
    { name: 'b', type: 'number', unit: 'in', default: 48 },
  ];
  const first = definition(project);
  delete first.piece;
  Object.assign(first, {
    unit: 'ft',
    formula: 'a',
    allowance: { wastePercent: 0, packageSize: 10 },
  });
  recipe.outputs.push({
    ...first,
    id: 'second',
    unit: 'in',
    formula: 'b',
    allowance: { wastePercent: 0, packageSize: 120 },
  });
  assert.deepEqual(
    takeoff(project).rows.map((r) => [
      r.subItem.kind,
      r.quantity,
      r.orderQuantity,
    ]),
    [
      ['group', 8, 10],
      ['rounding', 2, 10],
    ],
  );
});

void test('direct lengths/areas convert purchased quantities once and generic exports remain intact', () => {
  for (const [unit, value, expected, target] of [
    ['ft', 10, 10, 'LF'],
    ['in', 120, 10, 'LF'],

    ['ft2', 100, 100, 'SF'],
  ] as const) {
    const project = fixture();
    const output = definition(project);
    delete output.piece;
    present(project.recipes.tee).inputs = [
      { name: 'q', type: 'number', unit, default: value },
    ];
    Object.assign(output, { unit, formula: 'q' });
    const row = takeoff(project).rows[0];
    near(row?.quantity, expected);
    assert.equal(row?.unit, target);
  }
  const project = fixture();
  const output = definition(project);
  delete output.piece;
  present(project.recipes.tee).inputs = [
    { name: 'q', type: 'number', unit: 'ft2', default: 100 },
  ];
  Object.assign(output, {
    unit: 'ft2',
    formula: 'q',
    allowance: { wastePercent: 10, packageSize: 32 },
  });
  assert.deepEqual(
    takeoff(project).rows.map((r) => [
      r.subItem.label,
      r.quantity,
      r.orderQuantity,
    ]),
    [
      ['Ceiling', 110, 128],
      ['Rounding', 18, 128],
    ],
  );
  const result = calculateProject(project);
  near(result.outputs[0]?.adjustedAmount, 110);
  assert.equal(result.outputs[0]?.packageCount, 4);
  assert.ok(
    exportQuantities(project, 'csv', result).includes('purchasedAmount'),
  );
  assert.deepEqual(
    (JSON.parse(exportQuantities(project, 'json', result)) as CalculationResult)
      .totals,
    result.totals,
  );
  assert.equal(typeof exportPieces(project, 'csv', result), 'string');
});

void test('stock differs from net cuts; waste/packages apply once; invalid stock never falls back; nullish stock permits cut', () => {
  const project = fixture();
  const output = definition(project);
  output.formula = '5';
  present(output.piece).stockLength = { formula: 'stock', unit: 'ft' };
  output.allowance = { wastePercent: 10, packageSize: 4 };
  const result = calculateProject(project);
  const row = present(estiMakerTakeoff(project, result).rows[0]);
  near(row.orderQuantity, 80);
  near(row.quantity, 10);
  near(estiMakerTakeoff(project, result).rows[1]?.quantity, 70);
  assert.equal(row.pieceCount, 8);
  assert.equal(row.provenance.physicalLengthSource, 'stock');
  near(row.cutSchedule?.[0]?.length.value, 2);
  near(row.pieceLength?.value, 10);
  for (const value of [0, -1, NaN, Infinity]) {
    const changed = structuredClone(result);
    present(changed.outputs[0]).stockLength = { value, unit: 'ft' };
    assert.equal(
      presentQuantities(project, changed)[0]?.issue?.code,
      'invalid-stock-length',
    );
    assert.throws(
      () => estiMakerTakeoff(project, changed),
      /positive physical stock length/,
    );
  }
  const noStock = structuredClone(result);
  // Runtime compatibility: nullish missing stock has no artificial separate policy.
  Object.assign(present(noStock.outputs[0]), { stockLength: null });
  const cut = present(estiMakerTakeoff(project, noStock).rows[0]);
  near(cut.orderQuantity, 16);
  assert.equal(cut.provenance.physicalLengthSource, 'cut');
  output.allowance = { wastePercent: 0, packageSize: 2.5 };
  output.formula = '6';
  near(present(takeoff(project).rows[0]).orderQuantity, 75);
});

void test('count-only materials export ordinary descriptions and purchased numbers', () => {
  const project = fixture();
  delete definition(project).piece;
  definition(project).name = 'Door Frames';
  const row = present(takeoff(project).rows[0]);
  assert.equal(row.baseDescription, 'Door Frames');
  assert.equal(row.description, 'Door Frames (count)');
  assert.equal(row.quantity, 75);
  assert.equal(row.unit, 'count');
  assert.equal(row.provenance.originalAmount, 75);
});

void test('inferred counts round up per group without a rounding child', () => {
  const project = fixture();
  delete definition(project).piece;
  definition(project).allowance = { wastePercent: 10 };
  const rows = () =>
    takeoff(project).rows.map((r) => [
      r.subItem.kind,
      r.subItem.label,
      r.quantity,
      r.orderQuantity,
    ]);
  assert.deepEqual(rows(), [['group', 'Ceiling', 83, 83]]);
  project.groups.other = { id: 'other', name: 'Corridor', geometryIds: ['g'] };
  project.assignments.b = {
    ...present(project.assignments.a),
    id: 'b',
    groupId: 'other',
  };
  const order = present(calculateProject(project).outputs[0]);
  near(order.adjustedAmount, 165);
  assert.equal(order.purchasedAmount, 166);
  assert.deepEqual(rows(), [
    ['group', 'Ceiling', 83, 166],
    ['group', 'Corridor', 83, 166],
  ]);
});

void test('producer prepares count and named zero area rows without a skipped import workflow', () => {
  const project = importFixture();
  const entries = presentQuantities(project, calculateProject(project));
  assert.equal(
    entries.find((entry) => entry.description === '5/8 Gyp')?.missing,
    'input',
  );
  const result = takeoff(project);
  assert.deepEqual(result, countsContract);
  assert.equal(result.calculationComplete, false);
  assert.equal(result.rows.length, 4);
  const count = present(result.rows[2]);
  const missing = present(result.rows[3]);
  assert.equal(count.description, 'Door Frames (count)');
  assert.equal(count.quantity, 75);
  assert.equal(count.unit, 'count');
  assert.equal(missing.description, '5/8 Gyp (missing quantity)');
  assert.equal(missing.quantity, 0);
  assert.equal(missing.unit, 'SF');
  assert.ok(!('skipped' in result));
  assert.ok(!('unresolved' in missing));
});

void test('missing required dimensions export named zero rows; scalar and broken formulas remain producer errors', () => {
  const project = fixture();
  delete present(present(project.recipes.tee).inputs[0]).default;
  const missing = present(takeoff(project).rows[0]);
  assert.equal(missing.description, 'Tee (missing quantity)');
  assert.equal(missing.quantity, 0);
  assert.equal(missing.unit, 'LF');
  assert.equal(missing.provenance.originalAmount, null);
  assert.equal(takeoff(project).calculationComplete, false);
  delete definition(project).piece;
  definition(project).unit = 'scalar';
  present(project.recipes.tee).inputs = [];
  assert.throws(() => takeoff(project), /no physical LF\/SF dimension/);
  definition(project).formula = 'unknown';
  assert.throws(() => takeoff(project), /Correct the calculation diagnostics/);
  const result = calculateProject(fixture());
  present(result.outputs[0]).modeling = 'unresolved';
  assert.throws(
    () => estiMakerTakeoff(project, result),
    /Resolve this assembly/,
  );
  present(result.outputs[0]).modeling = 'estimate';
  present(result.outputs[0]).purchasedAmount = Infinity;
  assert.throws(
    () => estiMakerTakeoff(project, result),
    /finite and nonnegative/,
  );
  present(result.outputs[0]).purchasedAmount = 75;
  delete present(result.outputs[0]).quantityKey;
  assert.throws(
    () => estiMakerTakeoff(project, result),
    /semantic purchase bucket identity/,
  );
});

void test('three wall types share one 388-sheet order with fractional group requirements', () => {
  const project = fixture();
  const def = definition(project);
  delete def.piece;
  Object.assign(def, {
    unit: 'ft2',
    formula: 'areaPerSheet * sheets',
    allowance: { wastePercent: 0, packageSize: 40 },
  });
  const recipe = present(project.recipes.tee);
  recipe.inputs = [
    { name: 'areaPerSheet', type: 'number', unit: 'ft2', default: 40 },
    { name: 'sheets', type: 'number', unit: 'scalar' },
  ];
  const original = present(project.assignments.a);
  project.assignments = {};
  for (const [i, sheets] of [292.3, 82.4, 12.7].entries()) {
    const id = String(i);
    project.groups[id] = { id, name: 'Type ' + id, geometryIds: ['g'] };
    project.assignments[id] = {
      ...original,
      id,
      groupId: id,
      inputs: { sheets },
    };
  }
  const result = takeoff(project);
  assert.equal(new Set(result.rows.map((r) => r.orderId)).size, 1);
  assert.deepEqual(
    result.rows.map((r) => r.subItem.label),
    ['Type 0', 'Type 1', 'Type 2', 'Rounding'],
  );
  for (const [i, n] of [292.3, 82.4, 12.7, 0.6].entries()) {
    near(result.rows[i]?.packageQuantity, n);
    near(result.rows[i]?.quantity, n * 40);
    assert.equal(result.rows[i]?.pieceCount, 388);
    near(result.rows[i].orderQuantity, 15520);
  }
});

function modeledFixture() {
  const project = fixture();
  const model: ConstructionResult = {
    pieces: [2, 4].map((feet, index) => ({
      id: `p${String(index)}`,
      assignmentId: 'a',
      recipeId: 'tee',
      groupId: 'group',
      geometryId: 'g',
      materialId: 'tee',
      role: 'tee',
      start: { x: 0, y: 0, z: 0 },
      end: { x: feet, y: 0, z: 0 },
      cutLength: 0,
      stockLength: 10,
      wastePercent: 10,
      packageSize: 4,
      width: 0.01,
      depth: 0.01,
      sectionRotation: 0,
    })),
    surfaces: [
      {
        id: 's1',
        assignmentId: 'a',
        groupId: 'group',
        recipeId: 'tee',
        geometryId: 'g',
        materialId: 'tile',
        finishId: 'tile',
        face: 'ceiling',
        layers: 1,
        points: [
          { x: 0, y: 0, z: 0 },
          { x: 10, y: 0, z: 0 },
          { x: 10, y: 10, z: 0 },
          { x: 0, y: 10, z: 0 },
        ],
        geometricArea: 0,
        area: 0,
      },
    ],
    purchases: [],
    diagnostics: [],
    complete: true,
  };
  const calculate = (): CalculationResult => {
    summarizeMaterials(project, model);
    return {
      outputs: modeledOutputs(project, model),
      sourceCoverage: calculateProject(project).sourceCoverage,
      model,
      totals: [],
      complete: true,
      coverage: { modeledOutputs: 2, estimateOutputs: 0, complete: true },
    };
  };
  return { project, model, calculate };
}

void test('mixed modeled cuts/common stock preserve one purchase bucket and required cut schedule', () => {
  const { project, calculate, model } = modeledFixture();
  const rows = estiMakerTakeoff(project, calculate()).rows;
  assert.equal(rows.length, 3);
  near(present(rows[0]).orderQuantity, 40);
  near(present(rows[0]).quantity, 6);
  near(present(rows[1]).quantity, 34);
  assert.equal(present(rows[0]).pieceCount, 4);
  // 2 ft + 4 ft share one stick. With 10% waste, 1.1 sticks require a single four-stick package.
  assert.equal(present(rows[0]).provenance.packedCount, 1);
  near(present(rows[0]).provenance.wasteAmount, 0.1);
  assert.equal(present(rows[0]).provenance.packageSize, 4);
  assert.equal(present(present(rows[0]).cutSchedule).length, 2);
  assert.equal(
    present(present(rows[0]).cutSchedule).reduce((n, cut) => n + cut.count, 0),
    2,
  );
  near(present(rows[2]).quantity, 100);
  assert.equal(present(rows[0]).source.outputId, null);
  delete present(model.pieces[0]).stockLength;
  delete present(model.pieces[1]).stockLength;
  const cuts = estiMakerTakeoff(project, calculate()).rows.filter(
    (row) => row.unit === 'LF',
  );
  assert.equal(cuts.length, 4);
  assert.ok(cuts.every((row) => row.provenance.physicalLengthSource === 'cut'));
});

void test('semantic IDs survive quantity/name/source changes, reorder and unrelated modeled insertions', () => {
  const project = fixture();
  const original = present(takeoff(project).rows[0]);
  project.name = 'Renamed';
  project.revision++;
  present(project.groups.group).name = 'Renamed group';
  project.geometries.other = {
    ...present(project.geometries.g),
    id: 'other',
    name: 'New trace',
  };
  present(project.groups.group).geometryIds.unshift('other');
  definition(project).formula = '100';
  definition(project).name = 'Renamed output';
  assert.equal(present(takeoff(project).rows[0]).lineId, original.lineId);
  const cached = calculateProject(project);
  present(project.groups.group).name = 'Latest label';
  assert.equal(
    presentQuantities(project, cached)[0]?.row?.source.groupLabel,
    'Latest label',
  );
  const modeled = modeledFixture();
  const before = estiMakerTakeoff(modeled.project, modeled.calculate()).rows;
  modeled.model.pieces.reverse();
  modeled.model.pieces.unshift({
    ...present(modeled.model.pieces[0]),
    id: 'unrelated',
    materialId: 'unrelated',
    assignmentId: 'other',
  });
  modeled.model.surfaces.unshift({
    ...present(modeled.model.surfaces[0]),
    id: 'unrelated-surface',
    materialId: 'other',
  });
  const after = estiMakerTakeoff(modeled.project, modeled.calculate()).rows;
  for (const row of before)
    assert.ok(after.some((entry) => entry.lineId === row.lineId));
  modeled.model.pieces.push({
    ...present(modeled.model.pieces[1]),
    id: 'additional-source',
    geometryId: 'another-trace',
  });
  const changed = estiMakerTakeoff(modeled.project, modeled.calculate()).rows;
  assert.ok(changed.some((row) => row.lineId === present(before[0]).lineId));
});

void test('component output IDs remain traceable within a shared material order', () => {
  const project = fixture();
  const child = structuredClone(present(project.recipes.tee));
  project.recipes.tee = {
    ...child,
    category: 'System',
    outputs: [],
    components: [
      { id: 'a/b', assembly: child, bindings: {} },
      { id: 'c', assembly: child, bindings: {} },
    ],
  };
  const rows = takeoff(project).rows;
  assert.equal(rows.length, 2);
  assert.equal(present(rows[0]).orderId, present(rows[1]).orderId);
  assert.deepEqual(
    rows[0]?.provenance.sourceRefs.map((r) => r.outputId),
    [componentOutputId('a/b', 'tee'), componentOutputId('c', 'tee')],
  );
  near(rows[0].quantity, 300);
  near(rows[1]?.quantity, 0);
  assert.equal(present(rows[0]).category, child.category);
});

void test('producer errors do not become missing-dimension zeros; required identity errors reject export', () => {
  const project = fixture();
  definition(project).formula = 'unknown';
  assert.throws(() => takeoff(project), /Correct the calculation diagnostics/);
  definition(project).formula = '75';
  const result = calculateProject(project);
  result.outputs.push(structuredClone(present(result.outputs[0])));
  assert.throws(
    () => estiMakerTakeoff(project, result),
    /duplicate line identities/,
  );
  project.id = '';
  assert.throws(() => takeoff(project), /project identity/);
});

void test('missing sheet scale does not erase explicit quantities that do not require calibration', () => {
  const project = fixture();
  const geometry = present(project.geometries.g);
  geometry.kind = 'path';
  geometry.points = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
  ];
  present(project.recipes.tee).geometryKinds = ['path'];
  delete present(project.sheets.s).calibration;
  near(present(takeoff(project).rows[0]).quantity, 150);
});
