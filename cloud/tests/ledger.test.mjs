import { mock, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createProject } from '../../src/core/geometry.ts';
import { Problem } from '../src/common.ts';
import { Ledger, unwrap } from '../src/ledger.ts';
import {
  estimateReference,
  query,
  prepare,
  initialPlan,
} from '../src/queries.ts';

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
      delete: (key) => rows.delete(key),
      list: ({ prefix }) =>
        structuredClone(
          [...rows].filter(([key]) => key.startsWith(prefix)).sort(),
        ),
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
  assert.equal(rows.writes, 5); // base, change, revision, names and receipt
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
  assert.equal(rows.writes, 5);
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
test('one page of changes covers many small edits and stays short', async () => {
  const catchUp = async (count, name, limit) => {
    const ledger = new Ledger(store(), true);
    ledger.initialize(createProject('start'));
    for (let i = 0; i < count; i++)
      unwrap(
        await ledger.run(() =>
          ledger.edit(actor, {
            operationId: 'put-' + String(i),
            expectedRevision: i,
            name: 'group.put',
            payload: { id: name(i), name: 'Item', geometryIds: [] },
          }),
        ),
      );
    const pages = [];
    for (let next = { after: 0, offset: 0 }; next; next = pages.at(-1).next)
      pages.push(ledger.changedRecords(next.after, next.offset, limit));
    assert.deepEqual(
      pages.flatMap((page) =>
        page.changes.flatMap((change) =>
          change.records.map((row) => [change.revision, row.id, row.action]),
        ),
      ),
      Array.from({ length: count }, (_, i) => [i + 1, name(i), 'add']),
    );
    return pages;
  };
  const sizes = (pages) => pages.map((page) => page.changes.length);
  const short = (i) => 'item-' + String(i);
  assert.deepEqual(sizes(await catchUp(200, short, 150)), [150, 50]);
  assert.deepEqual(sizes(await catchUp(130, short, 60)), [60, 60, 10]);
  assert.deepEqual(sizes(await catchUp(20, short, 5)), [5, 5, 5, 5]);
  // Long IDs from an import end the page early, never before 12 revisions.
  const long = await catchUp(100, (i) => short(i) + 'x'.repeat(1000), 150);
  for (const page of long)
    assert.ok(JSON.stringify(page.changes).length <= 40_000 + 100);
  assert.equal(long.length, 3);
  const longest = await catchUp(30, (i) => short(i) + 'x'.repeat(6000), 150);
  assert.deepEqual(sizes(longest), [12, 12, 6]);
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

test('a cloud estimate names its revision and the edits since earlier ones', async () => {
  const ledger = new Ledger(store(), true);
  ledger.initialize({ ...createProject('One'), notes: 'x'.repeat(200_000) });
  const args = { kind: 'calculate', name: 'pieces', compute: 'cloud' };
  const first = estimateReference(ledger, args);
  assert.deepEqual(first.from.held, []);
  const later = estimateReference(ledger, { ...args, offset: 50 });
  assert.equal(later.model, first.model);
  assert.equal(later.task.offset, 50);
  assert.equal('project' in later.task, false);
  assert.equal(
    estimateReference(ledger, { ...args, compute: undefined }),
    undefined,
  );
  for (let i = 0; i < 20; i++) unwrap(await rename(ledger, i, 'name-' + i));
  const { model, from } = estimateReference(ledger, args);
  // Sixteen names are kept, and the first of them is the furthest start.
  assert.equal(from.held.at(-1).revision, 5);
  assert.ok(from.changes.length <= 16);
  assert.equal(from.held[0].revision, 19);
  assert.equal(ledger.kv.get('model-names').length, 16);
  assert.equal(new Ledger(ledger.storage, true).modelName(20), model);
  // One large edit stays in the first estimate after it, not in later ones.
  const large = 'y'.repeat(90_000);
  const note = { name: 'notes.write', payload: { markdown: large } };
  const edit = { ...note, expectedRevision: 20, operationId: 'large' };
  unwrap(await ledger.run(() => ledger.edit(actor, edit)));
  assert.equal(estimateReference(ledger, args).from.changes.length, 1);
  unwrap(await rename(ledger, 21, 'after'));
  assert.equal(estimateReference(ledger, args).from.changes.length, 1);
});

/** Fail on the reads that only a full project load needs. */
function withoutProject(rows, journal = false) {
  const { get } = rows.kv;
  rows.kv.get = (key) => {
    assert.ok(
      !key.startsWith('snapshot:') && (journal || !key.startsWith('edit:')),
      'read ' + key,
    );
    return get(key);
  };
  return () => (rows.kv.get = get);
}
test('a cold room coordinates agents without loading the project', async () => {
  void mock.module('cloudflare:workers', () => ({
    DurableObject: class {
      constructor(ctx, env) {
        this.ctx = ctx;
        this.env = env;
      }
    },
  }));
  globalThis.WebSocketRequestResponsePair ??= class {};
  const { ProjectRoom } = await import('../src/rooms.ts');
  const rows = store();
  const checked = [];
  const env = {
    MEMBERSHIP_JOURNAL: 'compact',
    DIRECTORY: {
      prepare: () => ({
        bind: (...values) => {
          checked.push(values[0]);
          return {
            first: () => Promise.resolve({ 1: 1 }),
            run: () => Promise.resolve(),
          };
        },
      }),
    },
  };
  // Every call gets a new object, as after an idle eviction.
  const cold = (name = 'org:job') =>
    new ProjectRoom(
      {
        storage: rows,
        id: { name },
        waitUntil() {},
        setWebSocketAutoResponse() {},
        getWebSockets: () => [],
      },
      env,
    );
  const agent = { ...actor, kind: 'token', key: 'key', orgId: 'org' };
  assert.deepEqual(await cold().send(agent, 'early', { text: 'Hi' }), {
    ok: false,
    status: 404,
    message: 'Project not initialized',
    details: undefined,
  });
  unwrap(await cold().initialize(createProject('Job', 'job')));
  unwrap(
    await cold().edit(actor, {
      expectedRevision: 0,
      name: 'project.rename',
      payload: { name: 'Next' },
      operationId: 'rename',
    }),
  );
  const [work] = unwrap(
    await cold().start(
      agent,
      'start',
      [{ agent: 'A', takeoffId: 'main', scope: 'Walls' }],
      'queue',
    ),
  );
  checked.length = 0;
  const restore = withoutProject(rows);
  assert.equal(unwrap(await cold().activity(agent, 0)).revision, 1);
  assert.equal(unwrap(await cold().send(agent, 'chat', { text: 'Hi' })).id, 1);
  const pull = { queue: 'queue', worker: 'one', takeNext: true };
  assert.equal(
    unwrap(await cold().next(agent, 'pull', pull)).assignment.id,
    work.id,
  );
  const discarded = await cold().discard(agent, 'drop', work.id, 0, 0, 1);
  assert.deepEqual(unwrap(discarded), { discarded: work.id });
  // The room name supplies the project ID for each access check.
  assert.deepEqual(checked, ['job', 'job', 'job']);
  restore();
  // Without a name the saved project still identifies itself.
  const unnamed = cold('');
  unnamed.ctx.id = {};
  unwrap(await unnamed.send(agent, 'unnamed', { text: 'Hi' }));
  assert.equal(checked.at(-1), 'job');
});
test('a cold sync answers recent edits from the journal alone', async () => {
  const rows = store();
  const live = new Ledger(rows, true);
  const source = createProject('Sync');
  source.sheets.plan = {
    id: 'plan',
    assetId: 'file',
    name: 'Plan',
    pageIndex: 0,
    width: 612,
    height: 396,
  };
  const geometryIds = Array.from({ length: 60 }, (_, i) => 'g' + String(i));
  for (const id of geometryIds)
    source.geometries[id] = {
      id,
      name: id,
      sheetId: 'plan',
      kind: 'count',
      points: [{ x: 1, y: 1 }],
    };
  source.groups.all = { id: 'all', name: 'All', geometryIds };
  live.initialize(source);
  const edits = [
    ['project.rename', { name: 'A' }],
    ['group.updateMembers', { id: 'all', remove: ['g30'] }],
    ['project.rename', { name: 'B' }],
    ['history.undo', {}],
    ['history.undo', {}],
    ['history.redo', {}],
  ];
  for (const [i, [name, payload]] of edits.entries())
    unwrap(
      await live.run(() =>
        live.edit(actor, {
          name,
          payload,
          expectedRevision: i,
          operationId: 'edit-' + String(i),
        }),
      ),
    );
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const revision = edits.length;
  const restore = withoutProject(rows, true);
  for (const reader of [actor, { ...actor, id: 'other' }])
    for (let after = 0; after <= revision; after++)
      assert.deepEqual(
        plain(new Ledger(rows, true).sync(reader, after, true)),
        plain(live.sync(reader, after, true)),
      );
  restore();
  // An older client needs the project to expand compact groups.
  for (const after of [-1, 0, 1, 5, revision, revision + 1])
    assert.deepEqual(
      plain(new Ledger(rows, true).sync(actor, after)),
      plain(live.sync(actor, after)),
    );
});
test('a cold room prepares several large bases with one journal replay', () => {
  const rows = store();
  const project = createProject('Large');
  project.notes = 'x'.repeat(2_100_000);
  rows.kv.put('snapshot:0', 6);
  const text = JSON.stringify(project);
  for (let i = 0; i < 6; i++)
    rows.kv.put(
      'snapshot:0:' + String(i),
      text.slice(i * 400_000, (i + 1) * 400_000),
    );
  rows.kv.put('revision', 0);
  const ledger = new Ledger(rows, true);
  const first = ledger.exportBase(0);
  const reads = rows.reads;
  assert.equal(ledger.exportBase(0), first);
  assert.equal(first, text);
  assert.equal(rows.reads, reads);
  // Loading the session afterward does not change the exported base.
  assert.equal(ledger.session.projectName, 'Large');
  assert.equal(ledger.exportBase(0), first);
});
test('ownership deltas are sent to version 2 readers and never saved', async () => {
  const project = createProject('owned');
  project.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'asset',
    pageIndex: 0,
    width: 612,
    height: 396,
  };
  const ids = Array.from({ length: 200 }, (_, i) => 'trace-' + String(i));
  for (const id of ids)
    project.geometries[id] = {
      id,
      name: 'Count',
      kind: 'count',
      sheetId: 's',
      points: [{ x: 1, y: 1 }],
    };
  project.takeoffs.co = {
    id: 'co',
    name: 'Change',
    kind: 'change-order',
    mainTakeoffId: 'main',
    owned: { geometries: ids, groups: [], recipes: [], assignments: [] },
  };
  const storage = store();
  const ledger = new Ledger(storage, true);
  ledger.initialize(project);
  unwrap(
    await ledger.run(() =>
      ledger.edit(actor, {
        expectedRevision: 0,
        name: 'geometry.delete',
        takeoffId: 'co',
        payload: { id: ids[50] },
        operationId: 'delete-one',
      }),
    ),
  );
  const saved = storage.rows.get('edit:1');
  assert.equal(saved, JSON.stringify(ledger.session.lastChange));
  const send = (version) => ledger.sync(actor, 0, version).changes;
  assert.equal(
    JSON.stringify(send(false)),
    JSON.stringify([JSON.parse(saved)]),
  );
  assert.equal(JSON.stringify(send(true)), JSON.stringify(send(false)));
  assert.equal(send(2)[0].format, 'members/2');
  assert.equal(ledger.modelChanges(0, 2)[0].format, 'members/2');
  assert.ok(!('format' in ledger.modelChanges(0, true)[0]));
});

test('a project over the text limit is stored in lines for the project server', () => {
  const storage = store();
  const project = createProject('Large');
  for (let i = 0; i < 9000; i++) {
    const id = 'sheet-' + i;
    project.sheets[id] = {
      id,
      assetId: 'asset',
      pageIndex: i,
      name: 'x'.repeat(1000),
      width: 612,
      height: 792,
      rotation: 0,
      pdfToPage: [1, 0, 0, -1, 0, 792],
    };
  }
  const ledger = new Ledger(storage, true);
  ledger.initialize(structuredClone(project));
  assert.ok(ledger.remote);
  assert.equal(typeof storage.rows.get('snapshot:0'), 'object');
  // Only the project server may load it, even right after the import.
  assert.throws(() => new Ledger(storage, true).session, /project server/);
  const saved = JSON.parse([...ledger.catchUpText(0)].join('').slice(11));
  assert.deepEqual(saved, project);
}, 60_000);
test('an agent can add uploaded pages but never replace a sheet', async () => {
  const ledger = new Ledger(store(), true);
  ledger.initialize(createProject('start'));
  const agent = { ...actor, id: 'agent', kind: 'token' };
  const page = (id, pageIndex, extra = {}) => ({
    id,
    assetId: 'pdf',
    name: id,
    pageIndex,
    width: 612,
    height: 396,
    ...extra,
  });
  const put = (payload) => ({ name: 'sheet.put', payload });
  const send = (commands, extra = { addSheets: true }, caller = agent) =>
    ledger.run(() =>
      ledger.edit(caller, {
        name: 'batch',
        payload: { commands },
        expectedRevision: 0,
        operationId: crypto.randomUUID(),
        ...extra,
      }),
    );
  assert.equal((await send([put(page('a', 0))], {})).status, 403);
  assert.equal(
    unwrap(await send([put(page('a', 0)), put(page('b', 1))])).revision,
    1,
  );
  unwrap(
    await send(
      [
        {
          name: 'sheet.scale',
          payload: {
            id: 'a',
            paper: { value: 0.25, unit: 'in' },
            real: { value: 1, unit: 'ft' },
          },
        },
      ],
      { expectedRevision: 1 },
    ),
  );
  const scale = ledger.session.accepted.sheets.a.calibration;
  assert(scale);
  // An interrupted upload repeats every page, against any earlier revision.
  const again = unwrap(
    await send([put(page('a', 0, { name: 'Replaced' })), put(page('c', 0))]),
  );
  assert.equal(again.revision, 3);
  const { a, b, c } = ledger.session.accepted.sheets;
  assert.equal(a.name, 'a');
  assert.deepEqual(a.calibration, scale);
  assert.deepEqual([a.order, b.order, c.order], [0, 1, 2]);
  const same = unwrap(await send([put(page('a', 0)), put(page('c', 0))]));
  assert.deepEqual([same.revision, same.result.changed], [3, false]);
  // Spaces around an ID name the same sheet, and a repeat keeps the first.
  const padded = unwrap(
    await send([
      put(page(' a ', 0)),
      put(page(' e ', 0)),
      put(page('e', 1, { name: 'Second' })),
    ]),
  );
  assert.equal(padded.revision, 4);
  const { sheets } = ledger.session.accepted;
  assert.deepEqual(Object.keys(sheets).sort(), ['a', 'b', 'c', 'e']);
  assert.deepEqual([sheets.e.id, sheets.e.order], ['e', 3]);
  assert.deepEqual(sheets.a.calibration, scale);
  for (const commands of [
    [{ name: 'sheet.delete', payload: { id: 'a' } }],
    [{ name: 'sheet.put', payload: null }],
  ])
    assert.equal((await send(commands)).status, 400);
  const single = { ...put(page('d', 0)), addSheets: true };
  assert.equal((await send([], single)).status, 400);
});
