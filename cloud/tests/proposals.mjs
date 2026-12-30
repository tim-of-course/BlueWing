import assert from 'node:assert/strict';
import { Pilot, call, connect, sheet, edit, uuid, trace } from './pilot.mjs';

const owner = new Pilot(),
  editor = new Pilot();
await owner.login();
const { id: projectId } = await owner.create(
  'Human review ' + uuid().slice(0, 6),
);
const path = '/api/projects/' + projectId,
  box = path + '/proposals',
  asset = uuid();
await owner.upload(projectId, asset);
await owner.api(path + '/edit', 'POST', edit(0, sheet(asset)));
const access = { label: 'Research only', projectId, draftOnly: true };
for (const flags of [{ writable: true }, { computeOnly: true }])
  await owner.api('/api/connections', 'POST', { ...access, ...flags }, 400);
const issued = await owner.api('/api/connections', 'POST', access, 201);
const leadKey = await owner.access(projectId, true);
const member = await owner.api(
  '/api/members',
  'POST',
  { name: 'Review isolation', role: 'editor' },
  201,
);
const colleague = await editor.login(member.key);
const agent = await connect(issued.token),
  lead = await connect(leadKey.token);
const task = (scope) => ({
  scope,
  agent: 'A',
  takeoffId: 'main',
  sheetId: 'sheet',
});
const command = (name, args, error = false) =>
  call(agent, name, { projectId, ...args }, error);
const url = (id) => box + '/' + id;
const approve = (id, body, expected = 200) =>
  owner.api(url(id) + '/apply', 'POST', body, expected);
const decision = (revision, live) => ({
  expectedRevision: revision,
  expectedLiveRevision: live,
  operationId: uuid(),
});
const change = (workId, revision, x) => ({
  workId,
  expectedRevision: revision,
  commands: [trace('mark-' + x, x)],
  operationId: uuid(),
});
try {
  const tools = (await agent.listTools()).tools.map((t) => t.name);
  for (const name of [
    'work_start',
    'work_edit',
    'work_next',
    'work_review',
    'wingman_send',
  ])
    assert.ok(tools.includes(name));
  for (const name of ['project_edit', 'work_submit', 'work_discard'])
    assert.ok(!tools.includes(name));
  const projects = await call(agent, 'project_list');
  assert.equal(projects.canEdit, false);
  assert.equal(projects.canPropose, true);
  const queue = 'My work';
  const protectedItem = (
    await call(lead, 'work_start', {
      projectId,
      operationId: uuid(),
      agents: [task('Editor task')],
    })
  ).work[0];
  assert.equal(
    (await command('work_edit', change(protectedItem.id, 0, 2), true)).status,
    403,
  );
  const protectedQueue = (
    await call(lead, 'work_start', {
      projectId,
      queue,
      operationId: uuid(),
      agents: [task('Priority')],
    })
  ).work[0];
  assert.equal(
    (await command('work_next', { queue, operationId: uuid(), worker: 'Test' }))
      .assignment,
    null,
  );
  const pool = await command('activity', { queue });
  assert.equal(pool.work.length, 0);
  assert.equal(pool.counts.pending, 0);
  assert.equal(
    (await command('activity', {})).work.find((w) => w.id === protectedQueue.id)
      .ticket,
    undefined,
  );
  const {
    work: [draft],
  } = await command('work_start', {
    operationId: uuid(),
    agents: [task('Bay 3')],
  });
  assert.equal(draft.proposal, true);
  const id = draft.id;
  await command('work_edit', change(id, 0, 15));
  const first = await owner.api(url(id));
  assert.equal(first.revision, 1);
  assert.equal(first.liveRevision, 1);
  assert.equal(first.patch.records[0].after.id, 'mark-15');
  assert.deepEqual(
    Object.keys((await owner.api(path)).snapshot.geometries),
    [],
  );
  assert.deepEqual(await editor.api(box), []);
  await editor.api(url(id), 'GET', undefined, 403);
  await editor.api(url(id) + '/apply', 'POST', decision(1, 1), 403);
  await command('work_edit', change(id, 1, 19));
  await approve(id, decision(1, 1), 409);
  await editor.api(path + '/edit', 'POST', edit(1, trace('partner', 21)));
  await approve(id, decision(2, 1), 409);
  const actual = await owner.api(url(id));
  assert.equal(actual.liveRevision, 2);
  const noPin = (
    await call(lead, 'work_submit', {
      projectId,
      submissions: [{ workId: id, expectedRevision: 2, operationId: uuid() }],
    })
  ).reports[0];
  assert.equal(noPin.status, 409);
  const input = decision(actual.revision, actual.liveRevision);
  const applied = await approve(id, input);
  assert.equal(applied.revision, 3);
  assert.equal(applied.merged, true);
  assert.deepEqual(await approve(id, input), applied);
  assert.deepEqual(
    Object.keys((await owner.api(path)).snapshot.geometries).sort(),
    ['mark-15', 'mark-19', 'partner'],
  );
  const {
    work: [waiting],
  } = await command('work_start', {
    queue,
    operationId: uuid(),
    agents: [task('Review queue')],
  });
  const worker = 'Subagent';
  const { assignment } = await command('work_next', {
    queue,
    operationId: uuid(),
    worker,
  });
  assert.equal(assignment.id, waiting.id);
  assert.notEqual(assignment.id, protectedQueue.id);
  const { attempt } = assignment;
  await command('work_edit', { ...change(assignment.id, 0, 36), attempt });
  await approve(assignment.id, { ...decision(1, 3), attempt }, 409);
  await command('work_next', {
    queue,
    worker,
    operationId: uuid(),
    takeNext: false,
    report: {
      attempt,
      workId: assignment.id,
      expectedRevision: 1,
      status: 'ready',
      note: 'Bay reviewed',
    },
  });
  const checked = await owner.api(url(assignment.id));
  assert.equal(checked.work.ticket.note, 'Bay reviewed');
  await approve(assignment.id, { ...decision(1, 3), attempt: 0 }, 409);
  assert.equal(
    (await approve(assignment.id, { ...decision(1, 3), attempt })).revision,
    4,
  );
  const duplicate = (
    await command('work_start', {
      operationId: uuid(),
      agents: [task('Warning test')],
    })
  ).work[0];
  await command('work_edit', {
    ...change(duplicate.id, 0, 49),
    commands: [trace('another', 15)],
  });
  const preview = await owner.api(url(duplicate.id));
  assert.ok(preview.warnings.length);
  await approve(duplicate.id, decision(1, 4), 409);
  await owner.api(url(duplicate.id) + '/discard', 'POST', decision(0, 4), 409);
  await owner.api(url(duplicate.id) + '/discard', 'POST', decision(1, 4));
  await owner.api(url(duplicate.id), 'GET', undefined, 404);
  assert.equal((await owner.api(box)).length, 2);
  // Both were reviewed at one live revision. The first merge changes it, and
  // the second still applies because nothing its check covers has changed.
  const { work: pair } = await command('work_start', {
    operationId: uuid(),
    agents: [task('Left'), task('Right')],
  });
  const reviews = await Promise.all(
    pair.map(async ({ workId }, i) => {
      await command('work_edit', change(workId, 0, 60 + i * 5));
      return call(lead, 'work_review', {
        projectId,
        workId,
        expectedRevision: 1,
      });
    }),
  );
  const submissions = reviews.map(({ workId, check }) => ({
    workId,
    check,
    expectedRevision: 1,
    operationId: uuid(),
  }));
  const submit = (items) =>
    call(lead, 'work_submit', {
      projectId,
      parallel: true,
      submissions: items,
    });
  const refusals = await submit([
    { ...submissions[0], check: reviews[1].check, operationId: uuid() },
    { ...submissions[1], expectedLiveRevision: 3, operationId: uuid() },
  ]);
  assert.match(refusals.reports[0].message, /check no longer matches/);
  assert.match(refusals.reports[1].message, /live project changed/);
  const both = await submit(submissions);
  assert.deepEqual(both.reports.map((r) => r.value?.revision).sort(), [5, 6]);
  assert.deepEqual(await submit(submissions), both);
  await command('wingman_send', {
    operationId: uuid(),
    text: 'My proposal is ready for review.',
  });
  assert.equal((await owner.api(path)).revision, 6);
  // A proposal connection cannot discard drafts. One runaway grid should
  // still leave room for an editor to allocate an entire batch.
  const batch = (start, size) => ({
    operationId: uuid(),
    agents: Array.from({ length: size }, (_, i) =>
      task('Fixture ' + (start + i)),
    ),
  });
  for (const start of [0, 32]) {
    const input = batch(start, 32);
    assert.equal((await command('work_start', input)).work.length, 32);
  }
  const last = batch(64, 4);
  const filled = await command('work_start', last);
  assert.deepEqual(await command('work_start', last), filled);
  const excess = batch(68, 1);
  assert.equal((await command('work_start', excess, true)).status, 409);
  assert.equal((await owner.api(box)).length, 70);
  const trusted = await call(lead, 'work_start', {
    projectId,
    ...batch(68, 30),
  });
  assert.equal(trusted.work.length, 30);
  assert.equal((await owner.api(box)).length, 100);
  await owner.api(url(filled.work[0].id) + '/discard', 'POST', decision(0, 4));
  assert.equal((await command('work_start', batch(98, 1))).work.length, 1);
  console.log(
    'Proposal-only MCP, isolated queues and draft ownership, stale review rejection, warning check, checked batch, approval replay, discard and reserved editor slots passed.',
  );
} finally {
  await Promise.all([agent.close(), lead.close()]);
  await owner.revoke(issued.credential);
  await owner.revoke(leadKey.credential);
  await owner.api('/api/members/' + colleague.id, 'DELETE');
  await owner.signout();
}
