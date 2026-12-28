import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProject } from '../../src/core/geometry';
import {
  packRevision,
  previousRevision,
  unpackRevision,
  type JournalChange,
} from '../../src/core/membership-delta';
import { ProjectSession, type RevisionChange } from '../../src/core/session';

function source(size = 80) {
  const project = createProject('Membership', 'project');
  project.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'asset',
    pageIndex: 0,
    width: 612,
    height: 396,
  };
  const geometryIds = Array.from({ length: size }, (_, index) => {
    const id = 'trace-' + String(index).padStart(6, '0');
    project.geometries[id] = {
      id,
      name: 'Count',
      kind: 'count',
      sheetId: 's',
      points: [{ x: index % 120, y: Math.floor(index / 120) }],
    };
    return id;
  });
  project.groups.g = { id: 'g', name: 'Framing', geometryIds };
  return { project, geometryIds };
}
class Replica extends ProjectSession {
  receive(entries: JournalChange[]) {
    this.synchronize(entries);
  }
}
function serialized<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

void test('group membership changes are reversible across changes of direction, deletion, creation and mixed journal formats', async () => {
  const { project, geometryIds: ids } = source();
  const ledger = new ProjectSession(project);
  const first = new Replica(project);
  const entries: JournalChange[] = [];
  const originals: RevisionChange[] = [];
  async function commit(name: string, payload?: Record<string, unknown>) {
    const before = ledger.project;
    await ledger.dispatchWithoutProject({
      ...ledger.observation,
      name,
      payload,
    });
    const change = ledger.lastChange;
    assert.ok(change);
    const copy = structuredClone(change);
    const packed = packRevision(change);
    const entry = serialized(packed);
    assert.deepEqual(change, copy);
    assert.deepEqual(unpackRevision(entry, before), serialized(change));
    assert.deepEqual(
      unpackRevision(entry, ledger.project, true),
      serialized(change),
    );
    assert.deepEqual(entry, serialized(packed));
    entries.push(entry);
    originals.push(serialized(change));
    first.receive([entry]);
    assert.deepEqual(serialized(first.project), serialized(ledger.project));
    return entry;
  }
  const set = (geometryIds: string[]) =>
    commit('group.members', { id: 'g', geometryIds });
  assert.ok('format' in (await set(ids.slice(0, -1))));
  await set(ids);
  await set(ids.slice(3));
  await set(ids);
  await set(ids.filter((_, i) => i !== 34 && i !== 41));
  await set(ids);
  await commit('history.undo');
  await commit('history.redo');
  await commit('group.put', { id: 'g', name: 'Panels', geometryIds: ids });
  assert.ok(!('format' in (await commit('group.delete', { id: 'g' }))));
  await commit('group.put', {
    id: 'g',
    name: 'New',
    geometryIds: ids.slice(1),
  });
  await set(ids);
  assert.ok(!('format' in (await set([...ids].reverse()))));
  await set([...ids].reverse().slice(11));
  await commit('history.undo');
  const scratch = ledger.project;
  const restored = [...entries]
    .reverse()
    .map((entry) => previousRevision(entry, scratch))
    .reverse();
  assert.deepEqual(restored, originals);
  assert.deepEqual(scratch.groups, project.groups);
  const cold = new ProjectSession(ledger.project);
  cold.restoreHistory(restored);
  assert.deepEqual(cold.history, ledger.history);
  assert.deepEqual(cold.changesSince(entries.length - 1), originals.slice(-1));
  cold.retainHistory(3);
  assert.throws(() => cold.changesSince(entries.length - 4), /retained/);
  const late = new Replica(project);
  late.receive(entries.slice(0, 3));
  late.receive(entries);
  late.receive(entries);
  assert.deepEqual(serialized(late.project), serialized(ledger.project));
});

void test('a one-member edit scales with changed IDs, validates its base and leaves tiny changes untouched', async () => {
  for (const size of [6, 3000]) {
    const { project, geometryIds: ids } = source(size);
    const ledger = new ProjectSession(project);
    const remove = ids[Math.floor(ids.length / 2)];
    assert.ok(remove);
    await ledger.dispatchWithoutProject({
      ...ledger.observation,
      name: 'group.updateMembers',
      payload: { id: 'g', remove: [remove] },
    });
    const entry = ledger.lastChange;
    assert.ok(entry);
    const packed = packRevision(entry);
    if (size === 6) {
      assert.equal(packed, entry);
      continue;
    }
    assert.ok('format' in packed);
    assert.ok(JSON.stringify(packed).length < 650);
    assert.equal(packed.expandedLength, JSON.stringify(entry).length);
    const other = structuredClone(project.groups);
    const group = other.g;
    assert.ok(group);
    group.geometryIds.reverse();
    assert.throws(
      () => unpackRevision(packed, { ...project, groups: other }),
      /does not match/,
    );
    assert.throws(
      () => unpackRevision({ ...packed, revision: 2 }, project),
      /Unexpected/,
    );
    assert.throws(
      () => unpackRevision({ ...packed, spans: [[0, 0.5, 2998.5]] }, project),
      /does not match/,
    );
    assert.throws(
      () => unpackRevision(packed, { ...project, groups: {} }),
      /does not match/,
    );
  }
});

void test('ownership deltas preserve mixed group edits, order, history and the v1 wire format', async () => {
  const { project, geometryIds } = source(2000);
  project.takeoffs.co = {
    id: 'co',
    name: 'Change',
    kind: 'change-order',
    mainTakeoffId: 'main',
    owned: { geometries: geometryIds, groups: ['g'] },
  };
  const ledger = new ProjectSession(project);
  const replica = new Replica(project);
  const entries: JournalChange[] = [];
  const changes: RevisionChange[] = [];
  for (const name of ['geometry.delete', 'history.undo', 'history.redo']) {
    const before = ledger.project;
    await ledger.dispatchWithoutProject({
      ...ledger.observation,
      takeoffId: 'co',
      name,
      ...(name === 'geometry.delete'
        ? { payload: { id: geometryIds[990] } }
        : {}),
    });
    const change = ledger.lastChange;
    assert.ok(change);
    const old = serialized(packRevision(change, true));
    assert.ok('format' in old && old.format === 'members/1');
    assert.equal(
      JSON.stringify(unpackRevision(old, before)),
      JSON.stringify(change),
    );
    const packed = serialized(packRevision(change, 2));
    assert.ok('format' in packed && packed.format === 'members/2');
    assert.ok(JSON.stringify(packed).length < 1500);
    assert.equal(
      JSON.stringify(unpackRevision(packed, before)),
      JSON.stringify(change),
    );
    const wrong = structuredClone(before);
    wrong.takeoffs.co?.owned.geometries?.reverse();
    assert.throws(() => unpackRevision(packed, wrong), /does not match/);
    assert.throws(() => {
      replica.receive([{ ...packed, checksum: packed.checksum ^ 1 }]);
    }, /does not match/);
    assert.deepEqual(replica.project, before);
    replica.receive([packed]);
    assert.equal(
      JSON.stringify(replica.project),
      JSON.stringify(ledger.project),
    );
    entries.unshift(packed);
    changes.unshift(serialized(change));
  }
  const base = ledger.project;
  assert.deepEqual(
    entries.map((entry) => previousRevision(entry, base)),
    changes,
  );
  assert.deepEqual(base.takeoffs, project.takeoffs);
});
