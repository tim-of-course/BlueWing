// Use the same QA set built by scale.mjs --index --pilot. This test
// deliberately runs different queries on each pass through its 165 sheets.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { source } from '../renderer/scale-source.mjs';
import { Pilot, openLoopback, remote, call, connect } from './pilot.mjs';

const { projectId } = JSON.parse(
  readFileSync(
    remote ? 'tmp/qa-set-public.json' : 'tmp/qa-set-local.json',
    'utf8',
  ),
);
const owner = new Pilot();
await owner.login();
const { token, credential } = await owner.access(projectId, false);
let bridge, local, online, temp;
try {
  const opts = ['--stats'];
  if (!process.argv.includes('--network')) {
    temp = mkdtempSync(join(tmpdir(), 'bluewing-sheet-set-'));
    const path = join(temp, 'set.pdf');
    const pdf = source(165),
      block = 8 * 1024 * 1024;
    for (let i = 0; i < pdf.length; i += block)
      appendFileSync(path, pdf.read(i, Math.min(pdf.length, i + block)));
    opts.push('--pdf=' + path);
  }
  bridge = await openLoopback(projectId, token, opts);
  let logs = '';
  bridge.device.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  local = await connect(token, bridge.endpoint);
  online = await connect(token);
  const screen = async (label, client, compute, targets) => {
    const started = Date.now(),
      counts = {},
      found = [];
    let offset = 0,
      revision,
      frames = 0,
      characters = 0;
    do {
      const response = await call(client, 'sheet_search', {
        projectId,
        compute,
        limit: 32,
        offset,
        revision,
        terms: targets.map((i) => 'SHEET ' + String(i)),
      });
      assert.equal(response.total, 165);
      assert.equal(response.offset, offset);
      assert.equal(response.checked, Math.min(32, 165 - offset));
      assert.deepEqual(response.review, []);
      for (const [key, n] of Object.entries(response.sources))
        counts[key] = (counts[key] ?? 0) + n;
      revision ??= response.revision;
      assert.equal(response.revision, revision);
      for (const match of response.matches) {
        found.push(match.sheetId);
        assert.equal(match.excerpt, 'SHEET ' + match.sheetId.slice(1));
      }
      frames++;
      characters += JSON.stringify(response).length;
      offset = response.next;
    } while (offset !== null && frames < 7);
    assert.equal(offset, null);
    assert.equal(frames, 6);
    assert.deepEqual(
      found,
      targets.map((i) => 'p' + i),
    );
    console.log(
      label,
      'ms',
      Date.now() - started,
      'calls',
      frames,
      'characters',
      characters,
      counts,
    );
    return counts;
  };
  const directFirst = process.argv.includes('--cold-device');
  const direct = async () => {
    assert.deepEqual(
      await screen(
        'Remote MCP personal helper',
        online,
        'device',
        [37, 138, 164],
      ),
      { helper: 165 },
    );
  };
  if (directFirst) await direct();
  assert.deepEqual(
    await screen('Loopback first', local, 'device', [83, 142, 165]),
    { local: 165 },
  );
  assert.deepEqual(
    await screen('Loopback other terms', local, 'device', [45, 65, 154]),
    { local: 165 },
  );
  if (!directFirst) await direct();
  const first = await screen('Cloud first', online, 'cloud', [26, 143, 157]);
  const frames = Array.from(logs.matchAll(/Text batch pages (\d+)/g), (m) =>
    Number(m[1]),
  );
  console.log('Text batches', frames.length);
  if (!process.argv.includes('--legacy')) {
    assert.equal(frames.length, 21);
    assert.equal(
      frames.reduce((a, b) => a + b, 0),
      165,
    );
  }
  const network = Array.from(logs.matchAll(/PDF network bytes (\d+)/g), (m) =>
    Number(m[1]),
  ).reduce((a, b) => a + b, 0);
  console.log(
    'Transferred PDF bytes',
    network,
    'Directory bytes',
    logs.match(/Directory network bytes (\d+)/)?.[1],
  );
  if (temp) {
    assert.equal(network, 0);
    assert.match(logs, /Using verified/);
  }
  assert.equal((first.cache ?? 0) + (first.cloud ?? 0), 165);
  assert.deepEqual(
    await screen('Cloud other terms', online, 'cloud', [82, 139, 160]),
    { cache: 165 },
  );
} finally {
  await local?.close();
  await online?.close();
  if (bridge?.device.exitCode === null) bridge.device.kill();
  if (temp) rmSync(temp, { recursive: true, force: true });
  await owner.revoke(credential);
  await owner.signout();
}
