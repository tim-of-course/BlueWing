import { mock, test } from 'bun:test';
import assert from 'node:assert/strict';
import { starterAssemblies } from '../../src/core/assemblies.ts';
import { validateProject } from '../../src/core/commands.ts';
import { createProject } from '../../src/core/geometry.ts';
import { Problem } from '../src/common.ts';
import { Ledger, unwrap } from '../src/ledger.ts';
import {
  estimateReference,
  query,
  prepare,
  initialPlan,
} from '../src/queries.ts';
import { submission } from '../src/work.ts';
import { Pool } from '../renderer/src/pool.ts';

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
/** Main and a phase, each with a shared wall condition, an opening, a review
 * mark and a plan snippet. */
function detailedProject() {
  const project = createProject('Detailed', 'detailed');
  project.sheets.s = {
    id: 's',
    assetId: 'pdf',
    name: 'A1',
    pageIndex: 0,
    width: 600,
    height: 400,
    calibration: { feetPerUnit: 0.1 },
  };
  const wall = Object.values(starterAssemblies()).find((r) => r.wallTemplate);
  const main = Object.values(project.takeoffs)[0];
  const phase = { id: 'p', name: 'Phase', kind: 'phase', owned: {} };
  project.takeoffs.p = phase;
  for (const [k, target] of [
    ['m', project],
    ['p', phase],
  ]) {
    const ids = [1, 2, 3, 4].map((n) => k + n);
    for (const [n, id] of ids.entries())
      project.geometries[id] = {
        id,
        name: id,
        sheetId: 's',
        kind: 'path',
        points: [
          { x: 10, y: 10 + 10 * n },
          { x: 210, y: 10 + 10 * n },
        ],
      };
    const [group, recipe, use] = [k + '-g', k + '-r', k + '-a'];
    project.groups[group] = { id: group, name: group, geometryIds: ids };
    project.recipes[recipe] = { ...wall, id: recipe };
    const condition = {
      id: 'c',
      distance: 0,
      kind: 'corner',
      count: 1,
      memberOffsets: [{ along: 0, face: 0 }],
    };
    project.assignments[use] = {
      id: use,
      groupId: group,
      recipeId: recipe,
      inputs: {},
      allowances: {},
      geometryDetails: {
        [k + 1]: { wall: { conditions: [condition] } },
        [k + 2]: {
          wall: { conditions: [{ ...condition, ownerWallId: `${use}/${k}1` }] },
        },
      },
    };
    target.construction = {
      openings: { [k + '-o']: opening(k, 2) },
      headers: {},
      levels: { [k + '-l']: { id: k + '-l', name: 'L', elevation: 0 } },
      placements: {},
    };
    target.review = {
      snippets: { [k + '-s']: snippet(k, 'Detail') },
      marks: { [k + '-k']: mark(k, 4) },
    };
    if (target === phase)
      phase.owned = {
        geometries: ids,
        groups: [group],
        recipes: [recipe],
        assignments: [use],
      };
  }
  return { project, main: main.id };
}
const opening = (k, distance, wall = 3) => ({
  id: k + '-o',
  wallId: `${k}-a/${k}${wall}`,
  distance,
  width: 3,
  sill: 0,
  height: 7,
  jambCount: 1,
});
const mark = (k, wall) => ({
  id: k + '-k',
  target: { kind: 'wall', id: `${k}-a/${k}${wall}` },
  status: 'question',
  note: '',
});
const snippet = (k, name) => ({
  id: k + '-s',
  name,
  sheetId: 's',
  bounds: { x: 0, y: 0, width: 300, height: 200 },
  sources: [{ kind: 'geometry', id: k + 4 }],
  geometryIds: [k + 4],
  annotations: [],
  note: '',
});

test('a cold draft reads its base once and shares unchanged records', async () => {
  const { project, main } = detailedProject();
  const parent = new Ledger(store(), true);
  parent.initialize(project);
  const base = parent.exportBase(0);
  const rows = store();
  const open = () => {
    const draft = new Ledger(rows, true);
    draft.seedWorkspace(base, 0, true);
    return draft;
  };
  const move = { ids: ['m1'], dx: 1, dy: 0 };
  await open().edit(actor, {
    expectedRevision: 0,
    operationId: 'operation-1',
    takeoffId: main,
    name: 'geometry.move',
    payload: move,
  });
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (text, ...rest) => {
    if (text === base) parsed++;
    return parse(text, ...rest);
  };
  let draft, before;
  try {
    draft = open();
    assert.equal(draft.session.accepted.revision, 1);
    before = draft.snapshot(0);
  } finally {
    JSON.parse = parse;
  }
  assert.equal(parsed, 1);
  const { accepted } = draft.session;
  assert.equal(accepted.geometries.m1.points[0].x, 11);
  assert.equal(before.geometries.m1.points[0].x, 10);
  for (const key of ['geometries', 'groups', 'recipes', 'assignments'])
    for (const id of Object.keys(before[key]))
      if (id !== 'm1') assert.equal(accepted[key][id], before[key][id]);
});

test('a draft that shares its base matches one with its own copy', async () => {
  const { project, main } = detailedProject();
  const parent = new Ledger(store(), true);
  parent.initialize(project);
  const base = parent.exportBase(0);
  const tally = {};
  for (let seed = 1; seed <= 6; seed++) {
    let state = seed * 7919;
    const random = (n) => (state = (state * 48271) % 2147483647) % n;
    const pick = (list) => list[random(list.length)];
    const shared = { rows: store(), link: true };
    const copied = { rows: store(), link: false };
    const open = (draft) => {
      draft.ledger = new Ledger(draft.rows, true);
      if (draft.ledger.needsBase)
        draft.ledger.seedWorkspace(base, 0, draft.link);
    };
    // The last seed goes past its own saved copy at revision 64.
    for (let n = 0; n < (seed === 6 ? 90 : 30); n++) {
      const k = pick(['m', 'p']);
      const id = k + (1 + random(5));
      const [name, payload] = pick([
        ['geometry.move', { ids: [id], dx: random(9), dy: 1 }],
        ['geometry.delete', { id }],
        [
          'geometry.put',
          {
            ...project.geometries.m1,
            id,
            sheetId: pick(['s', 's', 's', 'none']),
          },
        ],
        ['group.updateMembers', { id: k + '-g', add: [id] }],
        ['group.updateMembers', { id: k + '-g', remove: [id] }],
        ['opening.put', opening(k, random(22), 1 + random(4))],
        ['opening.delete', { id: k + '-o' }],
        ['review.mark', mark(k, 1 + random(4))],
        ['snippet.put', snippet(k, pick(['Detail', 'Other', ' ']))],
        ['level.put', { id: k + '-l', name: 'L', elevation: random(20) }],
        ['assignment.put', project.assignments[k + '-a']],
        ['project.rename', { name: 'Name ' + n }],
        ['history.undo', {}],
        ['history.redo', {}],
      ]);
      const cold = random(2);
      const results = [];
      for (const draft of [shared, copied]) {
        if (cold || !draft.ledger) open(draft);
        const { ledger } = draft;
        const scoped = !/^(history|project)/.test(name);
        const reply = await ledger.run(() =>
          ledger.edit(actor, {
            expectedRevision: ledger.head,
            operationId: 'operation-' + n,
            ...(scoped && { takeoffId: k === 'm' ? main : 'p' }),
            name,
            payload,
          }),
        );
        const { session } = ledger;
        results.push(
          JSON.stringify([reply, session.accepted, session.history]),
        );
        const key = name + (reply.ok ? '' : ' refused');
        tally[key] = (tally[key] ?? 0) + 1;
      }
      assert.equal(results[0], results[1], `seed ${seed}, edit ${n}, ${name}`);
    }
    const [mine, own] = await Promise.all(
      [shared, copied].map(async (draft) => {
        open(draft);
        const { ledger } = draft;
        validateProject(structuredClone(ledger.session.accepted));
        const work = { id: 'w', takeoffId: main, scope: 's' };
        const proposal = await submission(
          { projectId: 'detailed', workId: 'w' },
          work,
          'submit',
          ledger.snapshot(0),
          ledger.session.accepted,
        );
        // The copy also saves its first revision and an activity log. Model
        // names are random IDs, so they differ between any two drafts.
        const saved = [...draft.rows.rows]
          .filter(
            ([key]) =>
              !/^(snapshot:0|baseRevision|model-names$|audit:)/.test(key),
          )
          .sort(([a], [b]) => (a < b ? -1 : 1));
        return JSON.stringify([proposal, saved]);
      }),
    );
    assert.equal(mine, own);
    assert.equal(JSON.stringify(shared.ledger.snapshot(0)), base);
  }
  for (const name of ['opening.put', 'review.mark', 'snippet.put'])
    assert.ok(tally[name] && tally[name + ' refused'], JSON.stringify(tally));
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

test('later cloud pages name only the exact project the renderer was sent', async () => {
  const project = createProject('Large');
  project.sheets.sheet = {
    id: 'sheet',
    name: 'x'.repeat(200_000),
    assetId: 'asset',
    pageIndex: 0,
    width: 100,
    height: 100,
  };
  const args = { kind: 'calculate', name: 'pieces', compute: 'cloud' };
  const open = (name) => {
    const ledger = new Ledger(store(), true);
    ledger.initialize({ ...project, name });
    return ledger;
  };
  const send = (ledger) => {
    const pool = new Pool(0);
    const [job] = prepare(ledger, args);
    void pool.run('model', 0, structuredClone(job.task));
    return pool.queue[0].task.model;
  };
  const ledger = open('One');
  assert.equal(await estimateReference(ledger, args), undefined);
  const sent = send(ledger);
  const next = await estimateReference(ledger, { ...args, offset: 50 });
  assert.equal(next.model, sent);
  assert.equal(next.task.offset, 50);
  assert.equal('project' in next.task, false);
  for (const other of [{ compute: undefined }, { name: 'preview' }])
    assert.equal(
      await estimateReference(ledger, { ...args, ...other }),
      undefined,
    );
  // Another draft at the same revision, then an edit to this one.
  const draft = open('Two');
  send(draft);
  assert.notEqual((await estimateReference(draft, args)).model, sent);
  unwrap(await rename(ledger, 0, 'Changed'));
  assert.equal(await estimateReference(ledger, args), undefined);
  assert.notEqual(send(ledger), sent);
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
