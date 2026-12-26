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
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import process from 'node:process';
const { WebSocket } = createRequire(
  new URL('../renderer/package.json', import.meta.url),
)('ws');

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
let client, device, teamCredential, personal;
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
  const available = async () => (await member.api(base + '/compute')).available;
  assert.equal((await member.api(base + '/compute')).databaseBytes, undefined);
  assert.ok((await owner.api(base + '/compute')).databaseBytes > 0);
  assert.ok((await available()).team >= 1);
  assert.equal((await available()).helper, 0);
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
  const own = await member.access(projectId, false);
  personal = new WebSocket(origin.replace(/^http/, 'ws') + base + '/device', {
    headers: { authorization: 'Bearer ' + own.token },
  });
  await once(personal, 'open');
  const slots = await available();
  assert.equal(slots.helper, 1);
  assert.ok(slots.team >= 1);
  assert.equal((await owner.api(base + '/compute')).available.helper, 0);
  await owner.revoke(teamCredential);
  teamCredential = null;
  assert.deepEqual(await available(), { web: 0, helper: 1, team: 0 });
  await member.revoke(own.credential);
  assert.equal((await available()).helper, 0);
  assert.equal(
    (await run('sheet_render', { regions, compute: 'team' }, true)).status,
    503,
  );
  console.log(
    'Owner-only team helper, separate member opt-in, no private previews or workspaces, independent cloud output and revocation verified.',
  );
} finally {
  personal?.close();
  if (device?.exitCode === null) device.kill();
  if (teamCredential) await owner.revoke(teamCredential);
  await client?.close();
  await owner.api('/api/members/' + person.id, 'DELETE');
  await owner.signout();
}
