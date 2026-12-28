import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createProject } from '../../src/core/geometry.ts';
import { Problem } from '../src/common.ts';
import { Ledger, unwrap } from '../src/ledger.ts';
import { query, prepare, initialPlan, modelId } from '../src/queries.ts';

// Count the actual KV writes. The integration test in wake.mjs also checks
// the same handoff through Wrangler, across restart and draft cleanup.
function store() {
  const rows = new Map();
  const storage = {
    writes: 0,
    reads: 0,
    rows,
    kv: {
      get(key) {
        storage.reads++;
        return structuredClone(rows.get(key));
      },
      put(key, value) {
        storage.writes++;
        rows.set(key, structuredClone(value));
      },
    },
    transactionSync(perform) {
      const saved = new Map(rows);
      try {
        perform();
        if (storage.interrupt) throw new Problem(503, 'interrupted');
      } catch (error) {
        rows.clear();
        for (const [key, value] of saved) rows.set(key, value);
        throw error;
      }
    },
  };
  return storage;
}
const actor = {
  id: 'tester',
  name: 'Tester',
  kind: 'session',
  role: 'owner',
  writable: true,
};
function rename(ledger, expectedRevision, name) {
  const edit = {
    expectedRevision,
    name: 'project.rename',
    payload: { name },
    operationId: 'rename-' + name,
  };
  return ledger.run(() => ledger.edit(actor, edit));
}
test('one immutable project export serves a burst, then supports a cold pinned draft', async () => {
  const source = store();
  const parent = new Ledger(source, true);
  parent.initialize(createProject('start'));
  unwrap(await rename(parent, 0, 'first'));
  const base = parent.exportBase(1);
  unwrap(await rename(parent, 1, 'second'));
  const rows = store();
  const before = source.reads;
  for (let i = 0; i < 12; i++) {
    const reader = new Ledger(rows, true);
    reader.seedWorkspace(parent.exportBase(1), 1, true);
    assert.equal(reader.session.projectName, 'first');
    assert.equal(reader.session.observation.expectedRevision, 0);
    assert.equal(reader.revision, 0);
  }
  assert.equal(rows.writes, 0);
  assert.equal(source.reads, before);
  assert.equal(JSON.parse(parent.exportBase(2)).name, 'second');
  assert.equal(JSON.parse(parent.exportBase(1)).name, 'first');
  const draft = new Ledger(rows, true);
  draft.seedWorkspace(base, 1, true);
  rows.interrupt = true;
  assert.equal((await rename(draft, 0, 'third')).ok, false);
  assert.equal(rows.rows.size, 0);
  assert.equal(draft.session.projectName, 'first');
  rows.interrupt = false;
  rows.writes = 0;
  assert.equal(unwrap(await rename(draft, 0, 'third')).revision, 1);
  assert.equal(rows.writes, 4); // base, change, revision and receipt
  assert.equal(rows.rows.get('baseRevision'), 1);
  assert.equal(rows.rows.has('snapshot:0'), false);
  const cold = new Ledger(rows, true);
  assert.equal(cold.needsBase, true);
  assert.throws(
    () => cold.seedWorkspace(parent.exportBase(2), 2, true),
    /another project revision/,
  );
  cold.seedWorkspace(base, 1, false);
  assert.equal(cold.session.projectName, 'third');
  assert.equal(cold.snapshot(0).name, 'first');
  assert.equal(cold.snapshot(0).revision, 0);
  assert.equal(unwrap(await rename(cold, 0, 'third')).replayed, true);
  assert.equal(rows.writes, 4);
  assert.equal(parent.session.projectName, 'second');
  assert.equal(parent.recent(0).length, 2);
});
test('drafts retain legacy full snapshots independently of the new pin setting', async () => {
  const rows = store();
  const project = createProject('before');
  project.revision = 35;
  const draft = new Ledger(rows, true);
  draft.seedWorkspace(JSON.stringify(project), 35, false);
  assert.equal(draft.revision, 0);
  assert.equal(rows.rows.get('baseRevision'), undefined);
  assert.equal(JSON.parse(rows.rows.get('snapshot:0')).revision, 0);
  unwrap(await rename(draft, 0, 'after'));
  const cold = new Ledger(rows, true);
  assert.equal(cold.needsBase, false);
  assert.equal(cold.session.projectName, 'after');
  assert.equal(cold.snapshot(0).name, 'before');
  const legacy = new Ledger(store(), true);
  legacy.seedWorkspace(project, 35, true);
  assert.equal(legacy.session.projectName, 'before');
  assert.equal(legacy.revision, 0);
  const wrong = new Ledger(store(), true);
  wrong.seedWorkspace(JSON.stringify(project), 34, true);
  assert.throws(() => wrong.snapshot(0), /Incorrect parent revision/);
});
test('live readers, regions and overlays stay on one takeoff and revision', async () => {
  const ledger = new Ledger(store(), true);
  const source = createProject('Views');
  source.sheets.plan = {
    id: 'plan',
    assetId: 'file',
    name: 'Plan',
    pageIndex: 0,
    width: 612,
    height: 396,
  };
  source.geometries.wall = {
    id: 'wall',
    name: 'Wall',
    sheetId: 'plan',
    kind: 'path',
    points: [
      { x: 5, y: 10 },
      { x: 64, y: 10 },
    ],
  };
  ledger.initialize(source);
  const change = async (name, payload = {}) =>
    unwrap(
      await ledger.run(() =>
        ledger.edit(actor, {
          operationId: crypto.randomUUID(),
          expectedRevision: ledger.revision,
          name,
          payload,
        }),
      ),
    );
  const crop = (takeoffId = 'main') =>
    prepare(ledger, {
      takeoffId,
      sheetId: 'plan',
      kind: 'image',
      mode: 'combined',
    })[0].task.overlay.geometries.map((g) => g.id);
  const inspect = () =>
    prepare(ledger, { kind: 'inspect', sheetId: 'plan' })[0].inspection
      .traceCount;
  const first = ledger.readTakeoff('main');
  assert.equal(first.geometries, ledger.session.workspaceView().geometries);
  assert.throws(() => first.geometries.wall.points.pop(), TypeError);
  assert.throws(() => ledger.readTakeoff('missing'), /Takeoff not found/);
  assert.deepEqual(crop(), ['wall']);
  assert.equal((await query(ledger, {})).counts.geometries, 1);
  assert.equal(ledger.readTakeoff('main'), first);
  await change('takeoff.create', {
    id: 'extra',
    name: 'Extra',
    kind: 'change-order',
  });
  assert.notEqual(ledger.readTakeoff('main'), first);
  assert.deepEqual(crop('extra'), []);
  assert.deepEqual(crop(), ['wall']);
  // A worker's first plan request can borrow only its assigned takeoff.
  // Compare the packets with a real fresh draft at a nonzero parent revision.
  const work = { takeoffId: 'extra', baseRevision: ledger.revision };
  const branch = new Ledger(store(), true);
  branch.seedWorkspace(
    ledger.exportBase(work.baseRevision),
    work.baseRevision,
    true,
  );
  const plan = { kind: 'inspect', sheetId: 'plan', maxDimension: 512 };
  for (const args of [
    plan,
    {
      kind: 'image',
      regions: [{ sheetId: 'plan' }, { sheetId: 'plan', mode: 'combined' }],
    },
    { kind: 'search' },
  ]) {
    const actual = initialPlan(ledger, work, {
      ...args,
      takeoffId: 'main',
      revision: 0,
    });
    assert.deepEqual(actual, prepare(branch, { ...args, takeoffId: 'extra' }));
    assert.equal(actual[0].revision, 0);
    assert.equal(actual[0].takeoffId, 'extra');
  }
  assert.equal(initialPlan(ledger, work, { ...plan, revision: 1 }), undefined);
  assert.equal(initialPlan(ledger, work, { kind: 'calculate' }), undefined);
  assert.equal(
    initialPlan(branch, { ...work, baseRevision: 0 }, plan),
    undefined,
  );
  await change('geometry.put', { ...source.geometries.wall, id: 'second' });
  assert.equal(initialPlan(ledger, work, plan), undefined);
  assert.equal(inspect(), 2);
  assert.deepEqual(crop(), ['wall', 'second']);
  assert.equal(
    (await query(ledger, { takeoffId: 'extra' })).counts.geometries,
    0,
  );
  assert.equal((await query(ledger, { collection: 'geometries' })).total, 2);
  await change('history.undo');
  assert.equal(inspect(), 1);
  assert.deepEqual(crop(), ['wall']);
  await change('history.redo');
  assert.equal(inspect(), 2);
  await assert.rejects(query(ledger, { revision: 1 }), /stale/);
  const draft = new Ledger(store(), true);
  draft.seedWorkspace(
    ledger.exportBase(ledger.revision),
    ledger.revision,
    true,
  );
  const draftView = draft.readTakeoff('main');
  assert.notEqual(draftView, draft.readTakeoff('main'));
  assert.equal(
    draftView.geometries.wall,
    draft.readTakeoff('main').geometries.wall,
  );
  assert.equal(Object.isFrozen(draftView.geometries.wall.points), true);
});
test('hosted pages reuse only the exact authorized model and previews keep the project', async () => {
  const ledger = new Ledger(store(), true);
  const project = createProject('Original');
  ledger.initialize(project);
  const args = { kind: 'calculate', name: 'pieces', compute: 'cloud' };
  const first = await prepare(ledger, args);
  assert.equal('project' in first.task, false);
  const key = await modelId('org', first);
  const serialize = ledger.session.serializeProject.bind(ledger.session);
  ledger.session.serializeProject = () =>
    assert.fail('serialized a warm revision');
  ledger.exported = undefined;
  const next = await prepare(ledger, {
    ...args,
    name: 'diagnostics',
    offset: 5,
  });
  assert.equal(await modelId('org', next), key);
  ledger.session.serializeProject = serialize;
  const replacement = new Ledger(store(), true);
  replacement.initialize({ ...project, name: 'Recreated' });
  const reset = await prepare(replacement, args);
  assert.equal(reset.revision, first.revision);
  const draft = { ...first, workId: 'one' };
  const ids = await Promise.all([
    modelId('org', first),
    modelId('other', first),
    modelId('org', { ...first, projectId: 'other' }),
    modelId('org', draft),
    modelId('org', { ...draft, workId: 'two' }),
    modelId('org', { ...draft, revision: 1 }),
    modelId('org', { ...draft, takeoffId: 'other' }),
    modelId('org', { ...reset, workId: 'one' }),
    modelId('org', reset),
  ]);
  assert.equal(new Set(ids).size, ids.length);
  unwrap(await rename(ledger, 0, 'Changed'));
  const changed = await prepare(ledger, args);
  assert.notEqual(changed.snapshot.digest, first.snapshot.digest);
  assert.equal(JSON.parse(ledger.exportBase(0)).name, 'Original');
  for (const fields of [
    { compute: 'device' },
    {
      name: 'preview',
      commands: [{ name: 'project.rename', payload: { name: 'Preview' } }],
    },
  ]) {
    const [full] = await prepare(ledger, { ...args, ...fields });
    assert.equal(full.task.project.name, 'Changed');
  }
});
