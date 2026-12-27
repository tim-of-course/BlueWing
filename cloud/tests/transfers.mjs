// Run apart from other writes to the QA organization for exact quota checks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { Pilot, uuid, remote, sheet } from './pilot.mjs';

const user = new Pilot(),
  peer = new Pilot();
await user.login();
await peer.login(
  readFileSync(
    new URL(
      '../../output/' + (remote ? 'test' : 'local') + '-peer.txt',
      import.meta.url,
    ),
    'utf8',
  ).trim(),
);
try {
  const used = async () => (await user.api('/api/account')).storage.bytes;
  const before = await used();
  const reserved = uuid(),
    file = uuid();
  const path = '/api/imports/' + reserved;
  const asset = '/api/projects/' + reserved + '/assets/';
  const begin = { begin: true, name: 'Unpublished copy' };
  await user.api(path, 'POST', begin);
  const source = await user.upload(reserved, file);
  await user.api(
    asset + uuid() + '/start',
    'POST',
    { name: 'Pending.pdf', bytes: 1000 },
    201,
  );
  assert.equal(await used(), before + source.length + 1000);
  await peer.api(path, 'DELETE', undefined, 409);
  await user.api(path, 'POST', { ...begin, begin: false, id: reserved }, 400);
  await user.api(path, 'DELETE');
  await user.api(path, 'DELETE');
  assert.equal(await used(), before);
  await user.api(path, 'POST', begin, 409);
  await user.request(asset + file, 'GET', undefined, 404);
  const newId = uuid();
  const project = await user.create('Successful copy ' + uuid().slice(0, 6));
  const live = '/api/imports/' + newId;
  await user.api(live, 'POST', { name: project.name, begin: true });
  const bytes = await user.upload(newId, file);
  const ready = {
    ...project,
    id: newId,
    sheets: { sheet: sheet(file).payload },
    revision: 0,
  };
  await user.api(live, 'POST', ready);
  await user.api(live, 'DELETE', undefined, 409);
  assert.equal(await used(), before + bytes.length);
  const read = await user.request('/api/projects/' + newId + '/assets/' + file);
  assert.deepEqual(
    new Uint8Array(await read.arrayBuffer()),
    new Uint8Array(bytes),
  );
  console.log(
    'Cleared a failed import and partial upload. Foreign cancellation, UUID reuse and cancelling a live project were rejected. Source retained.',
  );
} finally {
  await user.signout();
  await peer.signout();
}
