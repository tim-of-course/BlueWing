// Compare the same visible work with and without the optional follow-up reads.
// No AI chooses the edits. Report tool counts separately from elapsed time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { URL } from 'node:url';
import process from 'node:process';
import {
  Pilot,
  openLoopback,
  connect,
  uuid,
  trace,
  sheet,
  edit,
  origin,
} from './pilot.mjs';
import { studioPdf, width, height } from './studio-plan.mjs';

const owner = new Pilot();
await owner.login();
const count = 12;
const hosted = process.argv.includes('--cloud');
const pdf = studioPdf();
const route = hosted ? 'cloud' : 'device';
const order = ['separate', 'paired', 'pipelined'];
if (process.argv.includes('--reverse')) order.reverse();
const hash = (image) =>
  createHash('sha256').update(image, 'base64').digest('hex');

async function run(mode) {
  const combined = mode !== 'separate';
  const pipeline = mode === 'pipelined';
  const { id: projectId } = await owner.create(
    'Paired workload ' + uuid().slice(0, 6),
  );
  const path = '/api/projects/' + projectId;
  const asset = uuid();
  await owner.upload(projectId, asset, pdf);
  const plan = sheet(asset);
  Object.assign(plan.payload, {
    name: 'W1',
    width,
    height,
    calibration: { feetPerUnit: 1 / 18 },
  });
  await owner.api(path + '/edit', 'POST', edit(0, plan));
  const access = await owner.access(projectId);
  const clients = [];
  const queue = 'Twelve areas';
  let helper;
  try {
    if (!hosted) helper = await openLoopback(projectId, access.token);
    const server = helper?.endpoint ?? origin;
    for (let i = 0; i <= count; i++)
      clients.push(
        await connect(
          access.token,
          new URL('/mcp?profile=' + (i === count ? 'lead' : 'trace'), server),
        ),
      );
    const byTool = {};
    const use = async (i, name, args) => {
      byTool[name] = (byTool[name] ?? 0) + 1;
      const reply = await clients[i].callTool(
        { name, arguments: args },
        undefined,
        { timeout: 120000 },
      );
      assert.ok(
        !reply.isError,
        name + ' ' + reply.content[0].text?.slice(0, 210),
      );
      assert.ok(!reply._meta?.['bluewing.local/jobs']);
      return reply.content.map((b) =>
        b.type === 'text' ? JSON.parse(b.text) : { image: hash(b.data) },
      );
    };
    const begin = Date.now();
    await use(count, 'work_start', {
      queue,
      expectedRevision: 1,
      operationId: uuid(),
      grid: {
        columns: 4,
        rows: 3,
        margin: 18,
        sheetId: 'sheet',
        takeoffId: 'main',
        scope: 'Counts',
      },
    });
    const evidence = {};
    const inspect = { compute: route, maxDimension: 512, limit: 6 };
    const submissions = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const claim = { queue, worker: 'Worker ' + i, operationId: uuid() };
        const [receipt, ...attached] = await use(i, 'work_next', {
          ...claim,
          ...(combined ? { inspect } : {}),
        });
        const item = receipt.assignment;
        const { workId, attempt, revision, viewBounds, bounds, agent } = item;
        assert.equal(revision, 0);
        const [detail, transform, image] = combined
          ? attached
          : await use(i, 'sheet_inspect', {
              workId,
              revision,
              sheetId: 'sheet',
              bounds: viewBounds,
              ...inspect,
            });
        assert.equal(
          detail.workId,
          workId,
          JSON.stringify(detail).slice(0, 240),
        );
        assert.equal(detail.feetPerUnit, 1 / 18);
        assert.equal(transform.mode, 'combined');
        assert.ok(
          hosted
            ? ['cloud', 'cache'].includes(transform.source)
            : transform.source === 'local',
        );
        assert.deepEqual(detail.bounds, viewBounds);
        evidence[agent] = { detail: detail.data, image: image.image };
        const mark = trace(
          'cell-' + String(bounds.x) + '-' + String(bounds.y),
          bounds.x + bounds.width / 2,
        );
        mark.payload.points[0].y = bounds.y + bounds.height / 2;
        const [saved] = pipeline
          ? [
              (
                await use(i, 'work_next', {
                  ...claim,
                  takeNext: false,
                  operationId: uuid(),
                  report: {
                    workId,
                    attempt,
                    expectedRevision: 0,
                    commands: [mark],
                    status: 'finish',
                  },
                })
              )[0].saved,
            ]
          : await use(i, 'work_edit', {
              workId,
              attempt,
              expectedRevision: 0,
              commands: [mark],
              operationId: uuid(),
              ...(combined ? { review: true } : {}),
            });
        assert.equal(saved.revision, 1);
        if (pipeline) assert.equal(saved.status, 'ready');
        const checked = combined
          ? saved.review
          : (await use(i, 'work_review', { workId, expectedRevision: 1 }))[0];
        assert.equal(checked.liveRevision, 1);
        assert.equal(checked.changedRecords, 1);
        assert.deepEqual(checked.warnings, []);
        const submission = { workId, attempt, expectedRevision: 1 };
        if (!pipeline)
          await use(i, 'work_next', {
            ...claim,
            takeNext: false,
            operationId: uuid(),
            report: { ...submission, status: 'ready' },
          });
        return { ...submission, rejectDuplicates: true, operationId: uuid() };
      }),
    );
    assert.equal(Object.keys(evidence).length, count);
    const [value] = await use(count, 'work_submit', {
      parallel: true,
      submissions,
    });
    assert.equal(
      value.reports.filter((r) => r.ok && r.value.merged).length,
      count,
    );
    const [view] = await use(count, 'project_read', {
      collection: 'geometries',
    });
    assert.equal(view.revision, 13);
    const [coverage] = await use(count, 'estimate', {
      name: 'coverage',
      revision: 13,
      compute: route,
    });
    assert.equal(coverage.data.total, count);
    const calls = Object.values(byTool).reduce((a, b) => a + b, 0);
    assert.equal(calls, pipeline ? 28 : combined ? 40 : 64);
    console.log(
      mode,
      route,
      'elapsed ms',
      Date.now() - begin,
      'calls',
      calls,
      JSON.stringify(byTool),
    );
    return {
      evidence,
      records: view.records.sort((a, b) => a.id.localeCompare(b.id)),
    };
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    helper?.device.kill();
    await owner.revoke(access.credential);
  }
}
try {
  const a = await run(order[0]);
  for (const mode of order.slice(1)) {
    const b = await run(mode);
    assert.deepEqual(a.evidence, b.evidence);
    assert.deepEqual(a.records, b.records);
  }
  console.log(
    'All 12 inspection results, crops and committed records identical.',
  );
} finally {
  await owner.signout();
}
