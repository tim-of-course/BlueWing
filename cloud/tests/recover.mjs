// Only rotate a newly created disposable QA member. Never touch owner keys.
import { Pilot, call, connect, remote, origin, uuid } from './pilot.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
import process from 'node:process';
import assert from 'node:assert/strict';

const owner = new Pilot(),
  editor = new Pilot(),
  again = new Pilot();
const admin = await owner.login();
const { key } = await owner.api(
  '/api/members',
  'POST',
  { role: 'editor', name: 'Recovery ' + uuid().slice(0, 8) },
  201,
);
const member = await editor.login(key);
assert.notEqual(member.id, admin.id);
assert.equal(member.role, 'editor');
assert.equal(member.orgId, admin.orgId);

function recover(organization, rotate, expectFailure = false) {
  const output = spawnSync(
    process.execPath,
    [
      'cloud/scripts/recover.mjs',
      remote ? '--remote' : '--local',
      organization,
      member.id,
      ...(rotate ? ['--rotate'] : []),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 130000 },
  );
  if (expectFailure) {
    assert.notEqual(output.status, 0);
    assert.match(output.stderr, /No unique active membership/);
    return;
  }
  if (output.status !== 0)
    throw new Error(
      'Recovery operator check failed. ' + output.stderr.slice(0, 350),
    );
  assert.ok(!output.stdout.includes('bwl_'));
  const file = output.stdout.match(/Private recovery file (.+)/)?.[1]?.trim();
  if (!rotate) {
    assert.ok(!file);
    return;
  }
  assert.ok(
    file &&
      dirname(file) === resolve('output') &&
      /^Bluewing-recovery-[a-f0-9-]{36}\.txt$/.test(basename(file)),
  );
  return file;
}
let client, file;
try {
  const { id: projectId } = await editor.create(
    'Recovery ' + uuid().slice(0, 8),
  );
  const { token } = await editor.access(projectId);
  client = await connect(token);
  const saved = await call(client, 'work_start', {
    projectId,
    operationId: uuid(),
    agents: [{ scope: 'Owner', agent: 'Tester', takeoffId: 'main' }],
  });
  const { workId } = saved.work[0];
  recover(uuid(), true, true);
  recover(admin.orgId, false);
  await editor.api('/api/account');
  file = recover(admin.orgId, true);
  await editor.api('/api/account', 'GET', undefined, 401);
  await again.api('/api/login', 'POST', { key }, 401);
  const denied = await fetch(origin + '/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  const next = await again.login(readFileSync(file, 'utf8').trim());
  assert.deepEqual(member, next);
  const account = await again.api('/api/account');
  assert.equal(account.connections.length, 0);
  const drafts = await again.api('/api/projects/' + projectId + '/proposals');
  assert.equal(drafts[0].id, workId);
  await again.signout();
  await owner.api('/api/account');
  console.log(
    'Old login, session and MCP token denied. Projects, draft identity and owner access retained. Wrong organization refused.',
  );
} finally {
  await client?.close();
  await owner.api('/api/members/' + member.id, 'DELETE');
  if (file) unlinkSync(file);
  await owner.signout();
}
