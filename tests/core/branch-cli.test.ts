import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Application } from '../../src/app/application';
import { dispatchCli } from '../../src/app/cli';
import { createLibrary } from '../../src/core/assemblies';
import { ProjectSession } from '../../src/core/session';
import { importFixture } from '../fixtures/quantity-project';

/** A call is not narrowed by earlier assertions, unlike a property path. */
const live = (app: Application) => app.project;
function fixture() {
  const app = new Application(false);
  app.session = new ProjectSession(importFixture(), {
    save: () => Promise.resolve(),
  });
  const cli = async (
    name: string,
    payload: object = {},
    envelope: object = {},
  ) => {
    const { exitCode, response } = await dispatchCli(
      app,
      [name],
      JSON.stringify({ payload, ...envelope }),
    );
    return { exitCode, response: response as Record<string, unknown> };
  };
  return { app, cli, projectId: app.observe().projectId };
}

void test('CLI branch requests read and edit the branch and report its revision', async () => {
  const { app, cli, projectId } = fixture();
  const started = await cli('branch.start', { name: 'agent-1' }, app.observe());
  assert.equal(started.exitCode, 0);
  assert.equal(started.response.revision, 0);
  assert.equal(
    (started.response.branch as { name: string } | undefined)?.name,
    'agent-1',
  );
  const branch = { branch: 'agent-1', projectId };
  const renamed = await cli(
    'project.rename',
    { name: 'Branch' },
    { ...branch, expectedRevision: 0 },
  );
  assert.equal(renamed.exitCode, 0);
  assert.equal(renamed.response.revision, 1);
  assert.equal(live(app)?.name, 'Quantity contract');
  const read = await cli('project.inspect', {}, branch);
  assert.equal((read.response.data as { name: string }).name, 'Branch');
  for (const command of ['help', 'connect']) {
    const guide = await cli(command, {}, branch);
    assert.deepEqual((guide.response.data as { project: unknown }).project, {
      id: projectId,
      name: 'Branch',
      revision: 1,
    });
  }

  await cli(
    'takeoff.create',
    { id: 'phase', name: 'Phase A', kind: 'phase' },
    { ...branch, expectedRevision: 1 },
  );
  const liveSelection = app.cliTakeoffId;
  const selected = await cli('takeoff.select', { id: 'phase' }, branch);
  assert.deepEqual(selected.response.takeoff, {
    id: 'phase',
    name: 'Phase A',
    kind: 'phase',
  });
  assert.equal(app.cliTakeoffId, liveSelection);
  for (const command of ['help', 'connect', 'sheet.naming.read']) {
    const invalid = await cli(command, {}, { takeoffId: 'phase' });
    assert.match(
      (invalid.response.error as { message: string }).message,
      /Unknown takeoff phase/,
    );
    assert.equal(
      (await cli(command, {}, { ...branch, takeoffId: 'phase' })).exitCode,
      0,
    );
  }
  const inspected = await cli('takeoff.inspect', {}, branch);
  assert.equal((inspected.response.takeoff as { id: string }).id, 'phase');

  const closed = await cli('project.close', {}, branch);
  assert.equal(closed.exitCode, 1);
  assert.match(
    (closed.response.error as { message: string }).message,
    /does not run on a branch/,
  );
  const malformed = await cli('project.inspect', {}, { branch: '' });
  assert.equal(malformed.exitCode, 1);

  const merged = await cli(
    'branch.merge',
    {},
    { ...branch, expectedRevision: 2 },
  );
  assert.equal(merged.exitCode, 0);
  assert.equal(merged.response.revision, 1);
  assert.equal('branch' in merged.response, false);
  assert.equal(live(app)?.name, 'Branch');
  assert.ok(app.session?.project.takeoffs.phase);
});

void test('CLI merge conflicts exit 3 with conflicts; stale live edits merge', async () => {
  const { app, cli, projectId } = fixture();
  await cli('branch.start', { name: 'b' }, app.observe());
  await cli(
    'project.rename',
    { name: 'Branch name' },
    { branch: 'b', projectId, expectedRevision: 0 },
  );
  await cli('project.rename', { name: 'Live name' }, app.observe());
  const conflict = await cli(
    'branch.merge',
    {},
    { branch: 'b', projectId, expectedRevision: 1 },
  );
  assert.equal(conflict.exitCode, 3);
  assert.deepEqual(conflict.response.error, {
    code: 'MERGE_CONFLICT',
    message: (conflict.response.error as { message: string }).message,
    conflicts: [
      {
        path: ['name'],
        base: 'Quantity contract',
        incoming: 'Branch name',
        live: 'Live name',
      },
    ],
  });
  assert.equal(conflict.response.revision, 1);
  assert.equal((conflict.response.branch as { name: string }).name, 'b');

  const stale = await cli(
    'notes.write',
    { markdown: 'Agent notes' },
    { projectId, expectedRevision: 0 },
  );
  assert.equal(stale.exitCode, 0);
  assert.equal(stale.response.mergedFromRevision, 0);
  assert.equal(stale.response.revision, 2);
  assert.equal(live(app)?.name, 'Live name');
  assert.equal(live(app)?.notes, 'Agent notes');
});

void test('branch requests cannot change shared app state, and stale imports merge', async () => {
  const { app, cli, projectId } = fixture();
  const lastMessage = app.messaging.lastMessageId;
  for (const [name, payload] of [
    ['messages.send', { text: 'Hello' }],
    ['library.delete', { id: 'drywall-face', expectedLibraryRevision: 0 }],
    ['performance.status', {}],
  ] as const) {
    const result = await cli(name, payload, { branch: 'missing', projectId });
    assert.equal(result.exitCode, 1);
    assert.match(
      (result.response.error as { message: string }).message,
      /does not run on a branch/,
    );
  }
  assert.equal(app.messaging.lastMessageId, lastMessage);

  app.libraryStore.read = () => Promise.resolve(createLibrary());
  const observed = app.observe();
  await cli('notes.write', { markdown: 'Live' }, app.observe());
  const imported = await cli(
    'assembly.import',
    { libraryId: 'drywall-face', id: 'imported' },
    observed,
  );
  assert.equal(imported.exitCode, 0);
  assert.equal(imported.response.mergedFromRevision, 0);
  assert.ok(app.session?.project.recipes.imported);
  assert.equal(live(app)?.notes, 'Live');
});

void test('closing keeps the project open when a branch cannot be saved', async () => {
  const app = new Application(false);
  let fail = false;
  app.session = new ProjectSession(importFixture(), {
    save: () => Promise.resolve(),
    saveBranches: () =>
      fail ? Promise.reject(new Error('disk full')) : Promise.resolve(),
  });
  const run = (name: string, payload: object, envelope: object) =>
    dispatchCli(app, [name], JSON.stringify({ payload, ...envelope }));
  await run('branch.start', { name: 'b' }, app.observe());
  await run(
    'project.rename',
    { name: 'Branch' },
    { branch: 'b', ...app.observe(), expectedRevision: 0 },
  );
  fail = true;
  const closed = await run('project.close', {}, app.observe());
  assert.equal(closed.exitCode, 1);
  assert.match(
    (closed.response as { error: { message: string } }).error.message,
    /not saved for b: disk full.*stays open/,
  );
  assert.ok(app.session);
});
