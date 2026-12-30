import { Pilot, uuid, call, connect, sheet, edit, trace } from './pilot.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const owner = new Pilot();
await owner.login();
const { id: projectId } = await owner.create(
  'Lease test ' + uuid().slice(0, 6),
);
const asset = uuid();
await owner.upload(projectId, asset);
await owner.api(
  '/api/projects/' + projectId + '/edit',
  'POST',
  edit(0, sheet(asset)),
);
const key = await owner.access(projectId);
const clients = [];
const open = async () => {
  const client = await connect(key.token);
  clients.push(client);
  return (name, args, error = false) =>
    call(client, name, { projectId, ...args }, error);
};
const queue = 'Doors';
const claim = (worker, leaseSeconds) => ({
  queue,
  worker,
  operationId: uuid(),
  leaseSeconds,
});
const stop = (assignment, status, revision, leaseSeconds) => ({
  ...claim(assignment.ticket.worker, leaseSeconds),
  takeNext: false,
  report: {
    workId: assignment.workId,
    attempt: assignment.attempt,
    status,
    expectedRevision: revision,
  },
});
const save = (job, expectedRevision, position) => ({
  workId: job.workId,
  attempt: job.attempt,
  operationId: uuid(),
  expectedRevision,
  commands: [trace('mark-' + position, position)],
});
try {
  const [run, ...standbys] = await Promise.all(Array.from({ length: 5 }, open));
  await run('work_start', {
    queue,
    operationId: uuid(),
    agents: ['North', 'South', 'East'].map((scope) => ({
      scope,
      sheetId: 'sheet',
      takeoffId: 'main',
      agent: scope,
    })),
  });
  const first = claim('Stopped', 15);
  const old = await run('work_next', first);
  const stopped = old.assignment;
  const kept = (await run('work_next', claim('Active', 15))).assignment;
  const ordinary = (await run('work_next', claim('Slow'))).assignment;
  assert.equal(ordinary.ticket.leaseUntil, undefined);
  assert.ok(stopped.ticket.leaseUntil);
  assert.equal(old.nextExpiry, stopped.ticket.leaseUntil);
  assert.equal((await run('work_edit', save(stopped, 0, 4))).revision, 1);
  const renewal = stop(kept, 'renew', 0, 120);
  const receipt = await run('work_next', renewal);
  assert.deepEqual(await run('work_next', renewal), receipt);
  assert.equal(receipt.counts.claimed, 3);
  const waiting = await run('work_next', claim('Idle'));
  assert.equal(waiting.assignment, null);
  assert.equal(waiting.nextExpiry, stopped.ticket.leaseUntil);
  assert.equal(
    (await run('activity', { queue })).nextExpiry,
    waiting.nextExpiry,
  );
  const wake = await run('activity', {
    queue,
    queueView: 'counts',
    waitForBatch: true,
    waitSeconds: 22,
    after: 1,
  });
  assert.equal(wake.reason, 'lease');
  assert.equal(wake.nextExpiry, stopped.ticket.leaseUntil);
  assert.equal(wake.counts.claimed, 3);
  await delay(Math.max(0, waiting.nextExpiry * 1000 - Date.now() + 900));

  // The last save can land immediately before or after the handoff.
  // In both orders, the new assignment must start at the last accepted revision.
  const attempts = standbys.map((_, i) => claim('Backup ' + i, 60));
  const [pulls, race] = await Promise.all([
    Promise.all(standbys.map((agent, i) => agent('work_next', attempts[i]))),
    clients[0].callTool({
      name: 'work_edit',
      arguments: { projectId, ...save(stopped, 1, 7) },
    }),
  ]);
  const winners = pulls.filter((r) => r.assignment);
  assert.equal(winners.length, 1);
  const w = winners[0].assignment;
  assert.equal(w.workId, stopped.workId);
  assert.equal(w.attempt, 2);
  assert.equal(w.revision, race.isError ? 1 : 2);
  if (race.isError) assert.equal(JSON.parse(race.content[0].text).status, 409);
  for (const [i, input] of attempts.entries())
    assert.deepEqual(await run('work_next', input), pulls[i]);
  assert.deepEqual(await run('work_next', first), old);
  assert.equal(
    (await run('work_edit', save(stopped, w.revision, 11), true)).status,
    409,
  );
  assert.equal(
    (await run('work_next', stop(stopped, 'renew', w.revision, 90), true))
      .status,
    409,
  );
  const done = await run('work_edit', save(w, w.revision, 16));
  assert.equal(done.revision, w.revision + 1);
  await run('work_next', stop(w, 'ready', done.revision));
  const final = await run('activity', { queue });
  assert.equal(final.counts.ready, 1);
  assert.equal(final.counts.claimed, 2);
  assert.equal(
    final.work.find((i) => i.id === w.workId).ticket.leaseUntil,
    undefined,
  );
  assert.ok(final.nextExpiry > waiting.nextExpiry);
  const submit = {
    workId: w.workId,
    attempt: w.attempt,
    expectedRevision: done.revision,
    operationId: uuid(),
  };
  const merged = await run('work_submit', { submissions: [submit] });
  assert.equal(merged.reports[0].ok, true);
  assert.equal(
    (await run('project_read', {})).counts.geometries,
    done.revision,
  );
  console.log(
    'Four simultaneous replacements preserved revision',
    w.revision,
    'and picked one winner. Renewal, ordinary claim, stale save and duplicate receipts verified.',
  );

  // A client gives up while it waits, then work arrives. It must not be
  // given the task, whether or not the server noticed that it left.
  const later = 'Later';
  const hold = (worker) => ({
    queue: later,
    worker,
    operationId: uuid(),
    waitSeconds: 40,
  });
  const abandoned = hold('Gone');
  await assert.rejects(
    clients[1].callTool(
      { name: 'work_next', arguments: { projectId, ...abandoned } },
      { timeout: 1000 },
    ),
  );
  const waits = hold('Patient');
  const patient = standbys[1]('work_next', waits);
  await delay(500);
  const begin = (scope) =>
    run('work_start', {
      queue: later,
      operationId: uuid(),
      agents: [{ scope, sheetId: 'sheet', takeoffId: 'main', agent: scope }],
    });
  const { work } = await begin('West');
  const since = Date.now();
  await delay(1000);
  const free = await run('activity', { queue: later, queueView: 'counts' });
  assert.deepEqual([free.counts.pending, free.counts.claimed], [1, 0]);
  assert.equal((await patient).waiting, true);
  const elapsed = Date.now() - since;
  assert.ok(elapsed < 20_000);
  const { assignment } = await run('work_next', waits);
  assert.equal(assignment.workId, work[0].workId);
  assert.equal(assignment.attempt, 1);
  // The lost client can still come back with the same call.
  await begin('Center');
  const back = await run('work_next', abandoned);
  assert.notEqual(back.assignment.workId, assignment.workId);
  console.log(
    'A client that left while waiting was given nothing. The next worker woke after',
    elapsed,
    'ms.',
  );
} finally {
  await Promise.all(clients.map((c) => c.close()));
  await owner.revoke(key.credential);
  await owner.signout();
}
