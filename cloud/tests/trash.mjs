// Trash, recovery and permanent deletion on the local server. It backdates its
// own projects and runs the hourly job, so it never targets a deployment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import {
  call,
  connect,
  edit,
  origin,
  Pilot,
  remote,
  sheet,
  trace,
  uuid,
} from './pilot.mjs';

assert.ok(!remote, 'Run this against the local server');
const sql = (command) => {
  const ran = spawnSync(
    process.execPath,
    [
      'node_modules/wrangler/bin/wrangler.js',
      'd1',
      'execute',
      'bluewing-pilot-directory',
      '--local',
      '--json',
      '--command',
      command,
    ],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout)[0].results;
};

const owner = new Pilot(),
  editor = new Pilot();
await owner.login();
const member = await owner.api(
  '/api/members',
  'POST',
  { name: 'Trash check', role: 'editor' },
  201,
);
const { id: memberId } = await editor.login(member.key);
const path = (id) => '/api/projects/' + id;
const directory = (pilot = owner) => pilot.api('/api/account');
const listed = async (id, pilot) => {
  const { projects, trashed } = await directory(pilot);
  return {
    live: projects.some((p) => p.id === id),
    trashed: trashed.find((p) => p.id === id),
  };
};
let client;
try {
  const { id } = await owner.create('Trash ' + uuid().slice(0, 6));
  const asset = uuid(),
    copy = uuid();
  const pdf = await owner.upload(id, asset);
  await owner.api(path(id) + '/edit', 'POST', edit(0, sheet(asset)));
  await owner.api(path(id) + '/edit', 'POST', edit(1, trace('kept')));
  await owner.api(path(id) + '/copy', 'POST', { id: copy, revision: 2 });
  const { token } = await owner.access(id);
  client = await connect(token);
  const run = (tool, args = {}) =>
    call(client, tool, { projectId: id, ...args });
  const { work } = await run('work_start', {
    operationId: uuid(),
    agents: [{ agent: 'A', takeoffId: 'main', scope: 'All', sheetId: 'sheet' }],
  });
  const { workId } = work[0];
  await run('work_edit', {
    workId,
    expectedRevision: 0,
    operationId: uuid(),
    commands: [trace('draft')],
  });
  const before = await owner.api(path(id));

  // An open tab hears about it at once.
  const socket = new WebSocket(
    origin.replace('http', 'ws') + path(id) + '/live',
    { headers: { cookie: owner.cookie, origin } },
  );
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('Live connection failed'));
  });

  await editor.api(path(id) + '/trash', 'POST', undefined, 403);
  await owner.api(path(id) + '/trash', 'POST');
  // The closed event itself can take seconds to follow.
  for (let i = 0; i < 50 && socket.readyState === WebSocket.OPEN; i++)
    await delay(100);
  assert.notEqual(socket.readyState, WebSocket.OPEN, 'The tab stayed open');
  await owner.api(path(id), 'GET', undefined, 404);
  await owner.api(path(id) + '/edit', 'POST', edit(2, trace('late')), 404);
  await owner.api(path(id) + '/assets/' + asset, 'GET', undefined, 404);
  await assert.rejects(run('project_read'));
  await assert.rejects(connect(token));
  const { live, trashed } = await listed(id);
  assert.equal(live, false);
  assert.ok(
    Math.abs(trashed.deletes - Date.now() / 1000 - 14 * 86400) < 60,
    'Deleted 14 days from now',
  );
  assert.deepEqual(await listed(id, editor), {
    live: false,
    trashed: undefined,
  });
  await owner.request(path(copy) + '/assets/' + asset);

  await editor.api(path(id) + '/recover', 'POST', undefined, 403);
  await owner.api(path(id) + '/recover', 'POST');
  assert.deepEqual(await owner.api(path(id)), before);
  // The same agent goes on with the same key and draft.
  assert.equal((await run('project_read', { workId })).revision, 1);

  await owner.api(path(id) + '/trash', 'POST');
  const hourly = () => owner.request('/cdn-cgi/handler/scheduled');
  await hourly();
  assert.ok((await listed(id)).trashed, 'Deleted too soon');
  sql(`UPDATE projects SET trashed=unixepoch()-1209600 WHERE id='${id}'`);
  await hourly();
  assert.deepEqual(await listed(id), { live: false, trashed: undefined });
  await owner.api(path(id) + '/recover', 'POST', undefined, 404);
  // Its copy still shows the shared drawing.
  const shared = await owner.request(path(copy) + '/assets/' + asset);
  assert.equal((await shared.arrayBuffer()).byteLength, pdf.length);
  assert.equal(
    (await owner.api(path(copy))).snapshot.geometries.kept.id,
    'kept',
  );
  const { bytes } = (await directory()).storage;
  await owner.api(path(copy) + '/trash', 'POST');
  sql(`UPDATE projects SET trashed=unixepoch()-1209600 WHERE id='${copy}'`);
  await hourly();
  assert.equal((await directory()).storage.bytes, bytes - pdf.length);
  assert.deepEqual(
    sql(`SELECT id FROM assets WHERE project_id IN ('${id}','${copy}')`),
    [],
  );
  // Publishing the bare ID again shows that the room itself was emptied. An
  // idle room leaves memory after ten seconds, so this reads its storage.
  await delay(15_000);
  sql(`UPDATE projects SET ready=1 WHERE id='${id}'`);
  const reply = await owner
    .request(path(id), 'GET', undefined, 404)
    .finally(() => sql(`UPDATE projects SET ready=4 WHERE id='${id}'`));
  assert.match((await reply.json()).error, /not initialized/i);
  console.log(
    'Trash ended every access, recovery was exact, and permanent deletion kept a shared PDF until its last project was gone.',
  );
} finally {
  await client?.close();
  await owner.api('/api/members/' + memberId, 'DELETE');
  await owner.signout();
}
