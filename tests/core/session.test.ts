import { companySizes } from '../../src/core/standard-sizes';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { inspectQuantities } from '../../src/core/calculations';
import { ProjectConflictError, ProjectSession } from '../../src/core/session';
import { validateProject } from '../../src/core/commands';
import type { CommandCall, Project } from '../../src/core/types';

function project(): Project {
  return {
    takeoffs: {
      main: {
        id: 'main',
        name: 'Main',
        kind: 'main',
        owned: {},
      },
    },
    annotations: {},
    formatVersion: 10,
    allowSpecialOrderStuds: true,
    standardSizes: companySizes(),
    id: 'project',
    name: 'Original',
    revision: 0,
    sheets: {},
    geometries: {},
    groups: {},
    recipes: {},
    assignments: {},
  };
}
function request(session: ProjectSession, call: CommandCall) {
  return {
    ...call,
    ...session.observation,
    origin: 'cli',
  };
}
function fixture(historyLimit = 50) {
  const saves: { before: Project; after: Project }[] = [];
  let fail = false;
  const session = new ProjectSession(
    project(),
    {
      save: (before, after) => {
        if (fail) return Promise.reject(new Error('disk full'));
        saves.push({ before, after });
        return Promise.resolve();
      },
    },
    historyLimit,
  );
  return {
    session,
    saves,
    fail: (value: boolean) => {
      fail = value;
    },
  };
}

async function countProjectClones(operation: () => Promise<unknown>) {
  const clone = globalThis.structuredClone;
  let count = 0;
  globalThis.structuredClone = (value, options) => {
    if (value && typeof value === 'object' && 'formatVersion' in value) count++;
    return clone(value, options);
  };
  try {
    await operation();
    return count;
  } finally {
    globalThis.structuredClone = clone;
  }
}

void test('save precedes publication, snapshots and submitted requests are isolated', async () => {
  let release: (() => void) | undefined;
  const saving = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = new ProjectSession(project(), { save: () => saving });
  const published: string[] = [];
  session.subscribe((next) => {
    published.push(next.name);
    next.name = 'tampered';
  });
  const call = request(session, {
    name: 'project.rename',
    payload: { name: 'Saved' },
  });
  const operation = session.dispatch(call);
  call.payload = { name: 'Changed after submission' };
  await Promise.resolve();
  assert.equal(session.project.name, 'Original');
  assert.deepEqual(session.observation, {
    projectId: 'project',
    expectedRevision: 0,
  });
  assert.deepEqual(published, []);
  release?.();
  await operation;
  assert.equal(session.project.name, 'Saved');
  assert.deepEqual(session.observation, {
    projectId: 'project',
    expectedRevision: 1,
  });
  assert.deepEqual(published, ['Saved']);
  const snapshot = session.project;
  snapshot.name = 'tampered';
  assert.equal(session.project.name, 'Saved');
  const observation = session.observation;
  observation.projectId = 'tampered';
  observation.expectedRevision = 500;
  assert.deepEqual(session.observation, {
    projectId: 'project',
    expectedRevision: 1,
  });
});

void test('an unchecked session must validate untouched paths before saving a move', async () => {
  const initial = project();
  initial.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'pdf',
    pageIndex: 0,
    width: 100,
    height: 100,
  };
  initial.geometries.a = {
    id: 'a',
    name: 'A',
    sheetId: 's',
    kind: 'path',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  };
  initial.geometries.b = {
    ...initial.geometries.a,
    id: 'b',
    points: [{ x: 0, y: 0 }],
  };
  const session = new ProjectSession(
    initial,
    { save: () => assert.fail('invalid project saved') },
    50,
    false,
  );
  await assert.rejects(
    session.dispatch(
      request(session, {
        name: 'geometry.move',
        payload: { ids: ['a'], dx: 2, dy: 0 },
      }),
    ),
    /path requires at least 2 points/,
  );
  assert.deepEqual(session.project, initial);
  assert.equal(session.canUndo, false);
});

void test('path edits and history preserve immutable snapshots until save succeeds', async () => {
  const initial = project();
  initial.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'pdf',
    pageIndex: 0,
    width: 100,
    height: 100,
  };
  const path = (id: string) => ({
    id,
    name: id,
    sheetId: 's',
    kind: 'path' as const,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
  });
  initial.geometries.a = path('a');
  let save = Promise.resolve();
  const session = new ProjectSession(initial, {
    acceptsFrozenProjects: true,
    save: (before, after) => {
      assert.ok(Object.isFrozen(before.geometries.a?.points));
      assert.ok(Object.isFrozen(after.takeoffs.main?.owned));
      return save;
    },
  });
  const send = (name: string, payload = {}) =>
    session.dispatch(request(session, { name, payload }));
  const first = session.workspaceView();
  assert.throws(() => {
    validateProject({ ...first, sheets: {} }, true);
  }, /Sheet not found: s/);
  assert.throws(() => {
    validateProject(
      { ...first, geometries: { other: first.geometries.a } },
      true,
    );
  }, /Invalid geometries record id/);
  const malformed = Object.freeze({ ...path('a'), points: [{ x: 0, y: 0 }] });
  assert.throws(() => {
    validateProject({ ...first, geometries: { a: malformed } }, true);
  }, /path requires at least 2 points/);
  const result = await send('batch', {
    commands: [{ name: 'geometry.put', payload: path('b') }],
  });
  result.project.geometries.a?.points.pop();
  assert.equal(first.geometries.a, session.workspaceView().geometries.a);
  assert.deepEqual(first.takeoffs.main?.owned, {});
  const added = session.workspaceView();
  assert.deepEqual(added.takeoffs.main?.owned, {});
  assert.deepEqual(Object.keys(added.geometries), ['a', 'b']);
  assert.equal(session.lastChange?.changes.records.length, 1);
  const move = () => send('geometry.move', { ids: ['a', 'a'], dx: 2, dy: 0 });
  await move();
  assert.equal(session.workspaceView().geometries.b, added.geometries.b);
  assert.deepEqual(added.geometries.a, path('a'));
  await send('history.undo');
  const accepted = session.project;
  const history = session.history;
  let rejectSave: ((error: Error) => void) | undefined;
  save = new Promise<void>((_, reject) => {
    rejectSave = reject;
  });
  const pending = move();
  await Promise.resolve();
  assert.deepEqual(session.project, accepted);
  assert.deepEqual(session.history, history);
  rejectSave?.(new Error('disk full'));
  await assert.rejects(pending, /disk full/);
  assert.deepEqual(session.project, accepted);
  assert.deepEqual(session.history, history);
  save = Promise.resolve();
  await send('history.redo');
  assert.equal(session.project.geometries.a?.points[0]?.x, 2);
  assert.equal(session.workspaceView().geometries.b, added.geometries.b);
});

void test('adapter and subscriber code cannot corrupt accepted state or report a committed edit as failed', async () => {
  const session = new ProjectSession(project(), {
    save: (before, after) => {
      before.name = 'mutated previous';
      after.name = 'mutated next';
      return Promise.resolve();
    },
  });
  session.subscribe(() => {
    throw new Error('broken subscriber');
  });
  let observed = '';
  session.subscribe((next) => {
    observed = next.name;
  });
  await session.dispatch(
    request(session, { name: 'project.rename', payload: { name: 'Accepted' } }),
  );
  assert.equal(session.project.name, 'Accepted');
  assert.equal(observed, 'Accepted');
  assert.equal(session.canUndo, true);
});

void test('queued requests check identity and revision against the latest saved state', async () => {
  const { session, saves } = fixture();
  const first = session.dispatch(
    request(session, { name: 'project.rename', payload: { name: 'First' } }),
  );
  const second = session.dispatch(
    request(session, { name: 'project.rename', payload: { name: 'Stale' } }),
  );
  await first;
  await assert.rejects(second, ProjectConflictError);
  await assert.rejects(
    session.dispatch({
      name: 'project.inspect',
      projectId: 'other',
      expectedRevision: 1,
    }),
    ProjectConflictError,
  );
  assert.equal(saves.length, 1);
  await session.dispatch(
    request(session, { name: 'project.rename', payload: { name: 'Next' } }),
  );
  assert.equal(session.project.revision, 2);
});

void test('save failure preserves state and history including failed undo and redo', async () => {
  const f = fixture();
  f.fail(true);
  await assert.rejects(
    f.session.dispatch(
      request(f.session, {
        name: 'project.rename',
        payload: { name: 'Failed' },
      }),
    ),
    /disk full/,
  );
  assert.equal(f.session.project.name, 'Original');
  assert.equal(f.session.canUndo, false);
  f.fail(false);
  await f.session.dispatch(
    request(f.session, { name: 'project.rename', payload: { name: 'Saved' } }),
  );
  f.fail(true);
  await assert.rejects(
    f.session.dispatch(request(f.session, { name: 'history.undo' })),
    /disk full/,
  );
  assert.equal(f.session.project.revision, 1);
  assert.equal(f.session.canUndo, true);
  assert.equal(f.session.canRedo, false);
  f.fail(false);
  await f.session.dispatch(request(f.session, { name: 'history.undo' }));
  assert.equal(f.session.project.name, 'Original');
  assert.equal(f.session.project.revision, 2);
  f.fail(true);
  await assert.rejects(
    f.session.dispatch(request(f.session, { name: 'history.redo' })),
    /disk full/,
  );
  assert.equal(f.session.canRedo, true);
  assert.equal(f.session.project.name, 'Original');
  f.fail(false);
  await f.session.dispatch(request(f.session, { name: 'history.redo' }));
  assert.equal(f.session.project.name, 'Saved');
  assert.equal(f.session.project.revision, 3);
  assert.deepEqual(
    f.saves.map(({ before, after }) => [before.revision, after.revision]),
    [
      [0, 1],
      [1, 2],
      [2, 3],
    ],
  );
});

void test('batch rollback, final-state validation, and one undo step', async () => {
  const { session, saves } = fixture();
  await assert.rejects(
    session.dispatch(
      request(session, {
        name: 'batch',
        payload: {
          commands: [
            { name: 'project.rename', payload: { name: 'Lost' } },
            { name: 'geometry.delete', payload: { id: 'missing' } },
          ],
        },
      }),
    ),
    /not found/,
  );
  assert.equal(session.project.name, 'Original');
  assert.equal(saves.length, 0);
  await assert.rejects(
    session.dispatch(
      request(session, {
        name: 'batch',
        payload: {
          commands: [
            {
              name: 'project.rename',
              payload: { name: 'Invalid final state' },
            },
            {
              name: 'group.put',
              payload: { id: 'g', name: 'Group', geometryIds: ['missing'] },
            },
          ],
        },
      }),
    ),
    /not found/,
  );
  assert.equal(session.project.name, 'Original');
  assert.equal(saves.length, 0);
  await session.dispatch(
    request(session, {
      name: 'batch',
      payload: {
        commands: [
          {
            name: 'group.put',
            payload: { id: 'g', name: 'Group', geometryIds: ['geom'] },
          },
          {
            name: 'takeoff.rename',
            payload: { id: 'main', name: 'Base takeoff' },
          },
          {
            name: 'geometry.put',
            payload: {
              id: 'geom',
              name: 'Markers',
              sheetId: 's',
              kind: 'count',
              points: [{ x: 0, y: 0 }],
            },
          },
          {
            name: 'sheet.put',
            payload: {
              id: 's',
              name: 'Sheet',
              assetId: 'asset',
              pageIndex: 0,
              width: 100,
              height: 100,
            },
          },
        ],
      },
    }),
  );
  assert.equal(saves.length, 1);
  assert.equal(session.project.revision, 1);
  assert.equal(session.project.takeoffs.main?.name, 'Base takeoff');
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.deepEqual(session.project.groups, {});
  assert.deepEqual(session.project.sheets, {});
  assert.deepEqual(session.project.geometries, {});
  assert.equal(session.project.takeoffs.main.name, 'Main');
  assert.equal(session.canUndo, false);
  await session.dispatch(request(session, { name: 'history.redo' }));
  assert.deepEqual(session.project.groups.g?.geometryIds, ['geom']);
});

void test('preview computes temporary results without saving, publication, revision, or history', async () => {
  const { session, saves } = fixture();
  let notifications = 0;
  session.subscribe(() => {
    notifications++;
  });
  const result = await session.dispatch(
    request(session, {
      name: 'preview',
      payload: {
        commands: [
          { name: 'project.rename', payload: { name: 'Preview' } },
          { name: 'project.inspect' },
        ],
      },
    }),
  );
  assert.equal(result.project.name, 'Preview');
  assert.equal(result.preview, true);
  assert.equal(result.project.revision, 0);
  assert.equal(session.project.name, 'Original');
  assert.equal(saves.length, 0);
  assert.equal(session.canUndo, false);
  assert.equal(notifications, 0);
  await assert.rejects(
    session.dispatch(
      request(session, {
        name: 'batch',
        payload: { commands: [{ name: 'history.undo' }] },
      }),
    ),
    /session control/,
  );
});

void test('history is bounded, carries origin, and fresh edits clear redo', async () => {
  const { session } = fixture(1);
  for (const name of ['One', 'Two'])
    await session.dispatch(
      request(session, { name: 'project.rename', payload: { name } }),
    );
  assert.deepEqual(session.history.undo, [
    { label: 'project.rename', origin: 'cli' },
  ]);
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.equal(session.project.name, 'One');
  assert.equal(session.canUndo, false);
  await session.dispatch(
    request(session, { name: 'project.rename', payload: { name: 'Three' } }),
  );
  assert.equal(session.canRedo, false);
  const reopened = new ProjectSession(session.project, {
    save: () => Promise.resolve(),
  });
  assert.equal(reopened.canUndo, false);
  assert.equal(reopened.canRedo, false);
});

void test('batches use one draft regardless of command count and capture sequential results', async () => {
  for (const count of [1, 10, 100]) {
    const { session, saves } = fixture();
    const commands: CommandCall[] = Array.from({ length: count }, (_, i) => ({
      name: 'sheet.put',
      payload: {
        id: `sheet-${String(i)}`,
        name: 'Sheet',
        assetId: 'asset',
        pageIndex: i,
        width: 100,
        height: 100,
      },
    }));
    const clones = await countProjectClones(() =>
      session.dispatch(
        request(session, { name: 'batch', payload: { commands } }),
      ),
    );
    assert.equal(clones, 4, `project clones for ${String(count)} commands`);
    assert.equal(saves.length, 1);
    assert.equal(Object.keys(session.project.sheets).length, count);
  }

  const { session } = fixture();
  const result = await session.dispatch(
    request(session, {
      name: 'batch',
      payload: {
        commands: [
          { name: 'project.inspect' },
          {
            name: 'group.put',
            payload: { id: 'g', name: 'Before', geometryIds: [] },
          },
          { name: 'group.copy', payload: { id: 'g', newId: 'copy' } },
          {
            name: 'group.put',
            payload: { id: 'copy', name: 'After', geometryIds: [] },
          },
          { name: 'project.rename', payload: { name: 'Renamed' } },
          { name: 'project.inspect' },
        ],
      },
    }),
  );
  const results = result.data as [
    Project,
    null,
    { name: string },
    null,
    null,
    Project,
  ];
  assert.equal(results[0].name, 'Original');
  assert.deepEqual(results[0].groups, {});
  assert.equal(results[2].name, 'Before copy');
  assert.equal(results[5].name, 'Renamed');
  assert.equal(results[5].groups.copy?.name, 'After');
  assert.equal(result.project.revision, 1);
  assert.ok(results[5].groups.copy);
  results[5].groups.copy.name = 'tampered';
  assert.equal(result.project.groups.copy?.name, 'After');
  assert.equal(session.project.groups.copy?.name, 'After');
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.deepEqual(session.project.groups, {});
});

void test('read commands and metadata paths avoid draft copies and retain isolated results', async () => {
  const { session, saves } = fixture();
  const clones = await countProjectClones(async () => {
    assert.equal(session.observation.expectedRevision, 0);
    assert.equal(session.history.undo.length, 0);
    const result = await session.dispatch(
      request(session, { name: 'project.inspect' }),
    );
    const inspected = result.data as Project;
    inspected.name = 'mutated data';
    assert.equal(result.project.name, 'Original');
    result.project.name = 'mutated result';
  });
  assert.equal(clones, 2);
  assert.equal(session.project.name, 'Original');
  assert.equal(saves.length, 0);
  const renameClones = await countProjectClones(() =>
    session.dispatch(
      request(session, {
        name: 'project.rename',
        payload: { name: 'Renamed' },
      }),
    ),
  );
  assert.equal(renameClones, 3);
  assert.equal(session.project.name, 'Renamed');

  await session.dispatch(
    request(session, {
      name: 'takeoff.create',
      payload: { id: 'phase', name: 'Phase A', kind: 'phase' },
    }),
  );
  const inspectPhase = () =>
    session.dispatch(
      request(session, { name: 'quantities.inspect', takeoffId: 'phase' }),
    );
  const initial = await inspectPhase();
  const scopedClones = await countProjectClones(async () => {
    const result = await inspectPhase();
    assert.deepEqual(result.data, initial.data);
    assert.equal(result.changed, false);
    const inspected = result.data as ReturnType<typeof inspectQuantities>;
    assert.equal(inspected.context.name, 'Phase A');
    inspected.context.name = 'mutated phase';
    assert.equal(inspected.coverage.complete, true);
    assert.ok(Reflect.set(inspected.coverage, 'complete', false));
    assert.equal(result.project.takeoffs.phase?.name, 'Phase A');
    assert.equal(result.project.name, 'Renamed');
    result.project.name = 'mutated result';
  });
  assert.equal(scopedClones, 1);
  assert.deepEqual((await inspectPhase()).data, initial.data);
  assert.equal(session.project.name, 'Renamed');
  assert.equal(saves.length, 2);
});

void test('branch edits omit persistence and result clones while retaining history and merge', async () => {
  const { session, saves } = fixture();
  const live = (call: CommandCall) =>
    session.dispatchWithoutProject(request(session, call));
  const started = await live({
    name: 'branch.start',
    payload: { name: 'agent' },
  });
  assert.ok(!('project' in started));
  const { session: head } = await session.branchView('agent');
  const branch = (call: CommandCall) =>
    session.dispatchWithoutProject({
      ...head.observation,
      ...call,
      branch: 'agent',
    });
  const revisions: number[] = [];
  const stop = session.onChange(() => {
    revisions.push(session.observation.expectedRevision);
  });
  const clones = await countProjectClones(async () => {
    assert.equal(session.mainTakeoffId, 'main');
    assert.equal(head.mainTakeoffId, 'main');
    for (const source of [session, head]) {
      assert.equal(source.hasTakeoff('main'), true);
      assert.equal(source.hasTakeoff('constructor'), false);
      assert.equal(source.takeoffInfo('constructor'), undefined);
      const info = source.takeoffInfo('main');
      assert.deepEqual(info, { id: 'main', name: 'Main', kind: 'main' });
      info.name = 'Changed copy';
      assert.equal(source.takeoffName('main'), 'Main');
    }
    const edit = await branch({
      name: 'project.rename',
      payload: { name: 'Branch edit' },
    });
    assert.equal(edit.branch?.revision, 1);
    assert.ok(!('project' in edit));
    const read = await branch({ name: 'takeoff.list' });
    assert.ok(!('project' in read));
    assert.ok(!('project' in (await branch({ name: 'branch.log' }))));
  });
  assert.equal(clones, 0);
  assert.equal(saves.length, 0);
  assert.deepEqual(revisions, []);
  assert.equal(session.project.name, 'Original');
  assert.equal(
    await countProjectClones(() => branch({ name: 'history.undo' })),
    1,
  );
  assert.equal(head.project.name, 'Original');
  assert.equal(
    await countProjectClones(() => branch({ name: 'history.redo' })),
    1,
  );
  assert.equal(head.project.name, 'Branch edit');
  await branch({
    name: 'takeoff.create',
    payload: { id: 'p', name: 'First floor', kind: 'phase' },
  });
  assert.equal(head.takeoffInfo('p')?.kind, 'phase');
  assert.equal(session.hasTakeoff('p'), false);
  await live({ name: 'notes.write', payload: { markdown: 'Live note' } });
  const rebased = await branch({ name: 'branch.rebase' });
  assert.equal(rebased.branch?.revision, 5);
  assert.ok(!('project' in rebased));
  assert.equal(head.project.notes, 'Live note');
  assert.ok(!('project' in (await branch({ name: 'branch.merge' }))));
  assert.equal(session.takeoffName('p'), 'First floor');
  assert.equal(session.project.name, 'Branch edit');
  assert.deepEqual(revisions, [1, 2]);
  stop();
  await live({ name: 'history.undo' });
  assert.equal(session.hasTakeoff('p'), false);
  assert.equal(session.project.notes, 'Live note');
  assert.deepEqual(revisions, [1, 2]);
});

void test('revision notifications skip project copies and snapshot subscribers each get their own', async () => {
  const { session } = fixture();
  const revisions: number[] = [];
  session.onChange(() => {
    throw new Error('Listener failure');
  });
  session.onChange(() => {
    revisions.push(session.observation.expectedRevision);
  });
  const rename = () =>
    request(session, { name: 'project.rename', payload: { name: 'Saved' } });
  assert.equal(
    await countProjectClones(() => session.dispatchWithoutProject(rename())),
    2,
  );
  const snapshots: Project[] = [];
  session.subscribe((snapshot) => {
    snapshots.push(snapshot);
    snapshot.name = 'Edited by first listener';
  });
  session.subscribe((snapshot) => {
    snapshots.push(snapshot);
  });
  const result = await session.dispatch(rename());
  assert.equal(snapshots[1]?.name, 'Saved');
  assert.notEqual(result.project, snapshots[1]);
  result.project.name = 'Edited by caller';
  assert.equal(snapshots[1].name, 'Saved');
  assert.equal(session.project.name, 'Saved');
  const preview = {
    name: 'preview',
    payload: { commands: [{ name: 'notes.read' }] },
  };
  const summary = await session.dispatchWithoutProject(
    request(session, preview),
  );
  assert.equal(summary.preview, true);
  assert.ok(!('project' in summary));
  assert.deepEqual(revisions, [1, 2]);
});

void test('rename history skips unchanged records and extension snapshots', async () => {
  const initial = project();
  initial.construction = {
    openings: {},
    headers: {},
    levels: { floor: { id: 'floor', name: 'Floor', elevation: 0 } },
    placements: {},
  };
  initial.review = { snippets: {}, marks: {} };
  const session = new ProjectSession(initial, {
    save: () => Promise.resolve(),
  });
  const clone = globalThis.structuredClone;
  const stringify = JSON.stringify;
  let reviewCopies = 0;
  let constructionCopies = 0;
  let comparisons = 0;
  globalThis.structuredClone = (value, options) => {
    if (value && typeof value === 'object') {
      if ('snippets' in value && 'marks' in value) reviewCopies++;
      if ('openings' in value && 'levels' in value) constructionCopies++;
    }
    return clone(value, options);
  };
  JSON.stringify = new Proxy(stringify, {
    apply(target, thisArg: unknown, args: unknown[]) {
      comparisons++;
      return Reflect.apply(target, thisArg, args) as string;
    },
  });
  try {
    await session.dispatch(
      request(session, {
        name: 'project.rename',
        payload: { name: 'Renamed' },
      }),
    );
  } finally {
    globalThis.structuredClone = clone;
    JSON.stringify = stringify;
  }
  assert.equal(comparisons, 0);
  assert.equal(reviewCopies, 0);
  // Full validation resolves construction once, then again to validate review.
  assert.equal(constructionCopies, 2);
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.deepEqual(session.project.construction, initial.construction);
  assert.deepEqual(session.project.review, initial.review);
  await session.dispatch(request(session, { name: 'history.redo' }));
  assert.equal(session.project.name, 'Renamed');
});

void test('extension history distinguishes an absent extension from an unchanged one', async () => {
  const initial = project();
  initial.sheets.s = {
    id: 's',
    name: 'Sheet',
    assetId: 'asset',
    pageIndex: 0,
    width: 100,
    height: 100,
  };
  initial.geometries.g = {
    id: 'g',
    name: 'Count',
    sheetId: 's',
    kind: 'count',
    points: [{ x: 0, y: 0 }],
  };
  const session = new ProjectSession(initial, {
    save: () => Promise.resolve(),
  });
  await session.dispatch(
    request(session, {
      name: 'level.put',
      payload: { id: 'floor', name: 'Floor', elevation: 0 },
    }),
  );
  await session.dispatch(
    request(session, { name: 'project.rename', payload: { name: 'Renamed' } }),
  );
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.equal(session.project.name, 'Original');
  assert.equal(session.project.construction?.levels.floor?.elevation, 0);
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.equal(Object.hasOwn(session.project, 'construction'), false);
  await session.dispatch(request(session, { name: 'history.redo' }));
  assert.equal(session.project.construction.levels.floor.elevation, 0);

  await session.dispatch(
    request(session, {
      name: 'review.mark',
      payload: {
        id: 'mark',
        target: { kind: 'geometry', id: 'g' },
        status: 'needs-review',
        note: 'Check',
      },
    }),
  );
  await session.dispatch(
    request(session, {
      name: 'level.put',
      payload: { id: 'floor', name: 'Floor', elevation: 2 },
    }),
  );
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.equal(session.project.review?.marks.mark?.note, 'Check');
  await session.dispatch(request(session, { name: 'history.undo' }));
  assert.equal(Object.hasOwn(session.project, 'review'), false);
  await session.dispatch(request(session, { name: 'history.redo' }));
  assert.equal(session.project.review.marks.mark.note, 'Check');
});
