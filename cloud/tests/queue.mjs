import { Pilot, uuid, call, connect, sheet, edit, trace } from './pilot.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const owner = new Pilot(),
  editor = new Pilot();
await owner.login();
const { id: projectId } = await owner.create('Work pool ' + uuid().slice(0, 6));
const base = '/api/projects/' + projectId;
const asset = uuid();
await owner.upload(projectId, asset);
await owner.api(base + '/edit', 'POST', edit(0, sheet(asset)));
const key = await owner.access(projectId);
const colleague = await owner.api(
  '/api/members',
  'POST',
  { role: 'editor', name: 'Other estimator' },
  201,
);
const member = await editor.login(colleague.key);
const other = await editor.access(projectId);
const queue = 'Floor plan';
const clients = [];
const open = async (token) => {
  const c = await connect(token);
  clients.push(c);
  return (name, args = {}, error = false) =>
    call(c, name, { projectId, ...args }, error);
};
const task = (i) => ({
  takeoffId: 'main',
  sheetId: 'sheet',
  agent: 'Takeoff ' + i,
  scope: 'Bay ' + i,
});
const next = (worker, report, takeNext = true) => ({
  queue,
  worker,
  operationId: uuid(),
  takeNext,
  ...(report ? { report } : {}),
});
const report = (w, status, rev = 1, note) => ({
  workId: w.workId,
  attempt: w.attempt,
  expectedRevision: rev,
  status,
  ...(note ? { note } : {}),
});
const save = (w, position) => ({
  workId: w.workId,
  attempt: w.attempt,
  operationId: uuid(),
  expectedRevision: w.revision,
  commands: [trace('count-' + position, position)],
});
const submit = (w, rev = 1) => ({
  attempt: w.attempt,
  workId: w.workId,
  operationId: uuid(),
  expectedRevision: rev,
  rejectDuplicates: true,
});
try {
  const run = await open(key.token);
  const outsider = await open(other.token);
  const empty = next('Idle');
  const none = await run('work_next', empty);
  assert.equal(none.assignment, null);
  const first = { queue, operationId: uuid(), agents: [task(1)] };
  const {
    work: [w],
  } = await run('work_start', first);
  assert.deepEqual(await run('work_next', empty), none);
  assert.equal(
    (await run('work_edit', save({ ...w, attempt: 1 }, 1), true)).status,
    409,
  );
  const before = await run('activity', { queue });
  assert.equal(before.counts.pending, 1);
  const waiting = run('activity', {
    queue,
    after: before.revision,
    afterWork: before.workCursor,
    waitSeconds: 8,
  });
  await delay(300);
  const request = next('P1');
  const pulls = await Promise.all(
    Array.from({ length: 4 }, () => run('work_next', request)),
  );
  const claimed = pulls[0].assignment;
  for (const p of pulls) assert.deepEqual(p, pulls[0]);
  assert.equal(claimed.workId, w.workId);
  assert.equal(claimed.attempt, 1);
  assert.equal((await run('work_next', next('P1'), true)).status, 409);
  assert.equal(
    (await run('work_next', { ...request, worker: 'P2' }, true)).status,
    409,
  );
  const awake = await waiting;
  assert.notEqual(awake.reason, 'timeout');
  assert.ok(awake.workCursor > before.workCursor);
  assert.equal(awake.revision, before.revision);
  const missing = save(claimed, 1);
  delete missing.attempt;
  assert.equal((await run('work_edit', missing, true)).status, 409);
  const draft = save(claimed, 1);
  assert.equal((await run('work_edit', draft)).revision, 1);
  assert.equal((await run('work_edit', draft)).replayed, true);
  assert.equal(
    (await run('work_submit', { submissions: [submit(claimed)] })).reports[0]
      .ok,
    false,
  );
  assert.equal(
    (await run('work_next', next('P1', report(claimed, 'ready', 0)), true))
      .status,
    409,
  );
  assert.equal(
    (await run('work_next', next('P2', report(claimed, 'ready')), true)).status,
    409,
  );
  assert.equal(
    (await run('work_next', next('P1', report(claimed, 'blocked')), true))
      .status,
    400,
  );
  const stopped = next(
    'P1',
    report(claimed, 'blocked', 1, 'Verify north wall.'),
    false,
  );
  assert.equal((await run('work_next', stopped)).counts.blocked, 1);
  assert.equal((await outsider('activity', { queue })).work.length, 0);
  assert.equal((await outsider('activity')).work[0].ticket, undefined);
  assert.equal((await outsider('work_next', next('Other'))).assignment, null);
  assert.equal(
    (
      await outsider(
        'work_next',
        next('Other', report(claimed, 'release'), false),
        true,
      )
    ).status,
    404,
  );
  const released = next('Coordinator', report(claimed, 'release'), false);
  assert.equal((await run('work_next', released)).counts.pending, 1);
  const taken = (await run('work_next', next('P2'))).assignment;
  assert.equal(taken.attempt, 2);
  assert.equal(taken.revision, 1);
  assert.equal(taken.ticket.note, 'Verify north wall.');
  assert.equal(
    (await run('work_edit', save({ ...claimed, revision: 1 }, 2), true)).status,
    409,
  );
  assert.equal(
    (await run('work_next', next('P1', report(claimed, 'ready')), true)).status,
    409,
  );
  assert.equal((await run('work_edit', save(taken, 2))).revision, 2);
  // Simulate a process that stopped after saving but never reported.
  const head = await run('project_read', { workId: taken.workId });
  const recovery = next(
    'Coordinator',
    report(taken, 'release', head.revision),
    false,
  );
  await run('work_next', recovery);
  const resumed = (await run('work_next', next('P3'))).assignment;
  assert.equal(resumed.revision, 2);
  assert.equal(resumed.attempt, 3);
  const ready = next('P3', report(resumed, 'ready', 2), false);
  const receipt = await run('work_next', ready);
  assert.equal(receipt.counts.ready, 1);
  assert.equal((await run('work_edit', save(resumed, 3), true)).status, 409);
  assert.equal(
    (
      await run(
        'work_discard',
        {
          workId: resumed.workId,
          attempt: 1,
          expectedRevision: 2,
          operationId: uuid(),
        },
        true,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await run(
        'work_discard',
        {
          workId: resumed.workId,
          attempt: 3,
          expectedRevision: 1,
          operationId: uuid(),
        },
        true,
      )
    ).status,
    409,
  );
  assert.equal(
    (await run('work_submit', { submissions: [submit(claimed, 2)] })).reports[0]
      .ok,
    false,
  );
  const firstMerge = await run('work_submit', {
    submissions: [submit(resumed, 2)],
  });
  assert.equal(firstMerge.reports[0].ok, true, JSON.stringify(firstMerge));
  assert.deepEqual(await run('work_next', ready), receipt);
  console.log(
    'Concurrent retries, private notes, revision fencing, stalled and blocked recovery and replay after merge passed.',
  );

  const count = 24,
    width = 6;
  const batch = {
    queue,
    operationId: uuid(),
    agents: Array.from({ length: count }, (_, i) => task(i + 3)),
  };
  const started = await run('work_start', batch);
  const byId = new Map(started.work.map((item, i) => [item.workId, i + 3]));
  const seen = new Set();
  const workers = await Promise.all(
    Array.from({ length: width }, () => open(key.token)),
  );
  const start = Date.now();
  await Promise.all(
    workers.map(async (client, i) => {
      const worker = 'Crew ' + i;
      let response = await client('work_next', next(worker));
      while (response.assignment) {
        const item = response.assignment;
        assert.ok(!seen.has(item.workId));
        seen.add(item.workId);
        const result = await client(
          'work_edit',
          save(item, byId.get(item.workId)),
        );
        const job = next(worker, report(item, 'ready', result.revision));
        response = await client('work_next', job);
        if (seen.size % 3 === 0)
          assert.deepEqual(await client('work_next', job), response);
      }
    }),
  );
  assert.equal(seen.size, count);
  const review = await run('activity', {
    queue,
    after: awake.revision,
    afterWork: awake.workCursor,
    waitSeconds: 8,
  });
  assert.equal(review.counts.ready, count);
  assert.equal(review.counts.claimed, 0);
  assert.equal((await run('project_read')).counts.geometries, 2);
  const approvals = {
    parallel: true,
    submissions: review.work.map((item) =>
      submit(
        { workId: item.id, attempt: item.ticket.attempt },
        item.ticket.handoffRevision,
      ),
    ),
  };
  const committed = await run('work_submit', approvals);
  for (const result of committed.reports)
    assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(await run('work_submit', approvals), committed);
  assert.equal((await run('project_read')).counts.geometries, count + 2);
  assert.equal((await run('activity', { queue })).work.length, 0);
  console.log(
    width,
    'workers completed',
    count,
    'isolated assignments exactly once in',
    Date.now() - start,
    'ms including approval and replay.',
  );
} finally {
  await Promise.all(clients.map((c) => c.close()));
  await owner.revoke(key.credential);
  await owner.api('/api/members/' + member.id, 'DELETE');
  await owner.signout();
}
