import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { agent, owner, respond, rooms } from './rooms.mjs';
import { ProjectServer } from '../src/project-server.ts';
import { room, workspace } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';
import { projectLines, textStream } from '../../src/cloud/project-stream.ts';

const proposer = {
  ...agent,
  key: 'proposer',
  writable: false,
  draftOnly: true,
};
let operation = 0;
const next = () => 'op-' + operation++;
const wall = (id, x, y = 600, sheetId = 'plan') => ({
  name: 'geometry.put',
  payload: {
    id,
    name: id,
    sheetId,
    kind: 'path',
    points: [
      { x, y },
      { x: x + 40, y },
    ],
  },
});
const join = (id, group = 'walls') => ({
  name: 'group.updateMembers',
  payload: { id: group, add: [id] },
});
const sheet = (id) => ({
  id,
  assetId: 'asset',
  pageIndex: 0,
  name: id,
  width: 2000,
  height: 2000,
  rotation: 0,
  pdfToPage: [1, 0, 0, -1, 0, 2000],
  calibration: { feetPerUnit: 0.1 },
});
const assembly = (height = 10, id = 'studs') => ({
  name: 'assembly.put',
  payload: {
    id,
    name: 'Stud wall',
    geometryKinds: ['path'],
    inputs: [],
    outputs: [],
    wallTemplate: {
      height,
      baseElevation: 0,
      studSpacing: 1.333,
      stud: { materialId: 'stud', width: 0.125, depth: 0.3 },
      track: { materialId: 'track', width: 0.3, depth: 0.125 },
    },
  },
});
const assignment = (height = 10, id = 'framing', groupId = 'walls') => ({
  name: 'assignment.put',
  payload: {
    id,
    groupId,
    recipeId: 'studs',
    inputs: {},
    allowances: {},
    wallOverrides: { height },
  },
});
const opening = (id, distance) => ({
  name: 'opening.put',
  payload: {
    id,
    wallId: 'framing/old',
    distance,
    width: 0.5,
    sill: 0,
    height: 7,
    jambCount: 1,
  },
});
const level = (elevation) => ({
  name: 'level.put',
  payload: { id: 'ground', name: 'Ground', elevation },
});

/** A lead and its drafts on real rooms, below or above the size limit. */
async function open(large = false) {
  const world = rooms();
  const project = createProject('Plan', 'job');
  for (const id of ['plan', 'other']) project.sheets[id] = sheet(id);
  if (large)
    for (let i = 0; i < 9000; i++)
      project.sheets['s' + i] = { ...sheet('s' + i), name: 'x'.repeat(850) };
  const live = () => room(world.env, owner, 'job');
  unwrap(
    await live().receive(
      textStream(projectLines(project), '\n'),
      { id: 'job', name: 'Plan' },
      ['asset'],
      large,
    ),
  );
  let revision = 0;
  const edit = async (...commands) => {
    const reply = unwrap(
      await live().edit(owner, {
        expectedRevision: revision,
        name: 'batch',
        payload: { commands },
        operationId: next(),
      }),
    );
    revision = reply.revision;
  };
  const work = (id) => workspace(world.env, agent, 'job', id);
  const at = (workId) => ({ projectId: 'job', workId });
  const save = async (id, expectedRevision, ...commands) =>
    unwrap(
      await work(id).edit(proposer, at(id), {
        expectedRevision,
        name: 'batch',
        payload: { commands },
        operationId: next(),
      }),
    );
  const draftIn = async (takeoffId, ...commands) => {
    const [{ id }] = unwrap(
      await live().start(proposer, next(), [
        { agent: 'A', takeoffId, scope: next() },
      ]),
    );
    await save(id, 0, ...commands);
    return id;
  };
  const review = async (id, at_ = 1) =>
    unwrap(await work(id).review(agent, at(id), at_)).summary;
  const submit = async (id, reviewed, options = {}) => {
    const reply = await work(id).submit(
      options.actor ?? agent,
      at(id),
      options.operationId ?? next(),
      options.at ?? 1,
      reviewed,
      options.rejectDuplicates,
    );
    if (reply.ok) revision = Math.max(revision, reply.value.revision);
    return reply;
  };
  await edit(
    wall('old', 100, 100),
    {
      name: 'group.put',
      payload: { id: 'walls', name: 'W', geometryIds: ['old'] },
    },
    assembly(),
    level(0),
    assignment(),
  );
  return {
    world,
    edit,
    save,
    draft: (...commands) => draftIn('main', ...commands),
    draftIn,
    review,
    submit,
    model: async () => {
      const { records } = unwrap(
        await live().query({
          takeoffId: 'main',
          collection: 'geometries',
          limit: 150,
        }),
      );
      return records.map(({ id }) => id);
    },
    revision: () => revision,
  };
}
const refused = (reply, message = /check no longer matches/) => {
  assert.equal(reply.ok, false);
  assert.equal(reply.status, 409);
  assert.match(reply.message, message);
};

for (const large of [false, true])
  test(`32 reviewed proposals merge without another review${large ? ' on the project server' : ''}`, async () => {
    const lead = await open(large);
    const ids = [];
    for (let i = 0; i < 32; i++)
      ids.push(
        await lead.draft(wall('w' + i, 100, 200 + i * 20), join('w' + i)),
      );
    const reviews = await Promise.all(ids.map((id) => lead.review(id)));
    // Nothing the check covers depends on what a room holds in memory.
    lead.world.evict();
    lead.world.server = new ProjectServer();
    assert.deepEqual(await lead.review(ids[3]), reviews[3]);
    const start = lead.revision();
    const replies = await Promise.all(
      ids.map((id, i) => lead.submit(id, { check: reviews[i].check })),
    );
    assert.deepEqual(
      replies.map((r) => r.ok || r.message),
      ids.map(() => true),
    );
    assert.equal(lead.revision(), start + 32);
    assert.equal((await lead.model()).length, 33);
  }, 60_000);

test('a pinned revision still works as before, alone or with a check', async () => {
  const lead = await open();
  const stale = /live project changed since review/;
  const one = await lead.draft(wall('a', 300), join('a'));
  const two = await lead.draft(wall('b', 400), join('b'));
  const first = await lead.review(one);
  const second = await lead.review(two);
  refused(await lead.submit(one), /specific live revision/);
  const { check, liveRevision } = first;
  refused(await lead.submit(one, { check, revision: liveRevision - 1 }), stale);
  refused(await lead.submit(one, { check: 'x', revision: liveRevision }));
  unwrap(await lead.submit(one, { check, revision: liveRevision }));
  refused(await lead.submit(two, second.liveRevision), stale);
  refused(
    await lead.submit(two, {
      check: second.check,
      revision: second.liveRevision,
    }),
    stale,
  );
  unwrap(await lead.submit(two, (await lead.review(two)).liveRevision));
});

test('an unrelated live edit still merges', async () => {
  const lead = await open();
  const id = await lead.draft(wall('a', 300), join('a'), opening('door', 1));
  const { check } = await lead.review(id);
  await lead.edit(
    wall('far', 900),
    wall('elsewhere', 300, 600, 'other'),
    { name: 'project.rename', payload: { name: 'Renamed' } },
    {
      name: 'group.put',
      payload: { id: 'more', name: 'M', geometryIds: ['far'] },
    },
    join('elsewhere'),
    assembly(9, 'unused'),
  );
  unwrap(await lead.submit(id, { check }));
});

const added = () => [wall('a', 300), join('a')];
const changes = {
  'the assembly': [added, [assembly(12)], /Recipe studs changed/],
  'the assignment': [added, [assignment(12)], /referenced wall, group/],
  'the group settings': [
    added,
    [
      {
        name: 'group.put',
        payload: { id: 'walls', name: 'New', geometryIds: ['old'] },
      },
    ],
    /referenced wall, group/,
  ],
  'the scale': [
    added,
    [
      {
        name: 'sheet.scale',
        payload: {
          id: 'plan',
          paper: { value: 1, unit: 'in' },
          real: { value: 8, unit: 'ft' },
        },
      },
    ],
    /calibration changed/,
  ],
  'a traced wall': [
    () => [opening('door', 1)],
    [wall('old', 100, 120)],
    /referenced wall/,
  ],
  'a level': [added, [level(4)]],
  'the same new trace': [added, [wall('a', 300)]],
  'the same new trace elsewhere': [added, [wall('a', 1200)], /./],
  'the same membership': [
    () => [
      {
        name: 'group.updateMembers',
        payload: { id: 'walls', remove: ['old'] },
      },
    ],
    [
      {
        name: 'group.updateMembers',
        payload: { id: 'walls', remove: ['old'] },
      },
    ],
  ],
  'a new overlap': [
    added,
    [wall('copy', 310)],
    /no longer matches, and the draft has possible duplicate traces/,
  ],
  // This assembly already had to match its base. Its new use did not.
  'a new use of the assembly the draft changes': [
    () => [assembly(12)],
    [
      wall('late', 900),
      {
        name: 'group.put',
        payload: { id: 'late', name: 'L', geometryIds: ['late'] },
      },
      assignment(10, 'late', 'late'),
    ],
  ],
  'a new trace on the sheet the draft rescales': [
    () => [
      {
        name: 'sheet.scale',
        payload: {
          id: 'plan',
          paper: { value: 1, unit: 'in' },
          real: { value: 8, unit: 'ft' },
        },
      },
    ],
    [wall('late', 900)],
  ],
  // The first warning would hide the second.
  'another overlap behind a known one': [
    () => [wall('a', 100, 100)],
    [wall('second', 100, 100)],
    /possible duplicate traces/,
  ],
};
for (const [name, [draft, edit, message]] of Object.entries(changes))
  test(`a check refuses after a change to ${name}`, async () => {
    const lead = await open();
    const id = await lead.draft(...draft());
    const { check } = await lead.review(id);
    assert.equal((await lead.review(id)).check, check);
    await lead.edit(...edit);
    refused(await lead.submit(id, { check }), message);
  });

test('standard sizes belong to the check', async () => {
  const lead = await open();
  const id = await lead.draft(...added());
  const { check } = await lead.review(id);
  await lead.edit({
    name: 'project.specialOrderStuds.put',
    payload: { enabled: false },
  });
  refused(await lead.submit(id, { check }));
});

test('two proposals in one batch cannot both add the same wall', async () => {
  for (const large of [false, true]) {
    const lead = await open(large);
    const one = await lead.draft(wall('a', 300), join('a'));
    const two = await lead.draft(wall('b', 310), join('b'));
    const checks = [await lead.review(one), await lead.review(two)];
    assert.deepEqual(
      checks.map((c) => c.warnings),
      [[], []],
    );
    const [first, second] = await Promise.all([
      lead.submit(one, { check: checks[0].check }),
      lead.submit(two, { check: checks[1].check }),
    ]);
    unwrap(first);
    refused(second, /possible duplicate traces. Run work_review again/);
    assert.match(second.details.warnings[0], /b overlaps a/);
    const again = await lead.review(two);
    refused(
      await lead.submit(
        two,
        { check: again.check },
        { rejectDuplicates: true },
      ),
      /Possible duplicate traces/,
    );
    unwrap(await lead.submit(two, { check: again.check }));
  }
}, 60_000);

test('a check belongs to one draft at one revision', async () => {
  const lead = await open();
  const one = await lead.draft(wall('a', 300), join('a'));
  const two = await lead.draft(wall('b', 400), join('b'));
  const { check } = await lead.review(one);
  for (const wrong of ['', '0'.repeat(64), (await lead.review(two)).check])
    refused(await lead.submit(one, { check: wrong }));
  await lead.save(one, 1, wall('a', 500));
  refused(await lead.submit(one, { check }), /latest workspace/);
  refused(await lead.submit(one, { check }, { at: 2 }));
  const fresh = await lead.review(one, 2);
  unwrap(await lead.submit(one, { check: fresh.check }, { at: 2 }));
});

test('a check gives no access, and a retry returns the first receipt', async () => {
  const lead = await open();
  const id = await lead.draft(...added());
  const { check } = await lead.review(id);
  assert.equal(
    (await lead.submit(id, { check }, { actor: proposer })).status,
    403,
  );
  const { DIRECTORY } = lead.world.env;
  lead.world.env.DIRECTORY = {
    prepare: () => ({ bind: () => ({ first: () => Promise.resolve(null) }) }),
  };
  assert.equal((await lead.submit(id, { check })).status, 403);
  lead.world.env.DIRECTORY = DIRECTORY;
  const operationId = 'merge-once';
  const first = unwrap(await lead.submit(id, { check }, { operationId }));
  await lead.edit(assembly(12));
  lead.world.evict();
  assert.deepEqual(
    unwrap(await lead.submit(id, { check }, { operationId })),
    first,
  );
  // One operation ID names one request.
  refused(await lead.submit(id, { check: 'x' }, { operationId }), /./);
});

test('drafts in a change order share its lists', async () => {
  const lead = await open();
  await lead.edit({
    name: 'takeoff.create',
    payload: { id: 'co', name: 'CO 1', kind: 'change-order' },
  });
  const ids = [];
  for (const x of [300, 400, 500])
    ids.push(await lead.draftIn('co', wall('co-' + x, x)));
  const reviews = await Promise.all(ids.map((id) => lead.review(id)));
  for (const [i, id] of ids.entries())
    unwrap(await lead.submit(id, { check: reviews[i].check }));
});

test('a server that predates the check never merges with one', async () => {
  const lead = await open(true);
  const id = await lead.draft(...added());
  const { check } = await lead.review(id);
  let sent;
  lead.world.send = (path, body) => {
    if (path === '/project') {
      const { name, args } = JSON.parse(body);
      if (name === 'merge') sent = args[2];
    }
    return respond(lead.world.server, path, body);
  };
  unwrap(await lead.submit(id, { check }));
  // Every version refuses unless this equals the live revision, a number.
  assert.deepEqual(sent.expectedLiveRevision, { check });
}, 60_000);
