// Exercise a one-slot laptop. An estimate between two inspections of the
// same page must not evict the open source, even if the set is 348 MB.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { Pilot, call, connect, openLoopback, remote } from './pilot.mjs';

const { projectId } = JSON.parse(
  readFileSync(
    remote ? 'tmp/qa-set-public.json' : 'tmp/qa-set-local.json',
    'utf8',
  ),
);
const owner = new Pilot();
await owner.login();
const { token, credential } = await owner.access(projectId, false);
let helper, client;
try {
  process.env.BLUEWING_SLOTS = '1';
  helper = await openLoopback(projectId, token, ['--stats']);
  let logs = '';
  helper.device.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  client = await connect(token, helper.endpoint);
  const run = (name, args) =>
    call(client, name, { projectId, compute: 'device', ...args });
  const crop = async (x) => {
    const result = await run('sheet_render', {
      regions: [
        {
          sheetId: 'p83',
          mode: 'plan',
          bounds: { x, y: 100, width: 500, height: 250 },
          maxDimension: 1024,
        },
      ],
    });
    assert.equal(result.meta.source, 'local');
    return result.image;
  };
  function readBytes() {
    return Array.from(
      logs.matchAll(/(?:PDF|Directory) network bytes (\d+)/g),
      (m) => Number(m[1]),
    ).reduce((a, b) => a + b, 0);
  }
  const first = await crop(60);
  const initial = readBytes();
  assert.ok(initial > 0 && initial < 4 * 1024 * 1024);
  for (const x of [80, 100]) {
    const result = await run('estimate', { name: 'coverage' });
    assert.equal(result.source, 'local');
    assert.notEqual(await crop(x), first);
    console.log('Mixed session', x, 'initial', initial, 'total', readBytes());
  }
  assert.equal(readBytes(), initial);
  console.log(
    'Three different crops around two calculations kept the same document and source bytes.',
  );
} finally {
  await client?.close();
  if (helper?.device.exitCode === null) helper.device.kill();
  await owner.revoke(credential);
  await owner.signout();
}
