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
