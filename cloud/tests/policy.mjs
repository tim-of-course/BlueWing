// Confirm that an agent cannot override a per-connection spending choice.
// Run by itself in a QA organization so the daily counter is unambiguous.
import {
  Pilot,
  connect,
  openLoopback,
  call,
  uuid,
  sheet,
  trace,
  edit,
} from './pilot.mjs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const user = new Pilot();
await user.login();
const { id: projectId } = await user.create(
  'Device preference ' + uuid().slice(0, 6),
);
const path = '/api/projects/' + projectId;
const asset = uuid();
const account = () => user.api('/api/account');
const cap = async () => (await account()).allowance.used;
const keys = [],
  clients = [];
let bridge;
try {
  await user.upload(projectId, asset);
  await user.api(path + '/edit', 'POST', edit(0, sheet(asset)));
  const issue = {
    label: 'Keep on my devices',
    projectId,
    noCloudJobs: true,
    writable: true,
  };
  for (const invalid of [
    { noCloudJobs: 'true' },
    { writable: false, computeOnly: true },
  ])
    await user.request(
      '/api/connections',
      'POST',
      { ...issue, ...invalid },
      400,
    );
  const localKey = await user.api('/api/connections', 'POST', issue, 201);
  keys.push(localKey);
  assert.equal(localKey.noCloudJobs, true);
  const permitted = await user.access(projectId);
  keys.push(permitted);
  const restricted = await connect(localKey.token);
  clients.push(restricted);
  const normal = await connect(permitted.token);
  clients.push(normal);
  const directory = await account();
  assert.equal(
    directory.connections.find((c) => c.id === localKey.credential).noCloudJobs,
    1,
  );
  assert.equal(
    (await call(restricted, 'project_list')).cloudJobsAllowed,
    false,
  );
  assert.equal((await call(normal, 'project_list')).cloudJobsAllowed, true);
  const before = await cap();
  const crop = (compute, maxDimension = 390) => ({
    projectId,
    regions: [{ sheetId: 'sheet', maxDimension }],
    compute,
  });
  const denied = async (name, values) => {
    const error = await call(restricted, name, { projectId, ...values }, true);
    assert.equal(error.status, 403);
    assert.equal(error.details.code, 'DEVICE_REQUIRED');
  };
  await denied('sheet_render', crop('auto'));
  await denied('sheet_render', crop('cloud'));
  await denied('estimate', { name: 'pieces' });
  await denied('sheet_search', { terms: ['Floor'] });
  const queue = uuid(),
    pull = {
      projectId,
      queue,
      operationId: uuid(),
      worker: 'A',
      inspect: { maxDimension: 512 },
    };
  await call(restricted, 'work_start', {
    projectId,
    queue,
    operationId: uuid(),
    agents: [
      {
        agent: 'Local only',
        scope: 'Job',
        takeoffId: 'main',
        sheetId: 'sheet',
      },
    ],
  });
  const result = await restricted.callTool({
    name: 'work_next',
    arguments: pull,
  });
  assert.ok(!result.isError);
  const { assignment } = JSON.parse(result.content[0].text);
  assert.equal(
    JSON.parse(result.content[1].text).details.code,
    'DEVICE_REQUIRED',
  );
  assert.deepEqual(
    (await call(restricted, 'work_next', pull)).assignment,
    assignment,
  );
  await call(restricted, 'work_discard', {
    projectId,
    operationId: uuid(),
    workId: assignment.workId,
    attempt: assignment.attempt,
    expectedRevision: assignment.revision,
  });
  assert.equal(
    (
      await call(restricted, 'project_edit', {
        projectId,
        takeoffId: 'main',
        expectedRevision: 1,
        operationId: uuid(),
        commands: [trace('device-only')],
      })
    ).revision,
    2,
  );
  assert.equal(await cap(), before);
  const first = await call(normal, 'sheet_render', crop('cloud'));
  assert.equal(first.meta.source, 'cloud');
  const cache = await call(restricted, 'sheet_render', crop('cloud'));
  assert.equal(cache.meta.source, 'cache');
  assert.equal(cache.image, first.image);
  for (const compute of ['device', 'team']) {
    const unavailable = await call(
      restricted,
      'sheet_render',
      crop(compute),
      true,
    );
    assert.equal(unavailable.status, 503);
  }
  assert.equal(await cap(), before + 1);
  bridge = await openLoopback(projectId, localKey.token);
  const direct = await connect(localKey.token, bridge.endpoint);
  clients.push(direct);
  assert.equal(
    (await call(restricted, 'sheet_render', crop('auto', 392))).meta.source,
    'helper',
  );
  assert.equal(
    (await call(direct, 'sheet_render', crop('auto', 393))).meta.source,
    'local',
  );
  const outcome = await call(direct, 'sheet_render', crop('cloud', 394), true);
  assert.equal(outcome.details.code, 'DEVICE_REQUIRED');
  assert.equal(
    (await call(restricted, 'estimate', { projectId, name: 'totals' })).source,
    'helper',
  );
  assert.equal(await cap(), before + 1);
  console.log(
    'Key policy blocked hosted reads and calculations across MCP paths. Edits, claim receipts, authorized cache and both helper paths passed. One hosted admission from the unrestricted key.',
  );
} finally {
  await Promise.all(clients.map((c) => c.close()));
  if (bridge?.device.exitCode === null) {
    const done = once(bridge.device, 'exit');
    bridge.device.kill();
    await done;
  }
  await Promise.all(keys.map((k) => user.revoke(k.credential)));
  await user.signout();
}
