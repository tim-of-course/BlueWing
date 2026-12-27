// Test byte-for-byte PDF reuse and safe fallthrough with equal-length files.
import { Pilot, openLoopback, call, connect, uuid, edit } from './pilot.mjs';
import { studioPdf, sampleCommands } from './studio-plan.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';

const pilot = new Pilot();
await pilot.login();
const { id } = await pilot.create('Offline original ' + uuid().slice(0, 6));
const target = mkdtempSync(join(tmpdir(), 'bluewing-source-'));
const local = join(target, 'My original file.pdf'),
  other = join(target, 'Revised file.pdf');
const source = studioPdf(18 * 1024 * 1024),
  asset = uuid(),
  copy = uuid();
const blank = Buffer.alloc(source.length);
writeFileSync(local, source);
writeFileSync(other, blank);
try {
  await pilot.upload(id, asset, source);
  const root = '/api/projects/' + id;
  await pilot.api(
    root + '/edit',
    'POST',
    edit(0, {
      name: 'batch',
      payload: {
        commands: sampleCommands(asset, await pilot.api('/api/library')),
      },
    }),
  );
  const base = root + '/assets/' + asset;
  const manifest = await pilot.api(base + '/parts');
  assert.equal(manifest.partSize, 8 * 1024 * 1024);
  assert.equal(manifest.sha256.length, 3);
  for (const [i, expected] of manifest.sha256.entries()) {
    assert.equal(
      createHash('sha256')
        .update(
          source.subarray(i * manifest.partSize, (i + 1) * manifest.partSize),
        )
        .digest('hex'),
      expected,
    );
  }
  await pilot.api(root + '/copy', 'POST', { id: copy, revision: 1 });
  assert.deepEqual(
    await pilot.api('/api/projects/' + copy + '/assets/' + asset + '/parts'),
    manifest,
  );
  const run = async (projectId, files, accept) => {
    const { token, credential } = await pilot.access(projectId, false);
    let bridge, client, online;
    try {
      bridge = await openLoopback(
        projectId,
        token,
        files.map((file) => '--pdf=' + file),
      );
      let logs = '';
      bridge.device.stdout.on('data', (chunk) => {
        logs += chunk.toString();
      });
      client = await connect(token, bridge.endpoint);
      online = await connect(token);
      const result = await call(client, 'sheet_render', {
        projectId,
        compute: 'device',
        regions: [{ sheetId: 'partitions', maxDimension: 900 }],
      });
      assert.equal(result.meta.source, 'local');
      const detail = await call(online, 'sheet_find', {
        projectId,
        compute: 'device',
        needle: 'STUDIO',
        sheetIds: ['ceiling'],
      });
      assert.ok(detail.sheets[0].matches.length > 0);
      assert.equal(detail.sheets[0].source, 'helper');
      assert.match(
        logs,
        accept
          ? /Using verified local PDF bytes/
          : /Local PDF part unavailable/,
      );
      assert.ok(!logs.includes(target));
      if (!accept) assert.ok(!logs.includes('Using verified'));
      return result.image;
    } finally {
      await client?.close();
      await online?.close();
      if (bridge?.device.exitCode === null) {
        const done = once(bridge.device, 'exit');
        bridge.device.kill();
        await done;
      }
      await pilot.revoke(credential);
    }
  };
  const first = await run(id, [local], true);
  assert.ok(
    first === (await run(id, [other], false)),
    'Unmatched original must fall back to authorized bytes',
  );
  assert.ok(
    first === (await run(copy, [other, local], true)),
    'Copy does not match original',
  );
  console.log(
    'Three verified parts. Both MCP paths used a local PDF, rejected a same-length replacement, and reused the matching file on a copy.',
  );
} finally {
  rmSync(target, { recursive: true, force: true });
  await pilot.signout();
}
