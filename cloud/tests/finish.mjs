// End one assignment and claim another with one request. Check that
// independent draft and project receipts survive lost replies.
import { Pilot, uuid, call, connect, sheet, edit, trace } from './pilot.mjs';
import assert from 'node:assert/strict';

const user = new Pilot();
await user.login();
const { id: projectId } = await user.create(
  'Final batches ' + uuid().slice(0, 6),
);
const asset = uuid();
await user.upload(projectId, asset);
const path = '/api/projects/' + projectId;
await user.api(path + '/edit', 'POST', edit(0, sheet(asset)));
const key = await user.access(projectId);
const proposal = await user.api(
  '/api/connections',
  'POST',
  { projectId, label: 'Propose only', draftOnly: true },
  201,
);
const clients = await Promise.all(
  [key, key, proposal].map((credential) => connect(credential.token)),
);
const run = (name, args = {}, fail = false, index = 0) =>
  call(clients[index], name, { projectId, ...args }, fail);
const queue = 'Fittings';
const claim = () => ({ operationId: uuid(), queue, worker: 'Estimator A' });
const pull = (job, commands, expectedRevision = 0) => ({
  ...claim(),
  report: {
    workId: job.workId,
    attempt: job.attempt,
    status: 'finish',
    expectedRevision,
    commands,
  },
});
const ticket = (job, expectedRevision = 1) => ({
  workId: job.workId,
  attempt: job.attempt,
  expectedRevision,
  operationId: uuid(),
  rejectDuplicates: true,
});
const commit = async (job) =>
  (await run('work_submit', { submissions: [ticket(job)] })).reports[0];
const status = async (args, code, i = 0) =>
  assert.equal((await run('work_next', args, true, i)).status, code);
const plan = () => ({
  queue,
  operationId: uuid(),
  agents: ['east', 'west', 'south'].map((scope) => ({
    scope,
    sheetId: 'sheet',
    takeoffId: 'main',
    agent: scope,
  })),
});
try {
  await run('work_start', plan());
  const first = (await run('work_next', claim())).assignment;
  const final = pull(first, [trace('first', 8)]);
  await status(
    { ...final, report: { ...final.report, commands: undefined } },
    400,
  );
  await status({ ...final, report: { ...final.report, status: 'ready' } }, 400);
  await status({ ...final, worker: 'wrong' }, 409);
  await status({ ...final, queue: 'other' }, 409);
  await status(
    { ...final, report: { ...final.report, status: 'release' } },
    400,
  );
  await status({ ...final, report: { ...final.report, attempt: 3 } }, 409);
  await status(
    { ...final, report: { ...final.report, expectedRevision: 1 } },
    409,
  );
  await status({ ...final, takeNext: false, leaseSeconds: 30 }, 400);
  await status(final, 403, 2);
  await status(pull(first, [trace('bad', 9), sheet(asset)]), 403);
  assert.equal(
    (await run('project_read', { workId: first.workId })).revision,
    0,
  );
  const [a, b] = await Promise.all(
    [0, 1].map((i) => run('work_next', final, false, i)),
  );
  assert.deepEqual(a, b);
  assert.equal(a.saved.workId, first.workId);
  assert.equal(a.saved.revision, 1);
  assert.equal(a.saved.status, 'ready');
  assert.equal(a.counts.ready, 1);
  assert.equal(a.counts.pending, 1);
  assert.equal(a.counts.claimed, 1);
  assert.notEqual(a.assignment.workId, first.workId);
  await status(
    { ...final, report: { ...final.report, commands: [trace('altered', 5)] } },
    409,
  );
  assert.ok((await commit(first)).ok);
  assert.deepEqual(await run('work_next', final), a);
  // A clean save can be a duplicate. Preserve it for human review but
  // never make it eligible to merge automatically.
  const dup = {
    ...pull(a.assignment, [trace('same-place', 8)]),
    inspect: { limit: 4 },
  };
  const blocks = (
    await clients[0].callTool({
      name: 'work_next',
      arguments: { projectId, ...dup },
    })
  ).content;
  const checked = JSON.parse(blocks[0].text);
  assert.equal(checked.saved.status, 'blocked');
  assert.equal(checked.saved.revision, 1);
  assert.ok(checked.saved.review.warnings.length);
  assert.equal((await commit(a.assignment)).status, 409);
  assert.equal(JSON.parse(blocks[1].text).workId, checked.assignment.workId);
  // Another editor rescales the source before the last draft finishes.
  await user.api(
    path + '/edit',
    'POST',
    edit(2, {
      name: 'sheet.scale',
      payload: {
        id: 'sheet',
        paper: { value: 1, unit: 'in' },
        real: { value: 8, unit: 'ft' },
      },
    }),
  );
  const changed = {
    ...pull(checked.assignment, [trace('possible', 14)]),
    takeNext: false,
  };
  const c = await run('work_next', changed);
  assert.equal(c.assignment, null);
  assert.equal(c.saved.status, 'blocked');
  assert.equal(c.saved.reviewError.status, 409);
  assert.equal(c.counts.blocked, 2);
  assert.deepEqual(await run('work_next', changed), c);
  assert.equal((await run('project_read')).counts.geometries, 1);
  for (const job of [a.assignment, checked.assignment]) {
    const { workId } = job;
    assert.equal((await run('project_read', { workId })).revision, 1);
    await run('work_discard', {
      workId,
      expectedRevision: 1,
      operationId: uuid(),
      attempt: job.attempt,
    });
  }
  assert.deepEqual(await run('work_next', changed), c);
  const assignment = plan();
  assignment.agents = assignment.agents.slice(0, 1);
  await run('work_start', assignment, false, 2);
  const privateJob = (await run('work_next', claim(), false, 2)).assignment;
  const ready = await run(
    'work_next',
    { ...pull(privateJob, [trace('proposal', 21)]), takeNext: false },
    false,
    2,
  );
  assert.equal(ready.saved.status, 'ready');
  assert.equal((await commit(privateJob)).status, 409);
  assert.equal((await run('project_read')).counts.geometries, 1);
  await run('work_discard', {
    workId: privateJob.workId,
    expectedRevision: 1,
    operationId: uuid(),
    attempt: privateJob.attempt,
  });
  console.log(
    'Concurrent and delayed retries, actor and attempt checks, invalid batch rollback, duplicate and calibration holds, next inspection and proposal-only saves passed.',
  );
} finally {
  await Promise.all(clients.map((c) => c.close()));
  await user.revoke(proposal.credential);
  await user.revoke(key.credential);
  await user.signout();
}
