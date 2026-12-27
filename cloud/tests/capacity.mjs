// Exercise the workspace boundary with realistic existing membership and one
// shared device. Run through the repository's resource guard. QA accounts only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  Pilot,
  call,
  connect,
  edit,
  openLoopback,
  sheet,
  trace,
  uuid,
} from './pilot.mjs';

const owner = new Pilot();
await owner.login();
const projectId = uuid();
const asset = uuid();
const groupId = 'fixtures';
const queue = 'Ceiling fixtures';
const path = '/api/projects/' + projectId;
const clients = [];
const started = Date.now();
let grant, bridge;
try {
  const project = await owner.create('Capacity template');
  project.id = projectId;
  project.name = 'Hundred regions ' + projectId.slice(0, 6);
  project.sheets.sheet = sheet(asset).payload;
  const ids = [];
  for (let i = 0; i < 3000; i++) {
    const id = uuid();
    ids.push(id);
    project.geometries[id] = {
      ...trace(id).payload,
      points: [{ x: 1 + (i % 100) * 6, y: 1 + Math.floor(i / 100) * 12 }],
    };
  }
  project.groups[groupId] = { id: groupId, name: 'Fixtures', geometryIds: ids };
  const init = '/api/imports/' + projectId;
  await owner.api(init, 'POST', { begin: true, name: project.name });
  await owner.upload(projectId, asset);
  await owner.api(init, 'POST', project);
  grant = await owner.api(
    '/api/connections',
    'POST',
    {
      label: 'Local workers',
      projectId,
      writable: true,
      noCloudJobs: true,
    },
    201,
  );
  bridge = await openLoopback(projectId, grant.token);
  const coordinator = await connect(grant.token);
  clients.push(coordinator);
  const lead = (name, args = {}, error = false) =>
    call(coordinator, name, { projectId, ...args }, error);
  for (let band = 0; band < 5; band++) {
    const start = {
      queue,
      operationId: uuid(),
      countsOnly: true,
      expectedRevision: 0,
      grid: {
        sheetId: 'sheet',
        takeoffId: 'main',
        scope: queue,
        rows: 2,
        columns: 10,
        bounds: { x: 0, y: band * 72, width: 600, height: 72 },
      },
    };
    assert.equal((await lead('work_start', start)).created, 20);
  }
  const extra = {
    queue,
    operationId: uuid(),
    agents: [
      {
        sheetId: 'sheet',
        takeoffId: 'main',
        agent: 'Overflow',
        scope: 'Lights',
      },
    ],
  };
  assert.equal((await lead('work_start', extra, true)).status, 400);
  assert.equal(
    (await lead('activity', { queue, queueView: 'counts' })).counts.pending,
    100,
  );
  const completed = new Map();
  const times = [];
  console.log(
    '100 slots occupied, overflow rejected.',
    JSON.stringify(project).length,
    'project characters',
  );
  // Each call completes one claim and optionally receives a new region,
  // vector evidence and a small image. No live changes are made here.
  const workerCount = 16;
  const pickUp = async (index) => {
    const client = await connect(grant.token, bridge.endpoint);
    clients.push(client);
    let report;
    for (;;) {
      const stamp = Date.now();
      const raw = await client.callTool(
        {
          name: 'work_next',
          arguments: {
            projectId,
            queue,
            worker: 'worker-' + index,
            operationId: uuid(),
            report,
            inspect: { maxDimension: 256, limit: 6, compute: 'device' },
          },
        },
        undefined,
        { timeout: 120_000 },
      );
      assert.ok(!raw.isError, raw.content[0]?.text?.slice(0, 220));
      const result = JSON.parse(raw.content[0].text);
      if (report) {
        assert.equal(result.saved.workId, report.workId);
        assert.equal(
          result.saved.status,
          'ready',
          JSON.stringify(result.saved).slice(0, 300),
        );
        assert.equal(result.saved.revision, 1);
      }
      const job = result.assignment;
      if (!job) return;
      assert.equal(job.revision, 0);
      assert.equal(job.baseRevision, 0);
      assert.equal(job.attempt, 1);
      const inspection = JSON.parse(raw.content[1].text);
      assert.equal(
        inspection.source,
        'local',
        JSON.stringify(inspection).slice(0, 180),
      );
      assert.equal(inspection.revision, 0);
      assert.equal(inspection.workId, job.workId);
      assert.equal(inspection.traceCount, 30);
      assert.equal(JSON.parse(raw.content[2].text).source, 'local');
      assert.equal(raw.content[3]?.mimeType, 'image/png');
      const { x, y } = job.bounds;
      assert.ok(!completed.has(job.workId));
      const id = 'at-' + x + '-' + y;
      completed.set(job.workId, id);
      const add = trace(id, x + 30);
      add.payload.points[0].y = y + 18;
      report = {
        workId: job.workId,
        attempt: job.attempt,
        expectedRevision: 0,
        status: 'finish',
        commands: [
          add,
          { name: 'group.updateMembers', payload: { id: groupId, add: [id] } },
        ],
      };
      times.push(Date.now() - stamp);
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: workerCount }, (_, i) => pickUp(i)),
  );
  const failure = settled.find((r) => r.status === 'rejected');
  if (failure) throw failure.reason;
  assert.equal(completed.size, 100);
  assert.equal(new Set(completed.values()).size, 100);
  const submissions = [];
  let offset = 0;
  do {
    const page = await lead('activity', {
      queue,
      queueView: 'tickets',
      workOffset: offset,
    });
    assert.equal(page.counts.ready, 100);
    assert.equal(page.revision, 0);
    for (const ticket of page.tickets) {
      const { workId, attempt, expectedRevision } = ticket;
      assert.ok(completed.has(workId));
      submissions.push({
        workId,
        attempt,
        expectedRevision,
        operationId: uuid(),
        rejectDuplicates: true,
      });
    }
    offset = page.nextWorkOffset;
  } while (offset !== null);
  assert.equal(new Set(submissions.map((s) => s.workId)).size, 100);
  times.sort((a, b) => a - b);
  console.log(
    'All 100 inspections and private edits ready. Paired calls median',
    times[49],
    'p95',
    times[94],
    'ms',
  );
  const name = 'Fresh review ' + uuid().slice(0, 6);
  await owner.api(
    path + '/edit',
    'POST',
    edit(0, { name: 'project.rename', payload: { name } }),
  );
  for (let i = 0; i < 100; i += 16) {
    const payload = {
      submissions: submissions.slice(i, i + 16),
      parallel: true,
    };
    const merged = await lead('work_submit', payload);
    for (const r of merged.reports)
      assert.ok(r.ok, JSON.stringify(r).slice(0, 220));
    assert.deepEqual(await lead('work_submit', payload), merged);
  }
  const { snapshot } = await owner.api(path);
  assert.equal(snapshot.name, name);
  assert.equal(snapshot.revision, 101);
  assert.equal(Object.keys(snapshot.geometries).length, 3100);
  const members = snapshot.groups[groupId].geometryIds;
  assert.equal(members.length, 3100);
  assert.deepEqual(new Set(members), new Set([...ids, ...completed.values()]));
  const final = await lead('activity', { queue });
  assert.equal(final.work.length, 0);
  assert.equal(final.compute.cloud, 0);
  console.log(
    'Verified all 3,100 group members and concurrent rename at revision 101. No open drafts or hosted jobs. Total',
    Date.now() - started,
    'ms.',
  );
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  if (bridge?.device.exitCode === null) {
    const done = once(bridge.device, 'exit');
    bridge.device.kill();
    await done;
  }
  if (grant) await owner.revoke(grant.credential);
  await owner.signout();
}
