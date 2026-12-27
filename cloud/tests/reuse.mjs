// Run alone in both QA organizations. A reuse hit must not reserve any bytes.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import {
  Pilot,
  uuid,
  edit,
  call,
  connect,
  sheet,
  trace,
  remote,
} from './pilot.mjs';

const actor = new Pilot(),
  peer = new Pilot();
await actor.login();
await peer.login(
  readFileSync(
    new URL(
      '../../output/' + (remote ? 'test' : 'local') + '-peer.txt',
      import.meta.url,
    ),
    'utf8',
  ).trim(),
);
const bytes = Buffer.concat([
  readFileSync(
    new URL('../../tests/fixtures/sheet-name-plan.pdf', import.meta.url),
  ),
  Buffer.from('\n%' + uuid() + '\n'),
]);
const similar = Buffer.from(bytes);
similar[similar.length - 2] ^= 1;
const digest = (data) => createHash('sha256').update(data).digest('hex');
const partHashes = digest(bytes);
const info = { name: 'Second name.pdf', bytes: bytes.length, partHashes };
const path = (project) => '/api/projects/' + project;
const asset = (project, id) => path(project) + '/assets/' + id;
const access = [];
const clients = [];
const space = async (user = actor) =>
  (await user.api('/api/account')).storage.bytes;
const before = await space();
const original = uuid(),
  linked = uuid();
const upload = async (project, id, proof, file) => {
  const base = asset(project, id);
  const begun = await actor.api(
    base + '/start',
    'POST',
    { ...info, partHashes: proof },
    201,
  );
  assert.equal(begun.ready, false);
  const part = await actor.api(base + '/1', 'PUT', file);
  await actor.api(base + '/complete', 'POST', { parts: [part] });
};
async function mcp(projectId) {
  const key = await actor.access(projectId, false);
  access.push(key.credential);
  const client = await connect(key.token);
  clients.push(client);
  return (name, input = {}) =>
    call(client, name, { projectId, compute: 'cloud', ...input });
}
try {
  const first = await actor.create('Original ' + uuid().slice(0, 6));
  const second = await actor.create('Ref ' + uuid().slice(0, 6));
  const old = asset(first.id, original),
    copy = asset(second.id, linked);
  // A browser gives a wrong hint on a cache miss. Only the received bytes
  // may establish a verified entry for subsequent sessions.
  await upload(first.id, original, digest(similar), bytes);
  await actor.api(path(first.id) + '/edit', 'POST', edit(0, sheet(original)));
  const source = await mcp(first.id);
  const region = { sheetId: 'sheet', maxDimension: 612 };
  const plan = await source('sheet_render', { regions: [region] });
  assert.equal(plan.meta.source, 'cloud');
  const target = copy + '/start';
  await actor.api(target, 'POST', { ...info, partHashes: '!' }, 400);
  assert.equal((await actor.api(target, 'POST', info, 201)).ready, true);
  assert.equal((await actor.api(target, 'POST', info)).ready, true);
  await actor.api(
    target,
    'POST',
    { ...info, partHashes: digest(similar) },
    409,
  );
  await actor.request(copy, 'DELETE', undefined, 409);
  await actor.request(copy + '/1', 'PUT', similar, 409);
  assert.equal(await space(), before + bytes.length);
  const changed = uuid();
  await upload(second.id, changed, digest(similar), similar);
  assert.equal(await space(), before + 2 * bytes.length);
  await actor.api(path(second.id) + '/edit', 'POST', edit(0, sheet(linked)));
  await actor.api(path(second.id) + '/edit', 'POST', edit(1, trace('new', 43)));
  const third = uuid();
  await actor.api(path(second.id) + '/copy', 'POST', {
    id: third,
    revision: 2,
  });
  for (const project of [second.id, third]) {
    const file = asset(project, linked);
    const result = await actor.request(file);
    assert.match(result.headers.get('content-disposition'), /Second%20name/);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    assert.deepEqual((await actor.api(file + '/parts')).sha256, [partHashes]);
    const run = await mcp(project);
    const crop = await run('sheet_render', { regions: [region] });
    assert.equal(crop.meta.source, 'cache');
    assert.equal(crop.image, plan.image);
    const marked = await run('sheet_render', {
      regions: [{ ...region, mode: 'combined' }],
    });
    assert.equal(marked.meta.source, 'cloud');
    assert.notEqual(marked.image, plan.image);
    const text = await run('sheet_text', { sheetId: 'sheet' });
    assert.match(text.data.text, /FLOOR PLAN/);
    await peer.request(file, 'GET', undefined, 404);
  }
  assert.equal(await space(), before + 2 * bytes.length);
  const hidden = uuid();
  const init = '/api/imports/' + hidden;
  await actor.api(init, 'POST', { begin: true, name: 'Cancelled import' });
  const reference = asset(hidden, uuid());
  assert.equal(
    (await actor.api(reference + '/start', 'POST', info, 201)).ready,
    true,
  );
  await actor.api(init, 'DELETE');
  await actor.request(reference, 'GET', undefined, 404);
  assert.deepEqual(
    Buffer.from(await (await actor.request(old)).arrayBuffer()),
    bytes,
  );
  // Unpublished assets must not be allowed to outlive cancellation as roots.
  const stagingId = uuid(),
    independent = uuid(),
    other = Buffer.from(bytes);
  other[other.length - 3] ^= 1;
  const waiting = '/api/imports/' + stagingId;
  await actor.api(waiting, 'POST', { begin: true, name: 'Unpublished import' });
  await upload(stagingId, uuid(), digest(other), other);
  await upload(second.id, independent, digest(other), other);
  await actor.api(waiting, 'DELETE');
  assert.equal(await space(), before + 3 * bytes.length);
  assert.deepEqual(
    Buffer.from(
      await (await actor.request(asset(second.id, independent))).arrayBuffer(),
    ),
    other,
  );
  const outsider = await peer.create('Separate ' + uuid().slice(0, 6));
  const remoteFile = asset(outsider.id, uuid());
  const starting = await space(peer);
  assert.equal(
    (await peer.api(remoteFile + '/start', 'POST', info, 201)).ready,
    false,
  );
  await peer.api(remoteFile, 'DELETE');
  assert.equal(await space(peer), starting);
  console.log(
    'Verified same-organization storage, original bytes, copied references, cached plan and fresh overlays, wrong hints, private staging, cancellation and tenant isolation.',
  );
} finally {
  for (const client of clients) await client.close();
  for (const id of access) await actor.revoke(id);
  await actor.signout();
  await peer.signout();
}
