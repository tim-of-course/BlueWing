// The peer QA organization runs the same geometry and checks on all routes.
// --relay sends every request through the hosted endpoint, as a web AI app would.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Pilot,
  call,
  connect,
  uuid,
  edit,
  remote,
  openLoopback,
} from './pilot.mjs';
import { studioPdf, sampleCommands, width, height } from './studio-plan.mjs';

const loopback = process.argv.includes('--loopback');
const relay = process.argv.includes('--relay');
const measure = process.argv.includes('--measure-device');
assert.ok(!measure || loopback || relay, 'Choose a device route first.');
assert.ok(!(relay && loopback), 'Choose one MCP route.');
const compact = process.argv.includes('--finish');
const placement = loopback || relay ? 'device' : 'cloud';
let helper;
const rounds = Number(process.env.BLUEWING_ROUNDS ?? 3);
const cadence = Number(process.env.BLUEWING_CADENCE_MS ?? (remote ? 20000 : 0));
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 96);
assert.ok(
  Number.isInteger(cadence) &&
    cadence >= (remote ? 15000 : 0) &&
    cadence <= 60000,
);
const queue = 'Walls',
  sheetId = 'partitions',
  count = 12;
const plans = Array.from({ length: count }, (_, i) => ({
  takeoffId: 'main',
  agent: 'Area ' + String(i + 1),
  scope: 'Partitions',
  sheetId,
  bounds: {
    x: ((i % 4) * width) / 4,
    y: (Math.floor(i / 4) * height) / 3,
    width: width / 4,
    height: height / 3,
  },
}));
function position(bounds, round) {
  const x = bounds.x + 45 + (round % 24) * 23;
  const y = bounds.y + 40 + Math.floor(round / 24) * 132;
  return { x, y, detail: { x: x - 12, y: y - 12, width: 54, height: 135 } };
}
// Any agent can receive any of the twelve areas. Check the largest run
// before signing in, even if today's smoke test only exercises a few rounds.
for (const { bounds } of plans) {
  for (let i = 0; i < 96; i++) {
    const { detail } = position(bounds, i);
    assert.ok(
      detail.x >= bounds.x &&
        detail.x + detail.width <= bounds.x + bounds.width,
    );
    assert.ok(
      detail.y >= bounds.y &&
        detail.y + detail.height <= bounds.y + bounds.height,
    );
  }
}
const owner = new Pilot();
await owner.login(
  readFileSync(
    remote ? 'output/test-peer.txt' : 'output/local-peer.txt',
    'utf8',
  ).trim(),
);
const { id: projectId } = await owner.create(
  'Continuous pool ' + uuid().slice(0, 6),
);
const key = await owner.access(projectId);
const clients = [];
const totals = { calls: 0, reconnects: 0, recoveries: 0, retries: 0 };
const routes = {};
const timings = new Map();
const now = () => new Date().toISOString();
const start = Date.now();
const join = async (i) => {
  if (clients[i]) {
    await clients[i].close().catch(() => {});
    totals.reconnects++;
  }
  clients[i] = await connect(key.token, loopback ? helper.endpoint : undefined);
};
async function run(i, name, args = {}) {
  const at = Date.now();
  for (let retry = 0; ; retry++) {
    try {
      const result = await call(clients[i], name, { projectId, ...args });
      totals.calls++;
      if (!timings.has(name)) timings.set(name, []);
      timings.get(name).push(Date.now() - at);
      const source = result.meta?.source ?? result.source;
      if (source) routes[source] = (routes[source] ?? 0) + 1;
      return result;
    } catch (e) {
      // Log a fixed failure category without the request or error body.
      const category =
        /(fetch failed|network|closed|timeout|reset|\b50[0234]\b|temporarily|interrupted)/i.exec(
          String(e),
        )?.[0];
      if (retry === 2 || !category) throw e;
      totals.retries++;
      console.log(now(), 'transport retry', i, name, retry + 1, category);
      await delay(1000 * (retry + 1));
      await join(i);
    }
  }
}
async function all(fn) {
  const result = await Promise.allSettled(plans.map((p, i) => fn(i, p)));
  const failure = result.find((r) => r.status === 'rejected');
  if (failure) throw failure.reason;
  return result.map((r) => r.value);
}
const expected = new Set();
const stall = process.argv.includes('--handoff');
let firstTotal;
console.log(
  now(),
  'Start',
  projectId,
  rounds,
  'rounds',
  relay ? 'relay' : placement,
  compact ? 'finish' : 'separate',
);
try {
  const asset = uuid();
  await owner.upload(projectId, asset, studioPdf());
  const input = sampleCommands(asset, await owner.api('/api/library'));
  const commands = input.filter((c) => c.name !== 'geometry.put');
  commands.find((c) => c.name === 'group.put').payload.geometryIds = [];
  await owner.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, { name: 'batch', payload: { commands } }),
  );
  if (loopback || relay)
    helper = await openLoopback(projectId, key.token, [], measure);
  await all(join);
  let revision = 1;
  for (let r = 0; r < rounds; r++) {
    if (cadence && r)
      await delay(Math.max(0, start + r * cadence - Date.now()));
    const began = Date.now();
    const resume = stall && r % 12 === 1;
    const assignedPlan = await run(0, 'work_start', {
      operationId: uuid(),
      queue,
      agents: plans,
      ...(compact ? { countsOnly: true } : {}),
    });
    if (compact)
      assert.deepEqual(assignedPlan, {
        queue,
        created: count,
        baseRevision: revision,
      });
    if (r % 8 === 3) {
      await run(0, 'project_edit', {
        operationId: uuid(),
        expectedRevision: revision,
        takeoffId: 'main',
        commands: [
          {
            name: 'project.rename',
            payload: { name: 'Continuous pool ' + String(r) },
          },
        ],
      });
      revision++;
    }
    const assigned = await all(async (i) => {
      const pull = {
        queue,
        worker: 'MCP ' + i,
        leaseSeconds: resume && i === 0 ? 15 : 180,
        operationId: uuid(),
      };
      const { assignment } = await run(i, 'work_next', pull);
      assert.equal(assignment.revision, 0);
      assert.equal(assignment.attempt, 1);
      return assignment;
    });
    assert.equal(new Set(assigned.map((w) => w.workId)).size, count);
    const submissions = await all(async (i) => {
      const work = assigned[i];
      const { workId, bounds } = work;
      const { x, y, detail } = position(bounds, r);
      const id = 'trace-' + r + '-' + work.agent.split(' ')[1];
      assert.ok(!expected.has(id));
      expected.add(id);
      const crop = i % 3 === 0 ? bounds : detail;
      const region = await run(i, 'sheet_render', {
        workId,
        revision: 0,
        compute: placement,
        regions: [{ sheetId, bounds: crop, maxDimension: 460 }],
      });
      assert.equal(region.meta.revision, 0);
      assert.equal(region.meta.workId, workId);
      assert.ok(region.image.startsWith('iVBOR'));
      const change = {
        workId,
        operationId: uuid(),
        attempt: 1,
        expectedRevision: 0,
        commands: [
          {
            name: 'geometry.put',
            payload: {
              id,
              name: id,
              sheetId,
              kind: 'path',
              points: [
                { x, y },
                { x, y: y + 108 },
              ],
            },
          },
          {
            name: 'group.updateMembers',
            payload: { id: 'cross-walls', add: [id] },
          },
        ],
      };
      if (compact && i !== 2 && !(resume && i === 0)) {
        const request = {
          queue,
          worker: work.ticket.worker,
          operationId: change.operationId,
          takeNext: false,
          report: {
            workId,
            attempt: 1,
            expectedRevision: 0,
            status: 'finish',
            commands: change.commands,
          },
        };
        const done = await run(i, 'work_next', request);
        const { saved } = done;
        assert.equal(saved.workId, workId);
        assert.equal(saved.revision, 1);
        assert.equal(saved.status, 'ready');
        assert.equal(saved.review.liveRevision, revision);
        assert.deepEqual(saved.review.warnings, []);
        assert.equal(saved.review.changedRecords, 2);
        if (i === 1) {
          await join(i);
          assert.deepEqual(await run(i, 'work_next', request), done);
        }
        return {
          workId,
          attempt: 1,
          expectedRevision: 1,
          rejectDuplicates: true,
          operationId: uuid(),
        };
      }
      const saved = await run(i, 'work_edit', change);
      assert.equal(saved.revision, 1);
      if (i === 1) {
        await join(i);
        assert.ok((await run(i, 'work_edit', change)).replayed);
      }
      let current = work;
      if (resume && i === 0) {
        await clients[i].close();
        await delay(
          Math.max(0, work.ticket.leaseUntil * 1000 - Date.now() + 1200),
        );
        await join(i);
        current = (
          await run(i, 'work_next', {
            queue,
            worker: 'Rescue',
            operationId: uuid(),
            leaseSeconds: 180,
          })
        ).assignment;
        assert.equal(current.workId, workId);
        assert.equal(current.revision, 1);
        assert.equal(current.attempt, 2);
        totals.recoveries++;
      }
      const review = await run(i, 'work_review', {
        workId,
        expectedRevision: 1,
        expectedLiveRevision: revision,
        compute: placement,
        quantities: i === 2,
      });
      assert.deepEqual(review.records.map((c) => c.collection).sort(), [
        'geometries',
        'groups',
      ]);
      assert.equal(review.liveRevision, revision);
      assert.equal(review.warnings.length, 0);
      if (i === 2)
        assert.ok(
          review.data.quantityChangeCount > 0 &&
            review.data.previewStatus.calculationComplete,
        );
      const submission = {
        workId,
        attempt: current.attempt,
        expectedRevision: 1,
      };
      await run(i, 'work_next', {
        queue,
        worker: current.ticket.worker,
        takeNext: false,
        operationId: uuid(),
        report: { ...submission, status: 'ready' },
      });
      return { ...submission, rejectDuplicates: true, operationId: uuid() };
    });
    const active = await run(0, 'activity', {
      queue,
      ...(compact ? { queueView: 'tickets' } : {}),
    });
    if (compact) {
      for (const { workId, attempt, expectedRevision } of submissions)
        assert.ok(
          active.tickets.some(
            (t) =>
              t.workId === workId &&
              t.status === 'ready' &&
              t.attempt === attempt &&
              t.expectedRevision === expectedRevision,
          ),
        );
    }
    assert.equal(active.counts.ready, count);
    const batch = { parallel: true, submissions };
    const merged = await run(0, 'work_submit', batch);
    for (const report of merged.reports)
      assert.equal(report.ok, true, JSON.stringify(report).slice(0, 250));
    assert.deepEqual(await run(0, 'work_submit', batch), merged);
    revision += count;
    const view = await run(0, 'project_read');
    assert.equal(view.revision, revision);
    assert.equal(view.counts.geometries, expected.size);
    const pieces = await run(0, 'estimate', {
      revision,
      compute: placement,
      name: 'pieces',
      limit: 1,
    });
    assert.ok(pieces.data.complete && pieces.data.total > 0);
    firstTotal ??= pieces.data.total;
    assert.equal(pieces.data.total, firstTotal * (r + 1));
    console.log(
      now(),
      'round',
      r + 1,
      'ms',
      Date.now() - began,
      'rev',
      revision,
      'pieces',
      pieces.data.total,
      JSON.stringify(totals),
      JSON.stringify(routes),
    );
  }
  if (loopback) assert.deepEqual(routes, { local: rounds * (count + 2) });
  if (relay) assert.deepEqual(routes, { helper: rounds * (count + 2) });
  const final = await run(0, 'activity', { queue });
  if (loopback || relay) {
    assert.equal(final.compute.cloud, 0);
    assert.equal(
      final.compute[loopback ? 'local' : 'helper'],
      rounds * (count + 2),
    );
  }
  assert.equal(final.work.length, 0);
  const group = (await run(0, 'project_read', { collection: 'groups' }))
    .records[0];
  assert.equal(group.geometryCount, expected.size);
  const read = new Set(group.geometryIds);
  if (group.members) {
    let offset = 0;
    do {
      const page = await run(0, 'project_read', {
        ...group.members,
        revision,
        limit: 120,
        offset,
      });
      for (const record of page.records) read.add(record.id);
      offset = page.next;
    } while (offset !== null);
  }
  assert.deepEqual(read, expected);
  if (measure) {
    const sample = once(helper.device, 'message', {
      signal: AbortSignal.timeout(5000),
    });
    helper.device.send('usage');
    const [usage] = await sample;
    assert.ok(usage.peakRssKiB > 0 && usage.elapsedMs > 0);
    console.log('Helper process', JSON.stringify(usage));
  }
  console.log(
    'Verified every assigned trace',
    expected.size,
    'usage',
    JSON.stringify(final.compute),
  );
  for (const [tool, times] of timings) {
    times.sort((a, b) => a - b);
    console.log(
      tool,
      times.length,
      'p50',
      times[Math.floor(times.length / 2)],
      'p95',
      times[Math.ceil(times.length * 0.95) - 1],
      'max',
      times.at(-1),
    );
  }
} finally {
  await Promise.all(clients.map((c) => c.close().catch(() => {})));
  helper?.device.kill();
  await owner.revoke(key.credential);
  await owner.signout();
  console.log(now(), 'End', JSON.stringify(totals));
}
