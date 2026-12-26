// This check compares exact organization storage totals. Run without other
// concurrent uploads in the same QA organization.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import {
  Pilot,
  call,
  connect,
  uuid,
  edit,
  sheet,
  trace,
  remote,
} from './pilot.mjs';

const owner = new Pilot(),
  viewer = new Pilot(),
  other = new Pilot();
await owner.login();
await other.login(
  readFileSync(
    new URL(
      '../../output/' + (remote ? 'test' : 'local') + '-peer.txt',
      import.meta.url,
    ),
    'utf8',
  ).trim(),
);
const issued = await owner.api(
  '/api/members',
  'POST',
  { role: 'viewer', name: 'View copies' },
  201,
);
const member = await viewer.login(issued.key);
const name = 'Copy verification ' + uuid().slice(0, 6);
const { id: root } = await owner.create(name);
const path = (id) => '/api/projects/' + id;
const used = async () => (await owner.api('/api/account')).storage.bytes;
const source = uuid(),
  extra = uuid(),
  first = uuid(),
  second = uuid(),
  historical = uuid();
let access, client;
try {
  const bytes = await owner.upload(root, source);
  await owner.upload(root, extra);
  await owner.api(path(root) + '/edit', 'POST', edit(0, sheet(source)));
  await owner.api(path(root) + '/edit', 'POST', edit(1, trace('original')));
  const before = await used(),
    input = { id: first, revision: 2 };
  await viewer.api(path(root) + '/copy', 'POST', input, 403);
  await other.api(path(root) + '/copy', 'POST', input, 404);
  await owner.api(path(root) + '/copy', 'POST', { ...input, revision: 1 }, 409);
  await owner.api(path(root) + '/copy', 'POST', { ...input, id: root }, 400);
  const [a, b] = await Promise.all(
    [0, 1].map(() => owner.api(path(root) + '/copy', 'POST', input)),
  );
  assert.equal(a.id, first);
  assert.deepEqual(a, b);
  assert.equal(a.name, 'Copy of ' + name);
  const { snapshot: copy } = await owner.api(path(first));
  assert.equal(copy.revision, 0);
  assert.equal(copy.id, first);
  assert.equal(copy.geometries.original.name, 'Count');
  await owner.api(
    path(first) + '/edit',
    'POST',
    edit(0, trace('independent', 37)),
  );
  assert.deepEqual(await owner.api(path(root) + '/copy', 'POST', input), a);
  await owner.api(path(first) + '/copy', 'POST', { id: second, revision: 1 });
  await owner.api(path(root) + '/copy', 'POST', {
    id: historical,
    revision: 1,
    historical: true,
  });
  assert.equal(await used(), before);
  const prior = await owner.api(path(historical));
  assert.equal(Object.keys(prior.snapshot.geometries).length, 0);
  for (const [project, n] of [
    [root, 1],
    [first, 2],
    [second, 2],
    [historical, 0],
  ]) {
    const { snapshot } = await viewer.api(path(project));
    assert.equal(Object.keys(snapshot.geometries).length, n);
    const response = await viewer.request(path(project) + '/assets/' + source);
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      new Uint8Array(bytes),
    );
  }
  await viewer.request(
    path(second) + '/assets/' + extra,
    'GET',
    undefined,
    404,
  );
  await other.request(
    path(second) + '/assets/' + source,
    'GET',
    undefined,
    404,
  );
  const additional = uuid();
  await owner.upload(first, additional);
  assert.equal(await used(), before + bytes.length);
  await viewer.request(
    path(second) + '/assets/' + additional,
    'GET',
    undefined,
    404,
  );
  access = await owner.access(second, true);
  client = await connect(access.token);
  const run = (name, args = {}, error = false) =>
    call(client, name, { projectId: second, ...args }, error);
  assert.equal(
    (await run('project_read', { projectId: root }, true)).status,
    403,
  );
  assert.deepEqual(
    (await call(client, 'project_list', {})).projects.map((p) => p.id),
    [second],
  );
  const region = { sheetId: 'sheet', maxDimension: 896 };
  assert.equal(
    (await run('sheet_render', { regions: [region], compute: 'cloud' })).meta
      .source,
    'cloud',
  );
  const {
    work: [{ workId }],
  } = await run('work_start', {
    operationId: uuid(),
    agents: [{ agent: 'Duplicate', scope: '*', takeoffId: 'main' }],
  });
  const found = await run('sheet_text', {
    workId,
    sheetId: 'sheet',
    compute: 'cloud',
  });
  assert.match(found.data.text, /FLOOR PLAN/);
  await run('work_discard', { workId, operationId: uuid() });
  const all = await owner.access(null, false);
  const index = await connect(all.token);
  try {
    const one = await call(index, 'project_list', {
      limit: 2,
      search: name.toUpperCase(),
    });
    const two = await call(index, 'project_list', {
      limit: 2,
      search: name,
      offset: one.next,
    });
    assert.equal(one.next, 2);
    assert.equal(two.next, null);
    assert.deepEqual(
      new Set([...one.projects, ...two.projects].map((p) => p.id)),
      new Set([first, root, second, historical]),
    );
    const parts = await call(index, 'library_read', { limit: 2 });
    assert.equal(parts.next, 2);
    const selected = await call(index, 'library_read', {
      search: parts.assemblies[0].name,
    });
    assert.ok(selected.assemblies.some((a) => a.id === parts.assemblies[0].id));
  } finally {
    await index.close();
    await owner.revoke(all.credential);
  }
  console.log(
    'Independent copy, simultaneous retry, copy of a copy, historical project, source quota, private asset resolution, scoped MCP and permissions passed.',
  );
} finally {
  await client?.close();
  if (access) await owner.revoke(access.credential);
  await owner.api('/api/members/' + member.id, 'DELETE');
  await owner.signout();
  await other.signout();
}
