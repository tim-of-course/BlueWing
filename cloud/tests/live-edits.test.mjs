import { afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { agent, owner, rooms } from './rooms.mjs';
import { room } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';
import { CloudStorage } from '../../src/cloud/storage.ts';
import { projectLines, textStream } from '../../src/cloud/project-stream.ts';

// Real editor tabs on a real project room. Only HTTP and sockets are stand-ins.
const id = '00000000-0000-4000-8000-000000000001';
const partner = { ...owner, id: 'partner', key: 'partner', name: 'Partner' };
const plain = (value) => JSON.parse(JSON.stringify(value));
const settle = (ms = 90) => new Promise((resolve) => setTimeout(resolve, ms));

const globals = ['history', 'location', 'window', 'document', 'WebSocket'];
const saved = Object.getOwnPropertyDescriptors(globalThis);
const opened = [];
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close();
  for (const key of [...globals, 'fetch'])
    if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
    else Reflect.deleteProperty(globalThis, key);
});

function source() {
  const project = createProject('Job', id);
  project.sheets.plan = {
    id: 'plan',
    assetId: 'asset',
    name: 'Plan',
    pageIndex: 0,
    width: 3000,
    height: 3000,
  };
  const ids = Array.from({ length: 200 }, (_, i) => 'g' + i);
  const owned = Array.from({ length: 200 }, (_, i) => 'c' + i);
  for (const id of [...ids, ...owned])
    project.geometries[id] = {
      id,
      name: id,
      sheetId: 'plan',
      kind: 'count',
      points: [{ x: 1, y: 1 }],
    };
  project.groups.all = { id: 'all', name: 'All', geometryIds: ids };
  project.takeoffs.co = {
    id: 'co',
    name: 'Change',
    kind: 'change-order',
    mainTakeoffId: 'main',
    owned: { geometries: owned, groups: [], recipes: [], assignments: [] },
  };
  return project;
}

async function start({ project = source(), large = false } = {}) {
  const world = rooms();
  const revoked = new Set();
  /** Access checks for sockets wait for this. */
  const checks = { hold: undefined };
  world.env.DIRECTORY.prepare = () => ({
    bind: (keys, member) => ({
      first: async () => (member && revoked.has(keys) ? null : { 1: 1 }),
      run: async () => ({}),
      all: async () => (
        await checks.hold,
        {
          results: String(keys).startsWith('[')
            ? JSON.parse(keys)
                .filter((key) => !revoked.has(key))
                .map((key) => ({ id: key, member: key.split('/')[0] }))
            : [{ id: 'asset' }],
        }
      ),
    }),
  });
  const live = () => room(world.env, owner, id);
  if (large)
    unwrap(
      await live().receive(
        textStream(projectLines(project), '\n'),
        { id, name: 'Job' },
        ['asset'],
        true,
      ),
    );
  else unwrap(await live().initialize(project));

  let current;
  const requests = [];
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
        current.browser = this;
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    },
    fetch: async (path, init) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname.endsWith('/messages'))
        return Response.json({ messages: [] });
      const tab = tabs.find((tab) => tab.turn) ?? current;
      const after = Number(url.searchParams.get('after') ?? -1);
      const edit = init.method === 'POST' && JSON.parse(init.body);
      requests.push(edit ? 'edit' : 'after=' + after);
      await tab.hold;
      const reply = edit ? unwrap(await live().edit(tab.member, edit)) : {};
      const { stream, ...sync } = unwrap(
        await live().sync(tab.member, edit ? edit.expectedRevision : after, 2),
      );
      if (stream)
        Object.assign(
          sync,
          JSON.parse('{' + (await new Response(stream).text()) + '}'),
        );
      return Response.json(edit ? { ...reply, sync } : sync);
    },
  });

  const tabs = [];
  /** `deliver` false keeps notices in `inbox`, to arrive as the test says. */
  const open = async (member) => {
    const tab = { member, inbox: [], deliver: true, renders: 0 };
    current = tab;
    tabs.push(tab);
    const store = new CloudStorage({
      user: { id: member.id, orgId: 'org', role: 'owner' },
      projects: [],
    });
    opened.push(store);
    tab.store = store;
    await store.open(id);
    tab.session = store.attach(await store.load(), {});
    tab.session.onChange(() => tab.renders++);
    const { browser } = tab;
    tab.receive = (text) => browser.onmessage({ data: text });
    const data = { device: 'watch', member: member.id, ready: false };
    tab.socket = {
      readyState: 1,
      tags: ['member:' + member.id, 'watch'],
      deserializeAttachment: () => ({
        ...data,
        key: member.id + '/' + tabs.indexOf(tab),
      }),
      serializeAttachment() {},
      close() {
        this.readyState = 3;
      },
      send: (text) => {
        tab.inbox.push(text);
        if (tab.deliver) tab.receive(text);
      },
    };
    world.sockets.push(tab.socket);
    browser.readyState = 1;
    browser.onopen();
    await settle(10);
    requests.length = 0;
    return tab;
  };
  let count = 0;
  const save = async (actor, name, payload, takeoffId) => {
    const edit = {
      name,
      payload,
      expectedRevision: live().ledger.head,
      operationId: 'op-' + count++,
      ...(takeoffId ? { takeoffId } : {}),
    };
    const reply = unwrap(await live().edit(actor, edit));
    await world.settle();
    return reply.revision;
  };
  /** What a newly opened tab would show this member. */
  const exact = async (tab) => {
    const { snapshot, history } = unwrap(await live().sync(tab.member, -1, 2));
    // Key order may differ once the server has merged a stale edit.
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(tab.session.serializeProject()),
        plain(snapshot),
      ),
      `the tab differs from revision ${String(snapshot.revision)}`,
    );
    assert.deepEqual(plain(tab.session.history), plain(history));
  };
  return { world, live, open, save, exact, requests, revoked, checks, tabs };
}
const rename = (name) => ['project.rename', { name }];
const count = (id) => [
  'geometry.put',
  {
    id,
    name: 'Count',
    kind: 'count',
    sheetId: 'plan',
    points: [{ x: 2, y: 2 }],
  },
];

test('open tabs follow every edit from its notice, each with their own undo', async () => {
  const { open, save, exact, requests, live } = await start();
  const tabs = [await open(owner), await open(owner), await open(partner)];
  const formats = new Set();
  for (const [actor, ...edit] of [
    [agent, ...rename('One')],
    [partner, ...rename('Two')],
    // Undoing the partner's edit puts the owner's on top again.
    [partner, 'history.undo', {}],
    [partner, 'history.redo', {}],
    [agent, 'group.updateMembers', { id: 'all', remove: ['g30'] }],
    [agent, 'geometry.delete', { id: 'c50' }, 'co'],
    [owner, 'history.undo', {}],
    [partner, ...count('new')],
  ]) {
    const revision = await save(actor, ...edit);
    for (const { member, inbox } of tabs) {
      const { sync, ...notice } = JSON.parse(inbox.at(-1));
      assert.equal(notice.revision, revision);
      const { changes, history } = unwrap(
        await live().sync(member, revision - 1, 2),
      );
      assert.deepEqual(sync, plain({ changes, history }));
      formats.add(changes[0].format);
    }
    await settle();
    for (const tab of tabs) await exact(tab);
  }
  assert.ok(formats.has('members/2'), 'a compact ownership edit was sent');
  assert.deepEqual(requests, []);
});

test('missed, repeated and reordered notices end at the saved project', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(owner);
  tab.deliver = false;
  const next = async (n) => {
    tab.inbox.length = 0;
    for (let i = 0; i < n; i++) await save(partner, ...rename('N' + i));
    return tab.inbox.slice();
  };
  const [first] = await next(1);
  tab.receive(first);
  tab.receive(first);
  await settle();
  tab.receive(first);
  await settle();
  await exact(tab);
  assert.deepEqual(requests, []);

  const [, late] = await next(2);
  tab.receive(late);
  await settle();
  await exact(tab);
  assert.deepEqual(requests.splice(0), ['after=1']);

  const [a, b, c] = await next(3);
  for (const text of [b, a, c]) tab.receive(text);
  await settle();
  await exact(tab);
  assert.equal(requests.splice(0)[0], 'after=3');

  // After any of these, the next edit needs no request again.
  const [last] = await next(1);
  tab.receive(last);
  await settle();
  await exact(tab);
  assert.deepEqual(requests, []);
});

test('a burst is one update on screen', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(partner);
  tab.deliver = false;
  for (let i = 0; i < 20; i++) await save(agent, ...count('new' + i));
  tab.renders = 0;
  for (const text of tab.inbox) tab.receive(text);
  await settle();
  assert.equal(tab.renders, 1);
  await exact(tab);
  assert.deepEqual(requests, []);
});

test('a draft holds edits back, and a very long one asks once', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(owner);
  let drafting = true;
  tab.store.drafting = () => drafting;
  const before = tab.session.serializeProject();
  for (let i = 0; i < 3; i++) await save(partner, ...rename('D' + i));
  await settle();
  assert.equal(tab.session.serializeProject(), before);
  drafting = false;
  tab.store.catchUp();
  await settle(20);
  await exact(tab);
  assert.deepEqual(requests, []);

  drafting = true;
  for (let i = 0; i < 60; i++) await save(partner, ...rename('L' + i));
  assert.deepEqual(requests, []);
  drafting = false;
  tab.store.catchUp();
  await settle();
  await exact(tab);
  assert.deepEqual(requests, ['after=3']);
});

test('a tab saving, loading or holding a bad copy still ends exact', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(owner);
  const other = await open(partner);
  const edit = (...call) =>
    tab.session.dispatchWithoutProject({
      ...tab.session.observation,
      name: call[0],
      payload: call[1],
    });
  // The author hears of the edit twice: in the notice and in the reply.
  tab.turn = true;
  await edit(...rename('Mine'));
  await settle();
  await exact(tab);
  await exact(other);
  assert.deepEqual(requests.splice(0), ['edit']);

  // A teammate's edit lands while this tab's own save is on its way.
  let release;
  tab.hold = new Promise((resolve) => (release = resolve));
  const saving = edit(...count('mine'));
  await save(partner, ...rename('Theirs'));
  await settle();
  release();
  await saving;
  await settle();
  await exact(tab);
  assert.deepEqual(requests.splice(0), ['edit']);

  // Edits arrive while a fetch is in flight.
  tab.hold = new Promise((resolve) => (release = resolve));
  tab.store.refresh();
  await save(partner, ...rename('During'));
  await settle();
  release();
  await settle();
  await exact(tab);
  assert.deepEqual(requests.splice(0), ['after=3']);

  // An edit that does not fit this copy is replaced by a snapshot.
  tab.deliver = false;
  await save(agent, 'geometry.delete', { id: 'c60' }, 'co');
  const bad = JSON.parse(tab.inbox.at(-1));
  assert.equal(bad.sync.changes[0].format, 'members/2');
  bad.sync.changes[0].spans[0][4] ^= 1;
  tab.receive(JSON.stringify(bad));
  await settle();
  await exact(tab);
  assert.deepEqual(requests, ['after=-1']);
});

test('a notice without its edit is fetched, as from an older server', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(owner);
  tab.deliver = false;
  await save(partner, ...rename('Old'));
  const { sync, ...old } = JSON.parse(tab.inbox[0]);
  assert.ok(sync);
  // An older tab reads the same notice as before.
  assert.deepEqual(Object.keys(old).sort(), [
    'at',
    'by',
    'command',
    'kind',
    'revision',
  ]);
  tab.receive(JSON.stringify(old));
  await settle();
  await exact(tab);
  assert.deepEqual(requests.splice(0), ['after=0']);

  // The server leaves out a large edit.
  tab.deliver = true;
  await save(partner, 'batch', {
    commands: Array.from({ length: 300 }, (_, i) => {
      const [name, payload] = count('large-' + i);
      return { name, payload: { ...payload, name: 'x'.repeat(200) } };
    }),
  });
  const large = JSON.parse(tab.inbox.at(-1));
  assert.equal(large.revision, 2);
  assert.equal(large.sync, undefined);
  await settle();
  await exact(tab);
  assert.deepEqual(requests, ['after=1']);
});

test('removed members and closed projects receive no edits', async () => {
  const { open, save, revoked, checks, live, tabs } = await start();
  const tab = await open(owner);
  const second = await open(owner);
  const removed = await open(partner);
  revoked.add('partner/' + tabs.indexOf(removed));
  await save(owner, ...rename('Private'));
  assert.equal(tab.inbox.length, 1);
  assert.equal(removed.inbox.length, 0);
  assert.equal(removed.socket.readyState, 3);
  let release;
  checks.hold = new Promise((resolve) => (release = resolve));
  // Trashing a project closes its sockets, even with a notice on its way.
  unwrap(
    await live().edit(owner, {
      name: 'project.rename',
      payload: { name: 'Late' },
      expectedRevision: 1,
      operationId: 'late',
    }),
  );
  live().disconnect();
  release();
  await settle(10);
  assert.equal(tab.inbox.length, 1);
  assert.equal(second.inbox.length, 1);
});

test('one text serves every tab that may see the same undo', async () => {
  const { open, save } = await start();
  for (let i = 0; i < 6; i++) await open(i % 2 ? partner : owner);
  const { stringify } = JSON;
  let written = 0;
  JSON.stringify = (...args) => {
    if (args[0]?.sync) written++;
    return stringify(...args);
  };
  try {
    await save(owner, ...rename('Shared'));
  } finally {
    JSON.stringify = stringify;
  }
  assert.equal(written, 2);
});

test('a large project sends edits from saved rows and never loads itself', async () => {
  const project = source();
  for (let i = 0; i < 9000; i++)
    project.sheets['s' + i] = {
      ...project.sheets.plan,
      id: 's' + i,
      pageIndex: i + 1,
      name: 'x'.repeat(850),
    };
  const { world, open, save, requests, live } = await start({
    project,
    large: true,
  });
  const tab = await open(owner);
  const other = await open(partner);
  await world.settle();
  for (const [actor, ...edit] of [
    [agent, 'geometry.delete', { id: 'c50' }, 'co'],
    [partner, ...rename('Large')],
    [partner, 'history.undo', {}],
  ]) {
    world.evict();
    world.calls.length = 0;
    const revision = await save(actor, ...edit);
    // The room asks the project server for the edit alone.
    assert.ok(world.calls.filter((path) => path === '/project').length <= 2);
    assert.equal(live().ledger.active, undefined);
    const { changes, history } = unwrap(
      await live().sync(partner, revision - 1, 2),
    );
    assert.deepEqual(
      JSON.parse(other.inbox.at(-1)).sync,
      plain({ changes, history }),
    );
  }
  await settle();
  assert.deepEqual(requests, []);
  assert.equal(tab.session.canUndo, true);
  assert.equal(other.session.canRedo, true);
  const shown = [tab, other].map(({ session }) => session.serializeProject());
  tab.store.refresh();
  await settle();
  assert.ok(shown.every((text) => text === tab.session.serializeProject()));
  // Opening again compares with the server's own copy.
  const fresh = await open(owner);
  assert.ok(shown[0] === fresh.session.serializeProject());
}, 30_000);
