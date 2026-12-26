import {
  deviceScript,
  Pilot,
  call,
  connect,
  origin,
  sheet,
  edit,
  uuid,
} from './pilot.mjs';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import process from 'node:process';

const owner = new Pilot(),
  member = new Pilot();
await owner.login();
const { id: projectId } = await owner.create(
  'Team rendering ' + uuid().slice(0, 6),
);
const { key } = await owner.api(
  '/api/members',
  'POST',
  { name: 'Team verification', role: 'editor' },
  201,
);
const person = await member.login(key);
let client, device, teamCredential;
try {
  const assetId = uuid();
  const base = '/api/projects/' + projectId;
  await owner.upload(projectId, assetId);
  await owner.api(base + '/edit', 'POST', edit(0, sheet(assetId)));
  const input = {
    projectId,
    label: 'Verified team helper',
    computeOnly: true,
    writable: false,
  };
  await member.api('/api/connections', 'POST', input, 403);
  await owner.api(
    '/api/connections',
    'POST',
    { ...input, projectId: null },
    403,
  );
  await owner.api(
    '/api/connections',
    'POST',
    { ...input, writable: true },
    403,
  );
  const team = await owner.api('/api/connections', 'POST', input, 201);
  teamCredential = team.credential;
  const auth = { authorization: 'Bearer ' + team.token };
  await owner.request(base, 'GET', undefined, 403, auth);
  const res = await fetch(origin + '/mcp', {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: '{}',
  });
  assert.equal(res.status, 401);
  const { token } = await member.access(projectId);
  client = await connect(token);
  device = spawn(process.execPath, [deviceScript, origin, projectId], {
    env: { ...process.env, BLUEWING_MCP_TOKEN: team.token },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Team helper failed to connect')),
      15000,
    );
    device.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Team helper exited'));
    });
    device.stdout.on('data', (data) => {
      if (data.toString().includes('is ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const run = (name, args = {}, error = false) =>
    call(client, name, { projectId, ...args }, error);
  assert.ok((await run('activity')).devices.some((d) => d.device === 'team'));
  const regions = [{ sheetId: 'sheet', maxDimension: 747 }];
  assert.equal(
    (await run('sheet_render', { regions, compute: 'device' }, true)).status,
    503,
  );
  const teamImage = await run('sheet_render', { regions, compute: 'team' });
  assert.equal(teamImage.meta.source, 'team');
  const publicImage = await run('sheet_render', { regions });
  assert.equal(publicImage.meta.source, 'cloud');
  assert.ok(teamImage.image === publicImage.image);
  assert.equal(
    (await run('estimate', { name: 'totals', compute: 'team' })).source,
    'team',
  );
  const { work } = await run('work_start', {
    operationId: uuid(),
    agents: [{ agent: 'A', takeoffId: 'main', scope: 'private' }],
  });
  const { workId } = work[0];
  const view = await run('estimate', { name: 'coverage', compute: 'team' });
  assert.equal(view.source, 'team');
  assert.equal(view.modelSync, 'current');
  assert.equal(
    (await run('estimate', { name: 'coverage', compute: 'team', workId }, true))
      .status,
    403,
  );
  assert.equal(
    (await run('sheet_render', { regions, compute: 'team', workId }, true))
      .status,
    403,
  );
  assert.equal(
    (
      await run(
        'estimate',
        {
          name: 'preview',
          commands: [{ name: 'project.rename', payload: { name: 'testing' } }],
          compute: 'team',
        },
        true,
      )
    ).status,
    403,
  );
  await run('work_discard', { workId, operationId: uuid() });
  await owner.revoke(teamCredential);
  teamCredential = null;
  assert.equal(
    (await run('sheet_render', { regions, compute: 'team' }, true)).status,
    503,
  );
  console.log(
    'Owner-only team helper, separate member opt-in, no private previews or workspaces, independent cloud output and revocation verified.',
  );
} finally {
  if (device?.exitCode === null) device.kill();
  if (teamCredential) await owner.revoke(teamCredential);
  await client?.close();
  await owner.api('/api/members/' + person.id, 'DELETE');
  await owner.signout();
}
