// Test the same read-only check a user can run from the downloaded ZIP.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { Pilot, deviceScript, edit, origin, sheet, uuid } from './pilot.mjs';

const me = new Pilot();
await me.login();
const { id: projectId } = await me.create(
  'Check devices ' + uuid().slice(0, 6),
);
const asset = uuid();
const key = await me.api(
  '/api/connections',
  'POST',
  {
    projectId,
    writable: false,
    noCloudJobs: true,
    label: 'Check local rendering',
  },
  201,
);
function check(success) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [deviceScript, origin, projectId, '--check'],
      {
        windowsHide: true,
        env: { ...process.env, BLUEWING_MCP_TOKEN: key.token },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let log = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        log += chunk.toString();
      });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.ok(
          !log.includes(key.token) &&
            !log.includes('Check devices ') &&
            !log.includes('iVBOR'),
          'Device output exposed private data',
        );
        assert.equal(code, success ? 0 : 1, log);
        resolve(log);
      } catch (error) {
        reject(error);
      }
    });
  });
}
try {
  assert.match(await check(false), /Import a PDF/);
  await me.upload(projectId, asset);
  const base = '/api/projects/' + projectId;
  await me.api(base + '/edit', 'POST', edit(0, sheet(asset)));
  const before = (await me.api('/api/account')).allowance.used;
  const log = await check(true);
  assert.match(log, /Local page via local/);
  assert.match(log, /Local detail via local/);
  assert.match(log, /Remote MCP detail via helper/);
  assert.match(log, /Device check passed at revision 1/);
  assert.equal((await me.api(base)).revision, 1);
  assert.equal((await me.api('/api/account')).allowance.used, before);
  console.log(
    log
      .split('\n')
      .filter((line) => line.includes(' via ') || line.includes('check passed'))
      .join('\n'),
  );
} finally {
  await me.revoke(key.credential);
  await me.signout();
}
