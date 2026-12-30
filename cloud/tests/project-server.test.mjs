import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { agent, owner, respond, rooms } from './rooms.mjs';
import { ProjectServer } from '../src/project-server.ts';
import { room, workspace } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';
import { ProjectSession } from '../../src/core/session.ts';
import { calculate } from '../../src/cloud/calculate.ts';
import { catchUp } from '../../src/cloud/ownership-delta.ts';
import {
  addLine,
  projectLines,
  readLines,
  textStream,
} from '../../src/cloud/project-stream.ts';

const plain = (value) => JSON.parse(JSON.stringify(value));
/** Nine million characters, mostly in sheet names, to keep the test quick. */
function source() {
  const project = createProject('Large', 'job');
  for (let i = 0; i < 9000; i++) {
    const id = 'sheet-' + i;
    project.sheets[id] = {
      id,
      assetId: 'asset',
      pageIndex: i,
      name: 'x'.repeat(850),
      width: 612,
      height: 792,
      rotation: 0,
      pdfToPage: [1, 0, 0, -1, 0, 792],
      calibration: { feetPerUnit: 0.1 },
    };
  }
  for (let i = 0; i < 20; i++)
    project.geometries['g' + i] = {
      id: 'g' + i,
      name: 'Wall ' + i,
      sheetId: 'sheet-0',
      kind: 'path',
      points: [
        { x: 10, y: 10 + i },
        { x: 110, y: 10 + i },
      ],
    };
  project.groups.walls = {
    id: 'walls',
    name: 'Walls',
    geometryIds: Object.keys(project.geometries),
  };
  return project;
}
async function open(world) {
  const live = room(world.env, owner, 'job');
  const project = source();
  unwrap(
    await live.receive(
      textStream(projectLines(project), '\n'),
      { id: 'job', name: 'Large' },
      ['asset'],
      true,
    ),
  );
  return { live, project };
}
let operation = 0;
const change = (expectedRevision, name, payload) => ({
  expectedRevision,
  name,
  payload,
  operationId: 'op-' + operation++,
});
const move = (id, dx) => ['geometry.move', { ids: [id], dx, dy: 0 }];
const read = async (stream) => {
  const project = {};
  const edits = [];
  for await (const line of readLines(stream)) {
    const value = JSON.parse(line);
    if (Array.isArray(value)) edits.push(...value);
    else addLine(project, value);
  }
  catchUp(project, edits);
  return project;
};

test('a large project imports, edits, undoes and reopens through the project server', async () => {
  const world = rooms();
  const { live, project } = await open(world);
  const local = new ProjectSession(structuredClone(project));
  const edit = async (...call) => {
    const next = change(local.observation.expectedRevision, ...call);
    const reply = unwrap(await room(world.env, owner, 'job').edit(owner, next));
    await local.dispatch({
      ...local.observation,
      name: call[0],
      payload: call[1],
      historyActor: owner.id,
    });
    assert.equal(reply.revision, local.observation.expectedRevision);
    return next;
  };
  const same = async () =>
    assert.deepEqual(
      await read(unwrap(await room(world.env, owner, 'job').model())),
      plain(local.accepted),
    );
  const first = await edit(...move('g1', 5));
  await edit('project.rename', { name: 'Renamed' });
  await edit('history.undo', {});
  await same();
  // A lost reply repeats the receipt, never the edit.
  assert.ok(unwrap(await live.edit(owner, first)).replayed);

  // Undo still works after both the rooms and the server forget everything.
  world.evict();
  world.server = new ProjectServer();
  await edit('history.undo', {});
  await same();

  // Cross a saved copy, then load from it.
  while (local.observation.expectedRevision < 66) await edit(...move('g2', 1));
  await world.settle();
  const rows = world.saved.get('org:job').rows;
  assert.equal(typeof rows.get('snapshot:64'), 'object');
  world.evict();
  world.server = new ProjectServer();
  world.calls.length = 0;
  await same();
  const sync = unwrap(await room(world.env, owner, 'job').sync(owner, -1, 2));
  const text = await new Response(sync.stream).text();
  const { snapshot, changes } = JSON.parse('{' + text + '}');
  assert.equal(snapshot.revision, 64);
  catchUp(snapshot, changes);
  assert.deepEqual(snapshot, plain(local.accepted));
  assert.deepEqual(world.calls, [], 'opening needs no server');
  const early = unwrap(await live.version(owner, 3));
  const old = JSON.parse('{' + (await new Response(early.stream).text()) + '}');
  catchUp(old.snapshot, old.changes);
  assert.equal(old.snapshot.revision, 3);
  const copy = unwrap(await live.lines(owner, 3, true));
  assert.deepEqual(copy.assets, ['asset']);
  assert.deepEqual(await read(copy.lines), old.snapshot);
}, 60_000);

test('agents draft, review, estimate and merge on a large project', async () => {
  const world = rooms();
  const { live } = await open(world);
  const [one, two] = unwrap(
    await live.start(agent, 'start', [
      { agent: 'A', takeoffId: 'main', scope: 'North' },
      { agent: 'B', takeoffId: 'main', scope: 'South' },
    ]),
  );
  const draft = (work) => workspace(world.env, agent, 'job', work.id);
  const address = (work) => ({ projectId: 'job', workId: work.id });
  unwrap(
    await draft(one).edit(agent, address(one), change(0, ...move('g3', 7))),
  );
  // The live project moves on while the second draft has not started.
  unwrap(await live.edit(owner, change(0, ...move('g4', 2))));
  world.evict();
  world.server = new ProjectServer();
  unwrap(
    await draft(two).edit(agent, address(two), change(0, ...move('g5', 3))),
  );
  const x = async (work, id) =>
    unwrap(
      await draft(work).query(agent, address(work), {
        collection: 'geometries',
        ids: [id],
      }),
    ).records[0].points[0].x;
  assert.equal(await x(one, 'g3'), 17);
  assert.equal(await x(two, 'g4'), 10, 'a draft keeps its first revision');
  assert.equal(await x(two, 'g5'), 13);

  const { summary, reference } = unwrap(
    await draft(one).review(agent, address(one), 1, 1, {
      limit: 50,
      offset: 0,
    }),
  );
  assert.equal(summary.changedRecords, 1);
  assert.equal(reference.revision, 1);
  const estimate = { kind: 'calculate', name: 'totals', takeoffId: 'main' };
  const prepared = unwrap(
    await draft(one).prepare(agent, address(one), estimate),
  );
  assert.ok(prepared.reference.large);
  assert.equal(prepared.reference.workId, one.id);
  for (const { model, task } of [reference, prepared.reference]) {
    const text = world.server.modelText(model, task);
    const project = JSON.parse(text());
    const result = await calculate({ ...task, project });
    assert.ok(result);
  }

  for (const work of [one, two])
    unwrap(
      await draft(work).submit(agent, address(work), 'submit-' + work.id, 1),
    );
  const merged = await read(unwrap(await live.model()));
  assert.deepEqual(
    ['g3', 'g4', 'g5'].map((id) => merged.geometries[id].points[0].x),
    [17, 12, 13],
  );
  assert.equal(merged.revision, 3);
  const again = await draft(one).submit(
    agent,
    address(one),
    'submit-' + one.id,
    1,
  );
  assert.equal(unwrap(again).revision, 2);
}, 60_000);

test('an edit that was never saved cannot pass for a later one', async () => {
  const world = rooms();
  const { live } = await open(world);
  // The server accepts this edit, but its reply never arrives.
  world.send = async (path, body) => {
    await respond(world.server, path, body);
    world.send = undefined;
    throw new Error('Lost');
  };
  const lost = change(0, ...move('g1', 50));
  assert.equal((await live.edit(owner, lost)).status, 503);
  unwrap(await live.edit(owner, change(0, ...move('g2', 1))));
  let saved = await read(unwrap(await live.model()));
  assert.equal(saved.geometries.g1.points[0].x, 10);
  assert.equal(saved.geometries.g2.points[0].x, 11);
  // A rejected source leaves the same gap.
  const sheet = { ...saved.sheets['sheet-1'], assetId: 'missing' };
  const attach = await live.edit(owner, change(1, 'sheet.put', sheet));
  assert.equal(attach.status, 409);
  unwrap(await live.edit(owner, change(1, ...move('g1', 1))));
  saved = await read(unwrap(await live.model()));
  assert.equal(saved.revision, 2);
  assert.equal(saved.sheets['sheet-1'].assetId, 'asset');
}, 60_000);

test('one takeoff alone gives the same estimate as the whole project', async () => {
  const world = rooms();
  const { live } = await open(world);
  unwrap(
    await live.edit(
      owner,
      change(0, 'takeoff.create', {
        id: 'co',
        name: 'CO 1',
        kind: 'change-order',
      }),
    ),
  );
  for (const takeoffId of ['main', 'co']) {
    const { reference } = unwrap(
      await live.prepare(agent, {
        kind: 'calculate',
        name: 'totals',
        takeoffId,
      }),
    );
    const { model, task } = reference;
    const alone = JSON.parse(world.server.modelText(model, task)());
    const whole = await read(unwrap(await live.model()));
    assert.deepEqual(
      plain(await calculate({ ...task, project: alone })),
      plain(await calculate({ ...task, project: whole })),
    );
  }
}, 60_000);
