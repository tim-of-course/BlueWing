import { Pilot, uuid, call, connect, sheet, edit, trace } from './pilot.mjs';
import assert from 'node:assert/strict';

const browser = new Pilot();
await browser.login();
const { id: projectId } = await browser.create(
  'Regional takeoff ' + uuid().slice(0, 6),
);
const { credential, token } = await browser.access(projectId);
let client;
try {
  const assetId = uuid();
  await browser.upload(projectId, assetId);
  await browser.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, {
      name: 'batch',
      payload: {
        commands: [
          sheet(assetId),
          {
            name: 'group.put',
            payload: { id: 'partition', name: 'Partitions', geometryIds: [] },
          },
        ],
      },
    }),
  );
  client = await connect(token);
  const run = (name, args = {}, error = false) =>
    call(client, name, { projectId, ...args }, error);
  const claim = (i) => ({
    agent: 'Region ' + String(i + 1),
    takeoffId: 'main',
    sheetId: 'sheet',
    scope: 'Partitions',
    bounds: {
      x: (i % 2) * 306,
      y: Math.floor(i / 2) * 198,
      width: 306,
      height: 198,
    },
  });
  const start = (agents, error = false) =>
    run('work_start', { operationId: uuid(), agents }, error);
  assert.equal(
    (await start([{ ...claim(0), sheetId: undefined }], true)).status,
    400,
  );
  assert.equal((await start([claim(0), claim(4)], true)).status, 400);
  assert.equal(
    (await start([claim(0), { ...claim(0), scope: 'Count' }], true)).status,
    409,
  );
  assert.equal((await run('activity')).work.length, 0);
  const { work } = await start([0, 1, 2, 3].map(claim));
  assert.equal(work.length, 4);
  assert.deepEqual(work[2].bounds, claim(2).bounds);
  assert.equal(
    (await start([{ ...claim(0), scope: '*', bounds: undefined }], true))
      .status,
    409,
  );
  const change = (i, commands, error = false, revision = 0) =>
    run(
      'work_edit',
      {
        workId: work[i].workId,
        operationId: uuid(),
        commands,
        expectedRevision: revision,
      },
      error,
    );
  const wall = {
    name: 'geometry.put',
    payload: {
      kind: 'path',
      id: 'seam',
      name: 'Across seam',
      sheetId: 'sheet',
      points: [
        { x: 256, y: 90 },
        { x: 356, y: 90 },
      ],
    },
  };
  const wrong = await change(0, [trace('rollback', 20), wall], true);
  assert.equal(wrong.status, 409);
  assert.equal(wrong.details.geometryId, 'seam');
  const check = await run('project_read', { workId: work[0].workId });
  assert.equal(check.revision, 0);
  assert.equal(check.counts.geometries, 0);
  const point = (id, x, y) => {
    const call = trace(id, x);
    call.payload.points[0].y = y;
    return call;
  };
  assert.equal(
    (await change(1, [point('central', 306, 198)], true)).status,
    409,
  );
  assert.equal(
    (
      await change(
        0,
        [
          {
            name: 'sheet.scale',
            payload: {
              id: 'sheet',
              paper: { value: 1, unit: 'in' },
              real: { value: 8, unit: 'ft' },
            },
          },
        ],
        true,
      )
    ).status,
    409,
  );
  const edits = [
    trace('one', 40),
    wall,
    point('three', 25, 198),
    point('central', 306, 198),
  ];
  const submissions = await Promise.all(
    work.map(async ({ workId, bounds }, i) => {
      await change(i, [
        edits[i],
        {
          name: 'group.updateMembers',
          payload: { id: 'partition', add: [edits[i].payload.id] },
        },
      ]);
      const review = await run('work_review', { workId, expectedRevision: 1 });
      assert.deepEqual(review.bounds, bounds);
      return {
        workId,
        expectedRevision: 1,
        operationId: uuid(),
        rejectDuplicates: true,
      };
    }),
  );
  const moved = await change(0, [point('one', 450, 20)], true, 1);
  assert.equal(moved.status, 409);
  const { reports } = await run('work_submit', { parallel: true, submissions });
  assert.ok(
    reports.every((r) => r.ok),
    JSON.stringify(reports),
  );
  const live = await run('project_read');
  assert.equal(live.counts.geometries, 4);
  assert.equal(live.revision, 5);
  const membership = (await run('project_read', { collection: 'groups' }))
    .records[0];
  assert.deepEqual(membership.geometryIds.sort(), [
    'central',
    'one',
    'seam',
    'three',
  ]);
  const {
    work: [{ workId: stale }],
  } = await start([claim(0)]);
  await run('work_edit', {
    workId: stale,
    expectedRevision: 0,
    operationId: uuid(),
    commands: [
      trace('later', 39),
      {
        name: 'group.updateMembers',
        payload: { id: 'partition', add: ['later'] },
      },
    ],
  });
  await browser.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(5, {
      name: 'group.put',
      payload: {
        id: 'partition',
        name: 'Demolition',
        geometryIds: membership.geometryIds,
      },
    }),
  );
  const conflict = await run(
    'work_review',
    { workId: stale, expectedRevision: 1 },
    true,
  );
  assert.equal(conflict.status, 409);
  await run('work_discard', { workId: stale, operationId: uuid() });
  const next = await start([claim(0)]);
  const badGroup = {
    name: 'group.put',
    payload: { id: 'remote', name: 'Wrong area', geometryIds: ['seam'] },
  };
  const { workId } = next.work[0];
  await run('work_edit', {
    workId,
    expectedRevision: 0,
    operationId: uuid(),
    commands: [badGroup],
  });
  assert.equal(
    (await run('work_review', { workId, expectedRevision: 1 }, true)).status,
    409,
  );
  await run('work_discard', { workId, operationId: uuid() });
  console.log(
    'Four regions shared one page. Verified seam ownership, cross-boundary wall, atomic edit rollback, membership and release.',
  );
} finally {
  await client?.close();
  await browser.revoke(credential);
  await browser.signout();
}
