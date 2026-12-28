import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  changesBetween,
  ProjectConflictError,
  ProjectSession,
  type RevisionChange,
} from '../../src/core/session';
import type { Project } from '../../src/core/types';
import { fixture } from '../fixtures/quantity-project';

class Replica extends ProjectSession {
  receive(delta: RevisionChange[] | Project) {
    this.synchronize(delta);
  }
}
function serialized<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function journal(session: ProjectSession): RevisionChange {
  const change = session.lastChange;
  assert.ok(change);
  return serialized(change);
}

void test('hosted catch-up keeps calculations only across explicit metadata edits', async () => {
  const head = new ProjectSession(fixture());
  async function commit(name: string, payload?: unknown) {
    await head.dispatchWithoutProject({ ...head.observation, name, payload });
    return journal(head);
  }
  const create = await commit('takeoff.create', {
    id: 'co',
    kind: 'change-order',
    name: 'Original',
  });
  const replica = new Replica(head.project);
  const main = replica.calculation;
  const other = replica.calculationFor('co');
  replica.receive([
    create, // Already applied, so its invalidation must be ignored.
    await commit('project.rename', { name: 'New project name' }),
    await commit('history.undo'),
    await commit('history.redo'),
  ]);
  assert.equal(replica.calculation, main);
  assert.equal(replica.calculationFor('co'), other);

  replica.receive([
    await commit('notes.write', { markdown: 'First' }),
    await commit('takeoff.rename', { id: 'co', name: 'Revised' }),
    await commit('notes.write', { markdown: 'Last' }),
  ]);
  assert.notEqual(replica.calculation, main);
  assert.equal(replica.calculationFor('co').context?.name, 'Revised');
  assert.deepEqual(replica.calculationFor('co'), head.calculationFor('co'));
});

void test('legacy journals and replacement snapshots invalidate hosted calculations', async () => {
  const head = new ProjectSession(fixture());
  const replica = new Replica(head.project);
  const initial = replica.calculation;
  await head.dispatchWithoutProject({
    ...head.observation,
    name: 'group.members',
    payload: { id: 'group', geometryIds: [] },
  });
  const legacy = journal(head);
  Reflect.deleteProperty(legacy.changes, 'calculationChanged');
  replica.receive([legacy]);
  const cleared = replica.calculation;
  assert.notEqual(cleared, initial);
  assert.deepEqual(cleared, head.calculation);
  await head.dispatchWithoutProject({
    ...head.observation,
    name: 'history.undo',
  });
  replica.receive(head.project);
  assert.notEqual(replica.calculation, cleared);
  assert.deepEqual(replica.calculation, initial);
});

void test('hosted edits and one-revision sync reuse only untouched immutable geometry', async () => {
  const initial = fixture();
  const head = new ProjectSession(initial);
  const replica = new Replica(initial);
  const oldView = head.workspaceView();
  const oldReplica = replica.workspaceView();
  const send = (commands: object[]) =>
    head.dispatchWithoutProject({
      ...head.observation,
      name: 'batch',
      takeoffId: 'main',
      payload: { commands },
    });
  const add = {
    name: 'geometry.put',
    payload: { ...initial.geometries.g, id: 'new' },
  };
  const join = {
    name: 'group.updateMembers',
    payload: { id: 'group', add: ['new'] },
  };
  await send([add, join]);
  const added = head.workspaceView();
  assert.equal(oldView.geometries.g, added.geometries.g);
  assert.deepEqual(oldView.groups.group?.geometryIds, ['g']);
  assert.deepEqual(added.groups.group?.geometryIds, ['g', 'new']);
  const first = journal(head);
  replica.receive([first]);
  assert.deepEqual(replica.project, head.project);
  assert.equal(replica.workspaceView().geometries.g, oldReplica.geometries.g);
  assert.ok(Object.isFrozen(replica.workspaceView().geometries.new?.points));

  const move = {
    name: 'geometry.move',
    payload: { ids: ['new', 'new'], dx: 1, dy: 2 },
  };
  await assert.rejects(
    send([move, { name: 'geometry.move', payload: { ids: 42 } }]),
    { index: 1 },
  );
  assert.deepEqual(head.project, replica.project);
  await send([move, move]);
  assert.equal(head.workspaceView().geometries.g, oldView.geometries.g);
  assert.deepEqual(added.geometries.new?.points, [{ x: 0, y: 0 }]);
  assert.deepEqual(head.project.geometries.new?.points, [{ x: 2, y: 4 }]);
  const second = journal(head);
  const last = replica.workspaceView();
  assert.throws(() => {
    replica.receive([second, { ...second, revision: 4 }]);
  }, /Missing/);
  assert.equal(replica.workspaceView().geometries, last.geometries);
  replica.receive([first, second]);
  assert.deepEqual(replica.project, head.project);
  assert.equal(replica.workspaceView().geometries.g, oldReplica.geometries.g);
  assert.deepEqual(last.geometries.new?.points, [{ x: 0, y: 0 }]);
  const copy = replica.project;
  copy.geometries.g?.points.pop();
  assert.deepEqual(replica.project, head.project);
});

void test('20 pinned heads can merge independently after other edits with small journal entries', async () => {
  const base = fixture();
  const ledger = new ProjectSession(base);
  const replica = new Replica(base);
  const changes: RevisionChange[] = [];
  const patches = await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const head = new ProjectSession(base);
      await head.dispatchWithoutProject({
        ...head.observation,
        name: 'geometry.put',
        payload: {
          id: 'agent-' + String(i),
          sheetId: 's',
          name: 'Fixture',
          kind: 'count',
          points: [{ x: i, y: 5 }],
        },
      });
      const patch = serialized(changesBetween(base, head.project));
      assert.equal(patch.records.length, 1);
      return patch;
    }),
  );
  await ledger.dispatch({
    ...ledger.observation,
    name: 'project.rename',
    payload: { name: 'Job B' },
  });
  changes.push(journal(ledger));
  for (const patch of patches) {
    assert.equal(await ledger.mergeChanges(patch, 'agent'), true);
    changes.push(journal(ledger));
  }
  assert.equal(ledger.project.name, 'Job B');
  assert.equal(
    Object.keys(ledger.project.geometries).length,
    Object.keys(base.geometries).length + 20,
  );
  assert.throws(() => {
    replica.receive(changes.slice(1));
  }, /Missing/);
  replica.receive(changes);
  replica.receive(changes);
  assert.deepEqual(replica.project, ledger.project);
  const first = patches[0];
  assert.ok(first);
  assert.equal(await ledger.mergeChanges(first, 'agent'), false);
});

void test('server journal survives eviction, including undo, redo and stale edit detection', async () => {
  const base = fixture();
  const initial = new ProjectSession(base);
  const old = initial.observation;
  const edit = {
    name: 'project.rename',
    payload: { name: 'One' },
    historyActor: 'Tim',
  };
  await initial.dispatch({ ...old, ...edit });
  const log = [journal(initial)];
  await initial.dispatch({ ...initial.observation, name: 'history.undo' });
  log.push(journal(initial));
  const restored = new ProjectSession(initial.project);
  restored.restoreHistory(log);
  assert.deepEqual(restored.history, initial.history);
  await restored.dispatch({ ...restored.observation, name: 'history.redo' });
  log.push(journal(restored));
  const woken = new ProjectSession(restored.project);
  woken.restoreHistory(log);
  assert.deepEqual(woken.history, restored.history);
  assert.equal(woken.history.undo[0]?.origin, 'Tim');
  await assert.rejects(
    woken.dispatch({
      ...old,
      name: 'project.rename',
      payload: { name: 'Two' },
    }),
    ProjectConflictError,
  );
  const result = await woken.dispatch({
    ...old,
    name: 'notes.write',
    payload: { markdown: 'A' },
  });
  assert.equal(result.mergedFromRevision, old.expectedRevision);
  assert.equal(woken.project.name, 'One');
  const agent = new ProjectSession(base);
  await agent.dispatch({
    ...old,
    name: 'project.rename',
    payload: { name: 'Two' },
  });
  await assert.rejects(
    woken.mergeChanges(changesBetween(base, agent.project), 'other'),
    ProjectConflictError,
  );
  assert.equal(woken.project.name, 'One');
});
