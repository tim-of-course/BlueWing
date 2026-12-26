import {
  deviceScript,
  Pilot,
  uuid,
  call,
  connect,
  sheet,
  edit,
  origin,
} from './pilot.mjs';
import assert from 'node:assert/strict';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const browser = new Pilot();
await browser.login();
const { id: projectId } = await browser.create(
  'Personal compute ' + uuid().slice(0, 6),
);
const base = '/api/projects/' + projectId;
const { credential, token } = await browser.access(projectId, false);
let client, device;
try {
  const assetId = uuid();
  await browser.upload(projectId, assetId);
  await browser.api(base + '/edit', 'POST', edit(0, sheet(assetId)));
  client = await connect(token);
  const available = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(
    !available.includes('project_edit') && available.includes('sheet_render'),
  );
  device = spawn(process.execPath, [deviceScript, origin, projectId], {
    env: { ...process.env, BLUEWING_MCP_TOKEN: token },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Device failed to connect')),
      15000,
    );
    device.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Helper exited'));
    });
    device.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('is ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const run = (name, args = {}, error = false) =>
    call(client, name, { projectId, ...args }, error);
  const info = await run('activity');
  console.log('Connected', info.devices);
  const regions = [{ sheetId: 'sheet', maxDimension: 812 }];
  const [a, b] = await Promise.all([
    run('sheet_render', { compute: 'device', regions }),
    run('sheet_text', { compute: 'device', sheetId: 'sheet' }),
  ]);
  assert.equal(a.meta.source, 'helper');
  const jpeg = await run('sheet_render', {
    regions: [{ ...regions[0], jpegQuality: 82 }],
    compute: 'device',
  });
  assert.equal(jpeg.meta.source, 'helper');
  assert.equal(jpeg.content[1].mimeType, 'image/jpeg');
  assert.ok(jpeg.image.startsWith('/9j/'));
  assert.equal(b.source, 'helper');
  assert.match(b.data.text, /FLOOR PLAN/);
  const locations = await run('sheet_find', {
    compute: 'device',
    sheetIds: ['sheet'],
    needle: 'floor plan',
  });
  assert.equal(locations.sheets[0].source, 'helper');
  assert.equal(locations.sheets[0].matches.length, 1);
  const local = await run('estimate', { name: 'totals', compute: 'device' });
  assert.equal(local.source, 'helper');
  assert.equal(local.modelSync, 'snapshot');
  const again = await run('estimate', { name: 'coverage', compute: 'device' });
  assert.equal(again.source, 'helper');
  assert.equal(again.modelSync, 'current');
  const cold = await run('estimate', { name: 'coverage', compute: 'cloud' });
  assert.equal(cold.source, 'cloud');
  assert.deepEqual(cold.data, again.data);
  const changed = await browser.api(
    base + '/edit',
    'POST',
    edit(1, { name: 'project.rename', payload: { name: 'Changed revision' } }),
  );
  const fresh = await run('estimate', { name: 'coverage', compute: 'cloud' });
  assert.equal(fresh.revision, changed.revision);
  assert.equal(fresh.source, 'cloud');
  const synced = await run('estimate', { name: 'coverage', compute: 'device' });
  assert.equal(synced.modelSync, 'changes');
  assert.deepEqual(synced.data, fresh.data);
  assert.equal(synced.revision, fresh.revision);
  console.log(
    'The helper reused its model, and both routes rejected stale results after a new save.',
  );
  const burst = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      run('sheet_render', {
        compute: 'device',
        regions: [{ sheetId: 'sheet', maxDimension: 460 + (i % 6) }],
      }),
    ),
  );
  assert.ok(burst.every((item) => item.meta.source === 'helper'));
  for (const [i, item] of burst.slice(0, 6).entries())
    assert.equal(item.image, burst[i + 6].image);
  console.log(
    'Twelve parallel requests for six crops completed on two helper slots.',
  );
  console.log('Two concurrent personal jobs and a local calculation passed.');
  device.kill();
  await once(device, 'exit');
  const fallback = await run('sheet_render', { regions });
  assert.equal(fallback.meta.source, 'cloud');
  assert.ok(a.image === fallback.image, 'Local and cloud image bytes differ');
  const only = await run('sheet_render', { regions, compute: 'device' }, true);
  assert.equal(only.status, 503);
  console.log(
    'Cloud fallback image matches the helper PNG. Device-only respected.',
  );
} finally {
  if (device?.exitCode === null) device.kill();
  await client?.close();
  await browser.revoke(credential);
  await browser.signout();
}
