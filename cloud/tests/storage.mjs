// This test verifies exact storage changes. Run it with a dedicated QA owner.
import assert from 'node:assert/strict';
import { Pilot, edit, sheet, uuid } from './pilot.mjs';

const owner = new Pilot(),
  member = new Pilot(),
  viewer = new Pilot();
await owner.login();
const profiles = [];
const create = async (role, pilot) => {
  const { key } = await owner.api(
    '/api/members',
    'POST',
    { name: 'Storage test ' + role, role },
    201,
  );
  const info = await pilot.login(key);
  profiles.push(info.id);
};
const report = async (pilot = owner) => {
  const view = await pilot.api('/api/storage');
  const { originals, attachments, uploading, importing, trashed } = view.totals;
  assert.equal(
    originals + attachments + uploading + importing + trashed,
    (await pilot.api('/api/account')).storage.bytes,
  );
  return view;
};
let credential;
try {
  await create('viewer', viewer);
  await create('editor', member);
  const before = (await report()).totals;
  const { id: project } = await owner.create('Files ' + uuid().slice(0, 8));
  const path = '/api/projects/' + project;
  const key = await owner.access(project, false);
  credential = key.credential;
  await owner.request('/api/storage', 'GET', undefined, 403, {
    authorization: 'Bearer ' + key.token,
  });
  const asset = uuid(),
    pdf = await owner.upload(project, asset);
  await owner.api(path + '/edit', 'POST', edit(0, sheet(asset)));
  const copyId = uuid();
  await owner.api(path + '/copy', 'POST', { id: copyId, revision: 1 });
  const linked = (await report()).totals;
  assert.equal(linked.originals, before.originals + pdf.length);
  assert.equal(linked.reused, before.reused + pdf.length);
  const pending = path + '/assets/' + uuid();
  await owner.api(
    pending + '/start',
    'POST',
    { name: 'Queued.pdf', bytes: 1000 },
    201,
  );
  assert.equal((await report()).totals.uploading, before.uploading + 1000);
  await owner.api(pending, 'DELETE');
  assert.deepEqual((await report()).totals, linked);
  const unpublished = uuid(),
    name = 'Interrupted ' + uuid().slice(0, 6);
  const imported = '/api/imports/' + unpublished;
  await member.api(imported, 'POST', { begin: true, name });
  await member.upload(unpublished, uuid());
  await member.api(
    '/api/projects/' + unpublished + '/assets/' + uuid() + '/start',
    'POST',
    { name: 'Staged.pdf', bytes: 2048 },
    201,
  );
  const staged = await report(member);
  const entry = staged.unfinished.find((p) => p.id === unpublished);
  assert.equal(entry.name, name);
  assert.equal(entry.former, 0);
  assert.equal(entry.bytes, pdf.length + 2048);
  assert.equal(staged.totals.importing, before.importing + entry.bytes);
  for (const other of [viewer, owner]) {
    const foreign = await report(other);
    assert.deepEqual(foreign.totals, staged.totals);
    assert.ok(foreign.unfinished.every((p) => p.id !== unpublished));
  }
  await viewer.api(imported, 'DELETE', undefined, 403);
  await owner.api(imported, 'DELETE', undefined, 409);
  await owner.api('/api/members/' + profiles.at(-1), 'DELETE');
  profiles.pop();
  const orphan = await report();
  assert.equal(orphan.unfinished.find((p) => p.id === unpublished).former, 1);
  assert.ok(
    (await report(viewer)).unfinished.every((p) => p.id !== unpublished),
  );
  await owner.api(imported, 'DELETE');
  await owner.api(imported, 'DELETE');
  await owner.api('/api/imports/' + project, 'DELETE', undefined, 409);
  await owner.api('/api/imports/' + copyId, 'DELETE', undefined, 409);
  assert.deepEqual((await report()).totals, linked);
  const response = await owner.request(
    '/api/projects/' + copyId + '/assets/' + asset,
  );
  assert.deepEqual(
    new Uint8Array(await response.arrayBuffer()),
    new Uint8Array(pdf),
  );
  console.log(
    'Totals matched quota throughout. Verified uncharged links, reservations, private staging, removal recovery, retries and protected live PDFs.',
  );
} finally {
  for (const id of profiles) await owner.api('/api/members/' + id, 'DELETE');
  if (credential) await owner.revoke(credential);
  await owner.signout();
}
