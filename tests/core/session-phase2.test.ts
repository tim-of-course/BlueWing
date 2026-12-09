import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandRegistry } from '../../src/core/commands';
import {
  consumeStorageChanges,
  MergeConflictError,
  ProjectSession,
} from '../../src/core/session';
import type {
  BranchWrite,
  CommandCall,
  PersistencePort,
  Project,
} from '../../src/core/types';
import { recordChanges } from '../../src/platform/storage-model';
import type { Statement } from '../../src/platform/storage-model';
import { NativeStorage } from '../../src/platform/storage';
import { BrowserStorage } from '../../src/platform/browser-storage';
import { fixture } from '../fixtures/quantity-project';

const dispatch = (
  session: ProjectSession,
  call: CommandCall,
  branch?: string,
) => {
  const observation = session.observation;
  if (branch === undefined)
    return session.dispatch({ ...observation, ...call });
  const info = session.branches.find((b) => b.name === branch);
  assert.ok(info);
  return session.dispatch({
    ...observation,
    ...call,
    branch,
    expectedRevision: info.revision,
  });
};
function example(name: string): Record<string, unknown> {
  const payload = commandRegistry.find((c) => c.name === name)?.examples[0]
    ?.payload;
  assert.ok(payload && typeof payload === 'object');
  return { ...payload };
}
const mark = (note: string): CommandCall => ({
  name: 'review.mark',
  payload: {
    id: 'mark',
    target: { kind: 'geometry', id: 'line' },
    status: 'question',
    note,
  },
});
const opening = (height: number): CommandCall => ({
  name: 'opening.put',
  payload: { ...example('opening.put'), height },
});
const detailed: CommandCall[] = [
  {
    name: 'geometry.put',
    payload: {
      id: 'line',
      name: 'Line',
      sheetId: 's',
      kind: 'path',
      points: [
        { x: 0, y: 0 },
        { x: 40, y: 0 },
      ],
    },
  },
  { name: 'wall.put', payload: { ...example('wall.put'), geometryId: 'line' } },
  { name: 'header.put', payload: example('header.put') },
  { name: 'level.put', payload: example('level.put') },
  {
    name: 'placement.put',
    payload: { ...example('placement.put'), sheetId: 's' },
  },
  opening(6),
  {
    name: 'opening.put',
    payload: {
      ...example('opening.put'),
      id: 'untouched-opening',
      distance: 25,
    },
  },
  {
    name: 'snippet.put',
    payload: {
      id: 'untouched-snippet',
      name: 'Detail',
      sheetId: 's',
      bounds: { x: 0, y: 0, width: 50, height: 50 },
      sources: [],
      geometryIds: ['line'],
      annotations: [],
      note: '',
    },
  },
  mark('Original'),
];
const memory: PersistencePort = { save: () => Promise.resolve() };

for (const takeoffId of ['main', 'phase']) {
  void test(`sparse ${takeoffId} checkpoints, undo and stale edits preserve nested records`, async () => {
    let writes: BranchWrite[] = [];
    const persistence = {
      ...memory,
      saveBranches(batch: BranchWrite[]) {
        writes = structuredClone(batch);
        return Promise.resolve();
      },
    };
    const session = new ProjectSession(fixture(), persistence);
    if (takeoffId === 'phase')
      await dispatch(session, {
        name: 'takeoff.create',
        payload: { id: 'phase', name: 'Phase', kind: 'phase' },
      });
    const scoped = (commands: CommandCall[]): CommandCall => ({
      name: 'batch',
      takeoffId,
      payload: { commands },
    });
    await dispatch(session, scoped(detailed));
    const scope = (p: Project) =>
      takeoffId === 'main' ? p : p.takeoffs[takeoffId];
    const original = scope(session.project);
    await dispatch(session, {
      name: 'branch.start',
      payload: { name: 'detail' },
    });
    await dispatch(session, scoped([opening(7), mark('Edited')]), 'detail');
    const edited = scope((await session.branchView('detail')).session.project);
    await dispatch(session, { name: 'history.undo' }, 'detail');
    assert.deepEqual(
      scope((await session.branchView('detail')).session.project)?.construction,
      original?.construction,
    );
    assert.deepEqual(
      scope((await session.branchView('detail')).session.project)?.review,
      original?.review,
    );
    await dispatch(session, { name: 'history.redo' }, 'detail');
    await session.flushBranches();
    const checkpoint = JSON.stringify(writes[0]?.checkpoint);
    assert.doesNotMatch(checkpoint, /untouched-opening|untouched-snippet/);
    assert.match(checkpoint, /"collection":"openings"/);
    assert.match(checkpoint, /"collection":"marks"/);
    const liveMark = {
      name: 'level.put',
      payload: { id: 'live-level', name: 'Live level', elevation: 10 },
    };
    await dispatch(session, scoped([liveMark]));
    const reopened = new ProjectSession(session.project, memory);
    reopened.restoreBranches([JSON.parse(checkpoint)]);
    await dispatch(reopened, { name: 'branch.merge' }, 'detail');
    const merged = scope(reopened.project);
    assert.deepEqual(merged?.review, edited?.review);
    assert.deepEqual(
      merged?.construction?.openings,
      edited?.construction?.openings,
    );
    assert.deepEqual(
      merged?.construction?.headers,
      original?.construction?.headers,
    );
    assert.deepEqual(
      merged?.construction?.placements,
      original?.construction?.placements,
    );
    assert.equal(merged?.construction?.levels['live-level']?.elevation, 10);
    await dispatch(reopened, { name: 'history.undo' });
    assert.deepEqual(scope(reopened.project)?.review, original?.review);
    const observed = reopened.observation;
    await dispatch(reopened, scoped([opening(5)]));
    await reopened.dispatch({ ...observed, ...scoped([mark('Stale edit')]) });
    assert.equal(
      scope(reopened.project)?.construction?.openings['opening-1']?.height,
      5,
    );
    assert.equal(
      scope(reopened.project)?.review?.marks.mark?.note,
      'Stale edit',
    );
  });
}

void test('legacy whole-extension checkpoints restore, malformed nested deltas are skipped', async () => {
  const legacy = {
    version: 1,
    name: 'legacy',
    revision: 1,
    baseRevision: 0,
    edits: 1,
    log: [],
    changes: {
      beforeName: 'Job',
      afterName: 'Job',
      records: [],
      construction: {
        after: {
          levels: { floor: { id: 'floor', name: 'Floor', elevation: 7 } },
          openings: {},
          headers: {},
          placements: {},
        },
      },
      review: { after: { marks: {}, snippets: {} } },
    },
  };
  const session = new ProjectSession(fixture(), memory);
  session.restoreBranches([legacy]);
  const { session: head } = await session.branchView('legacy');
  assert.equal(head.project.construction?.levels.floor?.elevation, 7);
  assert.deepEqual(head.project.review, { marks: {}, snippets: {} });
  const row = {
    collection: 'levels',
    id: 'floor',
    after: { id: 'floor', name: 'Floor', elevation: 7 },
  };
  const delta = { before: false, after: true, records: [row] };
  for (const construction of [
    { before: false, after: true, records: {} },
    { ...delta, before: 'false' },
    { ...delta, typo: 1 },
    { ...delta, records: [row, row] },
    { ...delta, records: [{ ...row, collection: 'marks' }] },
    {
      ...delta,
      records: [{ ...row, after: { ...row.after, elevation: '7' } }],
    },
    { ...delta, records: [{ ...row, before: row.after }] },
    { ...delta, records: [{ ...row, id: 'wrong-id' }] },
    ...['__proto__', 'constructor', 'prototype'].flatMap((key) => [
      { ...delta, records: [{ ...row, id: key }] },
      { ...delta, records: [{ ...row, collection: key }] },
      { ...delta, records: [{ ...row, after: { ...row.after, [key]: {} } }] },
      { ...delta, [key]: {} },
    ]),
  ]) {
    session.restoreBranches([
      {
        ...legacy,
        version: 2,
        name: 'bad',
        changes: {
          beforeName: 'Job',
          afterName: 'Job',
          records: [],
          construction,
        },
      },
    ]);
    assert.deepEqual(
      session.branches.map((b) => b.name),
      ['legacy'],
    );
  }
});

for (const takeoffId of ['main', 'phase']) {
  void test(`deleting the whole ${takeoffId === 'main' ? 'review extension' : 'phase'} after a sparse mark edit preserves the merge conflict on reload`, async () => {
    let checkpoint: object | null = null;
    const source = new ProjectSession(fixture(), {
      ...memory,
      saveBranches(writes) {
        checkpoint = writes[0]?.checkpoint ?? null;
        return Promise.resolve();
      },
    });
    if (takeoffId === 'phase')
      await dispatch(source, {
        name: 'takeoff.create',
        payload: { id: 'phase', name: 'Phase', kind: 'phase' },
      });
    await dispatch(source, {
      name: 'batch',
      takeoffId,
      payload: { commands: detailed },
    });
    const base = source.project;
    await dispatch(source, {
      name: 'branch.start',
      payload: { name: 'inspect' },
    });
    await dispatch(source, { ...mark('Branch edit'), takeoffId }, 'inspect');
    const head = (await source.branchView('inspect')).session.project;
    await source.flushBranches();
    if (takeoffId === 'phase')
      await dispatch(source, {
        name: 'takeoff.delete',
        payload: { id: 'phase' },
      });
    else await dispatch(source, { name: 'history.undo' });
    const live = source.project;
    const path = takeoffId === 'phase' ? ['takeoffs', 'phase'] : ['review'];
    const legacy = {
      version: 1,
      name: 'legacy',
      revision: 1,
      baseRevision: base.revision,
      edits: 1,
      log: [],
      changes: {
        beforeName: base.name,
        afterName: head.name,
        ...(takeoffId === 'main'
          ? { records: [], review: { before: base.review, after: head.review } }
          : {
              records: [
                {
                  collection: 'takeoffs',
                  id: 'phase',
                  before: base.takeoffs.phase,
                  after: head.takeoffs.phase,
                },
              ],
            }),
      },
    };
    const reopened = new ProjectSession(live, memory);
    reopened.restoreBranches([checkpoint, legacy]);
    for (const branch of ['inspect', 'legacy']) {
      const diff = (await dispatch(reopened, { name: 'branch.diff' }, branch))
        .data as {
        mergeable: boolean;
        conflicts: {
          path: string[];
          base: unknown;
          incoming: unknown;
          live: unknown;
        }[];
      };
      assert.equal(diff.mergeable, false);
      const conflict = diff.conflicts.find(
        (c) => c.path.join('.') === path.join('.'),
      );
      assert.ok(conflict);
      assert.equal(conflict.live, undefined);
      const value = (side: unknown) =>
        takeoffId === 'phase'
          ? (side as { review: Project['review'] }).review
          : (side as Project['review']);
      assert.equal(value(conflict.base)?.marks.mark?.note, 'Original');
      assert.equal(value(conflict.incoming)?.marks.mark?.note, 'Branch edit');
      // Only version 1 saved an untouched sibling that disappeared from live.
      assert.equal(
        !!value(conflict.incoming)?.snippets['untouched-snippet'],
        branch === 'legacy',
      );
      await assert.rejects(
        dispatch(reopened, { name: 'branch.merge' }, branch),
        MergeConflictError,
      );
      assert.deepEqual(reopened.project, live);
    }
  });
}

void test('prepared records match full storage diffs, bind both project copies and the receiver, and expire on failure', async () => {
  const persisted: { before: Project; after: Project }[] = [];
  let fail = false;
  let count = 0;
  const persistence: PersistencePort = {
    save(before, after) {
      persisted.push({ before, after });
      if (fail) return Promise.reject(new Error('disk full'));
      assert.equal(consumeStorageChanges(before, after, memory), undefined);
      assert.equal(
        consumeStorageChanges({ ...before }, after, persistence),
        undefined,
      );
      const rows = consumeStorageChanges(before, after, persistence);
      assert.deepEqual(rows, recordChanges(before, after));
      assert.equal(
        consumeStorageChanges(before, after, persistence),
        undefined,
      );
      count++;
      return Promise.resolve();
    },
  };
  const session = new ProjectSession(fixture(), persistence);
  const call = (c: CommandCall) => dispatch(session, c);
  await call({ name: 'batch', payload: { commands: detailed } });
  await call({ name: 'history.undo' });
  await call({ name: 'history.redo' });
  await call({ name: 'geometry.delete', payload: { id: 'line' } });
  await call({ name: 'history.undo' });
  const observation = session.observation;
  await call(mark('Later review'));
  await session.dispatch({ ...observation, ...opening(5) });
  await call({ name: 'branch.start', payload: { name: 'merge' } });
  await dispatch(session, mark('Merged'), 'merge');
  await dispatch(session, { name: 'branch.merge' }, 'merge');
  fail = true;
  await assert.rejects(call(opening(6)), /disk full/);
  const rejected = persisted.at(-1);
  assert.ok(rejected);
  assert.equal(
    consumeStorageChanges(rejected.before, rejected.after, persistence),
    undefined,
  );
  fail = false;
  const noHistory = new ProjectSession(session.project, persistence, 0);
  await dispatch(noHistory, opening(6));
  assert.equal(noHistory.canUndo, false);
  assert.equal(count, 9);
});

void test('built-in saves emit identical individual rows and complete extension values through edits, travel and merge', async () => {
  type Row = ReturnType<typeof recordChanges>[number];
  const nativeRows: Row[] = [];
  const browserRows: Row[] = [];
  const native = new NativeStorage((_command, args) => {
    for (const statement of args?.statements as Statement[]) {
      if (!statement.sql.includes('records')) continue;
      const [collection, id, json] = statement.params;
      assert.ok(typeof collection === 'string' && typeof id === 'string');
      nativeRows.push({
        collection,
        id,
        value:
          typeof json === 'string' ? (JSON.parse(json) as unknown) : undefined,
      });
    }
    return Promise.resolve(undefined as never);
  });
  const browser = new BrowserStorage();
  const old = fixture();
  // Capture the IndexedDB requests at the transaction boundary. The guarded
  // platform suite separately exercises real transactions across browser engines.
  let metadata = { id: old.id, revision: old.revision };
  const request = (result?: unknown) => {
    const req = { result, onsuccess: () => {} };
    queueMicrotask(() => {
      req.onsuccess();
    });
    return req;
  };
  const change = (key: string[], value?: unknown) => {
    const [, collection, id] = key;
    assert.ok(collection && id);
    browserRows.push({ collection, id, value });
    return request();
  };
  Object.defineProperty(browser, 'database', {
    value: {
      transaction() {
        const transaction = {
          oncomplete: () => {},
          objectStore(name: string) {
            return name === 'projects'
              ? {
                  get: () => request({ project: metadata }),
                  put: (row: { project: typeof metadata }) => {
                    metadata = row.project;
                    return request();
                  },
                }
              : {
                  put: (value: unknown, key: string[]) => change(key, value),
                  delete: (key: string[]) => change(key),
                };
          },
        };
        setTimeout(() => {
          transaction.oncomplete();
        }, 0);
        return transaction;
      },
    },
  });
  for (const [adapter, rows] of [
    [native, nativeRows],
    [browser, browserRows],
  ] as const) {
    const session = new ProjectSession(old, adapter);
    const actions: CommandCall[] = [
      { name: 'level.put', payload: { id: 'one', name: 'One', elevation: 0 } },
      { name: 'level.put', payload: { id: 'two', name: 'Two', elevation: 12 } },
      {
        name: 'review.mark',
        payload: {
          id: 'check',
          target: { kind: 'geometry', id: 'g' },
          status: 'question',
          note: 'Check',
        },
      },
      { name: 'geometry.delete', payload: { id: 'g' } },
      { name: 'history.undo' },
      { name: 'history.redo' },
    ];
    const check = async (call: CommandCall, branch?: string) => {
      const before = session.project;
      rows.length = 0;
      await dispatch(session, call, branch);
      assert.deepEqual(
        rows.filter((r) => r.collection !== 'branches'),
        recordChanges(before, session.project),
      );
    };
    const stringify = JSON.stringify;
    let untouchedComparisons = 0;
    for (const action of actions) {
      const history = action.name.startsWith('history.');
      JSON.stringify = new Proxy(stringify, {
        apply(target, receiver: unknown, args: [unknown]) {
          const [item] = args;
          if (
            item &&
            typeof item === 'object' &&
            'geometryKinds' in item &&
            'id' in item &&
            item.id === 'tee'
          )
            untouchedComparisons++;
          return Reflect.apply(target, receiver, args);
        },
      });
      const before = session.project;
      rows.length = 0;
      try {
        await dispatch(session, action);
      } finally {
        JSON.stringify = stringify;
      }
      if (history) assert.equal(untouchedComparisons, 0, action.name);
      else assert.ok(untouchedComparisons <= 2, action.name);
      untouchedComparisons = 0;
      assert.deepEqual(rows, recordChanges(before, session.project));
    }
    const stale = session.observation;
    await check({ name: 'notes.write', payload: { markdown: 'Concurrent' } });
    const before = session.project;
    rows.length = 0;
    await session.dispatch({
      ...stale,
      name: 'level.delete',
      payload: { id: 'two' },
    });
    assert.deepEqual(rows, recordChanges(before, session.project));
    await dispatch(session, {
      name: 'branch.start',
      payload: { name: 'part' },
    });
    await dispatch(
      session,
      { name: 'level.delete', payload: { id: 'one' } },
      'part',
    );
    await check({ name: 'branch.merge' }, 'part');
    assert.deepEqual(rows.at(-1), {
      collection: 'branches',
      id: 'part',
      value: undefined,
    });
    rows.length = 0;
    const original = adapter.save.bind(adapter);
    adapter.save = (previous, next, branches) => {
      const sheet = next.sheets.s;
      assert.ok(sheet);
      sheet.name = 'Adapter edit';
      return original(previous, next, branches);
    };
    await dispatch(session, {
      name: 'notes.write',
      payload: { markdown: 'New note' },
    });
    assert.deepEqual(
      rows.map((row) => [row.collection, row.id]),
      [
        ['sheets', 's'],
        ['extensions', 'notes'],
      ],
    );
    assert.equal(session.project.sheets.s?.name, old.sheets.s?.name);
  }
});
