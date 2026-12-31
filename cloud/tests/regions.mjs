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
  const division = {
    operationId: uuid(),
    expectedRevision: 1,
    grid: {
      sheetId: 'sheet',
      takeoffId: 'main',
      scope: 'Partitions',
      rows: 2,
      columns: 2,
      margin: 18,
    },
  };
  for (const args of [
    { operationId: uuid() },
    { ...division, agents: [claim(0)] },
    { ...division, grid: { ...division.grid, columns: 17 } },
    { ...division, grid: { ...division.grid, scope: '*' } },
  ])
    assert.equal((await run('work_start', args, true)).status, 400);
  assert.equal(
    (await run('work_start', { ...division, expectedRevision: 0 }, true))
      .status,
    409,
  );
  assert.equal((await run('activity')).work.length, 0);
  const assigned = await run('work_start', division);
  const { work } = assigned;
  assert.equal(work.length, 4);
  assert.deepEqual(work[2].bounds, claim(2).bounds);
  assert.deepEqual(work[0].viewBounds, { x: 0, y: 0, width: 324, height: 216 });
  assert.deepEqual(work[3].viewBounds, {
    x: 288,
    y: 180,
    width: 324,
    height: 216,
  });
  const detail = await run('sheet_render', {
    workId: work[3].workId,
    regions: [
      { sheetId: 'sheet', bounds: work[3].viewBounds, maxDimension: 512 },
    ],
  });
  assert.ok(detail.image.startsWith('iVBOR'));
  assert.equal(detail.meta.revision, 0);
  assert.equal(detail.meta.workId, work[3].workId);
  const inspect = (workId, revision, error = false) =>
    run('sheet_inspect', { sheetId: 'sheet', workId, revision }, error);
  const untouched = await Promise.all(work.map((w) => inspect(w.workId, 0)));
  for (const [i, item] of untouched.entries()) {
    assert.equal(item.revision, 0);
    assert.equal(item.workId, work[i].workId);
    assert.equal(item.traceCount, 0);
  }
  assert.equal((await inspect(work[0].workId, 1, true)).status, 409);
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
  assert.deepEqual(wrong.details.geometryIds, ['seam']);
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
  const privateView = await inspect(work[3].workId, 1);
  assert.deepEqual(
    privateView.traces.map((g) => g.id),
    ['central'],
  );
  assert.equal((await inspect(work[3].workId, 0, true)).status, 409);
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
    work: [{ workId: stale }, { workId: unedited }],
  } = await start([claim(0), claim(2)]);
  assert.equal((await inspect(unedited, 0)).groups[0].name, 'Partitions');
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
  assert.equal((await inspect(unedited, 0)).groups[0].name, 'Partitions');
  assert.equal((await inspect(undefined, 6)).groups[0].name, 'Demolition');
  await run('work_discard', { workId: unedited, operationId: uuid() });
  await run('work_discard', { workId: stale, operationId: uuid() });
  const next = await start([claim(0)]);
  const badGroup = {
    name: 'group.put',
    payload: { id: 'remote', name: 'Wrong area', geometryIds: ['seam'] },
  };
  const { workId } = next.work[0];
  const badReceipt = await run('work_edit', {
    workId,
    expectedRevision: 0,
    operationId: uuid(),
    review: true,
    commands: [badGroup],
  });
  assert.equal(badReceipt.revision, 1);
  assert.equal(badReceipt.reviewError.status, 409);
  assert.equal((await run('project_read', { workId })).revision, 1);
  assert.equal(
    (await run('work_review', { workId, expectedRevision: 1 }, true)).status,
    409,
  );
  await run('work_discard', { workId, operationId: uuid() });
  assert.deepEqual(await run('work_start', division), assigned);
  assert.equal((await run('activity')).work.length, 0);
  const queue = 'Inspect';
  const { work: cells } = await run('work_start', {
    queue,
    operationId: uuid(),
    expectedRevision: 6,
    grid: {
      ...division.grid,
      columns: 3,
      rows: 1,
      margin: 32,
      bounds: { x: 128.75, y: 22, width: 401, height: 196 },
    },
  });
  const picks = await Promise.all(
    cells.map(async (_, i) => {
      const pull = {
        queue,
        worker: 'Estimator ' + i,
        operationId: uuid(),
        inspect: { compute: 'device' },
      };
      const result = await client.callTool({
        name: 'work_next',
        arguments: { projectId, ...pull },
      });
      assert.ok(!result.isError);
      const receipt = JSON.parse(result.content[0].text);
      assert.equal(JSON.parse(result.content[1].text).status, 503);
      assert.deepEqual(await run('work_next', pull), receipt);
      return receipt;
    }),
  );
  assert.equal(cells.length, 3);
  assert.equal(cells[0].bounds.x, 128.75);
  assert.equal(cells[2].bounds.x + cells[2].bounds.width, 529.75);
  for (const [index, cell] of cells.entries()) {
    if (index > 0) {
      const previous = cells[index - 1].bounds;
      assert.equal(previous.x + previous.width, cell.bounds.x);
    }
    const { assignment } = picks.find(
      ({ assignment }) => assignment.workId === cell.workId,
    );
    assert.deepEqual(assignment.viewBounds, cell.viewBounds);
    await run('work_discard', {
      workId: assignment.workId,
      operationId: uuid(),
      attempt: assignment.attempt,
      expectedRevision: 0,
    });
  }
  console.log(
    'Automatic 2 by 2 grid and fractional subregion queue passed. Margins, seam ownership, atomic edits, stale claims and replay verified.',
  );
} finally {
  await client?.close();
  await browser.revoke(credential);
  await browser.signout();
}
