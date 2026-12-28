import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import {
  MergeConflictError,
  ProjectConflictError,
  ProjectSession,
} from '../../src/core/session';
import type {
  BranchWrite,
  CommandCall,
  Geometry,
  PersistencePort,
  Project,
} from '../../src/core/types';
import { fixture } from '../fixtures/quantity-project';

function harness(project: Project = fixture(), historyLimit = 50) {
  const saves: { after: Project; branches: BranchWrite[] | undefined }[] = [];
  const writes: BranchWrite[] = [];
  const checkpoints = new Map<string, object>();
  const store = (branches: BranchWrite[]) => {
    for (const { name, checkpoint } of branches)
      if (checkpoint === null) checkpoints.delete(name);
      else
        checkpoints.set(name, JSON.parse(JSON.stringify(checkpoint)) as object);
  };
  const persistence: PersistencePort = {
    save: (_before, after, branches) => {
      saves.push({ after, branches });
      store(branches ?? []);
      return Promise.resolve();
    },
    saveBranches: (branches) => {
      writes.push(...branches);
      store(branches);
      return Promise.resolve();
    },
  };
  const session = new ProjectSession(project, persistence, historyLimit);
  return {
    session,
    saves,
    writes,
    checkpoints,
    persistence,
    live: (call: CommandCall) =>
      session.dispatch({ ...session.observation, ...call }),
    on: (branch: string, call: CommandCall, target = session) =>
      target.dispatch({
        projectId: target.observation.projectId,
        expectedRevision:
          target.branches.find((entry) => entry.name === branch)?.revision ??
          -1,
        ...call,
        branch,
      }),
  };
}
function trace(id: string): Geometry {
  return {
    id,
    name: id,
    sheetId: 's',
    kind: 'count',
    points: [{ x: 1, y: 1 }],
  };
}

void test('stale edits merge with later edits to other fields as one undo step', async () => {
  const { session, live } = harness();
  const members = () => session.project.groups.group?.geometryIds;
  const observed = session.observation;
  await live({ name: 'geometry.put', payload: trace('h') });
  await live({
    name: 'group.members',
    payload: { id: 'group', geometryIds: ['g', 'h'] },
  });
  const result = await session.dispatch({
    ...observed,
    name: 'batch',
    payload: {
      commands: [
        { name: 'geometry.put', payload: trace('k') },
        {
          name: 'group.members',
          payload: { id: 'group', geometryIds: ['g', 'k'] },
        },
      ],
    },
  });
  assert.equal(result.mergedFromRevision, 0);
  assert.equal(session.project.revision, 3);
  assert.deepEqual(members(), ['g', 'h', 'k']);
  await live({ name: 'history.undo' });
  assert.deepEqual(members(), ['g', 'h']);
  assert.equal(session.project.geometries.k, undefined);

  // Identical changes are already applied.
  const repeat = await session.dispatch({
    ...observed,
    name: 'geometry.put',
    payload: trace('h'),
  });
  assert.equal(repeat.changed, false);
  assert.equal(session.project.revision, 4);
});

void test('stale edits that conflict or no longer apply are rejected', async () => {
  const { session, live } = harness();
  const observed = session.observation;
  await live({
    name: 'group.put',
    payload: { id: 'group', name: 'Live name', geometryIds: ['g'] },
  });
  const error = await session
    .dispatch({
      ...observed,
      name: 'group.put',
      payload: { id: 'group', name: 'Agent name', geometryIds: ['g'] },
    })
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof ProjectConflictError);
  assert.match(error.message, /Stale expectedRevision 0.*groups\.group\.name/);
  assert.deepEqual(error.conflicts, [
    {
      path: ['groups', 'group', 'name'],
      base: 'Ceiling',
      incoming: 'Agent name',
      live: 'Live name',
    },
  ]);
  await live({ name: 'geometry.put', payload: trace('h') });
  await assert.rejects(
    session.dispatch({
      ...observed,
      name: 'geometry.move',
      payload: { ids: ['h'], dx: 1, dy: 0 },
    }),
    (caught: unknown) =>
      caught instanceof ProjectConflictError &&
      /failed against revision 0/.test(caught.message),
  );
  // The merged result must still be a valid project.
  const sawTrace = session.observation;
  await live({ name: 'geometry.delete', payload: { id: 'h' } });
  await assert.rejects(
    session.dispatch({
      ...sawTrace,
      name: 'group.members',
      payload: { id: 'group', geometryIds: ['g', 'h'] },
    }),
    (caught: unknown) =>
      caught instanceof ProjectConflictError &&
      /invalid project/.test(caught.message),
  );
  await assert.rejects(
    session.dispatch({
      ...observed,
      name: 'project.rename',
      payload: { name: 'Too new' },
      expectedRevision: 99,
    }),
    /Stale expectedRevision 99/,
  );
  assert.equal(session.project.name, 'Quantity contract');

  const short = harness(fixture(), 2);
  for (const name of ['One', 'Two', 'Three'])
    await short.live({ name: 'project.rename', payload: { name } });
  await assert.rejects(
    short.session.dispatch({
      ...short.session.observation,
      expectedRevision: 0,
      name: 'geometry.put',
      payload: trace('old'),
    }),
    /Reread the records you are editing at revision 3/,
  );
});

void test('branch edits stay private until merge, which saves one undo step', async () => {
  const { session, live, on, saves, checkpoints } = harness();
  const started = await live({
    name: 'branch.start',
    payload: { name: 'framing' },
  });
  assert.deepEqual(started.data, {
    name: 'framing',
    revision: 0,
    baseRevision: 0,
    liveRevision: 0,
    edits: 0,
    unsavedEdits: 0,
  });
  assert.ok(checkpoints.has('framing'));
  await on('framing', {
    name: 'group.put',
    payload: { id: 'walls', name: 'Walls', geometryIds: ['g'] },
  });
  const assigned = await on('framing', {
    name: 'assignment.put',
    payload: {
      id: 'b',
      groupId: 'walls',
      recipeId: 'tee',
      inputs: {},
      allowances: {},
    },
  });
  assert.deepEqual(
    { revision: assigned.branch?.revision, edits: assigned.branch?.edits },
    { revision: 2, edits: 2 },
  );
  const read = await on('framing', { name: 'project.inspect' });
  assert.ok((read.data as Project).groups.walls);
  assert.equal(session.project.groups.walls, undefined);
  assert.equal(saves.length, 0);

  await live({ name: 'project.rename', payload: { name: 'Live name' } });
  const diff = (await on('framing', { name: 'branch.diff' })).data as {
    mergeable: boolean;
    conflicts: unknown[];
    changes: { path: string[]; change: string }[];
    liveRevision: number;
    quantityChanges: { materialId: string; delta: number }[];
  };
  assert.equal(diff.mergeable, true);
  assert.equal(diff.liveRevision, 1);
  assert.deepEqual(diff.conflicts, []);
  const changes = diff.changes.map(
    ({ path, change }) => `${path.join('.')} ${change}`,
  );
  for (const expected of ['assignments.b added', 'groups.walls added'])
    assert.ok(changes.includes(expected), expected);
  assert.ok(diff.quantityChanges.some((change) => change.delta > 0));

  const merged = await on('framing', { name: 'branch.merge' });
  assert.equal(merged.changed, true);
  assert.equal(merged.branch, undefined);
  assert.equal(session.project.revision, 2);
  assert.equal(session.project.name, 'Live name');
  const accepted = session.project;
  assert.ok(accepted.groups.walls && accepted.assignments.b);
  assert.deepEqual(saves.at(-1)?.branches, [
    { name: 'framing', checkpoint: null },
  ]);
  assert.equal(checkpoints.has('framing'), false);
  assert.deepEqual(session.branches, []);
  assert.deepEqual(session.history.undo.at(-1), {
    label: 'branch.merge',
    origin: 'ui',
  });
  await live({ name: 'history.undo' });
  assert.equal(session.project.groups.walls, undefined);
  assert.equal(session.project.name, 'Live name');
});

void test('merge conflicts save nothing; rebase keeps branch values', async () => {
  const { session, live, on } = harness();
  await live({ name: 'branch.start', payload: { name: 'a' } });
  await on('a', { name: 'project.rename', payload: { name: 'Branch name' } });
  await on('a', { name: 'geometry.put', payload: trace('h') });
  await live({ name: 'project.rename', payload: { name: 'Live name' } });
  await live({ name: 'geometry.put', payload: trace('k') });
  const error = await on('a', { name: 'branch.merge' }).catch(
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof MergeConflictError);
  assert.equal(error.code, 'MERGE_CONFLICT');
  assert.deepEqual(error.conflicts, [
    {
      path: ['name'],
      base: 'Quantity contract',
      incoming: 'Branch name',
      live: 'Live name',
    },
  ]);
  assert.equal(session.project.revision, 2);
  assert.equal(session.branches.length, 1);

  const rebased = await on('a', { name: 'branch.rebase' });
  assert.deepEqual((rebased.data as { conflicts: unknown }).conflicts, [
    {
      path: ['name'],
      base: 'Quantity contract',
      incoming: 'Branch name',
      live: 'Live name',
    },
  ]);
  assert.deepEqual(
    {
      baseRevision: rebased.branch?.baseRevision,
      revision: rebased.branch?.revision,
    },
    { baseRevision: 2, revision: 3 },
  );
  const head = (await on('a', { name: 'project.inspect' })).data as Project;
  assert.equal(head.name, 'Branch name');
  assert.ok(head.geometries.h && head.geometries.k);
  await assert.rejects(on('a', { name: 'history.undo' }), /Nothing to undo/);
  await on('a', { name: 'branch.merge' });
  assert.equal(session.project.name, 'Branch name');
  assert.ok(session.project.geometries.h && session.project.geometries.k);
});

void test('diff and scoped previews reuse warm calculations; diff replies isolate cached results and use fresh metadata', async () => {
  const { session, live, on } = harness();
  await live({
    name: 'takeoff.create',
    payload: { id: 'phase', name: 'Phase', kind: 'phase' },
  });
  await live({ name: 'branch.start', payload: { name: 'warm' } });
  await on('warm', { name: 'assignment.delete', payload: { id: 'a' } });
  const head = (await session.branchView('warm')).session;
  for (const id of ['main', 'phase']) {
    session.calculationFor(id);
    head.calculationFor(id);
  }
  const diff = async (id: string) =>
    (await on('warm', { name: 'branch.diff', takeoffId: id })).data as {
      changes: { path: string[] }[];
      quantityChanges?: { delta: number }[];
      unsavedEdits: number;
      liveRevision: number;
      conflicts: unknown[];
      mergeable: boolean;
    };
  const freeze = Object.freeze;
  let calculations = 0;
  Object.freeze = new Proxy(freeze, {
    apply(target, receiver: unknown, args: [unknown]) {
      const [value] = args;
      if (
        value &&
        typeof value === 'object' &&
        'totals' in value &&
        'model' in value
      )
        calculations++;
      return Reflect.apply(target, receiver, args) as unknown;
    },
  });
  try {
    const first = await diff('main');
    const expected = structuredClone(first);
    assert.ok(first.quantityChanges);
    assert.ok(first.quantityChanges.some(({ delta }) => delta < 0));
    first.quantityChanges.length = 0;
    first.changes[0]?.path.push('altered');
    first.conflicts.push('altered');
    await session.flushBranches();
    assert.deepEqual(await diff('main'), { ...expected, unsavedEdits: 0 });
    assert.deepEqual((await diff('phase')).quantityChanges, []);
    const preview = await live({
      name: 'preview',
      takeoffId: 'phase',
      payload: {
        commands: [{ name: 'notes.write', payload: { markdown: 'Temporary' } }],
      },
    });
    assert.deepEqual(preview.quantityChanges, []);
    assert.deepEqual({ calculations }, { calculations: 0 });

    await live({ name: 'notes.write', payload: { markdown: 'Live' } });
    const divergent = await diff('main');
    assert.equal(divergent.liveRevision, 2);
    assert.ok(calculations > 0);
    const once = calculations;
    assert.deepEqual(await diff('main'), divergent);
    assert.equal(calculations, once);
    await on('warm', { name: 'branch.rebase' });
    await on('warm', { name: 'takeoff.delete', payload: { id: 'phase' } });
    const removed = await diff('phase');
    assert.equal(removed.mergeable, true);
    assert.equal(removed.quantityChanges, undefined);
  } finally {
    Object.freeze = freeze;
  }
});

void test('branches support undo, batches and previews and reject misuse', async () => {
  const { session, live, on } = harness();
  await live({ name: 'branch.start', payload: { name: 'b' } });
  await on('b', {
    name: 'batch',
    payload: {
      commands: [
        { name: 'geometry.put', payload: trace('h') },
        { name: 'project.rename', payload: { name: 'Branch' } },
      ],
    },
  });
  await on('b', { name: 'history.undo' });
  const undone = (await on('b', { name: 'project.inspect' })).data as Project;
  assert.equal(undone.geometries.h, undefined);
  await on('b', { name: 'history.redo' });
  const preview = await on('b', {
    name: 'preview',
    payload: {
      commands: [{ name: 'project.rename', payload: { name: 'Preview' } }],
    },
  });
  assert.equal(preview.project.name, 'Preview');
  assert.equal(preview.branch?.revision, 3);
  const log = (await on('b', { name: 'branch.log' })).data as {
    entries: { revision: number; command: string; commands?: string[] }[];
    omitted: number;
  };
  assert.deepEqual(
    log.entries.map(({ revision, command, commands }) => ({
      revision,
      command,
      ...(commands ? { commands } : {}),
    })),
    [
      {
        revision: 1,
        command: 'batch',
        commands: ['geometry.put', 'project.rename'],
      },
      { revision: 2, command: 'history.undo' },
      { revision: 3, command: 'history.redo' },
    ],
  );
  assert.equal(log.omitted, 0);
  assert.equal(session.project.revision, 0);
  assert.equal(session.project.name, 'Quantity contract');

  await assert.rejects(
    on('b', {
      name: 'batch',
      payload: { commands: [{ name: 'branch.merge' }] },
    }),
    /session control/,
  );
  await assert.rejects(
    on('b', { name: 'branch.start', payload: { name: 'c' } }),
    /without the branch request field/,
  );
  await assert.rejects(live({ name: 'branch.log' }), /needs the branch/);
  await assert.rejects(on('missing', { name: 'project.inspect' }), /Unknown/);
  await assert.rejects(
    live({ name: 'branch.start', payload: { name: 'b' } }),
    /already exists/,
  );
  await assert.rejects(
    live({ name: 'branch.start', payload: { name: '../x' } }),
    /Branch names/,
  );
  await assert.rejects(
    session.dispatch({
      ...session.observation,
      expectedRevision: 9,
      name: 'project.rename',
      payload: { name: 'Stale branch' },
      branch: 'b',
    }),
    ProjectConflictError,
  );
  await on('b', { name: 'branch.discard' });
  assert.deepEqual(session.branches, []);
});

void test('checkpoints save every ten edits and restore onto the reopened project', async () => {
  const { session, live, on, writes, checkpoints } = harness();
  await live({ name: 'branch.start', payload: { name: 'c' } });
  for (let index = 0; index < 11; index++)
    await on('c', {
      name: 'geometry.put',
      payload: trace(`p${String(index)}`),
    });
  assert.deepEqual(
    writes.map((write) => write.name),
    ['c', 'c'],
  );
  const unsaved = () => session.branches[0]?.unsavedEdits;
  assert.equal(unsaved(), 1);
  await session.flushBranches();
  assert.equal(unsaved(), 0);
  await live({ name: 'project.rename', payload: { name: 'After crash' } });

  const reopened = harness(session.project);
  reopened.session.restoreBranches([
    ...checkpoints.values(),
    { version: 1, name: 'broken' },
    {
      version: 1,
      name: 'nulls',
      revision: 0,
      baseRevision: 0,
      edits: 0,
      log: [],
      changes: { beforeName: 'a', afterName: 'a', records: [null] },
    },
  ]);
  // Live changed after the checkpoint, so reloading advances the revision.
  assert.deepEqual(reopened.session.branches, [
    {
      name: 'c',
      revision: 12,
      baseRevision: 0,
      liveRevision: 1,
      edits: 11,
      unsavedEdits: 0,
    },
  ]);
  const head = (await reopened.on('c', { name: 'project.inspect' }))
    .data as Project;
  assert.ok(head.geometries.p10);
  assert.equal(head.name, 'After crash');
  await reopened.on('c', { name: 'branch.merge' });
  assert.ok(reopened.session.project.geometries.p0);
  assert.equal(reopened.session.project.name, 'After crash');
});

void test('new branches share only deeply frozen live records', async () => {
  const { live, session, on } = harness();
  const original = session.workspaceView().geometries.g;
  assert.ok(original);
  for (const name of ['a', 'b']) {
    await live({ name: 'branch.start', payload: { name } });
    const head = (await session.branchView(name)).session;
    assert.ok(head instanceof ProjectSession);
    assert.equal(head.workspaceView().geometries.g, original);
  }
  assert.throws(() => original.points.push({ x: 1, y: 2 }), TypeError);
  await on('a', { name: 'geometry.put', payload: trace('g') });
  assert.deepEqual(session.project.geometries.g, original);
  assert.deepEqual(
    (await session.branchView('b')).session.project.geometries.g,
    original,
  );
});

void test('rotating twelve branches drops calculations but keeps revisions and undo', async () => {
  const { session, live, on, writes } = harness();
  const names = Array.from({ length: 12 }, (_, i) => String(i));
  const calculate = async (name: string) => {
    const view = await session.branchView(name);
    return view.session.calculationFor(view.session.mainTakeoffId);
  };
  await live({ name: 'branch.start', payload: { name: '0' } });
  await on('0', { name: 'geometry.put', payload: trace('private') });
  const before = await calculate('0');
  const observed = (await session.branchView('0')).session.observation;
  for (const name of names.slice(1)) {
    await live({ name: 'branch.start', payload: { name } });
    await calculate(name);
  }
  await live({ name: 'notes.write', payload: { markdown: 'Live edit' } });
  const after = await calculate('0');
  assert.notEqual(after, before);
  assert.deepEqual(after, before);
  await session.dispatch({ ...observed, branch: '0', name: 'history.undo' });
  // One more write saved the edit when eight newer branches were in use.
  assert.equal(writes.length, names.length + 1);
  assert.equal(session.project.geometries.private, undefined);
  assert.equal(
    (await session.branchView('1')).session.project.geometries.private,
    undefined,
  );
});

void test('a crash loses edits from at most the eight branches used last', async () => {
  const { session, live, on, checkpoints, persistence } = harness();
  const names = Array.from({ length: 16 }, (_, i) => `b${String(i)}`);
  for (const name of names)
    await live({ name: 'branch.start', payload: { name } });
  for (const name of names)
    await on(name, { name: 'geometry.put', payload: trace(name) });
  const saved = () =>
    names.filter(
      (name) => (checkpoints.get(name) as { edits: number }).edits === 1,
    );
  assert.deepEqual(saved(), names.slice(0, 8));
  // They stay loaded, so undo still works and the revision has not moved.
  assert.equal(session.branches[0]?.revision, 1);
  await on('b0', { name: 'history.undo' });

  // A crash during a save, or a failed one, keeps the previous checkpoint.
  const before = structuredClone([...checkpoints]);
  const save = persistence.saveBranches?.bind(persistence);
  assert.ok(save);
  persistence.saveBranches = () => Promise.reject(new Error('disk full'));
  await on('b1', { name: 'geometry.put', payload: trace('again') });
  await assert.rejects(session.flushBranches(), /disk full/);
  assert.deepEqual([...checkpoints], before);
  persistence.saveBranches = save;
  await session.flushBranches();
  assert.ok(session.branches.every((branch) => branch.unsavedEdits === 0));
  assert.deepEqual(
    names.map((name) => (checkpoints.get(name) as { edits: number }).edits),
    [2, 2, ...names.slice(2).map(() => 1)],
  );
});

void test('a branch keeps copies of only the records it changed', async () => {
  const { session, live, on } = harness();
  await live({ name: 'geometry.put', payload: trace('h') });
  await live({ name: 'branch.start', payload: { name: 'a' } });
  const records = async () => {
    const { session: head } = await session.branchView('a');
    assert.ok(head instanceof ProjectSession);
    return head.workspaceView().geometries;
  };
  const shared = session.workspaceView().geometries;
  // This command edits a private copy of the whole project.
  await on('a', {
    name: 'batch',
    payload: {
      commands: [
        {
          name: 'level.put',
          payload: { id: 'l', name: 'Level', elevation: 1 },
        },
        { name: 'geometry.move', payload: { ids: ['h'], dx: 1, dy: 0 } },
      ],
    },
  });
  assert.equal((await records()).g, shared.g);
  assert.equal((await records()).h?.points[0]?.x, 2);
  assert.equal(shared.h?.points[0]?.x, 1);
  await on('a', { name: 'branch.rebase' });
  assert.equal((await records()).g, shared.g);
  assert.equal((await records()).h?.points[0]?.x, 2);
});

void test('failed eviction checkpoint keeps the unsaved branch and its history', async () => {
  const { live, on, persistence, session } = harness();
  const save = persistence.saveBranches?.bind(persistence);
  assert.ok(save);
  await live({ name: 'branch.start', payload: { name: 'dirty' } });
  await on('dirty', { name: 'geometry.put', payload: trace('private') });
  let failed = false;
  persistence.saveBranches = (writes) => {
    if (writes[0]?.name !== 'dirty') return save(writes);
    failed = true;
    return Promise.reject(new Error('disk full'));
  };
  for (let i = 0; i < 16; i++)
    await live({ name: 'branch.start', payload: { name: String(i) } });
  assert.ok(failed);
  assert.ok(
    (await session.branchView('dirty')).session.project.geometries.private,
  );
  await on('dirty', { name: 'history.undo' });
});

void test('branches beyond sixteen unload to checkpoints and reload on use', async () => {
  const { live, on, checkpoints } = harness();
  for (let index = 0; index < 17; index++) {
    const name = `u${String(index)}`;
    await live({ name: 'branch.start', payload: { name } });
    await on(name, { name: 'geometry.put', payload: trace(name) });
  }
  const unloaded = checkpoints.get('u0') as {
    changes: { records: { collection: string; id: string }[] };
  };
  assert.ok(
    unloaded.changes.records.some(
      (record) => record.collection === 'geometries' && record.id === 'u0',
    ),
  );
  const head = (await on('u0', { name: 'project.inspect' })).data as Project;
  assert.ok(head.geometries.u0);
  assert.equal(head.geometries.u1, undefined);
  // Unloading keeps the work but not its undo history.
  await assert.rejects(on('u0', { name: 'history.undo' }), /Nothing to undo/);
});

void test('clean eviction skips writes but a reload onto a later live revision must be checkpointed', async () => {
  const { live, on, writes, session, checkpoints } = harness();
  const start = (name: string) =>
    live({ name: 'branch.start', payload: { name } });
  for (let index = 0; index < 17; index++) await start(String(index));
  assert.deepEqual(
    writes.map((w) => w.name),
    Array.from({ length: 17 }, (_, i) => String(i)),
  );
  await on('0', { name: 'project.inspect' });
  assert.equal(writes.length, 17);
  await live({ name: 'notes.write', payload: { markdown: 'Live edit' } });
  await on('1', { name: 'project.inspect' });
  const advanced = session.branches.find((b) => b.name === '1');
  assert.equal(advanced?.revision, 1);
  assert.equal(advanced.unsavedEdits, 0);
  for (let index = 0; index < 16; index++) await start('new' + String(index));
  const saved = checkpoints.get('1') as {
    revision: number;
    baseRevision: number;
  };
  assert.deepEqual([saved.revision, saved.baseRevision], [1, 1]);
  assert.equal(writes.filter((w) => w.name === '1').length, 2);
  await live({ name: 'notes.write', payload: { markdown: 'Another edit' } });
  assert.equal(
    (await on('1', { name: 'project.inspect' })).branch?.revision,
    2,
  );
});

void test('merges that would break references are refused until the branch is fixed', async () => {
  const { session, live, on, checkpoints } = harness();
  await live({ name: 'branch.start', payload: { name: 'd' } });
  await on('d', {
    name: 'assignment.put',
    payload: {
      id: 'd1',
      groupId: 'group',
      recipeId: 'tee',
      inputs: {},
      allowances: {},
    },
  });
  await live({ name: 'group.delete', payload: { id: 'group' } });
  const diff = (await on('d', { name: 'branch.diff' })).data as {
    mergeable: boolean;
    invalid: string;
  };
  assert.equal(diff.mergeable, false);
  assert.match(diff.invalid, /Group/);
  await assert.rejects(
    on('d', { name: 'branch.merge' }),
    (caught: unknown) =>
      caught instanceof MergeConflictError &&
      /invalid project/.test(caught.message),
  );
  await session.flushBranches();

  const reopened = harness(session.project);
  reopened.session.restoreBranches([...checkpoints.values()]);
  await reopened.on('d', { name: 'project.inspect' });
  assert.match(reopened.session.branches[0]?.problem ?? '', /does not fit/);
  for (let i = 0; i < 2; i++) {
    const restoredDiff = (await reopened.on('d', { name: 'branch.diff' }))
      .data as typeof diff & { quantityChanges?: unknown };
    assert.equal(restoredDiff.invalid, diff.invalid);
    assert.equal(restoredDiff.mergeable, false);
    assert.equal(restoredDiff.quantityChanges, undefined);
  }
  await assert.rejects(
    reopened.on('d', { name: 'project.rename', payload: { name: 'X' } }),
    /does not fit the current project/,
  );
  await reopened.on('d', { name: 'assignment.delete', payload: { id: 'd1' } });
  assert.equal(reopened.session.branches[0]?.problem, undefined);
  const merged = await reopened.on('d', { name: 'branch.merge' });
  assert.equal(merged.changed, false);
  assert.deepEqual(reopened.session.branches, []);
});

void test('a reloaded branch takes in live edits, keeps its conflicts and advances its revision', async () => {
  const { session, live, on, checkpoints } = harness();
  await live({
    name: 'takeoff.create',
    payload: { id: 'phase', name: 'Phase', kind: 'phase' },
  });
  await live({ name: 'branch.start', payload: { name: 'r' } });
  await on('r', {
    name: 'takeoff.rename',
    payload: { id: 'phase', name: 'Renamed' },
  });
  await on('r', { name: 'notes.write', payload: { markdown: 'Branch' } });
  const observed = session.branches[0]?.revision ?? -1;
  await live({
    name: 'geometry.put',
    takeoffId: 'phase',
    payload: trace('t'),
  });
  await live({ name: 'notes.write', payload: { markdown: 'Live' } });
  await session.flushBranches();

  const reopened = harness(session.project);
  reopened.session.restoreBranches([...checkpoints.values()]);
  assert.equal(reopened.session.branches[0]?.revision, observed + 1);
  await assert.rejects(
    reopened.session.dispatch({
      ...reopened.session.observation,
      expectedRevision: observed,
      name: 'notes.write',
      payload: { markdown: 'Late' },
      branch: 'r',
    }),
    ProjectConflictError,
  );
  const head = (await reopened.on('r', { name: 'project.inspect' }))
    .data as Project;
  assert.equal(head.notes, 'Branch');
  const diff = async () =>
    (await reopened.on('r', { name: 'branch.diff' })).data as {
      conflicts: {
        path: string[];
        base?: unknown;
        incoming: unknown;
        live: unknown;
      }[];
      mergeable: boolean;
      quantityChanges?: unknown;
    };
  const first = await diff();
  assert.equal(first.mergeable, false);
  assert.equal(first.quantityChanges, undefined);
  assert.deepEqual(first.conflicts, [
    { path: ['notes'], base: undefined, incoming: 'Branch', live: 'Live' },
  ]);
  first.conflicts[0]?.path.push('tampered');
  assert.deepEqual((await diff()).conflicts[0]?.path, ['notes']);
  // The live trace stays in its phase rather than falling to Main.
  assert.deepEqual(
    [head.takeoffs.phase?.name, head.takeoffs.phase?.owned.geometries],
    ['Renamed', ['t']],
  );
  await assert.rejects(
    reopened.on('r', { name: 'branch.merge' }),
    (caught: unknown) =>
      caught instanceof MergeConflictError &&
      caught.conflicts.map((c) => c.path.join('.')).join() === 'notes' &&
      caught.branch.revision === observed + 1,
  );
});

void test('rebase keeps live drawing in a phase the branch deleted', async () => {
  const { session, live, on } = harness();
  await live({
    name: 'takeoff.create',
    payload: { id: 'phase', name: 'Phase', kind: 'phase' },
  });
  await live({ name: 'branch.start', payload: { name: 'x' } });
  await on('x', { name: 'takeoff.delete', payload: { id: 'phase' } });
  await live({
    name: 'geometry.put',
    takeoffId: 'phase',
    payload: trace('t'),
  });
  const rebased = (await on('x', { name: 'branch.rebase' })).data as {
    conflicts: { path: string[] }[];
  };
  assert.deepEqual(
    rebased.conflicts.map((conflict) => conflict.path),
    [['takeoffs', 'phase']],
  );
  await on('x', { name: 'branch.merge' });
  assert.deepEqual(session.project.takeoffs.phase?.owned.geometries, ['t']);
});

void test('a reused branch name does not accept requests meant for the earlier branch', async () => {
  const { session, live, on } = harness();
  await live({ name: 'branch.start', payload: { name: 'b' } });
  await on('b', { name: 'project.rename', payload: { name: 'First' } });
  const late = {
    ...session.observation,
    expectedRevision: 1,
    name: 'branch.merge',
    branch: 'b',
  };
  await on('b', { name: 'branch.discard' });
  await live({ name: 'branch.start', payload: { name: 'b' } });
  assert.equal(session.branches[0]?.revision, 2);
  await on('b', { name: 'project.rename', payload: { name: 'Second' } });
  await assert.rejects(session.dispatch(late), ProjectConflictError);
  assert.equal(session.project.name, 'Quantity contract');
});

void test('flush checkpoints all dirty branches atomically and retries the entire batch', async () => {
  const { session, live, on, persistence, checkpoints } = harness();
  for (const name of ['a', 'b']) {
    await live({ name: 'branch.start', payload: { name } });
    await on(name, { name: 'geometry.put', payload: trace(name) });
  }
  const save = persistence.saveBranches?.bind(persistence);
  assert.ok(save);
  const batches: string[][] = [];
  let fail = true;
  persistence.saveBranches = (writes) => {
    batches.push(writes.map(({ name }) => name));
    return fail ? Promise.reject(new Error('disk full')) : save(writes);
  };
  await assert.rejects(session.flushBranches(), {
    message: 'Branch edits were not saved for a, b: disk full',
  });
  assert.deepEqual(
    session.branches.map((branch) => [branch.name, branch.unsavedEdits]),
    [
      ['a', 1],
      ['b', 1],
    ],
  );
  assert.equal((checkpoints.get('b') as { edits: number }).edits, 0);
  fail = false;
  await session.flushBranches();
  await session.flushBranches();
  assert.deepEqual(batches, [
    ['a', 'b'],
    ['a', 'b'],
  ]);
  assert.deepEqual(
    session.branches.map(({ unsavedEdits }) => unsavedEdits),
    [0, 0],
  );
  for (const name of ['a', 'b'])
    assert.equal((checkpoints.get(name) as { edits: number }).edits, 1);
});

void test('an idle branch edit is saved within a minute', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { session, live, on, checkpoints } = harness();
    const unsaved = () => session.branches[0]?.unsavedEdits;
    await live({ name: 'branch.start', payload: { name: 'i' } });
    await on('i', { name: 'geometry.put', payload: trace('i') });
    assert.equal(unsaved(), 1);
    mock.timers.tick(60_000);
    await session.branchView('i');
    assert.equal(unsaved(), 0);
    assert.equal((checkpoints.get('i') as { edits: number }).edits, 1);
  } finally {
    mock.timers.reset();
  }
});

void test('a branch saves its takeoff selection and forgets a takeoff that no longer exists', async () => {
  const { session, live, on, checkpoints } = harness();
  await live({ name: 'branch.start', payload: { name: 's' } });
  await on('s', {
    name: 'takeoff.create',
    payload: { id: 'phase', name: 'Phase', kind: 'phase' },
  });
  await session.selectBranchTakeoff('s', 'phase');
  assert.equal(
    (checkpoints.get('s') as { takeoffId?: string }).takeoffId,
    'phase',
  );
  await on('s', { name: 'history.undo' });
  assert.equal((await session.branchView('s')).takeoffId, undefined);
  assert.equal(session.branches[0]?.takeoffId, undefined);
});

void test('stale category colors that differ only by capitalization do not merge', async () => {
  const { session, live } = harness();
  const observed = session.observation;
  await live({
    name: 'project.category.put',
    payload: { name: 'Test Red', color: '#aa0000' },
  });
  await assert.rejects(
    session.dispatch({
      ...observed,
      name: 'project.category.put',
      payload: { name: 'test red', color: '#bb0000' },
    }),
    /invalid project: Category .+ has two colors/,
  );
});
