import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Pilot, call, connect, uuid, edit, sheet, remote } from './pilot.mjs';

const user = new Pilot();
await user.login();
const { id: projectId } = await user.create(
  'Coordinator ' + uuid().slice(0, 6),
);
const asset = uuid();
await user.upload(projectId, asset);
await user.api(
  '/api/projects/' + projectId + '/edit',
  'POST',
  edit(0, sheet(asset)),
);
const auth = await user.access(projectId);
const restricted = await user.api(
  '/api/connections',
  'POST',
  { label: 'Isolated watcher', projectId, draftOnly: true },
  201,
);
const clients = [];
const size = (value) => JSON.stringify(value).length;
const queue = 'Unit count';
const begin = () => ({
  queue,
  operationId: uuid(),
  grid: {
    takeoffId: 'main',
    sheetId: 'sheet',
    scope: 'Units',
    rows: 4,
    columns: 8,
    margin: 20,
  },
});
const extra = () => ({
  queue,
  operationId: uuid(),
  agents: [
    {
      takeoffId: 'main',
      sheetId: 'sheet',
      scope: 'Electrical',
      agent: 'Light fixtures',
    },
  ],
});
const counters = { queue, queueView: 'counts' };
const wait = {
  queue,
  after: 1,
  queueView: 'tickets',
  waitForBatch: true,
  waitSeconds: 25,
};
const run = (name, args = {}, index = 0, error = false) =>
  call(clients[index], name, { projectId, ...args }, error);
const workers = 6;
try {
  const privateIndex = clients.push(await connect(restricted.token)) - 1;
  for (let k = 0; k < workers + 1; k++) clients.push(await connect(auth.token));
  const lead = (name, args = {}, error = false) => run(name, args, 1, error);
  assert.equal(
    (await lead('activity', { queueView: 'counts' }, true)).status,
    400,
  );
  assert.equal(
    (await lead('activity', { queue, waitForBatch: true }, true)).status,
    400,
  );
  assert.equal(
    (
      await lead(
        'work_start',
        { ...begin(), queue: undefined, countsOnly: true },
        true,
      )
    ).status,
    400,
  );
  const start = begin();
  const header = await lead('work_start', { ...start, countsOnly: true });
  assert.deepEqual(header, { queue, created: 32, baseRevision: 1 });
  const expanded = await lead('work_start', start);
  assert.equal(expanded.work.length, 32);
  const idle = await lead('activity', counters);
  const full = await lead('activity', { queue });
  assert.equal(idle.counts.pending, 32);
  assert.equal(idle.workCursor, full.workCursor);
  assert.ok(size(header) < size(expanded) / 10 && size(idle) < size(full) / 10);
  console.log(
    '32 assignments. Start chars',
    size(expanded),
    'to',
    size(header),
    'activity chars',
    size(full),
    'to',
    size(idle),
  );
  await lead('work_start', extra());
  // One lead call must stay open through every intermediate claim and save.
  const waiting = lead('activity', wait);
  await delay(remote ? 500 : 100);
  const completed = await Promise.all(
    Array.from({ length: workers }, async (_, i) => {
      const worker = 'Worker ' + i;
      const items = [];
      let report;
      for (;;) {
        const next = await run(
          'work_next',
          { queue, worker, report, operationId: uuid() },
          i + 2,
        );
        if (!next.assignment) return items;
        const { workId, attempt, revision } = next.assignment;
        items.push(workId);
        report = {
          workId,
          attempt,
          expectedRevision: revision,
          status: 'ready',
          note: 'Checked by ' + worker,
        };
      }
    }),
  );
  const ready = await waiting;
  assert.equal(ready.reason, 'settled');
  assert.equal(ready.counts.ready, 33);
  assert.equal(ready.nextWorkOffset, 32);
  assert.equal(ready.edits, undefined);
  const rest = await lead('activity', {
    queue,
    queueView: 'tickets',
    workOffset: ready.nextWorkOffset,
  });
  assert.equal(rest.workCursor, ready.workCursor);
  assert.equal(rest.nextWorkOffset, null);
  const tickets = [...ready.tickets, ...rest.tickets];
  assert.deepEqual(
    new Set(tickets.map((t) => t.workId)),
    new Set(completed.flat()),
  );
  assert.ok(
    tickets.every(
      (t) =>
        t.status === 'ready' &&
        t.attempt === 1 &&
        t.expectedRevision === 0 &&
        t.note.startsWith('Checked by'),
    ),
  );
  const other = await run('activity', wait, privateIndex);
  assert.deepEqual(other.tickets, []);
  assert.equal(other.counts.ready, 0);
  // Reopen a completed ticket, then block it. No work may leak through a
  // non-proposal key into the draft-only queue of the same person.
  const [first] = tickets;
  const report = {
    attempt: first.attempt,
    workId: first.workId,
    expectedRevision: 0,
    status: 'release',
  };
  await lead('work_next', {
    queue,
    worker: 'Lead',
    operationId: uuid(),
    takeNext: false,
    report,
  });
  const block = lead('activity', wait);
  await delay(remote ? 500 : 100);
  const again = (
    await lead('work_next', { queue, worker: 'Lead', operationId: uuid() })
  ).assignment;
  assert.equal(again.attempt, 2);
  assert.equal(again.workId, first.workId);
  await lead('work_next', {
    queue,
    worker: 'Lead',
    operationId: uuid(),
    takeNext: false,
    report: {
      ...report,
      status: 'blocked',
      attempt: 2,
      note: 'Check sheet scale.',
    },
  });
  const held = await block;
  assert.equal(held.reason, 'blocked');
  assert.equal(held.tickets[0].note, 'Check sheet scale.');
  assert.equal(held.counts.blocked, 1);
  for (let start = 0; start < tickets.length; start += 8) {
    await Promise.all(
      tickets.slice(start, start + 8).map((t, i) =>
        run(
          'work_discard',
          {
            workId: t.workId,
            expectedRevision: t.expectedRevision,
            attempt: t === first ? 2 : t.attempt,
            operationId: uuid(),
          },
          1 + (i % workers),
        ),
      ),
    );
  }
  assert.equal((await lead('activity', { queue })).work.length, 0);
  console.log(
    'One wait for 33 completions, paged handoff revisions, grant isolation, release, blocked note and cleanup passed.',
  );
} finally {
  await Promise.all(clients.map((client) => client.close()));
  await user.revoke(auth.credential);
  await user.revoke(restricted.credential);
  await user.signout();
}
