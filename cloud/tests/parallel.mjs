import { Pilot, uuid, call, connect, sheet, edit, trace } from './pilot.mjs';
import assert from 'node:assert/strict';

const browser = new Pilot();
await browser.login();
const { id: projectId } = await browser.create(
  'Agent concurrency ' + uuid().slice(0, 6),
);
const base = '/api/projects/' + projectId;
const { credential, token } = await browser.access(projectId);
let client;
const count = 20;
try {
  const assetId = uuid();
  await browser.upload(projectId, assetId);
  await browser.api(base + '/edit', 'POST', edit(0, sheet(assetId)));
  client = await connect(token);
  const run = (name, args, error) =>
    call(client, name, { projectId, ...args }, error);
  const claim = (i) => ({
    takeoffId: 'main',
    agent: 'Estimator ' + String(i),
    sheetId: 'sheet',
    scope: 'Zone ' + String(i),
  });
  const request = {
    operationId: uuid(),
    agents: Array.from({ length: count }, (_, i) => claim(i)),
  };
  const { work } = await run('work_start', request);
  assert.equal(work.length, count);
  assert.deepEqual((await run('work_start', request)).work, work);
  assert.equal(
    (await run('work_start', { operationId: uuid(), agents: [claim(0)] }, true))
      .status,
    409,
  );
  await browser.api(
    base + '/edit',
    'POST',
    edit(1, {
      name: 'project.rename',
      payload: { name: 'Concurrent human change' },
    }),
  );
  const started = Date.now();
  const receipts = await Promise.all(
    work.map(async ({ workId }, i) => {
      const first = {
        workId,
        operationId: uuid(),
        commands: [trace('mark-' + String(i), 2 * i + 10)],
        expectedRevision: 0,
      };
      const saved = await run('work_edit', first);
      assert.equal(saved.revision, 1);
      return { workId, operationId: uuid(), expectedRevision: 1 };
    }),
  );
  console.log(
    'Saved',
    count,
    'concurrent workspace batches in',
    Date.now() - started,
    'ms',
  );
  const before = await run('project_read', {});
  assert.equal(before.counts.geometries, 0);
  const head = await run('project_read', { workId: work[0].workId });
  assert.equal(head.counts.geometries, 1);
  assert.equal(head.revision, 1);
  assert.notEqual(head.name, before.name);
  const checked = await run('work_review', {
    workId: work[0].workId,
    expectedRevision: 1,
  });
  assert.equal(checked.liveRevision, before.revision);
  assert.equal(checked.changedRecords, 1);
  assert.equal(checked.records[0].action, 'add');
  const merge = Date.now();
  const reports = await Promise.all(
    receipts.map(async (input) => {
      const { reports } = await run('work_submit', { submissions: [input] });
      assert.equal(reports[0].ok, true, JSON.stringify(reports[0]));
      return reports[0];
    }),
  );
  console.log(
    'Merged',
    reports.length,
    'concurrent submissions in',
    Date.now() - merge,
    'ms',
  );
  assert.deepEqual(
    (await run('work_submit', { submissions: [receipts[0]] })).reports[0],
    reports[0],
  );
  const after = await run('project_read', {});
  assert.equal(after.counts.geometries, count);
  assert.equal(after.name, before.name);
  assert.equal(after.revision, count + 2);
  assert.equal((await run('activity', {})).work.length, 0);
  const rescale = (
    await run('work_start', { operationId: uuid(), agents: [claim(0)] })
  ).work[0];
  const workId = rescale.workId;
  await run('work_edit', {
    workId,
    expectedRevision: 0,
    operationId: uuid(),
    commands: [trace('should-not-merge', 109)],
  });
  await browser.api(
    base + '/edit',
    'POST',
    edit(after.revision, {
      name: 'sheet.scale',
      payload: {
        id: 'sheet',
        paper: { value: 1, unit: 'in' },
        real: { value: 3, unit: 'ft' },
      },
    }),
  );
  const blocked = await run('work_submit', {
    submissions: [{ workId, expectedRevision: 1, operationId: uuid() }],
  });
  assert.equal(blocked.reports[0].status, 409);
  await browser.api(
    base + '/edit',
    'POST',
    edit(after.revision, trace('stale-scale', 160)),
    409,
  );
  await run('work_discard', { workId, operationId: uuid() });
  const duplicate = (
    await run('work_start', { operationId: uuid(), agents: [claim(1)] })
  ).work[0].workId;
  await run('work_edit', {
    workId: duplicate,
    expectedRevision: 0,
    operationId: uuid(),
    commands: [trace('same-mark', 10)],
  });
  const warning = await run('work_review', {
    workId: duplicate,
    expectedRevision: 1,
  });
  assert.equal(warning.warnings.length, 1);
  const locked = {
    workId: duplicate,
    expectedRevision: 1,
    operationId: uuid(),
    expectedLiveRevision: warning.liveRevision,
    rejectDuplicates: true,
  };
  const duplicateReport = (await run('work_submit', { submissions: [locked] }))
    .reports[0];
  assert.equal(duplicateReport.status, 409);
  assert.equal(duplicateReport.details.warnings.length, 1);
  await browser.api(
    base + '/edit',
    'POST',
    edit(warning.liveRevision, {
      name: 'project.rename',
      payload: { name: 'Intervening human edit' },
    }),
  );
  const stale = (
    await run('work_submit', {
      submissions: [
        { ...locked, operationId: uuid(), rejectDuplicates: false },
      ],
    })
  ).reports[0];
  assert.equal(stale.status, 409);
  assert.match(stale.message, /since review/);
  await run('work_discard', { workId: duplicate, operationId: uuid() });
  assert.equal((await run('project_read', {})).counts.geometries, count);
  console.log(
    'Replay, fixed bases, duplicate claims and calibration conflict verified.',
    projectId,
  );
  // One malformed operation must not hide already committed siblings. A
  // large set of warnings must leave room for all 32 receipts too.
  const bulky = (
    await run('work_start', { operationId: uuid(), agents: [claim(2)] })
  ).work[0].workId;
  await run('work_edit', {
    workId: bulky,
    expectedRevision: 0,
    operationId: uuid(),
    commands: Array.from({ length: 22 }, (_, i) =>
      trace('collision-' + String(i) + '-' + 'a'.repeat(98), 457),
    ),
  });
  const approved = { workId: bulky, expectedRevision: 1, operationId: uuid() };
  const bad = { ...approved, operationId: 'invalid operation ID' };
  const submitted = await run('work_submit', { submissions: [approved, bad] });
  assert.equal(submitted.reports[0].ok, true);
  assert.equal(submitted.reports[1].status, 400);
  const one = submitted.reports[0].value;
  assert.equal(one.warnings.length, 20);
  assert.match(one.warnings.at(-1), /Additional overlaps/);
  const large = await run('work_submit', {
    parallel: true,
    submissions: Array.from({ length: 32 }, () => approved),
  });
  assert.ok(JSON.stringify(large).length <= 100000);
  assert.equal(large.reports.length, 32);
  for (const item of large.reports) {
    assert.equal(item.ok, true);
    assert.equal(item.value.revision, one.revision);
    assert.equal(item.value.warningCount, 20);
    assert.ok(item.value.warnings.length);
    assert.equal(item.detailsOmitted, true);
  }
  assert.deepEqual(
    (await run('work_submit', { submissions: [approved] })).reports[0].value,
    one,
  );
  assert.equal((await run('project_read', {})).counts.geometries, count + 22);
  const tooLong = await run(
    'project_edit',
    {
      operationId: uuid(),
      takeoffId: 'main',
      expectedRevision: one.revision,
      commands: [
        {
          name: 'project.rename',
          payload: { name: 'Broken', ['wrong'.repeat(9000)]: true },
        },
      ],
    },
    true,
  );
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.detailsOmitted, true);
  assert.match(tooLong.error, /Unknown field/);
  assert.equal((await run('project_read', {})).revision, one.revision);
  console.log('Mixed and oversize merge reports preserved every receipt.');
} finally {
  await client?.close();
  await browser.revoke(credential);
  await browser.signout();
}
