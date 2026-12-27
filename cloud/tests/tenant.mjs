import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import {
  Pilot,
  uuid,
  edit,
  sheet,
  trace,
  call,
  connect,
  remote,
} from './pilot.mjs';

const owner = new Pilot(),
  other = new Pilot(),
  editor = new Pilot();
const first = await owner.login();
const second = await other.login(
  readFileSync(
    new URL(
      '../../output/' + (remote ? 'test' : 'local') + '-peer.txt',
      import.meta.url,
    ),
    'utf8',
  ).trim(),
);
assert.notEqual(first.orgId, second.orgId);
const asset = uuid();
const { id: projectId } = await owner.create('Isolation ' + uuid().slice(0, 6));
const base = '/api/projects/' + projectId;
const otherProject = await other.create('Peer organization');
const { key } = await owner.api(
  '/api/members',
  'POST',
  { role: 'editor', name: 'Verifier' },
  201,
);
const member = await editor.login(key);
const ownerKey = await owner.access(projectId);
const otherKey = await other.access(null);
const within = await editor.access(projectId);
const clients = [];
try {
  const admin = await connect(ownerKey.token);
  clients.push(admin);
  const peer = await connect(otherKey.token);
  clients.push(peer);
  const colleague = await connect(within.token);
  clients.push(colleague);
  await owner.upload(projectId, asset);
  await owner.api(base + '/edit', 'POST', edit(0, sheet(asset)));
  const { work } = await call(admin, 'work_start', {
    projectId,
    operationId: uuid(),
    agents: [{ agent: 'Owner only', takeoffId: 'main', scope: 'Private' }],
  });
  const workId = work[0].workId;
  const image = await owner.api(
    base + '/images/new',
    'POST',
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    200,
    { 'content-type': 'image/png' },
  );
  const mine = await call(admin, 'sheet_render', {
    projectId,
    regions: [{ sheetId: 'sheet', maxDimension: 385 }],
  });
  assert.ok(mine.image);
  assert.equal(
    (await call(peer, 'project_list')).projects.some((p) => p.id === projectId),
    false,
  );
  for (const suffix of [
    '',
    '/activity',
    '/messages',
    '/compute',
    '/assets/' + asset,
    '/images/' + image.id,
  ]) {
    await other.api(base + suffix, 'GET', undefined, 404);
  }
  await other.api(base + '/edit', 'POST', edit(1, trace('missing')), 404);
  await other.api(
    '/api/connections',
    'POST',
    { label: 'Wrong org', projectId, writable: false },
    404,
  );
  assert.equal(
    (await call(peer, 'project_read', { projectId, workId }, true)).status,
    404,
  );
  assert.equal(
    (
      await call(
        peer,
        'sheet_render',
        { projectId, regions: [{ sheetId: 'sheet', maxDimension: 385 }] },
        true,
      )
    ).status,
    404,
  );
  assert.equal(
    (await call(admin, 'project_read', { projectId: otherProject.id }, true))
      .status,
    403,
  );
  assert.equal(
    (await call(colleague, 'project_read', { projectId, workId }, true)).status,
    403,
  );
  assert.equal(
    (
      await call(
        colleague,
        'wingman_image',
        { projectId, imageId: image.id },
        true,
      )
    ).status,
    404,
  );
  await call(admin, 'work_discard', { projectId, workId, operationId: uuid() });
  const before = await editor.api(base);
  await editor.api(base + '/versions/0', 'GET', undefined, 403);
  await other.api(base + '/versions/0', 'GET', undefined, 404);
  assert.equal((await owner.api(base + '/versions/0')).snapshot.revision, 0);
  await owner.api(base + '/versions/2', 'GET', undefined, 400);
  assert.equal(before.history.undo.length, 0);
  await editor.api(
    base + '/edit',
    'POST',
    edit(1, { name: 'history.undo' }),
    409,
  );
  await editor.api(base + '/edit', 'POST', edit(1, trace('first')));
  await owner.api(
    base + '/edit',
    'POST',
    edit(2, { name: 'history.undo' }),
    409,
  );
  await editor.api(base + '/edit', 'POST', edit(2, { name: 'history.undo' }));
  const view = await owner.api(base);
  assert.equal(view.revision, 3);
  assert.equal(Object.keys(view.snapshot.geometries).length, 0);
  assert.equal(view.history.redo.length, 0);
  const assignment = (
    await call(colleague, 'work_start', {
      projectId,
      operationId: uuid(),
      queue: 'Private',
      agents: [{ agent: 'Editor', takeoffId: 'main', scope: 'Editor task' }],
    })
  ).work[0];
  const cancel = { projectId, workId: assignment.workId, operationId: uuid() };
  assert.equal((await call(admin, 'work_discard', cancel, true)).status, 403);
  assert.equal(
    (
      await call(
        admin,
        'project_read',
        { projectId, workId: assignment.workId },
        true,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(colleague, 'project_read', {
        projectId,
        workId: assignment.workId,
      })
    ).revision,
    0,
  );
  await owner.api('/api/members/' + member.id, 'DELETE');
  await editor.api(base, 'GET', undefined, 401);
  assert.equal(
    (
      await call(
        admin,
        'project_read',
        { projectId, workId: assignment.workId },
        true,
      )
    ).status,
    403,
  );
  assert.equal(
    (await call(admin, 'work_discard', cancel)).discarded,
    assignment.workId,
  );
  assert.equal(
    (await call(admin, 'work_discard', cancel)).discarded,
    assignment.workId,
  );
  console.log(
    'Cross-organization storage, cached render, private draft, message, key scope, undo ownership and removal verified.',
  );
} finally {
  await Promise.all(clients.map((c) => c.close()));
  await owner.revoke(ownerKey.credential);
  await other.revoke(otherKey.credential);
  await owner.api('/api/members/' + member.id, 'DELETE');
  await owner.signout();
  await other.signout();
}
