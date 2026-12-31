import { afterEach, beforeEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { agent, owner, rooms } from './rooms.mjs';
import { populate } from './wall-model.mjs';
import { Models } from '../renderer/src/models.ts';
import { Pool } from '../renderer/src/pool.ts';
import { room, workspace } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';
import { createLibrary } from '../../src/core/assemblies.ts';
import { calculate } from '../../src/cloud/calculate.ts';
import { projectLines, textStream } from '../../src/cloud/project-stream.ts';
const { RenderHost, compute, tryReference } = await import('../src/compute.ts');

const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (a, b, what) =>
  assert.equal(JSON.stringify(a), JSON.stringify(b), what);
const realFetch = globalThis.fetch;
let world, host, renderer, reserved;

/** The renderer's two routes over its real cache, without threads or HTTP. */
function render() {
  const state = { models: new Models(), hits: 0, whole: 0, old: false };
  const run = async (work) => {
    const { project, session } = state.models.open(work);
    return JSON.stringify(await calculate({ ...work, project }, session));
  };
  state.model = async ({ body }) => {
    const task = JSON.parse(body);
    try {
      if (state.old) throw new Error('an older renderer has no such name');
      const result = await run({ ...task, project: '' });
      state.hits++;
      return new Response(result, {
        headers: { 'x-bluewing-model': task.model },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  };
  state.fetch = (url, request) => {
    const path = new URL(url).pathname;
    if (path === '/model') return state.model(request);
    assert.equal(path, '/compute');
    const on = {};
    const webSocket = {
      accept() {},
      close() {},
      addEventListener: (type, listen) => (on[type] = listen),
      send: async (text) => {
        state.whole++;
        const { task } = JSON.parse(text);
        const project = JSON.stringify(task.project);
        const model = createHash('sha256').update(project).digest('hex');
        const work = { ...task, project };
        work.model = (state.old ? undefined : task.model) ?? model;
        const data = await run(work).then(
          (value) => new TextEncoder().encode(value).buffer,
          (error) => JSON.stringify({ error: error.message }),
        );
        on.message({ data });
      },
    };
    return Promise.resolve({ webSocket });
  };
  return state;
}
function restartHost() {
  host = new RenderHost({ id: { name: 'render-0' } }, world.env);
}
beforeEach(() => {
  world = rooms();
  reserved = 0;
  const { prepare } = world.env.DIRECTORY;
  world.env.DIRECTORY.prepare = (sql) => {
    if (sql.includes('INSERT INTO render_allowances')) reserved++;
    return prepare(sql);
  };
  Object.assign(world.env, {
    LOCAL_RENDERER: 'http://renderer',
    CLOUD_LIMIT: { limit: () => Promise.resolve({ success: true }) },
    RENDER: {
      getByName: (name) =>
        name === host.ctx.id.name
          ? host
          : new RenderHost({ id: { name } }, world.env),
    },
  });
  renderer = render();
  globalThis.fetch = (...args) => renderer.fetch(...args);
  restartHost();
});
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
/** The same assembly with another stud spacing and waste. */
function framing(studSpacing, wastePercent) {
  const recipe = structuredClone(library.assemblies['steel-framing']);
  recipe.wallTemplate.studSpacing = studSpacing;
  recipe.wallTemplate.stud.wastePercent = wastePercent;
  return recipe;
}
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
const prepareLive = (args, reuse, id = 'job') =>
  live(id).prepare(agent, args, undefined, false, reuse);
/** What the Worker does with one request: ask, then send the whole project. */
async function estimate(prepare, args = query()) {
  const prepared = plain(unwrap(await prepare(args, true)));
  if (prepared.reference) {
    const reply = await tryReference(world.env, agent, prepared.reference);
    if (reply) return JSON.parse(new TextDecoder().decode(reply.bytes));
  }
  const [job] = plain(unwrap(await prepare(args, false)));
  const { bytes } = await compute(world.env, agent, job, 'cloud');
  return JSON.parse(new TextDecoder().decode(bytes));
}
const accepted = (target) => plain(target.ledger.session.accepted);
/** Compare with a calculation that never saw an earlier state. */
async function check(prepare, target, args = query(), what = args.name) {
  const [{ task }] = plain(unwrap(await prepare(args, false)));
  const project = accepted(target);
  same(
    await estimate(prepare, args),
    plain(await calculate({ ...task, project })),
    what,
  );
}
const checkLive = (args, what) => check(prepareLive, live(), args, what);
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
    const prepare = (args, reuse) =>
      head().prepare(agent, address, args, undefined, reuse);
    return {
      head,
      prepare,
      check: (args, what) => check(prepare, head(), args, what),
      review: async (revision, cloud = true) => {
        const page = { limit: 150, offset: 0, cloud };
        const reply = await head().review(
          agent,
          address,
          revision,
          undefined,
          page,
        );
        return plain(unwrap(reply)).jobs[0];
      },
      edit: async (revision, ...call) =>
        unwrap(await head().edit(agent, address, edit(revision, ...call))),
    };
  });
}
const refer = async (prepare = prepareLive, args = query()) =>
  unwrap(await prepare(args, true)).reference;

test('a burst after each edit sends only the edits, and each answer is charged once', async () => {
  await publish();
  const names = ['totals', 'outputs', 'purchases', 'pieces', 'surfaces'];
  await checkLive();
  assert.deepEqual([renderer.whole, renderer.hits, reserved], [1, 0, 1]);
  for (let i = 0; i < 4; i++) {
    unwrap(await live().edit(owner, edit(i, ...move('g' + i))));
    await Promise.all(names.map((name) => checkLive(query(name))));
  }
  assert.deepEqual([renderer.whole, renderer.hits, reserved], [1, 20, 21]);
  // The same question at the same moment is one calculation.
  const reference = await refer(prepareLive, query('diagnostics'));
  const { model } = renderer;
  renderer.model = (request) =>
    new Promise((resolve) => setTimeout(resolve, 20)).then(() =>
      model(request),
    );
  await Promise.all(
    [1, 2, 3].map(() => tryReference(world.env, agent, plain(reference))),
  );
  assert.deepEqual([renderer.whole, renderer.hits, reserved], [1, 21, 22]);
  // Only cloud estimates use names. The rest keep their earlier paths.
  for (const args of [
    query('totals', { compute: undefined }),
    query('preview', { commands: [] }),
  ])
    assert.equal(
      await refer(prepareLive, args).catch(() => undefined),
      undefined,
    );
});

test('drafts step from their live base, also after the live project moves on', async () => {
  await publish();
  unwrap(await live().edit(owner, edit(0, ...move('g1'))));
  await checkLive();
  const drafts = await begin(12);
  await Promise.all(
    drafts.map((draft, i) => draft.edit(0, ...move('g' + (i + 3)))),
  );
  for (let i = 1; i < 13; i++)
    unwrap(await live().edit(owner, edit(i, ...move('g2', 1))));
  for (const draft of drafts) await draft.check();
  assert.equal(renderer.whole, 1);
  // Its base is gone: each draft goes once as a whole, then by its edits.
  renderer.models = new Models();
  const [first, second] = drafts;
  await first.check();
  await second.check();
  assert.equal(renderer.whole, 3);
  await first.edit(1, ...move('g3'));
  await first.check();
  await checkLive();
  assert.equal(renderer.whole, 4);
  // An untouched draft is its live base at revision zero, under its own name.
  const [untouched] = await begin(1);
  assert.notEqual(
    (await refer(untouched.prepare)).model,
    (await refer()).model,
  );
  await untouched.check();
});

test('a review reuses the calculation of an estimate, on its usual path', async () => {
  await publish();
  const [draft] = await begin(1);
  await draft.edit(0, ...move('g3'));
  unwrap(await live().edit(owner, edit(0, ...move('g1'))));
  await checkLive();
  const { ids } = renderer.models;
  const job = await draft.review(1);
  const { bytes } = await compute(world.env, agent, job, 'cloud');
  assert.deepEqual(renderer.models.ids, ids, 'nothing new to calculate');
  assert.deepEqual([renderer.whole, reserved], [2, 2]);
  same(
    JSON.parse(new TextDecoder().decode(bytes)),
    plain(await calculate({ ...job.task, project: accepted(live()) })),
  );
  // Devices get the same job as before.
  const { task } = await draft.review(1, false);
  assert.equal('model' in task || 'cloud' in task, false);
});

test('one name never stands for two states', async () => {
  await publish();
  await publish('other');
  const seen = new Map();
  const note = async (prepare, target) => {
    const { model } = await refer(prepare);
    const text = JSON.stringify(target.ledger.session.accepted);
    assert.equal(seen.get(model) ?? text, text);
    for (const [name, other] of seen)
      if (other === text) assert.equal(name, model);
    seen.set(model, text);
    await check(prepare, target);
    return model;
  };
  const model = await note(prepareLive, live());
  await note((args, reuse) => prepareLive(args, reuse, 'other'), live('other'));
  // The same project ID and content in another organization has another name.
  const peer = { ...owner, orgId: 'peer' };
  const theirs = room(world.env, peer, 'job');
  unwrap(
    await theirs.receive(
      textStream(projectLines(source('job')), '\n'),
      { id: 'job', name: 'Job' },
      ['asset'],
      false,
    ),
  );
  const { reference } = unwrap(
    await theirs.prepare(peer, query(), undefined, false, true),
  );
  assert.equal(seen.has(reference.model), false);
  assert.equal(
    reference.from.held.some((state) => seen.has(state.model)),
    false,
  );
  // Fail the commit after the session already made the edit.
  const { kv, rows } = world.saved.get('org:job');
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
  assert.equal(await note(prepareLive, live()), model);
  unwrap(await live().edit(owner, edit(0, ...move('g1', 1))));
  await note(prepareLive, live());
  // Undo returns to an earlier drawing at a later revision.
  unwrap(await live().edit(owner, edit(1, 'history.undo', {})));
  await note(prepareLive, live());
  unwrap(await live().edit(owner, edit(2, 'history.redo', {})));
  const before = await note(prepareLive, live());
  const [one, two] = await begin(2);
  await one.edit(0, ...move('g3', 7));
  await two.edit(0, ...move('g3', 8));
  await note(one.prepare, one.head());
  await note(two.prepare, two.head());
  // Names of saved edits survive a restart, so the renderer still matches.
  const { whole } = renderer;
  world.evict();
  assert.equal(await note(prepareLive, live()), before);
  assert.equal(renderer.whole, whole);
  // Rolled back, the earlier release saves edits and leaves the names alone.
  kv.put = (key, value) => {
    if (key !== 'model-names') put(key, value);
  };
  unwrap(await live().edit(owner, edit(3, ...move('g4', 1))));
  unwrap(await live().edit(owner, edit(4, ...move('g4', 1))));
  kv.put = put;
  world.evict();
  assert.equal(rows.get('model-names').at(-1).revision, 3);
  await note(prepareLive, live());
  unwrap(await live().edit(owner, edit(5, ...move('g4', 1))));
  await note(prepareLive, live());
});

test('every miss gets the answer of a whole project, charged once', async () => {
  await publish();
  await checkLive();
  let revision = 0;
  const { model } = renderer;
  const reply = (body, headers = {}) => new Response(body, { headers });
  const named = (request) => ({
    'x-bluewing-model': JSON.parse(request.body).model,
  });
  const failures = {
    'evicted or restarted renderer': () => {
      renderer.models = new Models();
    },
    'connection lost': () => {
      renderer.model = () => Promise.reject(new Error('connection lost'));
    },
    'stopped during the reply': () => {
      renderer.model = (request) => {
        const body = new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('{"rows":['));
            controller.error(new Error('container stopped'));
          },
        });
        return Promise.resolve(reply(body, named(request)));
      };
    },
    'truncated reply': () => {
      renderer.model = async (request) => {
        const text = await (await model(request)).text();
        return reply(text.slice(0, -9), named(request));
      };
    },
    'empty reply': () => {
      renderer.model = (request) => Promise.resolve(reply('', named(request)));
    },
    'renderer error': () => {
      renderer.model = () => Promise.resolve(new Response('', { status: 500 }));
    },
    'older renderer': () => {
      renderer.old = true;
    },
    'renderer that answers anything': () => {
      renderer.model = () => Promise.resolve(reply('ready'));
    },
    'gap in the edits': () => {
      renderer.model = (request) => {
        const task = JSON.parse(request.body);
        task.from.changes.splice(-1);
        return model({ body: JSON.stringify(task) });
      };
    },
    'full queue': () => {
      for (let i = 0; i < 16; i++)
        host.inflight.set('busy-' + i, new Promise(() => {}));
      renderer.model = () => assert.fail('the queue is full');
    },
  };
  for (const [what, fail] of Object.entries(failures)) {
    unwrap(await live().edit(owner, edit(revision++, ...move('g1'))));
    const before = [renderer.whole, reserved];
    fail();
    await checkLive(query('pieces'), what);
    assert.deepEqual(
      [renderer.whole, reserved],
      before.map((n) => n + 1),
      what,
    );
    renderer.model = model;
    renderer.old = false;
    restartHost();
    await checkLive();
    // That whole project is the start for the next edit.
    unwrap(await live().edit(owner, edit(revision++, ...move('g1'))));
    const { whole } = renderer;
    await checkLive(query(), 'after ' + what);
    assert.equal(renderer.whole, whole, 'after ' + what);
  }
});

test('a failure that can follow the charge is final', async () => {
  await publish();
  await checkLive();
  unwrap(await live().edit(owner, edit(0, ...move('g1'))));
  const { limit } = world.env.CLOUD_LIMIT;
  const { prepare } = world.env.DIRECTORY;
  const refuse = async (status, pattern, charges) => {
    const before = reserved;
    await assert.rejects(estimate(prepareLive), (error) => {
      assert.equal(error.status, status);
      assert.match(error.message, pattern);
      return true;
    });
    assert.equal(renderer.whole, 1);
    assert.equal(reserved - before, charges);
    world.env.CLOUD_LIMIT.limit = limit;
    world.env.DIRECTORY.prepare = prepare;
  };
  const directory = (run) => {
    world.env.DIRECTORY.prepare = (sql) =>
      sql.includes('render_allowances')
        ? (reserved++, { bind: () => ({ run }) })
        : prepare(sql);
  };
  // The database may have counted it before the connection failed.
  directory(() => Promise.reject(new Error('D1 connection lost')));
  await refuse(502, /Could not count/, 1);
  directory(() => Promise.resolve({ meta: { changes: 0 } }));
  await refuse(403, /job limit reached/, 1);
  world.env.CLOUD_LIMIT.limit = () => Promise.resolve({ success: false });
  await refuse(429, /render limit reached/, 0);
  // A calculation that never ends is not started a second time.
  const { timeout } = AbortSignal;
  const { model } = renderer;
  AbortSignal.timeout = () => AbortSignal.abort();
  renderer.model = ({ signal }) => Promise.reject(signal.reason);
  await refuse(429, /busy/, 0);
  AbortSignal.timeout = timeout;
  renderer.model = model;
  // The object answered and was charged, then its reply was lost.
  const { reuse } = host;
  host.reuse = async (...args) => {
    await reuse.apply(host, args);
    throw new Error('Network connection lost');
  };
  const before = reserved;
  await assert.rejects(estimate(prepareLive), /connection lost/);
  assert.deepEqual([renderer.whole, reserved - before], [1, 1]);
});

test('a page goes to a thread that can step to its project', async () => {
  const pool = new Pool(2);
  const from = {
    revision: 1,
    held: [{ model: 'one', revision: 1 }],
    changes: [],
  };
  const task = { kind: 'calculate', takeoffId: 'main', model: 'two', from };
  const cold = { key: 'a', size: 0, busy: false, models: ['other'] };
  const near = { key: 'b', size: 0, busy: false, models: ['one'] };
  pool.slots.push(cold, near);
  const started = [];
  pool.start = (slot, item) => {
    slot.busy = true;
    started.push(slot);
    item.resolve(new Uint8Array());
  };
  await pool.reuse(task);
  assert.deepEqual(started, [near]);
  near.models = [];
  await assert.rejects(pool.reuse(task), /not open/);
});

test('kept states are bounded by count and bytes', () => {
  const models = new Models();
  const project = createProject('Steel');
  populate(project, 'source', library, 100, 484);
  const sent = JSON.stringify({ ...project, notes: 'x'.repeat(8e6) });
  const work = (model, project = '', held = []) => ({
    kind: 'calculate',
    takeoffId: 'main',
    model,
    project,
    from: { revision: 0, held, changes: [] },
  });
  models.open(work('base', sent));
  const one = models.bytes;
  const held = [{ model: 'base', revision: 0 }];
  for (let i = 0; i < 20; i++) models.open(work('draft-' + i, '', held));
  assert.equal(models.ids.length, 8);
  assert.ok(models.ids.includes('base'), 'a base in use stays');
  assert.ok(models.bytes < one * 1.5, 'drafts share the base');
  // A long chain of edits counts the pieces of the states kept, not of all.
  const before = models.bytes;
  for (let i = 0; i < 20; i++)
    models.open(
      work('step-' + i, '', [
        { model: i ? 'step-' + (i - 1) : 'base', revision: 0 },
      ]),
    );
  assert.equal(models.ids.length, 8);
  assert.ok(models.bytes < before + 20_000, 'a chain does not grow');
  // Separate projects do not share. The newest always stays.
  for (let i = 0; i < 6; i++) models.open(work('other-' + i, sent));
  assert.ok(models.bytes <= 192 * 1024 * 1024 + one);
  assert.equal(models.ids.at(-1), 'other-5');
  assert.throws(() => models.open(work('late', '', held)), /not open/);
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
            ...framing(1 + int(3), int(20)),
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
    const compare = async (compareOne, takeoffId, all) => {
      for (const name of all ? names : [pick(names), pick(names)])
        await compareOne(query(name, { takeoffId }), `${name} ${takeoffId}`);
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
        unwrap(await draft.prepare(query(), true));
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
          checkLive,
          pick(Object.keys(accepted(live()).takeoffs)),
          i % 40 === 0,
        );
      if (draft && i % 9 === 0) {
        await compare(draft.check, 'main', i % 45 === 0);
        const job = await draft.review(draftHead).catch(() => undefined);
        if (job) {
          done.review = (done.review ?? 0) + 1;
          const { bytes } = await compute(world.env, agent, job, 'cloud');
          same(
            JSON.parse(new TextDecoder().decode(bytes)),
            plain(await calculate(job.task)),
            'review',
          );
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
    // Most answers must come by edits, or this compared nothing.
    assert.ok(
      renderer.hits > 200 && renderer.whole < renderer.hits / 3,
      `${renderer.whole} whole, ${renderer.hits} by edits`,
    );
  }, 120_000);
