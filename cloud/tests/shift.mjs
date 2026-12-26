// End-to-end takeoff run. Identical user credentials are intentionally shared
// across separate MCP clients so connection-local state cannot mask races.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { URL } from 'node:url';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deviceScript,
  Pilot,
  uuid,
  call,
  connect,
  origin,
  remote,
  edit,
} from './pilot.mjs';
import { width, height, pdfFile } from './studio-plan.mjs';

const scenario = process.env.BLUEWING_SHIFT_ROUTE ?? 'outage';
assert.ok(['outage', 'auto', 'cloud', 'device', 'loopback'].includes(scenario));
const loopback = scenario === 'loopback';
const compute =
  loopback || scenario === 'device'
    ? 'device'
    : scenario === 'cloud'
      ? 'cloud'
      : 'auto';
console.log('Mode', scenario, 'window begins', new Date().toISOString());
const count = 12,
  rounds = 12;
const cadence = Number(process.env.BLUEWING_SHIFT_MS ?? (remote ? 10000 : 0));
assert.ok(
  Number.isFinite(cadence) &&
    cadence >= (remote ? 3000 : 0) &&
    cadence <= 30000,
);
const sheet = (i) => 'A' + String(100 + i);
const region = (i) => ({
  x: 90 + (i % 4) * 600,
  y: 90 + Math.floor(i / 4) * 510,
  width: 510,
  height: 420,
});
const label = (i, r) => 'WALL ' + sheet(i) + '-' + String(r + 1);
const crop = (i, r) => {
  const bounds = region(r);
  return {
    sheetId: sheet(i),
    bounds,
    near: { x: bounds.x + 41, y: bounds.y + 120 },
    axis: 'vertical',
    minLength: 200,
    limit: 3,
  };
};
// Dense strokes really are drawn and indexed. No padding or customer plans.
function plans() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' +
      count +
      ' /Kids [' +
      Array.from({ length: count }, (_, i) => String(4 + 2 * i) + ' 0 R').join(
        ' ',
      ) +
      '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < count; i++) {
    const commands = [];
    for (let r = 0; r < rounds; r++) {
      const { x, y } = region(r);
      commands.push('0.75 G 0.4 w');
      for (let a = 0; a < 32; a++)
        for (let b = 0; b < 27; b++) {
          const px = x + 52 + a * 14,
            py = height - y - 16 - b * 15;
          commands.push(`${px} ${py} m ${px + 6} ${py + 6} l S`);
        }
      commands.push(
        '0.12 G 1.5 w',
        `${x + 40} ${height - y - 30} m ${x + 40} ${height - y - 390} l S`,
        `${x + 46} ${height - y - 30} m ${x + 46} ${height - y - 390} l S`,
        `BT /R 18 Tf ${x + 72} ${height - y - 120} Td (${label(i, r)}) Tj ET`,
      );
    }
    const data = commands.join('\n') + '\n';
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /R 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${data.length} >>\nstream\n${data}endstream`,
    );
  }
  return pdfFile(objects);
}
const user = new Pilot();
let helper;
const connections = [],
  keys = [];
const latency = new Map(),
  routes = {};
let calls = 0;
const run = async (i, name, args = {}) => {
  const at = performance.now();
  const job = [
    'sheet_inspect',
    'sheet_render',
    'estimate',
    'work_review',
  ].includes(name);
  const data = await call(connections[i], name, {
    projectId,
    ...(job ? { compute } : {}),
    ...args,
  });
  const times = latency.get(name) ?? [];
  times.push(Math.round(performance.now() - at));
  latency.set(name, times);
  calls++;
  const path = data.meta?.source ?? data.source;
  if (job && compute !== 'auto')
    assert.equal(
      path,
      loopback ? 'local' : compute === 'device' ? 'helper' : 'cloud',
    );
  if (path) routes[path] = (routes[path] ?? 0) + 1;
  return data;
};
const openHelper = async (token) => {
  helper = spawn(
    process.execPath,
    [deviceScript, origin, projectId, ...(loopback ? ['--listen=0'] : [])],
    {
      env: { ...process.env, BLUEWING_MCP_TOKEN: token, BLUEWING_SLOTS: '2' },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    },
  );
  let ready = false,
    endpoint;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Helper not ready')),
      20000,
    );
    helper.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Helper closed'));
    });
    helper.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      const uri = text.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)?.[0];
      if (uri) endpoint = new URL(uri);
      if (text.includes('is ready')) ready = true;
      if (ready && (!loopback || endpoint)) {
        clearTimeout(timer);
        resolve(endpoint);
      }
    });
  });
};
const stopHelper = async () => {
  if (helper?.exitCode === null) {
    const stopped = once(helper, 'exit');
    helper.kill();
    await stopped;
  }
  helper = undefined;
};
await user.login();
const { id: projectId } = await user.create('Shift · ' + uuid().slice(0, 6));
const path = '/api/projects/' + projectId;
try {
  const assetId = uuid(),
    bytes = plans();
  await user.upload(projectId, assetId, bytes, 'Bays.pdf');
  const commands = [];
  for (let i = 0; i < count; i++)
    commands.push(
      {
        name: 'sheet.put',
        payload: {
          id: sheet(i),
          name: 'Floor ' + i,
          assetId,
          pageIndex: i,
          width,
          height,
        },
      },
      {
        name: 'sheet.scale',
        payload: {
          id: sheet(i),
          paper: { value: 0.25, unit: 'in' },
          real: { value: 1, unit: 'ft' },
        },
      },
    );
  await user.api(
    path + '/edit',
    'POST',
    edit(0, { name: 'batch', payload: { commands } }),
  );
  const { assemblies } = await user.api('/api/library');
  const { token, credential } = await user.access(projectId);
  keys.push(credential);
  let helperKey, endpoint;
  if (scenario !== 'cloud') {
    if (loopback) helperKey = token;
    else {
      const device = await user.access(projectId, false);
      keys.push(device.credential);
      helperKey = device.token;
    }
    endpoint = await openHelper(helperKey);
  }
  await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      connections[i] = await connect(token, endpoint);
    }),
  );
  const { work } = await run(0, 'work_start', {
    operationId: uuid(),
    agents: connections.map((_, i) => ({
      agent: 'Level ' + String(i + 1),
      takeoffId: 'main',
      sheetId: sheet(i),
      scope: '*',
    })),
  });
  console.log(
    'Starting',
    count,
    'MCP clients,',
    bytes.length,
    'PDF bytes,',
    count * rounds * 866,
    'vector strokes.',
    projectId,
  );
  const start = performance.now();
  const forAll = async (perform) => {
    const results = await Promise.allSettled(
      connections.map((_, i) => perform(i)),
    );
    const rejected = results.filter((item) => item.status === 'rejected');
    if (rejected.length)
      throw new Error(
        String(rejected.length) +
          ' agents failed: ' +
          rejected[0].reason.message,
      );
    return results.map((r) => r.value);
  };
  for (let r = 0; r < rounds; r++) {
    if (cadence)
      await delay(Math.max(0, start + cadence * r - performance.now()));
    if (scenario === 'outage' && r === 5) {
      await stopHelper();
      console.log('Helper offline.');
    }
    if (scenario === 'outage' && r === 9) {
      await openHelper(helperKey);
      console.log('Helper returned.');
    }
    if (r === 6)
      await user.api(
        path + '/edit',
        'POST',
        edit(1, {
          name: 'project.rename',
          payload: { name: 'Shift reviewed ' + uuid().slice(0, 5) },
        }),
      );
    await forAll(async (i) => {
      const { workId } = work[i];
      const args = { workId, revision: r, ...crop(i, r) };
      const detail = await run(i, 'sheet_inspect', args);
      assert.ok(detail.data.labels.text.includes(label(i, r)));
      assert.equal(detail.revision, r);
      const [x, y, xx, yy] = detail.data.segments[0];
      assert.equal(x, xx);
      assert.equal(Math.abs(yy - y) * detail.feetPerUnit, 20);
      const id = sheet(i) + '-' + r,
        recipeId = 'steel-' + i,
        groupId = 'walls-' + i;
      const changes = [
        {
          name: 'geometry.put',
          payload: {
            id,
            name: label(i, r),
            kind: 'path',
            sheetId: sheet(i),
            points: [
              { x, y },
              { x: xx, y: yy },
            ],
          },
        },
      ];
      if (!r)
        changes.push({
          name: 'assembly.put',
          payload: {
            ...assemblies['steel-wall'],
            id: recipeId,
            name: 'Wall ' + i,
            wallTemplate: {
              ...assemblies['steel-wall'].wallTemplate,
              height: 10,
            },
          },
        });
      changes.push({
        name: 'group.put',
        payload: {
          id: groupId,
          name: 'Partitions ' + i,
          geometryIds: Array.from(
            { length: r + 1 },
            (_, k) => sheet(i) + '-' + k,
          ),
        },
      });
      if (!r)
        changes.push({
          name: 'assignment.put',
          payload: {
            id: 'use-' + i,
            recipeId,
            groupId,
            inputs: {},
            allowances: {},
          },
        });
      const input = {
        workId,
        expectedRevision: r,
        operationId: uuid(),
        commands: changes,
      };
      const saved = await run(i, 'work_edit', input);
      assert.equal(saved.revision, r + 1);
      if (i === r)
        assert.equal((await run(i, 'work_edit', input)).replayed, true);
      const measured = await run(i, 'project_read', {
        workId,
        revision: r + 1,
        collection: 'geometries',
        ids: [id],
      });
      assert.equal(measured.records[0].measurement.length.value, 20);
      const image = await run(i, 'sheet_render', {
        workId,
        revision: r + 1,
        regions: [
          {
            sheetId: sheet(i),
            mode: 'combined',
            bounds: args.bounds,
            maxDimension: 600,
          },
        ],
      });
      assert.equal(image.meta.revision, r + 1);
      assert.equal(image.meta.width, 600);
      if (r % 3 === 0) {
        const quantities = await run(i, 'estimate', {
          workId,
          revision: r + 1,
          name: 'pieces',
          limit: 1,
        });
        assert.ok(quantities.data.complete && quantities.data.total > 0);
      }
    });
    console.log(
      'Round',
      r + 1,
      'of',
      rounds,
      'elapsed',
      Math.round((performance.now() - start) / 1000),
      's, calls',
      calls,
      JSON.stringify(routes),
    );
  }
  const proposals = await forAll(async (i) => {
    const input = { workId: work[i].workId, expectedRevision: rounds };
    const review = await run(i, 'work_review', { ...input, quantities: true });
    assert.equal(review.liveRevision, 2);
    assert.equal(review.revision, rounds);
    assert.equal(review.warnings.length, 0);
    assert.ok(review.data.quantityChangeCount > 0);
    assert.ok(review.data.previewStatus.calculationComplete);
    return { ...input, operationId: uuid(), rejectDuplicates: true };
  });
  const { reports } = await run(0, 'work_submit', {
    submissions: proposals,
    parallel: true,
  });
  assert.ok(reports.every((r) => r.ok && r.value.merged));
  const again = await run(0, 'work_submit', {
    submissions: proposals,
    parallel: true,
  });
  assert.deepEqual(again.reports, reports);
  const index = await run(0, 'project_read');
  assert.equal(index.revision, 2 + count);
  assert.equal(index.counts.geometries, count * rounds);
  assert.equal(index.counts.assignments, count);
  const quantities = await run(0, 'estimate', { name: 'pieces', limit: 1 });
  assert.ok(quantities.data.complete && quantities.data.total > 0);
  assert.equal(quantities.data.total, 2880);
  const final = await run(0, 'activity', { after: 0 });
  assert.equal(final.work.length, 0);
  console.log(
    'Elapsed',
    Math.round(performance.now() - start),
    'ms · calls',
    calls,
    '· pieces',
    quantities.data.total,
    '· jobs',
    JSON.stringify(final.compute),
  );
  for (const [tool, times] of latency) {
    times.sort((a, b) => a - b);
    console.log(
      tool,
      times.length,
      'calls, ms p50',
      times[Math.floor(times.length / 2)],
      'p95',
      times[Math.ceil(times.length * 0.95) - 1],
      'max',
      times.at(-1),
    );
  }
} finally {
  await stopHelper();
  for (const connection of connections) await connection?.close();
  for (const key of keys) await user.revoke(key);
  await user.signout();
  console.log('Window ends', new Date().toISOString());
}
