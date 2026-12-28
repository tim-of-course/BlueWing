import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoot } from 'solid-js';
import { Application } from '../../src/app/application';
import { dispatchCli } from '../../src/app/cli';
import { createWorkspace } from '../../src/app/controller';
import type { WingmanVisual } from '../../src/app/wingman-types';
import { ProjectSession } from '../../src/core/session';
import type { Project } from '../../src/core/types';
import { importFixture } from '../fixtures/quantity-project';

function fixture() {
  const app = new Application(false);
  const session = new ProjectSession(importFixture(), {
    save: () => Promise.resolve(),
  });
  app.session = session;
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
  return { app, session, cli };
}

/** Counts full-project copies made through ProjectSession.project. */
async function copiesDuring(run: () => unknown): Promise<number> {
  const original = Object.getOwnPropertyDescriptor(
    ProjectSession.prototype,
    'project',
  ) as TypedPropertyDescriptor<Project> | undefined;
  const read = original?.get;
  if (!original || !read) throw new Error('ProjectSession.project is missing');
  let copies = 0;
  Object.defineProperty(ProjectSession.prototype, 'project', {
    configurable: true,
    get(this: ProjectSession) {
      copies++;
      return read.call(this);
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(ProjectSession.prototype, 'project', original);
  }
  return copies;
}

const nextTask = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 5);
  });

void test('reordering 165 sheets reads no detached projects', async () => {
  const project = importFixture();
  const sheet = project.sheets.s;
  assert.ok(sheet);
  for (let i = 1; i < 165; i++) {
    const id = `s${String(i)}`;
    project.sheets[id] = { ...sheet, id, pageIndex: i };
  }
  const app = new Application(false);
  const session = new ProjectSession(project);
  app.session = session;
  const { workspace, dispose } = createRoot((dispose) => ({
    workspace: createWorkspace(app),
    dispose,
  }));
  try {
    const ids = Object.keys(project.sheets).reverse();
    assert.equal(await copiesDuring(() => workspace.reorderSheets(ids)), 0);
    const { sheets } = session.workspaceView();
    for (const [order, id] of ids.entries())
      assert.equal(sheets[id]?.order, order);
  } finally {
    dispose();
  }
});

void test('scoped live CLI reads add no project copies and report the takeoff', async () => {
  const { session, cli } = fixture();
  let response: Record<string, unknown> = {};
  const copies = await copiesDuring(async () => {
    ({ response } = await cli('notes.read'));
  });
  assert.equal(copies, 0);
  assert.equal(response.ok, true);
  assert.deepEqual(
    response.takeoff,
    session.takeoffInfo(session.mainTakeoffId),
  );
  assert.equal(response.revision, session.observation.expectedRevision);
});

void test('scoped live CLI edits copy no more than the session save itself', async () => {
  const { app, cli } = fixture();
  const baseline = new ProjectSession(importFixture(), {
    save: () => Promise.resolve(),
  });
  const saveCopies = await copiesDuring(() =>
    baseline.dispatchWithoutProject({
      name: 'notes.write',
      payload: { markdown: 'Live' },
      takeoffId: baseline.mainTakeoffId,
      ...baseline.observation,
      origin: 'cli',
    }),
  );
  let exitCode = -1;
  const copies = await copiesDuring(async () => {
    ({ exitCode } = await cli(
      'notes.write',
      { markdown: 'Live' },
      app.observe(),
    ));
  });
  assert.equal(exitCode, 0);
  assert.equal(copies, saveCopies);
  assert.equal(app.session?.project.notes, 'Live');
});

void test('scoped branch CLI reads and edits add no project copies', async () => {
  const { app, cli } = fixture();
  const { projectId } = app.observe();
  assert.equal(
    (await cli('branch.start', { name: 'agent-1' }, app.observe())).exitCode,
    0,
  );
  const branch = { branch: 'agent-1', projectId };
  // Load the branch before counting; later requests reuse it.
  assert.equal((await cli('notes.read', {}, branch)).exitCode, 0);
  let edited: Record<string, unknown> = {};
  let read: Record<string, unknown> = {};
  const copies = await copiesDuring(async () => {
    ({ response: edited } = await cli(
      'notes.write',
      { markdown: 'Branch' },
      { ...branch, expectedRevision: 0 },
    ));
    ({ response: read } = await cli('notes.read', {}, branch));
  });
  assert.equal(copies, 0);
  assert.equal(edited.ok, true);
  assert.deepEqual(read.data, { markdown: 'Branch' });
  assert.equal(read.revision, 1);
  assert.equal((read.takeoff as { kind: string }).kind, 'main');
});

void test('calculate and render notices read takeoffs without project copies', async () => {
  const { app, session, cli } = fixture();
  await cli(
    'takeoff.create',
    { id: 'co', name: 'Change order', kind: 'change-order' },
    app.observe(),
  );
  app.activeTakeoffId = 'co';
  let calculation;
  let notice: object = {};
  const copies = await copiesDuring(() => {
    calculation = app.calculate();
    notice = (
      app as unknown as {
        shown(data: object, visual: WingmanVisual): object;
      }
    ).shown({}, { takeoffId: session.mainTakeoffId } as WingmanVisual);
  });
  assert.equal(copies, 0);
  assert.equal(calculation, session.calculationFor('co'));
  assert.match(
    (notice as { notShownToUser: string }).notShownToUser,
    /^You rendered Main\. .*different takeoff \(Change order\)/,
  );
  app.activeTakeoffId = 'deleted';
  assert.equal(app.calculate(), session.calculation);
});

void test('unknown takeoffs keep their error and CLI failures copy nothing', async () => {
  const { app, cli } = fixture();
  const observation = app.observe();
  const results: Awaited<ReturnType<typeof cli>>[] = [];
  const copies = await copiesDuring(async () => {
    results.push(await cli('notes.read', {}, { takeoffId: 'missing' }));
    results.push(await cli('takeoff.select', { id: 'missing' }));
  });
  assert.equal(copies, 0);
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.response.error, {
      code: 'COMMAND_FAILED',
      message: 'Unknown takeoff missing',
    });
    assert.equal(result.response.projectId, observation.projectId);
    assert.equal(result.response.revision, observation.expectedRevision);
  }
  assert.throws(() => {
    app.selectTakeoff('missing');
  }, /^Error: Unknown takeoff missing$/);
});

void test('only previews that ask for the project request one', async () => {
  const { app, session } = fixture();
  const calls: string[] = [];
  const dispatch = session.dispatch.bind(session);
  const without = session.dispatchWithoutProject.bind(session);
  session.dispatch = (request) => {
    calls.push(`project:${request.name}`);
    return dispatch(request);
  };
  session.dispatchWithoutProject = (request) => {
    calls.push(`metadata:${request.name}`);
    return without(request);
  };
  const commands = [{ name: 'notes.write', payload: { markdown: 'Draft' } }];
  const run = (name: string, payload: object) =>
    app.dispatch({ name, payload, ...app.observe(), origin: 'cli' });
  const withProject = (await run('preview', {
    commands,
    includeProject: true,
  })) as { data: { preview: boolean; project?: { notes?: string } } };
  const withoutProject = (await run('preview', { commands })) as {
    data: { preview: boolean; project?: unknown };
  };
  await run('notes.read', {});
  assert.deepEqual(calls, [
    'project:preview',
    'metadata:preview',
    'metadata:notes.read',
  ]);
  assert.equal(withProject.data.preview, true);
  assert.equal(withProject.data.project?.notes, 'Draft');
  assert.equal(withoutProject.data.preview, true);
  assert.equal('project' in withoutProject.data, false);
});

void test('sheet and snippet renders defer background preparation first', async () => {
  const { app } = fixture();
  await app.dispatch({
    name: 'snippet.put',
    payload: {
      id: 'detail',
      name: 'Detail',
      sheetId: 's',
      bounds: { x: 0, y: 0, width: 50, height: 50 },
      sources: [{ kind: 'geometry', id: 'g' }],
      geometryIds: ['g'],
      annotations: [],
      note: '',
    },
    ...app.observe(),
    origin: 'ui',
  });
  const order: string[] = [];
  app.pageImages.deferPreparation = () => {
    order.push('defer');
  };
  const hadDocument = Object.hasOwn(globalThis, 'document');
  const previous: unknown = Reflect.get(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      createElement: () => {
        order.push('render');
        throw new Error('render stopped');
      },
    },
  });
  try {
    for (const [name, payload] of [
      ['sheet.render', { sheetId: 's', path: 'sheet.png' }],
      ['snippet.render', { id: 'detail', path: 'detail.png' }],
    ] as const) {
      order.length = 0;
      await assert.rejects(
        app.dispatch({ name, payload, origin: 'cli' }),
        /render stopped/,
      );
      assert.deepEqual(order, ['defer', 'render'], name);
    }
  } finally {
    if (hadDocument)
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: previous,
      });
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

function statusLog(app: Application) {
  const published: { executing: boolean; contact: number | null }[] = [];
  app.subscribe(() => {
    published.push({
      executing: app.cliExecuting,
      contact: app.lastCliContact,
    });
  });
  return published;
}

void test('one CLI command publishes its start and finish once each', async () => {
  const { app, cli } = fixture();
  const published = statusLog(app);
  await cli('notes.read');
  await nextTask();
  assert.ok(app.lastCliContact !== null);
  assert.deepEqual(published, [
    { executing: true, contact: app.lastCliContact },
    { executing: false, contact: app.lastCliContact },
  ]);
});

void test('overlapping live and branch CLI commands publish one start and one finish', async () => {
  const { app, cli } = fixture();
  const { projectId } = app.observe();
  await cli('branch.start', { name: 'agent-1' }, app.observe());
  const branch = { branch: 'agent-1', projectId };
  await nextTask();
  const published = statusLog(app);
  const results = await Promise.all([
    cli('notes.read'),
    cli('notes.read', {}, branch),
    cli(
      'notes.write',
      { markdown: 'Branch' },
      { ...branch, expectedRevision: 0 },
    ),
    cli('takeoff.list'),
  ]);
  await nextTask();
  assert.deepEqual(
    results.map((result) => result.exitCode),
    [0, 0, 0, 0],
  );
  assert.equal(app.cliExecuting, false);
  assert.deepEqual(published, [
    { executing: true, contact: published[0]?.contact },
    { executing: false, contact: app.lastCliContact },
  ]);
});

void test('contact-only CLI calls publish once per second at most', async () => {
  const { app } = fixture();
  const published = statusLog(app);
  const read = () => dispatchCli(app, ['messages.read']);
  assert.equal((await read()).exitCode, 0);
  assert.equal((await read()).exitCode, 0);
  await nextTask();
  assert.equal((await read()).exitCode, 0);
  await nextTask();
  const [first, ...later] = published;
  assert.ok(first?.contact != null);
  assert.deepEqual(later, []);
  assert.equal(first.executing, false);
  assert.ok(app.lastCliContact !== null);
  assert.ok(app.lastCliContact - first.contact < 1000);
  // A later command carries the newest contact with its Working state.
  await dispatchCli(app, ['notes.read']);
  assert.equal(published.at(-1)?.contact, app.lastCliContact);
});

void test('CLI contact is not recorded without an open project', async () => {
  const app = new Application(false);
  const published = statusLog(app);
  const result = await dispatchCli(app, ['notes.read']);
  await nextTask();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.response, {
    ...result.response,
    projectId: null,
    revision: null,
  });
  assert.equal(app.lastCliContact, null);
  assert.deepEqual(published, []);
});
