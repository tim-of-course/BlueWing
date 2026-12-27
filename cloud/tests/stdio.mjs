// Exercise the same two transports as a T3 agent, including image blocks.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Pilot, call, edit, origin, sheet, uuid } from './pilot.mjs';

const owner = new Pilot();
await owner.login();
const folder = mkdtempSync(join(tmpdir(), 'bluewing-stdio-'));
const config = join(folder, 'connection.json');
const transport = () =>
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(process.argv[2] ?? 'cloud/scripts/mcp-stdio.mjs'), config],
  });
async function rateLimit() {
  let calls = 0;
  const server = createServer((_, response) => {
    calls++;
    response.writeHead(429, { 'retry-after': '60' });
    response.end('private diagnostic');
  });
  const limited = new Client({ name: 'rate-limit-check', version: '1' });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
    writeFileSync(config, JSON.stringify({ url, token: 'bwm_test' }), {
      mode: 0o600,
      flag: 'wx',
    });
    await assert.rejects(limited.connect(transport()), (error) => {
      assert.match(error.message, /Wait 60 seconds.*same operation ID/);
      assert.doesNotMatch(error.message, /private diagnostic/);
      assert.equal(error.data.retryAfterSeconds, 60);
      return true;
    });
    assert.equal(calls, 1);
  } finally {
    server.close();
    await limited.close();
    rmSync(config, { force: true });
  }
}
const client = new Client({ name: 'bluewing-stdio-test', version: '1' });
let credential;
try {
  await rateLimit();
  const { id: projectId } = await owner.create(
    'Stdio test ' + uuid().slice(0, 6),
  );
  const asset = uuid();
  await owner.upload(projectId, asset);
  await owner.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, sheet(asset)),
  );
  const key = await owner.api(
    '/api/connections',
    'POST',
    {
      label: 'Stdio verification',
      projectId,
      draftOnly: true,
    },
    201,
  );
  credential = key.credential;
  writeFileSync(
    config,
    JSON.stringify({ url: origin + '/mcp', token: key.token }),
    {
      mode: 0o600,
      flag: 'wx',
    },
  );
  await client.connect(transport());
  const [tools, access, render] = await Promise.all([
    client.listTools(),
    call(client, 'project_list'),
    call(client, 'sheet_render', {
      projectId,
      regions: [{ sheetId: 'sheet', maxDimension: 384 }],
    }),
  ]);
  assert.deepEqual(
    access.projects.map((p) => p.id),
    [projectId],
  );
  assert.equal(access.canEdit, false);
  assert.equal(access.canPropose, true);
  assert.ok(tools.tools.some((t) => t.name === 'work_edit'));
  assert.ok(!tools.tools.some((t) => t.name === 'work_submit'));
  assert.equal(Buffer.from(render.image, 'base64').readUInt32BE(16), 384);
  await owner.revoke(credential);
  credential = undefined;
  await assert.rejects(() => client.listTools(), /Bluewing denied access/);
  console.log(
    'Stdio discovery, concurrent project and image calls, scope and revocation passed.',
  );
} finally {
  try {
    await client.close();
    if (credential) await owner.revoke(credential);
  } finally {
    rmSync(config, { force: true });
    rmdirSync(folder);
    await owner.signout();
  }
}
