// Four desktop clients share a source, then a remote client repeats a crop.
// Use --baseline only when comparing a previously shipped helper.
import { Pilot, openLoopback, connect, call, uuid, edit } from './pilot.mjs';
import { studioPdf, sampleCommands } from './studio-plan.mjs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import process from 'node:process';
const baseline = process.argv.includes('--baseline');
const owner = new Pilot();
await owner.login();
const { id: projectId } = await owner.create('Pool ' + uuid().slice(0, 6));
const key = await owner.access(projectId, false);
const clients = [];
let pool;
try {
  const pdf = studioPdf(2 * 1024 * 1024);
  const asset = uuid();
  const root = '/api/projects/' + projectId;
  await owner.upload(projectId, asset, pdf);
  await owner.api(
    root + '/edit',
    'POST',
    edit(0, {
      name: 'batch',
      payload: {
        commands: sampleCommands(asset, await owner.api('/api/library')),
      },
    }),
  );
  process.env.BLUEWING_SLOTS = '4';
  pool = await openLoopback(projectId, key.token, ['--stats']);
  let log = '';
  pool.device.stdout.on('data', (chunk) => {
    log += chunk.toString();
  });
  for (let i = 0; i < 4; i++)
    clients.push(await connect(key.token, pool.endpoint));
  const remote = await connect(key.token);
  clients.push(remote);
  const detail = (i) => ({ sheetId: 'partitions', maxDimension: 480 + i });
  const render = (client, region) =>
    call(client, 'sheet_render', {
      projectId,
      regions: [region],
      compute: 'device',
    });
  const output = await Promise.all(
    clients.slice(0, 4).map((client, i) => render(client, detail(i))),
  );
  for (const item of output) assert.equal(item.meta.source, 'local');
  assert.equal(new Set(output.map((item) => item.image)).size, 4);
  const repeat = await render(remote, detail(0));
  assert.equal(repeat.meta.source, 'helper');
  assert.equal(repeat.image, output[0].image);
  const second = await render(remote, { ...detail(0), sheetId: 'ceiling' });
  assert.notEqual(second.image, repeat.image);
  const combined = await render(clients[0], { ...detail(0), mode: 'combined' });
  assert.notEqual(combined.image, repeat.image);
  await delay(100);
  const reads = Array.from(log.matchAll(/PDF network bytes (\d+)/g), (m) =>
    Number(m[1]),
  );
  const bytes = reads.reduce((total, n) => total + n, 0);
  const hits = log.match(/Device cache hit image/g)?.length ?? 0;
  console.log(
    JSON.stringify({
      clients: clients.length,
      fileBytes: pdf.length,
      requests: reads.length,
      networkBytes: bytes,
      mixedRouteHits: hits,
    }),
  );
  if (!baseline) {
    assert.equal(bytes, pdf.length);
    assert.equal(reads.length, 1);
    assert.equal(hits, 1);
  }
} finally {
  await Promise.all(clients.map((c) => c.close()));
  if (pool?.device.exitCode === null) {
    const done = once(pool.device, 'exit');
    pool.device.kill();
    await done;
  }
  await owner.revoke(key.credential);
  await owner.signout();
}
