import { Pilot, uuid, call, connect, sheet, edit, trace } from './pilot.mjs';
import assert from 'node:assert/strict';

const user = new Pilot();
await user.login();
let client, credential;
try {
  const { id: projectId } = await user.create(
    'Dependencies ' + uuid().slice(0, 6),
  );
  const path = '/api/projects/' + projectId;
  const asset = uuid(),
    other = uuid();
  await user.upload(projectId, asset);
  await user.upload(projectId, other);
  const access = await user.access(projectId);
  credential = access.credential;
  client = await connect(access.token);
  const run = (name, args = {}, fail = false) =>
    call(client, name, { projectId, ...args }, fail);
  const part = (x = 300) => ({
    name: 'geometry.put',
    payload: {
      id: 'path',
      name: 'Partition',
      sheetId: 'sheet',
      kind: 'path',
      points: [
        { x: 10, y: 100 },
        { x, y: 100 },
      ],
    },
  });
  const opening = (width = 3) => ({
    name: 'opening.put',
    payload: {
      id: 'door',
      wallId: 'framing/path',
      distance: 2,
      width,
      sill: 0,
      height: 7,
      jambCount: 1,
    },
  });
  const assembly = (height = 10) => ({
    name: 'assembly.put',
    payload: {
      id: 'studs',
      name: 'Stud wall',
      geometryKinds: ['path'],
      inputs: [],
      outputs: [],
      wallTemplate: {
        height,
        baseElevation: 0,
        studSpacing: 1.333,
        stud: { materialId: 'stud', width: 0.125, depth: 0.3, stockLength: 12 },
        track: {
          materialId: 'track',
          width: 0.3,
          depth: 0.125,
          stockLength: 10,
        },
      },
    },
  });
  const assignment = (height = 10) => ({
    name: 'assignment.put',
    payload: {
      id: 'framing',
      groupId: 'walls',
      recipeId: 'studs',
      inputs: {},
      allowances: {},
      wallOverrides: { height },
    },
  });
  const commands = [
    sheet(asset),
    sheet(other, 'other'),
    {
      name: 'sheet.scale',
      payload: {
        id: 'sheet',
        paper: { value: 1, unit: 'in' },
        real: { value: 8, unit: 'ft' },
      },
    },
    part(),
    assembly(),
    {
      name: 'group.put',
      payload: { id: 'walls', name: 'Partitions', geometryIds: ['path'] },
    },
    assignment(),
  ];
  await user.api(
    path + '/edit',
    'POST',
    edit(0, { name: 'batch', payload: { commands } }),
  );
  const start = async (command, sheetId = 'sheet') => {
    const { work } = await run('work_start', {
      operationId: uuid(),
      agents: [{ agent: 'Door check', takeoffId: 'main', scope: '*', sheetId }],
    });
    const { workId } = work[0];
    const saved = await run('work_edit', {
      workId,
      operationId: uuid(),
      expectedRevision: 0,
      commands: [command],
    });
    assert.equal(saved.revision, 1);
    return { workId, expectedRevision: 1 };
  };
  const live = async (command) => {
    const index = await run('project_read');
    await user.api(path + '/edit', 'POST', edit(index.revision, command));
  };
  const discard = ({ workId }) =>
    run('work_discard', { workId, operationId: uuid() });
  const check = async (branch, reason) => {
    const review = await run('work_review', branch, true);
    assert.equal(review.status, 409);
    assert.match(review.error, reason);
    const { reports } = await run('work_submit', {
      submissions: [{ ...branch, operationId: uuid() }],
    });
    assert.equal(reports[0].status, 409);
    await discard(branch);
  };
  await check(await start(opening(), 'other'), /claimed sheet/);
  const door = await start(opening());
  await live(part(360));
  await check(door, /referenced wall/);
  const moved = await start(part(380));
  await live(assignment(11));
  await check(moved, /referenced wall/);
  const second = await start(opening());
  await live(assembly(12));
  await check(second, /referenced wall|Recipe/);
  const unchanged = await start(opening());
  await live(trace('unrelated', 40));
  const review = await run('work_review', unchanged);
  assert.equal(review.changed, true);
  const { reports } = await run('work_submit', {
    submissions: [
      {
        ...unchanged,
        operationId: uuid(),
        expectedLiveRevision: review.liveRevision,
      },
    ],
  });
  assert.equal(reports[0].value.merged, true);
  const movedAgain = await start(part(390));
  await live(opening(4));
  await check(movedAgain, /referenced wall/);
  const final = await run('project_read', { collection: 'openings' });
  assert.equal(final.records[0].width, 4);
  console.log(
    'Sheet scope, parent wall, assignment, recipe and opening dependencies protected. An unrelated live trace merged cleanly.',
  );
} finally {
  await client?.close();
  if (credential) await user.revoke(credential);
  await user.signout();
}
