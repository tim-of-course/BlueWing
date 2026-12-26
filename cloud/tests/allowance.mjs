// Use a dedicated QA organization with no simultaneous hosted jobs.
import {
  Pilot,
  connect,
  call,
  uuid,
  edit,
  sheet,
  trace,
  origin,
  deviceScript,
} from './pilot.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';

const pilot = new Pilot();
await pilot.login();
const read = async () => (await pilot.api('/api/account')).allowance;
const previous = await read();
assert.ok(previous);
const change = (limit, revision) =>
  pilot.api('/api/allowance', 'PUT', { limit, revision });
const clients = [],
  keys = [];
const projects = [];
const colleague = new Pilot();
const user = await pilot.api(
  '/api/members',
  'POST',
  { role: 'editor', name: 'Allowance check' },
  201,
);
const member = await colleague.login(user.key);
let helper,
  current = previous;
try {
  await colleague.request(
    '/api/allowance',
    'PUT',
    { limit: null, revision: previous.revision },
    403,
  );
  await pilot.request(
    '/api/allowance',
    'PUT',
    { limit: -1, revision: previous.revision },
    400,
  );
  for (let i = 0; i < 2; i++) {
    const { id: projectId } = await pilot.create(
      'Render budget ' + uuid().slice(0, 6),
    );
    projects.push(projectId);
    const asset = uuid();
    await pilot.upload(projectId, asset);
    await pilot.api(
      '/api/projects/' + projectId + '/edit',
      'POST',
      edit(0, sheet(asset)),
    );
    const key = await pilot.access(projectId);
    keys.push(key);
    clients.push(await connect(key.token));
  }
  const render = async (i, dim, compute = 'cloud') => {
    const result = await clients[i].callTool({
      name: 'sheet_render',
      arguments: {
        projectId: projects[i],
        regions: [{ sheetId: 'sheet', maxDimension: dim }],
        compute,
      },
    });
    const body = JSON.parse(result.content[0].text);
    if (result.isError) {
      assert.equal(body.status, 403, JSON.stringify(body));
      assert.equal(body.details?.code, 'CLOUD_JOB_LIMIT');
      return 'limit';
    }
    return body.source;
  };
  current = await change(previous.used + 2, previous.revision);
  await pilot.request(
    '/api/allowance',
    'PUT',
    { limit: null, revision: previous.revision },
    409,
  );
  // Same plan, same crop. One origin render even if the replies race.
  const burst = await Promise.all(
    Array.from({ length: 5 }, () => render(0, 940)),
  );
  assert.ok(burst.every((source) => source === 'cloud' || source === 'cache'));
  assert.equal((await read()).used, previous.used + 1);
  // Two projects compete for the final organization-wide admission.
  const jobs = await Promise.all(
    Array.from({ length: 6 }, (_, i) => render(i % 2, 700 + i)),
  );
  assert.equal(jobs.filter((s) => s === 'cloud').length, 1);
  assert.equal(jobs.filter((s) => s === 'limit').length, 5);
  assert.equal((await read()).used, previous.used + 2);
  current = await change(0, current.revision);
  assert.equal(await render(0, 940), 'cache');
  assert.equal(await render(0, 550, 'auto'), 'limit');
  // A budget refusal inside the optional inspection must never hide an
  // accepted assignment. Replaying the pull returns the same assignment.
  const queue = uuid(),
    projectId = projects[0];
  await call(clients[0], 'work_start', {
    projectId,
    operationId: uuid(),
    queue,
    agents: [
      { agent: 'Budget', takeoffId: 'main', sheetId: 'sheet', scope: 'One' },
    ],
  });
  const pull = {
    projectId,
    operationId: uuid(),
    queue,
    worker: 'One',
    inspect: { compute: 'cloud', maxDimension: 620 },
  };
  const output = await clients[0].callTool({
    name: 'work_next',
    arguments: pull,
  });
  assert.ok(!output.isError);
  const { assignment } = JSON.parse(output.content[0].text);
  assert.equal(
    JSON.parse(output.content[1].text).details.code,
    'CLOUD_JOB_LIMIT',
  );
  assert.deepEqual(
    (await call(clients[0], 'work_next', pull)).assignment,
    assignment,
  );
  await call(clients[0], 'work_discard', {
    projectId,
    workId: assignment.workId,
    operationId: uuid(),
    attempt: assignment.attempt,
    expectedRevision: assignment.revision,
  });
  await call(clients[0], 'project_edit', {
    projectId: projects[0],
    operationId: uuid(),
    takeoffId: 'main',
    expectedRevision: 1,
    commands: [trace('after-limit')],
  });
  assert.equal(
    (await call(clients[0], 'project_read', { projectId: projects[0] })).counts
      .geometries,
    1,
  );
  helper = spawn(process.execPath, [deviceScript, origin, projects[0]], {
    env: { ...process.env, BLUEWING_MCP_TOKEN: keys[0].token },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Helper unavailable')),
      16000,
    );
    helper.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Helper exited'));
    });
    helper.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('is ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  assert.equal(await render(0, 551, 'auto'), 'helper');
  assert.equal((await read()).used, previous.used + 2);
  current = await change(null, current.revision);
  assert.equal(await render(1, 655), 'cloud');
  assert.equal((await read()).used, previous.used + 3);
  console.log(
    'One admission for five identical crops. Six distinct jobs across two projects contended for the final slot. Cache, edits and personal helper stayed available at zero.',
  );
} finally {
  if (helper && helper.exitCode === null) {
    const end = once(helper, 'exit');
    helper.kill();
    await end;
  }
  const latest = await read();
  if (latest.revision === current.revision && latest.limit !== previous.limit)
    await change(previous.limit, latest.revision);
  await Promise.all(clients.map((client) => client.close()));
  await Promise.all(keys.map((key) => pilot.revoke(key.credential)));
  await pilot.api('/api/members/' + member.id, 'DELETE');
  await pilot.signout();
}
