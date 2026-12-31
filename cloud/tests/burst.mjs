// Exercise the cloud queue with an entire 32-region grid in flight.
// Keep other writers out of this QA organization for the allowance check.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Pilot, connect, call, uuid, sheet, edit } from './pilot.mjs';
import { width, height, studioPdf } from './studio-plan.mjs';

const pilot = new Pilot();
await pilot.login();
const { id: projectId } = await pilot.create('Burst ' + uuid().slice(0, 6));
const assetId = uuid();
await pilot.upload(projectId, assetId, studioPdf());
const ref = sheet(assetId);
Object.assign(ref.payload, { width, height });
await pilot.api('/api/projects/' + projectId + '/edit', 'POST', edit(0, ref));
const access = await pilot.access(projectId, false);
const clients = [];
const count = 32;
const used = async () => (await pilot.api('/api/account')).allowance.used;
try {
  for (let i = 0; i < 8; i++) clients.push(await connect(access.token));
  const start = await used();
  const began = Date.now();
  const crop = async (n, client) => {
    const slot = n % count;
    // Use a common overlap for context without giving two requests the same key.
    const bounds = {
      x: ((slot % 8) * (width - 720)) / 7,
      y: (Math.floor(slot / 8) * (height - 528)) / 3,
      width: 720,
      height: 528,
    };
    const result = await call(
      clients[client % clients.length],
      'sheet_render',
      {
        projectId,
        revision: 1,
        compute: 'cloud',
        regions: [{ sheetId: 'sheet', bounds, maxDimension: 1280 }],
      },
    );
    assert.ok(['cache', 'cloud'].includes(result.meta.source));
    assert.ok(result.image.startsWith('iVBOR'));
    return createHash('sha256').update(result.image, 'base64').digest('hex');
  };
  const calls = await Promise.allSettled(
    Array.from({ length: count + 8 }, (_, i) =>
      crop(i, i + Math.floor(i / count)),
    ),
  );
  for (const result of calls)
    if (result.status === 'rejected') throw result.reason;
  const digests = calls.map((v) => v.value);
  assert.deepEqual(digests.slice(0, 8), digests.slice(count));
  const elapsed = Date.now() - began;
  assert.equal((await used()) - start, count);
  // Every result, including any overflow work, must be reusable.
  for (let i = 0; i < count; i += 8)
    assert.deepEqual(
      await Promise.all(Array.from({ length: 8 }, (_, j) => crop(i + j, j))),
      digests.slice(i, i + 8),
    );
  assert.equal((await used()) - start, count);
  // Far more jobs than places. They wait in line and none is refused.
  const many = 100;
  const again = Date.now();
  await Promise.all(
    Array.from({ length: many }, (_, i) =>
      call(clients[i % clients.length], 'sheet_render', {
        projectId,
        revision: 1,
        compute: 'cloud',
        regions: [{ sheetId: 'sheet', maxDimension: 500 + i }],
      }),
    ),
  );
  const waited = Date.now() - again;
  assert.equal((await used()) - start, count + many);
  console.log(
    '32 distinct regions, 8 simultaneous duplicates and 32 exact repeats used 32 cloud slots. First burst ms',
    elapsed,
    '100 different images at once ms',
    waited,
  );
} finally {
  await Promise.all(clients.map((c) => c.close()));
  await pilot.revoke(access.credential);
  await pilot.signout();
}
