import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateProject, quantityReport } from '../../src/core/calculations';
import { executeCommandOnDraft } from '../../src/core/commands';
import { importFixture } from '../fixtures/quantity-project';

void test('compact inspection counts sources without reading or cloning individual contributions', () => {
  const project = importFixture();
  const result = calculateProject(project);
  const output = result.outputs.find((row) => !row.complete);
  assert.ok(output && output.sources.length && output.diagnostics.length);
  output.diagnostics.push(...output.diagnostics);
  const inspect = (payload: object) =>
    executeCommandOnDraft(
      project,
      { name: 'quantities.inspect', payload },
      true,
      () => result,
    ).data;
  const full = {
    ...quantityReport(result, project),
    sourceCoverage: result.sourceCoverage,
  };
  assert.deepEqual(inspect({}), full);
  const outputs = result.outputs.map(({ sources, ...row }) => ({
    ...row,
    sourceCount: sources.length,
    diagnostics: [...new Set(row.diagnostics)],
  }));
  Object.defineProperty(output.sources, 0, {
    get() {
      throw new Error('read a source');
    },
  });
  assert.deepEqual(inspect({ compact: true }), { ...full, outputs });
});

void test('quantity filter narrows only outputs and can distinguish repeated formula IDs', () => {
  const project = importFixture();
  const assignment = project.assignments.a;
  assert.ok(assignment);
  project.assignments.second = {
    ...assignment,
    id: 'second',
    inputs: { cut: 3 },
  };
  const result = calculateProject(project);
  const inspect = (filter: object) =>
    executeCommandOnDraft(project, {
      name: 'quantities.inspect',
      payload: { filter },
    }).data;
  const full = {
    ...quantityReport(result, project),
    sourceCoverage: result.sourceCoverage,
  };
  const outputs = result.outputs.filter((row) => row.outputId === 'tee');
  assert.equal(outputs.length, 2);
  assert.deepEqual(inspect({ outputId: 'tee' }), { ...full, outputs });
  const row = outputs[0];
  assert.ok(row?.quantityKey);
  assert.deepEqual(inspect({ outputId: 'tee', quantityKey: row.quantityKey }), {
    ...full,
    outputs: [row],
  });
  assert.deepEqual(inspect({ outputId: 'absent' }), { ...full, outputs: [] });
});
