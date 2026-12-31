import { afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { agent, owner, rooms } from './rooms.mjs';
import { room } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { Application } from '../../src/app/application.ts';
import { createProject } from '../../src/core/geometry.ts';
import { CloudStorage } from '../../src/cloud/storage.ts';

// A real editor on a real project room. Only HTTP and the socket are stand-ins.
const id = '00000000-0000-4000-8000-000000000001';
const partner = { ...owner, id: 'partner', key: 'partner', name: 'Partner' };
const plain = (value) => JSON.parse(JSON.stringify(value));
const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

const globals = ['history', 'location', 'window', 'document', 'WebSocket'];
const saved = Object.getOwnPropertyDescriptors(globalThis);
let close = async () => {};
afterEach(async () => {
  await close();
  for (const key of [...globals, 'fetch'])
    if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
    else Reflect.deleteProperty(globalThis, key);
});

const sheet = (id, order) => ({
  id,
  assetId: 'asset',
  name: id,
  pageIndex: 0,
  order,
  width: 3000,
  height: 3000,
});

async function start() {
  const world = rooms();
  world.env.DIRECTORY.prepare = () => ({
    bind: () => ({
      first: async () => ({ 1: 1 }),
      run: async () => ({}),
      all: async () => ({ results: [{ id: 'asset' }, { id: 'new' }] }),
    }),
  });
  const live = room(world.env, owner, id);
  const project = createProject('Job', id);
  project.sheets.plan = sheet('plan', 0);
  unwrap(await live.initialize(project));

  const requests = [];
  const messages = [];
  /** Requests for edits wait for this. */
  const tab = { requests, messages, hold: undefined, sockets: 0 };
  Object.assign(globalThis, {
    history: { replaceState() {} },
    location: { origin: 'http://localhost', protocol: 'http:' },
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    WebSocket: class {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      constructor() {
        tab.sockets++;
        tab.browser = this;
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    },
    fetch: async (path, init) => {
      const url = new URL(path, 'http://localhost');
      const after = Number(url.searchParams.get('after') ?? -1);
      if (url.pathname.endsWith('/messages'))
        return Response.json({
          messages: messages.filter((message) => message.id > after),
          paused: tab.paused ?? false,
          last: messages.length,
        });
      if (url.pathname.endsWith('/activity'))
        return Response.json({ edits: [] });
      if (url.pathname.includes('/assets/'))
        return Response.json({ ready: true });
      const edit = init.method === 'POST' && JSON.parse(init.body);
      requests.push(edit ? 'edit' : 'after=' + after);
      await tab.hold;
      const outcome = edit ? await live.edit(owner, edit) : { ok: true };
      if (!outcome.ok)
        return Response.json(
          { error: outcome.message },
          { status: outcome.status },
        );
      const sync = unwrap(
        await live.sync(owner, edit ? edit.expectedRevision : after, 2),
      );
      tab.snapshots ??= 0;
      if (sync.snapshot) tab.snapshots++;
      return Response.json(edit ? { ...outcome.value, sync } : sync);
    },
  });

  const store = new CloudStorage({
    user: { id: owner.id, orgId: 'org', role: 'owner' },
    projects: [],
  });
  const app = new Application(false, store);
  app.libraryStore.read = async () => ({ version: 1, assemblies: {} });
  close = async () => {
    await store.close();
  };
  await app.dispatch({ name: 'project.open', payload: { path: id } });
  const connect = async () => {
    tab.browser.readyState = 1;
    tab.browser.onopen();
    await settle();
    requests.length = 0;
  };
  await connect();
  tab.snapshots = 0;
  const receive = (notice) =>
    tab.browser.onmessage({
      data: JSON.stringify({ by: 'Agent', at: 1, ...notice }),
    });
  let count = 0;
  /** Accept edits from someone else and announce each one. */
  const save = async (name, payload, actor = partner) => {
    const { revision } = unwrap(
      await live.edit(actor, {
        name,
        payload,
        expectedRevision: live.ledger.head,
        operationId: 'op-' + count++,
      }),
    );
    receive({ kind: 'revision', revision, command: name });
    await settle(1);
    return revision;
  };
  const merges = async (n) => {
    for (let i = 0; i < n; i++)
      await save('geometry.put', trace('m' + count), agent);
  };
  const share = (revision, caption) =>
    receive({
      kind: 'agent',
      command: 'sheet_render',
      revision,
      visual: {
        projectId: id,
        takeoffId: 'main',
        revision,
        caption,
        view: { kind: 'plan', sheetId: 'plan' },
      },
    });
  const view = async (state) => {
    globalThis.document.visibilityState = state;
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
    await settle();
  };
  const exact = async () => {
    const { snapshot, history } = unwrap(await live.sync(owner, -1, 2));
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(app.session.serializeProject()),
        plain(snapshot),
      ),
      `the tab differs from revision ${String(snapshot.revision)}`,
    );
    assert.deepEqual(plain(app.session.history), plain(history));
  };
  const captions = () => app.messaging.activity.map((e) => e.description);
  return Object.assign(tab, {
    app,
    store,
    live,
    connect,
    receive,
    save,
    merges,
    share,
    view,
    exact,
    captions,
    revision: () => app.session.observation.expectedRevision,
  });
}
const trace = (id) => ({
  id,
  name: id,
  kind: 'count',
  sheetId: 'plan',
  points: [{ x: 2, y: 2 }],
});

test.each([1, 25, 50, 51, 120])(
  'a tab hidden through %i merges is exact once shown',
  async (n) => {
    const tab = await start();
    const published = [];
    tab.app.presentation = { publish: (v) => published.push(v.caption) > 0 };
    await tab.view('hidden');
    await tab.merges(n - 1);
    tab.share(n - 1, 'Before the last merge');
    await tab.merges(1);
    // The agent shares two views and writes while nobody is looking.
    tab.share(n, 'First');
    tab.share(n, 'Second');
    tab.messages.push({
      id: 1,
      sender: 'agent',
      text: 'Done',
      createdAt: new Date().toISOString(),
    });
    tab.receive({ kind: 'message', command: 'wingman_send', revision: n });
    await settle();
    assert.equal(tab.app.messaging.lastMessageId, 1, 'chat is not delayed');
    assert.equal(tab.requests.length, Math.floor(n / 26));
    tab.requests.length = 0;

    await tab.view('visible');
    await tab.exact();
    assert.equal(tab.requests.length, 1);
    assert.equal(tab.snapshots, 0, 'the journal always reaches back');
    assert.deepEqual(tab.captions(), [
      'Before the last merge',
      'First',
      'Second',
    ]);
    assert.equal(published.at(-1), 'Second');
    // Views come before the message that followed them.
    assert.ok(tab.app.messaging.activity.every((e) => !e.afterMessageId));

    // Back to following every edit.
    await tab.merges(1);
    await settle();
    await tab.exact();
    assert.equal(tab.requests.length, 2);
  },
);

test('a visible tab still asks for every edit', async () => {
  const tab = await start();
  await tab.merges(5);
  assert.deepEqual(
    tab.requests,
    [0, 1, 2, 3, 4].map((n) => `after=${n}`),
  );
  await tab.exact();
});

test('an edit made before a shown tab catches up still saves', async () => {
  const tab = await start();
  await tab.view('hidden');
  await tab.merges(51);
  let release;
  tab.hold = new Promise((resolve) => (release = resolve));
  await tab.view('visible');
  const behind = tab.revision();
  assert.ok(behind < 51);
  const saving = tab.app.dispatch({
    name: 'geometry.put',
    payload: trace('mine'),
    ...tab.app.observe(),
    takeoffId: 'main',
  });
  // More arrives before the edit does.
  await tab.merges(20);
  release();
  await saving;
  await settle();
  await tab.exact();
  assert.ok(tab.app.session.project.geometries.mine);
});

test('a trace begun before a shown tab catches up still joins its group', async () => {
  const tab = await start();
  await tab.merges(1);
  await tab.save('group.put', { id: 'g', name: 'G', geometryIds: ['m0'] });
  await settle();
  await tab.view('hidden');
  await tab.save('geometry.put', trace('theirs'));
  await tab.save('group.updateMembers', { id: 'g', add: ['theirs'] });
  let release;
  tab.hold = new Promise((resolve) => (release = resolve));
  await tab.view('visible');
  // The canvas takes the revision at the first click and the group's members
  // at the last, so the project must not change in between.
  const expected = tab.app.observe();
  tab.app.draftPending = true;
  release();
  await settle();
  const { geometryIds } = tab.app.session.project.groups.g;
  await tab.app.dispatch({
    name: 'batch',
    payload: {
      commands: [
        { name: 'geometry.put', payload: trace('mine') },
        {
          name: 'group.members',
          payload: { id: 'g', geometryIds: [...geometryIds, 'mine'] },
        },
      ],
    },
    ...expected,
    takeoffId: 'main',
  });
  tab.app.draftPending = false;
  tab.store.catchUp();
  await settle();
  await tab.exact();
  assert.deepEqual(
    new Set(tab.app.session.project.groups.g.geometryIds),
    new Set(['m0', 'theirs', 'mine']),
  );
});

test('an open draft is not disturbed by hiding and showing the tab', async () => {
  const tab = await start();
  tab.app.draftPending = true;
  const before = tab.app.session.serializeProject();
  await tab.view('hidden');
  await tab.merges(10);
  tab.share(10, 'While drawing');
  await tab.view('visible');
  assert.equal(tab.app.session.serializeProject(), before);
  // Finishing the draft saves it, then catches up.
  await tab.app.dispatch({
    name: 'geometry.put',
    payload: trace('drawn'),
    ...tab.app.observe(),
    takeoffId: 'main',
  });
  tab.app.draftPending = false;
  tab.store.catchUp();
  await settle();
  await tab.exact();
  assert.ok(tab.app.session.project.geometries.drawn);
  assert.deepEqual(tab.captions(), ['While drawing']);
});

test('pages imported in a hidden tab follow sheets it had not loaded', async () => {
  const tab = await start();
  await tab.view('hidden');
  await tab.save('sheet.put', sheet('theirs', 1));
  assert.equal(tab.revision(), 0);
  tab.store.stageAsset({
    id: 'new',
    name: 'plan.pdf',
    data: new Uint8Array(1),
  });
  await tab.app.session.dispatchWithoutProject({
    ...tab.app.observe(),
    name: 'batch',
    payload: {
      commands: [
        { name: 'sheet.put', payload: { ...sheet('mine', 1), assetId: 'new' } },
      ],
    },
  });
  await tab.exact();
  const { theirs, mine } = tab.app.session.project.sheets;
  assert.deepEqual([theirs.order, mine.order], [1, 2]);
});

test('a hidden tab that reconnects catches up, pauses and hears of a deleted project', async () => {
  const tab = await start();
  await tab.view('hidden');
  await tab.merges(3);
  tab.paused = true;
  tab.receive({ kind: 'control', command: 'pause', revision: 3 });
  await settle();
  assert.equal(tab.app.messaging.status().paused, true);
  assert.equal(tab.revision(), 0);
  tab.browser.onclose();
  await settle(800);
  assert.equal(tab.sockets, 2);
  await tab.connect();
  assert.equal(tab.revision(), 3);
  await tab.exact();

  // The room closes its sockets. The next handshake fails, so the tab asks.
  tab.browser.onclose();
  await settle(800);
  globalThis.fetch = async () =>
    Response.json({ error: 'Project not found' }, { status: 404 });
  tab.browser.onclose();
  await settle();
  assert.equal(tab.store.status, 'Project deleted');
});

test('views of an older revision or another project are still ignored', async () => {
  const tab = await start();
  await tab.merges(2);
  tab.share(1, 'Old');
  tab.receive({
    kind: 'agent',
    command: 'sheet_render',
    revision: 2,
    visual: { projectId: 'other', takeoffId: 'main', revision: 2 },
  });
  await tab.merges(1);
  assert.deepEqual(tab.captions(), []);
});
