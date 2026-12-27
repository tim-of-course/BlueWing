// Exercise a cache eviction during the handoff itself. The fake helper
// deliberately declines work. No synthetic result enters project storage.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { Pilot, call, connect, edit, origin, trace, uuid } from './pilot.mjs';
const { WebSocket } = createRequire(
  new URL('../renderer/package.json', import.meta.url),
)('ws');
const browser = new Pilot();
await browser.login();
const seed = await browser.create('Helper eviction template');
const projectId = uuid(),
  assetId = uuid(),
  base = '/api/projects/' + projectId,
  init = '/api/imports/' + projectId;
let credential, socket, client;
try {
  const project = {
    ...seed,
    id: projectId,
    name: 'Handoff ' + uuid().slice(0, 6),
  };
  await browser.api(init, 'POST', { begin: true, name: project.name });
  await browser.upload(projectId, assetId);
  project.sheets.sheet = {
    id: 'sheet',
    name: 'Synthetic',
    assetId,
    pageIndex: 0,
    width: 612,
    height: 396,
  };
  for (let i = 0; i < 3000; i++) {
    const id = uuid();
    project.geometries[id] = {
      ...trace(id, 10 + (i % 100)).payload,
      points: [{ x: 10 + (i % 100), y: 5 + Math.floor(i / 100) }],
    };
  }
  await browser.api(init, 'POST', project);
  const access = await browser.access(projectId, false);
  credential = access.credential;
  client = await connect(access.token);
  socket = new WebSocket(origin.replace(/^http/, 'ws') + base + '/device', {
    headers: { authorization: 'Bearer ' + access.token },
  });
  await once(socket, 'open');
  const moment = async () =>
    (
      await once(socket, 'message', { signal: AbortSignal.timeout(15000) })
    )[0].toString('utf8');
  const offer = async (rev) => {
    socket.send('bases::' + String(rev));
    const ack = moment();
    socket.send('ping');
    assert.equal(await ack, 'pong');
  };
  const request = () =>
    call(
      client,
      'estimate',
      { name: 'coverage', projectId, compute: 'device' },
      true,
    );
  const save = async (revision) =>
    browser.api(
      base + '/edit',
      'POST',
      edit(revision, trace(uuid(), 560 - revision * 4)),
    );
  await save(0);
  await offer(0);
  const pending = request();
  const suffix = await moment(),
    message = JSON.parse(suffix);
  assert.equal(message.kind, 'update');
  assert.equal(message.job.revision, 1);
  assert.equal(message.job.changes.length, 1);
  assert.equal(message.job.task.project, undefined);
  socket.send('bases:');
  socket.send(message.jobId);
  const full = await moment(),
    recovery = JSON.parse(full);
  assert.equal(recovery.kind, 'compute');
  assert.equal(recovery.job.task.project.revision, 1);
  assert.equal(Object.keys(recovery.job.task.project.geometries).length, 3001);
  assert.ok(suffix.length * 100 < full.length);
  socket.send(recovery.jobId);
  assert.equal((await pending).status, 503);
  console.log(
    'One change on 3,000 traces took',
    suffix.length,
    'characters. The pinned full retry took',
    full.length,
  );
  await offer(1);
  const raced = request();
  const current = JSON.parse(await moment());
  assert.equal(current.kind, 'update');
  assert.equal(current.job.changes.length, 0);
  await save(1);
  socket.send('bases:');
  socket.send(current.jobId);
  const rejected = await raced;
  assert.equal(rejected.status, 409);
  assert.match(rejected.error, /stale/i);
  console.log(
    'A concurrent edit prevented a stale handoff from retrying on a later revision.',
  );
  // A small crop can occupy the last helper slot just as the estimator
  // asks for a much larger quantity review. The review may wait briefly.
  const held = call(
    client,
    'sheet_render',
    {
      projectId,
      compute: 'device',
      regions: [{ sheetId: 'sheet', maxDimension: 128 }],
    },
    true,
  );
  const crop = JSON.parse(await moment());
  assert.equal(crop.job.task.kind, 'image');
  const waiting = request();
  await delay(500);
  const incoming = moment();
  socket.send(crop.jobId);
  const second = await Promise.race([incoming, waiting.then(() => null)]);
  assert.equal((await held).status, 503);
  assert.ok(
    second,
    'Large model was dropped instead of waiting for the helper slot',
  );
  assert.ok(second.length > 100_000 && second.length < 1_000_000);
  const model = JSON.parse(second);
  assert.equal(model.job.task.kind, 'calculate');
  socket.send(model.jobId);
  assert.equal((await waiting).status, 503);
  console.log(
    'A full model waited for a crop and reached the single helper slot.',
  );
} finally {
  socket?.close();
  await client?.close();
  if (credential) await browser.revoke(credential);
  await browser.signout();
}
