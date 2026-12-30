import { afterEach, beforeEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { agent, owner, rooms } from './rooms.mjs';
import { Models } from '../renderer/src/models.ts';
import { NotOpen, Pool } from '../renderer/src/pool.ts';
import { room, workspace } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';
import { createLibrary } from '../../src/core/assemblies.ts';
import { ProjectSession } from '../../src/core/session.ts';
import { calculate } from '../../src/cloud/calculate.ts';
import {
  projectLines,
  readLines,
  textStream,
} from '../../src/cloud/project-stream.ts';
const { RenderHost } = await import('../src/compute.ts');

const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (a, b, what) =>
  assert.equal(JSON.stringify(a), JSON.stringify(b), what);
const realFetch = globalThis.fetch;
let world, host, renderer, charged, reserved;

/** The renderer's routes over its real cache, without threads or HTTP. */
function render() {
  const state = {
    models: new Models(),
    asks: 0,
    holds: 0,
    whole: 0,
    old: false,
    tail: Promise.resolve(),
  };
  state.answer = async (path, { body, headers }) => {
    if (path === '/') return new Response('ready');
    if (path === '/hold') {
      assert.equal(state.old, false, 'an older renderer cannot hold a project');
      state.holds++;
      const lines = [];
      for await (const line of readLines(body)) lines.push(line);
      await state.models.hold(headers['x-bluewing-model'], lines);
      return new Response();
    }
    assert.equal(path, '/model');
    state.asks++;
    if (state.old) return new Response(null, { status: 404 });
    const task = { ...JSON.parse(body), project: '' };
    const kept = state.models.open(task);
    const named = { 'x-bluewing-model': task.model };
    if (!kept) return new Response(null, { status: 404, headers: named });
    try {
      const value = await calculate(
        { ...task, project: kept.project },
        kept.session,
      );
      return new Response(JSON.stringify(value), { headers: named });
    } catch (error) {
      return new Response(error.message, { status: 422, headers: named });
    }
  };
  // One request at a time, as on one thread.
  state.fetch = (url, request = {}) =>
    (state.tail = state.tail
      .catch(() => {})
      .then(() => state.answer(new URL(url).pathname, request)));
  return state;
}
function start() {
  world = rooms();
  charged = reserved = 0;
  const { prepare } = world.env.DIRECTORY;
  world.env.DIRECTORY.prepare = (sql) => {
    if (sql.includes('INSERT INTO render_allowances')) reserved++;
    return prepare(sql);
  };
  Object.assign(world.env, {
    LOCAL_RENDERER: 'http://renderer',
    CLOUD_LIMIT: {
      limit: () => (charged++, Promise.resolve({ success: true })),
    },
  });
  renderer = render();
  globalThis.fetch = (...args) => renderer.fetch(...args);
  restartHost();
}
function restartHost() {
  host = new RenderHost({ id: { name: 'render-0' } }, world.env);
  // Only this route needs a socket. Calculate exactly what it would send.
  host.run = async ({ task, charged: paid }) => {
    assert.equal(paid, true, 'one calculation is charged once');
    renderer.whole++;
    const value = await calculate(plain(task));
    return {
      source: 'cloud',
      bytes: new TextEncoder().encode(JSON.stringify(value)).buffer,
    };
  };
}
beforeEach(start);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const library = createLibrary();
const wallAt = (id, x, y, length = 80, sheetId = 'plan') => ({
  id,
  name: 'Wall ' + id,
  sheetId,
  kind: 'path',
  points: [
    { x, y },
    { x: x + length, y },
  ],
});
const areaAt = (id, x, y) => ({
  id,
  name: 'Room ' + id,
  sheetId: 'plan',
  kind: 'area',
  points: [
    { x, y },
    { x: x + 120, y },
    { x: x + 120, y: y + 90 },
    { x, y: y + 90 },
  ],
});
function source(id) {
  const project = createProject('Job', id);
  // Edits are only worth sending when they are smaller than the project.
  project.notes = 'Plan note. '.repeat(20_000);
  for (const sheetId of ['plan', 'upper'])
    project.sheets[sheetId] = {
      id: sheetId,
      name: sheetId,
      assetId: 'asset',
      pageIndex: 0,
      width: 2000,
      height: 1500,
      calibration: { feetPerUnit: 0.1 },
    };
  for (let i = 0; i < 40; i++)
    project.geometries['g' + i] = wallAt(
      'g' + i,
      10 + (i % 8) * 90,
      10 + i * 12,
    );
  project.geometries.room = areaAt('room', 900, 300);
  project.groups.walls = {
    id: 'walls',
    name: 'Walls',
    geometryIds: Object.keys(project.geometries).slice(0, 40),
  };
  project.recipes.framing = {
    ...library.assemblies['steel-framing'],
    id: 'framing',
  };
  project.recipes.board = {
    ...library.assemblies['drywall-wall-surface'],
    id: 'board',
  };
  project.recipes.grid = {
    ...library.assemblies['ceiling-grid-2x4'],
    id: 'grid',
  };
  for (const recipeId of ['framing', 'board'])
    project.assignments[recipeId] = {
      id: recipeId,
      groupId: 'walls',
      recipeId,
      inputs: {},
      allowances: {},
    };
  return project;
}
async function publish(id = 'job') {
  const lines = textStream(projectLines(source(id)), '\n');
  unwrap(
    await room(world.env, owner, id).receive(
      lines,
      { id, name: 'Job' },
      ['asset'],
      false,
    ),
  );
}
let operation = 0;
const edit = (expectedRevision, name, payload, takeoffId) => ({
  expectedRevision,
  name,
  payload,
  operationId: 'op-' + operation++,
  ...(takeoffId ? { takeoffId } : {}),
});
const live = (id = 'job') => room(world.env, owner, id);
const move = (id, dx = 5) => ['geometry.move', { ids: [id], dx, dy: 0 }];
const query = (name = 'totals', rest = {}) => ({
  kind: 'calculate',
  compute: 'cloud',
  takeoffId: 'main',
  name,
  limit: 150,
  ...rest,
});
const refer = async (args = query(), id = 'job') =>
  unwrap(await live(id).prepare(agent, args, undefined, false, true)).reference;
const ask = async (reference) => {
  const { bytes, source: from } = unwrap(
    await host.reuse('org', plain(reference)),
  );
  assert.equal(from, 'cloud');
  return JSON.parse(new TextDecoder().decode(bytes));
};
const accepted = (target) => plain(target.ledger.session.accepted);
const fresh = (task, project) =>
  calculate({ ...plain(task), project }).then(plain);
const check = async (reference, target, what) =>
  same(
    await ask(reference),
    await fresh(reference.task, accepted(target)),
    what,
  );
async function begin(count, id = 'job') {
  const work = unwrap(
    await live(id).start(
      agent,
      'start-' + operation++,
      Array.from({ length: count }, (_, i) => ({
        agent: 'A' + i,
        takeoffId: 'main',
        scope: `S${operation}-${i}`,
      })),
    ),
  );
  return work.map(({ id: workId }) => {
    const address = { projectId: id, workId };
    const head = () => workspace(world.env, agent, id, workId);
    return {
      workId,
      head,
      edit: async (revision, ...call) =>
        unwrap(await head().edit(agent, address, edit(revision, ...call))),
      refer: async (args = query()) =>
        unwrap(await head().prepare(agent, address, args, undefined, true))
          .reference,
      review: async (revision) =>
        unwrap(
          await head().review(agent, address, revision, undefined, {
            limit: 150,
            offset: 0,
            cloud: true,
          }),
        ),
      submit: async (revision) =>
        unwrap(
          await head().submit(agent, address, 'submit-' + workId, revision),
        ),
    };
  });
}

test('a burst after each edit sends the project once and then only the edits', async () => {
  await publish();
  const names = [
    'totals',
    'outputs',
    'purchases',
    'pieces',
    'surfaces',
    'coverage',
  ];
  const burst = async () => {
    const references = await Promise.all(
      names.flatMap((name) =>
        [0, 5].map((offset) => refer(query(name, { offset }))),
      ),
    );
    await Promise.all(
      references.map((reference) =>
        check(reference, live(), reference.task.command.name),
      ),
    );
  };
  await burst();
  assert.deepEqual(
    [renderer.holds, renderer.whole, charged, reserved],
    [1, 0, 12, 12],
  );
  for (let i = 0; i < 4; i++) {
    unwrap(await live().edit(owner, edit(i, ...move('g' + i))));
    await burst();
  }
  assert.deepEqual([renderer.holds, renderer.whole], [1, 0]);
  // The same question at the same moment is one calculation.
  const reference = await refer(query('diagnostics'));
  await Promise.all([ask(reference), ask(reference)]);
  assert.deepEqual([charged, reserved], [61, 61]);
});

test('drafts whose base is not held load it once, and reviews use the live project', async () => {
  await publish();
  unwrap(await live().edit(owner, edit(0, ...move('g1'))));
  const drafts = await begin(12);
  // The live project moves on past every name it keeps.
  for (let i = 1; i < 20; i++)
    unwrap(await live().edit(owner, edit(i, ...move('g2', 1))));
  await Promise.all(
    drafts.map((draft, i) => draft.edit(0, ...move('g' + (i + 3)))),
  );
  const references = await Promise.all(drafts.map((draft) => draft.refer()));
  await Promise.all(
    references.map((reference, i) =>
      check(reference, drafts[i].head(), 'draft'),
    ),
  );
  assert.deepEqual([renderer.holds, renderer.whole], [1, 0]);
  const reviews = await Promise.all(drafts.map((draft) => draft.review(1)));
  for (const { jobs, reference } of reviews) {
    assert.deepEqual(jobs, []);
    await check(reference, live(), 'review');
  }
  assert.deepEqual([renderer.holds, renderer.whole], [2, 0]);
  // An untouched draft is its live base at revision zero, under its own name.
  const [untouched] = await begin(1);
  const own = await untouched.refer();
  assert.notEqual(own.model, (await refer()).model);
  await check(own, untouched.head(), 'untouched');
});

test('one name never stands for two states', async () => {
  await publish();
  await publish('other');
  const seen = new Map();
  const note = async (reference, target) => {
    const text = JSON.stringify(target.ledger.session.accepted);
    assert.equal(seen.get(reference.model) ?? text, text);
    for (const [model, other] of seen)
      if (other === text) assert.equal(model, reference.model);
    seen.set(reference.model, text);
    await check(reference, target, 'named');
  };
  await note(await refer(), live());
  await note(await refer(query(), 'other'), live('other'));
  const { model } = await refer();
  // Fail the commit after the session already made the edit.
  const { kv } = world.saved.get('org:job');
  const { put } = kv;
  kv.put = (key, value) => {
    if (key.startsWith('op:')) throw new Error('storage failed');
    put(key, value);
  };
  assert.equal(
    (await live().edit(owner, edit(0, ...move('g1', 50)))).ok,
    false,
  );
  kv.put = put;
  assert.equal((await refer()).model, model);
  await note(await refer(), live());
  unwrap(await live().edit(owner, edit(0, ...move('g1', 1))));
  await note(await refer(), live());
  // Undo returns to an earlier drawing at a later revision.
  unwrap(await live().edit(owner, edit(1, 'history.undo', {})));
  await note(await refer(), live());
  unwrap(await live().edit(owner, edit(2, 'history.redo', {})));
  await note(await refer(), live());
  const [one, two] = await begin(2);
  await one.edit(0, ...move('g3', 7));
  await two.edit(0, ...move('g3', 8));
  await note(await one.refer(), one.head());
  await note(await two.refer(), two.head());
  // Names of saved edits survive a restart, so the renderer still matches.
  const { holds } = renderer;
  const before = (await refer()).model;
  world.evict();
  assert.equal((await refer()).model, before);
  await ask(await refer(query('pieces')));
  assert.equal(renderer.holds, holds);
  // A release without names adds a revision. Its state gets a new one.
  unwrap(await live().edit(owner, edit(3, ...move('g4', 1))));
  const rows = world.saved.get('org:job').rows;
  rows.set('model-names', rows.get('model-names').slice(0, -1));
  world.evict();
  await note(await refer(), live());
  // A name asks only for its own revision and room.
  assert.equal((await live().namedModel(1, before)).status, 404);
  assert.equal((await live('other').namedModel(4, before)).status, 404);
});

test('a lost, older or confused renderer still answers, charged once', async () => {
  await publish();
  const [draft] = await begin(1);
  await draft.edit(0, ...move('g5', 9));
  await check(await refer(), live(), 'first');
  // Evicted or restarted: one more load.
  renderer.models = new Models();
  unwrap(await live().edit(owner, edit(0, ...move('g1'))));
  await Promise.all(
    ['totals', 'pieces', 'outputs'].map(async (name) =>
      check(await refer(query(name)), live(), name),
    ),
  );
  assert.deepEqual([renderer.holds, renderer.whole], [2, 0]);
  // A gap in the edits is a miss, never a wrong project.
  unwrap(await live().edit(owner, edit(1, ...move('g1'))));
  const gap = await refer();
  gap.from.changes = [];
  same(await ask(gap), await fresh(gap.task, accepted(live())), 'gap');
  // More edits than the names reach.
  for (let i = 2; i < 25; i++)
    unwrap(await live().edit(owner, edit(i, ...move('g2', 1))));
  await check(await refer(), live(), 'far behind');
  // Too old to know a name, or unreachable. It receives whole projects.
  renderer.old = true;
  let before = [charged, reserved];
  for (const [reference, target] of [
    [await refer(query('pieces')), live()],
    [await draft.refer(), draft.head()],
    [(await draft.review(1)).reference, live()],
  ])
    await check(reference, target, 'old renderer');
  assert.equal(renderer.whole, 3);
  assert.deepEqual([charged, reserved], [before[0] + 3, before[1] + 3]);
  renderer.old = false;
  const { answer } = renderer;
  renderer.answer = (path, request) =>
    path === '/'
      ? answer(path, request)
      : Promise.reject(new Error('connection lost'));
  await check(await refer(query('surfaces')), live(), 'crashed');
  assert.equal(renderer.whole, 4);
  renderer.answer = answer;
  // A bad preview reports its own error, and is not sent again.
  before = renderer.whole;
  const bad = await refer(
    query('preview', {
      commands: [{ name: 'geometry.delete', payload: { id: 'none' } }],
    }),
  );
  const reply = await host.reuse('org', plain(bad));
  assert.equal(reply.status, 422);
  assert.match(reply.message, /commands\[0\]/);
  assert.equal(renderer.whole, before);
});

test('estimates keep their own bounded queue, and an exhausted allowance starts no work', async () => {
  await publish();
  const { task, ...reference } = await refer();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { answer } = renderer;
  renderer.answer = (...args) => gate.then(() => answer(...args));
  const waiting = Array.from({ length: 48 }, (_, offset) =>
    host.reuse('org', { ...reference, task: { ...task, offset } }),
  );
  assert.equal(
    (await host.reuse('org', { ...reference, task: { ...task, offset: 48 } }))
      .status,
    429,
  );
  assert.equal(host.inflight.size, 0, 'a crop is not refused by estimates');
  release();
  for (const reply of await Promise.all(waiting)) unwrap(reply);
  assert.equal(renderer.holds, 1);
  const { asks } = renderer;
  world.env.CLOUD_LIMIT.limit = () => Promise.resolve({ success: false });
  assert.equal(
    (await host.reuse('org', { ...reference, task: { ...task, limit: 9 } }))
      .status,
    429,
  );
  assert.equal(renderer.asks, asks);
});

test('requests go to a thread that can reach the project, and a miss keeps it running', async () => {
  const pool = new Pool(2);
  const from = {
    held: [
      { model: 'two', revision: 2 },
      { model: 'one', revision: 1 },
    ],
    changes: [],
    load: { model: 'three', revision: 3 },
  };
  const task = { kind: 'calculate', takeoffId: 'main', model: 'three', from };
  await assert.rejects(pool.reuse(task), NotOpen);
  const near = { key: 'a', size: 0, busy: false, models: ['two'] };
  const ready = { key: 'b', size: 0, busy: false, models: ['three'] };
  pool.slots.push(near, ready);
  const started = [];
  pool.start = (slot, item) => {
    slot.busy = true;
    started.push(slot);
    item.resolve(new Uint8Array());
  };
  await pool.reuse(task);
  assert.deepEqual(started, [ready], 'prefer the finished calculation');
  ready.models = [];
  await pool.reuse(task);
  assert.deepEqual(started, [ready, near]);
});

test('kept states are bounded by bytes and share their unedited records', async () => {
  const models = new Models();
  const base = JSON.stringify({
    ...source('job'),
    notes: 'x'.repeat(8_000_000),
  });
  const work = (model, held, changes = []) => ({
    kind: 'calculate',
    takeoffId: 'main',
    model,
    project: '',
    from: { held, changes, load: held[0] },
  });
  await models.hold('base', [base]);
  const one = models.bytes;
  const held = [{ model: 'base', revision: 0 }];
  for (let i = 0; i < 12; i++) assert.ok(models.open(work('draft-' + i, held)));
  assert.equal(models.ids.length, 13);
  assert.ok(models.bytes < one * 1.5, 'drafts share the base');
  // Separate projects do not. The newest always stays.
  for (let i = 0; i < 6; i++) await models.hold('other-' + i, [base]);
  assert.ok(models.bytes <= 192 * 1024 * 1024 + one);
  assert.equal(models.ids.at(-1), 'other-5');
  assert.equal(
    models.open(work('late', held)),
    undefined,
    'an evicted base is a miss',
  );
});

/** A small seeded generator, so a failure can be repeated. */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
for (const seed of [1, 2, 3])
  test(`random edits estimate exactly like a fresh calculation (seed ${seed})`, async () => {
    const next = random(seed);
    const int = (n) => Math.floor(next() * n);
    const pick = (list) => list[int(list.length)];
    let serial = 0;
    const fails = {};
    const done = {};
    await publish();
    const names = [
      'totals',
      'outputs',
      'purchases',
      'pieces',
      'surfaces',
      'surfacePurchases',
      'coverage',
      'diagnostics',
    ];
    /** One plausible command for whatever the takeoff has now. */
    const command = (project, takeoffId) => {
      const owned = project.takeoffs[takeoffId]?.owned ?? {};
      const mine = (key) => owned[key] ?? Object.keys(project[key]);
      const paths = mine('geometries').filter(
        (id) => project.geometries[id]?.kind === 'path',
      );
      const construction =
        (takeoffId === 'main' ? project.construction : undefined) ??
        project.takeoffs[takeoffId]?.construction;
      const walls = mine('assignments').flatMap((id) =>
        Object.values(project.assignments[id]?.geometryDetails ?? {}).flatMap(
          (detail) => (detail.wall ? [detail.id] : []),
        ),
      );
      const openings = Object.keys(construction?.openings ?? {});
      const x = 10 + int(1500),
        y = 10 + int(1300);
      const id = 'n' + serial++;
      const groupId = pick(mine('groups')) ?? 'walls';
      return pick([
        () => [
          'geometry.put',
          wallAt(id, x, y, 40 + int(200), pick(['plan', 'upper'])),
        ],
        () => ['geometry.put', wallAt(pick(paths), x, y, 40 + int(200))],
        () => [
          'geometry.move',
          { ids: [pick(paths), pick(paths)], dx: int(9), dy: int(9) },
        ],
        () => ['geometry.copy', { id: pick(paths), dx: 10 }],
        () => ['geometry.delete', { id: pick(paths) }],
        () => [
          'group.members',
          { id: groupId, geometryIds: paths.filter(() => next() < 0.8) },
        ],
        () => ['group.updateMembers', { id: groupId, add: [pick(paths)] }],
        () => [
          'group.put',
          { id, name: 'Group ' + id, geometryIds: [pick(paths)] },
        ],
        () => [
          'recipe.put',
          {
            ...library.assemblies['steel-framing'],
            id: pick(mine('recipes')) ?? id,
            name: 'Recipe ' + id,
          },
        ],
        () => [
          'assignment.put',
          {
            id,
            groupId,
            recipeId: pick(mine('recipes')),
            inputs: {},
            allowances: {},
          },
        ],
        () => ['assignment.delete', { id: pick(mine('assignments')) }],
        () => [
          'wall.fromAssembly',
          {
            assemblyId: pick(
              mine('recipes').filter((r) => project.recipes[r]?.wallTemplate),
            ),
            geometryId: pick(paths),
            id,
            height: 8 + int(4),
          },
        ],
        () => [
          'opening.put',
          {
            id,
            wallId: pick(walls),
            distance: 1,
            width: 1 + int(2),
            sill: 0,
            height: 6,
            jambCount: 1,
          },
        ],
        () => ['opening.delete', { id: pick(openings) }],
        () => [
          'ceiling.fromAssembly',
          { assemblyId: 'grid', geometryId: 'room', id },
        ],
        () => [
          'sheet.calibrate',
          {
            id: pick(['plan', 'upper']),
            start: { x: 0, y: 0 },
            end: { x: 100, y: 0 },
            distance: { value: 8 + int(6), unit: 'ft' },
          },
        ],
        () => ['project.specialOrderStuds.put', { enabled: next() < 0.5 }],
        () => ['project.rename', { name: 'Job ' + id }],
        () => [
          'takeoff.create',
          { id: 'co-' + id, name: 'CO ' + id, kind: 'change-order' },
        ],
        () => [
          'takeoff.copyItems',
          {
            sourceTakeoffId: 'main',
            geometryIds: [
              pick(
                project.takeoffs.main.owned?.geometries ??
                  Object.keys(project.geometries),
              ),
            ],
            direction: pick(['add', 'deduct']),
          },
        ],
        () => ['takeoff.rename', { id: takeoffId, name: 'T ' + id }],
        () => ['history.undo', {}],
        () => ['history.undo', {}],
        () => ['history.redo', {}],
      ])();
    };
    let last;
    let draft;
    let draftHead = 0;
    const compare = async (target, make, takeoffId, all) => {
      const project = accepted(target);
      for (const name of all ? names : [pick(names), pick(names)])
        await check(
          await make(query(name, { takeoffId })),
          target,
          `${name} ${takeoffId}`,
        );
      const commands = [
        { name: 'geometry.put', payload: wallAt('preview', 50, 50) },
        {
          name: 'geometry.delete',
          payload: {
            id: pick(
              Object.keys(project.geometries).filter((g) => g !== 'room'),
            ),
          },
        },
      ];
      const preview = await make(query('preview', { takeoffId, commands }));
      const reply = await host.reuse('org', plain(preview));
      const expected = await fresh(preview.task, project).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      if (expected.error) assert.equal(reply.message, expected.error.message);
      else
        same(
          JSON.parse(new TextDecoder().decode(unwrap(reply).bytes)),
          expected.value,
          'preview',
        );
    };
    for (let i = 0; i < 400; i++) {
      const project = accepted(live());
      const takeoffs = Object.keys(project.takeoffs);
      const takeoffId = next() < 0.7 ? 'main' : pick(takeoffs);
      const [name, payload] =
        last === 'history.undo' && next() < 0.5
          ? ['history.redo', {}]
          : command(project, takeoffId);
      const reply = await live().edit(
        owner,
        edit(project.revision, name, payload, takeoffId),
      );
      const tally = reply.ok ? done : fails;
      last = reply.ok ? name : last;
      tally[name] = (tally[name] ?? 0) + 1;
      if (i % 40 === 5) {
        [draft] = await begin(1);
        draftHead = 0;
      }
      if (draft && i % 3 === 0) {
        await draft.refer();
        const work = accepted(draft.head());
        const [draftName, draftPayload] = command(work, 'main');
        if (!/^(history|sheet|takeoff)/.test(draftName))
          await draft.edit(draftHead, draftName, draftPayload).then(
            ({ revision }) => (draftHead = revision),
            () => {},
          );
      }
      if (i % 4 === 0)
        await compare(
          live(),
          refer,
          pick(Object.keys(accepted(live()).takeoffs)),
          i % 40 === 0,
        );
      if (draft && i % 9 === 0) {
        await compare(draft.head(), draft.refer, 'main', i % 45 === 0);
        const review = await draft.review(draftHead).catch(() => undefined);
        if (review?.reference) {
          done.review = (done.review ?? 0) + 1;
          await check(review.reference, live(), 'impact review');
        }
      }
      if (i % 37 === 0) world.evict();
      if (i % 71 === 0) {
        renderer.models = new Models();
        restartHost();
      }
    }
    const needed = [
      'geometry.put',
      'geometry.move',
      'geometry.delete',
      'group.members',
      'recipe.put',
      'opening.put',
      'ceiling.fromAssembly',
      'sheet.calibrate',
      'takeoff.create',
      'takeoff.copyItems',
      'history.undo',
      'history.redo',
      'review',
    ];
    for (const name of needed)
      assert.ok(
        done[name],
        `${name} never ran: ${JSON.stringify({ done, fails })}`,
      );
    // Loads follow only the resets above, a new project, or an evicted base.
    assert.ok(
      renderer.asks > 400 && renderer.holds < renderer.asks / 5,
      `${renderer.holds} of ${renderer.asks}`,
    );
    assert.equal(renderer.whole, 0, 'names were enough');
  }, 120_000);
