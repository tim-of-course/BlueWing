// Run with no arguments, or run "prepare" before a restart and "verify" after.
// --legacy tests a previous helper selected via BLUEWING_TEST_DEVICE.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import {
  Pilot,
  connect,
  call,
  uuid,
  trace,
  sheet,
  edit,
  remote,
  openLoopback,
} from './pilot.mjs';

const tmp = new URL('../../tmp/', import.meta.url);
mkdirSync(tmp, { recursive: true });
const file = new URL(
  remote ? 'member-wake-remote.json' : 'member-wake-local.json',
  tmp,
);
const legacy = process.argv.includes('--legacy');
const phase =
  process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'both';
assert.ok(['prepare', 'verify', 'both'].includes(phase));
const compact = { 'x-bluewing-members-v1': '1' };
const pilot = new Pilot();
await pilot.login();
let credential, client, local, device;
try {
  const state =
    phase === 'verify'
      ? JSON.parse(readFileSync(file, 'utf8'))
      : { projectId: uuid(), ids: [] };
  const { projectId, ids } = state;
  const base = '/api/projects/' + projectId;
  const save = (i, command) =>
    pilot.api(base + '/edit', 'POST', edit(i, command), 200, compact);
  const add = async (i) => {
    const id = uuid();
    ids.push(id);
    const result = await save(i, {
      name: 'batch',
      payload: {
        commands: [
          trace(id, 400 + i),
          { name: 'group.updateMembers', payload: { id: 'g', add: [id] } },
        ],
      },
    });
    assert.equal(result.revision, i + 1);
    assert.equal(result.sync.changes[0].format, 'members/1');
  };
  if (phase !== 'verify') {
    const sample = await pilot.create('Template ' + uuid().slice(0, 6));
    const assetId = uuid();
    const project = {
      ...sample,
      id: projectId,
      name: 'Membership ' + uuid().slice(0, 6),
    };
    const init = '/api/imports/' + projectId;
    await pilot.api(init, 'POST', { begin: true, name: project.name });
    await pilot.upload(projectId, assetId);
    project.sheets.sheet = sheet(assetId).payload;
    const geometryIds = Array.from({ length: 3000 }, (_, i) => {
      const id = uuid();
      const row = trace(id, i % 300).payload;
      row.points[0].y = 12 + Math.floor(i / 300);
      project.geometries[id] = row;
      return id;
    });
    project.groups.g = { id: 'g', name: 'Framing', geometryIds };
    await pilot.api(init, 'POST', project);
    for (let i = 0; i < 5; i++) await add(i);
    await save(5, { name: 'history.undo' });
    if (phase === 'prepare') writeFileSync(file, JSON.stringify(state));
    console.log('Saved a 3,000-member group, five additions and an undo.');
  }
  if (phase !== 'prepare') {
    const older = await pilot.api(base + '?after=0');
    assert.equal(older.revision, 6);
    const newer = await pilot.api(
      base + '?after=0',
      'GET',
      undefined,
      200,
      compact,
    );
    assert.equal(newer.changes.length, 6);
    assert.ok(newer.changes.every((c) => c.format === 'members/1'));
    for (const [i, change] of older.changes.entries()) {
      const group = change.changes.records.find(
        (row) => row.collection === 'groups',
      );
      const list = group[change.direction].geometryIds;
      assert.equal(list.length, i === 5 ? 3004 : 3001 + i);
      assert.deepEqual(list.slice(3000), ids.slice(0, i === 5 ? 4 : i + 1));
    }
    const original = JSON.stringify(older.changes).length;
    const optimized = JSON.stringify(newer.changes).length;
    assert.ok(original > 1_400_000 && optimized < 5000);
    const { snapshot } = await pilot.api(base + '/versions/3');
    assert.equal(snapshot.revision, 3);
    assert.deepEqual(
      snapshot.groups.g.geometryIds.slice(3000),
      ids.slice(0, 3),
    );
    assert.equal((await save(6, { name: 'history.redo' })).revision, 7);
    const access = await pilot.access(projectId);
    credential = access.credential;
    const helper = await openLoopback(projectId, access.token);
    device = helper.device;
    local = await connect(access.token, helper.endpoint);
    client = await connect(access.token);
    const changes = [];
    let cursor = { after: 0 };
    while (cursor) {
      const page = await call(client, 'project_changes', {
        projectId,
        ...cursor,
      });
      assert.ok(page.changes.length);
      changes.push(...page.changes);
      cursor = page.next;
      assert.ok(changes.length <= 7);
    }
    assert.deepEqual(
      changes.map((c) => c.revision),
      [1, 2, 3, 4, 5, 6, 7],
    );
    assert.ok(
      changes.every((c) =>
        c.records.some(
          (r) =>
            r.collection === 'groups' && r.id === 'g' && r.action === 'change',
        ),
      ),
    );
    const measure = (channel) =>
      call(channel, 'estimate', {
        projectId,
        name: 'coverage',
        compute: 'device',
      });
    const first = await measure(local);
    assert.equal(first.modelSync, 'snapshot');
    assert.equal(first.data.total, 3005);
    for (const [start, channel] of [
      [7, client],
      [11, local],
    ]) {
      for (let i = start; i < start + 4; i++) await add(i);
      const next = await measure(channel);
      assert.equal(next.modelSync, legacy ? 'snapshot' : 'changes');
      assert.equal(next.data.total, 3000 + ids.length);
      assert.equal(next.revision, start + 4);
    }
    await save(15, {
      name: 'takeoff.create',
      payload: { id: 'co', kind: 'change-order', name: 'Change' },
    });
    const owned = Array.from({ length: 200 }, () => uuid());
    await save(16, {
      name: 'batch',
      takeoffId: 'co',
      payload: { commands: owned.map((id, i) => trace(id, i)) },
    });
    const added = uuid();
    const old = await save(17, { ...trace(added), takeoffId: 'co' });
    const row = old.sync.changes[0].changes.records.find(
      (record) => record.collection === 'takeoffs',
    );
    assert.deepEqual(row.after.owned.geometries, [...owned, added]);
    const current = await pilot.api(base + '?after=17', 'GET', undefined, 200, {
      ...compact,
      'x-bluewing-members-v2': '1',
    });
    assert.equal(current.changes[0].format, 'members/2');
    assert.ok(JSON.stringify(current.changes).length < 1500);
    for (const channel of [client, local])
      assert.equal((await measure(channel)).revision, 18);
    const live = await pilot.api(base);
    assert.deepEqual(live.snapshot.groups.g.geometryIds.slice(3000), ids);
    console.log(
      'Six revisions',
      { original, optimized },
      'verified replay, redo, history, remote and local',
      legacy ? 'legacy snapshots' : 'helper deltas',
    );
  }
} finally {
  await client?.close();
  await local?.close();
  device?.kill();
  if (credential) await pilot.revoke(credential);
  await pilot.signout();
}
