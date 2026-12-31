import { afterEach, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { agent, owner, rooms } from './rooms.mjs';
import { room } from '../src/env.ts';
import { checkProject, session } from '../src/access.ts';
import { hash } from '../src/common.ts';
import { Devices } from '../src/devices.ts';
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
  const checks = { hold: undefined, trashed: undefined };
  world.env.DIRECTORY.prepare = () => ({
    bind: (keys, member) => ({
      first: async () => (member && revoked.has(keys) ? null : { 1: 1 }),
      run: async () => ({}),
      all: async () => (
        await checks.hold,
        {
          results: String(keys).startsWith('[')
            ? JSON.parse(keys)
                .filter(
                  (key) =>
                    !revoked.has(key) &&
                    (!checks.trashed || member !== checks.trashed),
                )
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

  // Each tab's requests and sockets belong to it, through its own timers.
  const turn = new AsyncLocalStorage();
  const requests = [];
  const network = { trashed: false, before: async () => {} };
  Object.assign(globalThis, {
    history: { replaceState() {} },
    location: { origin: 'http://localhost', protocol: 'http:' },
    window: Object.assign(new EventTarget(), {
      // Reconnect twenty times sooner.
      setTimeout: (action, ms) => setTimeout(action, ms / 20),
      clearTimeout,
    }),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    WebSocket: class {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      constructor() {
        const tab = turn.getStore();
        setTimeout(() => {
          if (this.readyState) return;
          if (network.trashed) {
            this.onclose();
            return;
          }
          this.readyState = 1;
          this.server = connect(tab, this);
          this.onopen();
        }, 1);
      }
      send() {}
      close() {
        this.readyState = 3;
        if (this.server) this.server.readyState = 3;
      }
    },
    fetch: async (path, init) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname.endsWith('/messages'))
        return Response.json({ messages: [] });
      const tab = turn.getStore();
      const after = Number(url.searchParams.get('after') ?? -1);
      const edit = init.method === 'POST' && JSON.parse(init.body);
      requests.push(edit ? 'edit' : 'after=' + after);
      await tab.hold;
      await network.before();
      if (network.trashed)
        return Response.json({ error: 'Project not found' }, { status: 404 });
      let reply = {};
      if (edit) {
        const result = await live().edit(tab.member, edit);
        if (!result.ok)
          return Response.json(
            { error: result.message },
            { status: result.status },
          );
        reply = result.value;
        network.committed?.();
      }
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
  const connect = (tab, browser) => {
    tab.browser = browser;
    let data = {
      device: 'watch',
      member: tab.member.id,
      key: tab.member.id + '/' + tabs.indexOf(tab),
      ready: false,
    };
    tab.socket = {
      readyState: 1,
      tags: ['member:' + tab.member.id, 'watch'],
      deserializeAttachment: () => data,
      serializeAttachment: (value) => (data = structuredClone(value)),
      close() {
        this.readyState = 3;
        browser.readyState = 3;
        turn.run(tab, () => browser.onclose());
      },
      send: (text) => {
        tab.inbox.push(text);
        if (tab.deliver === true) tab.receive(text);
        else if (tab.deliver) tab.deliver(text, browser);
      },
    };
    world.sockets.push(tab.socket);
    return tab.socket;
  };
  const open = async (member) => {
    const tab = { member, inbox: [], deliver: true, renders: 0 };
    tabs.push(tab);
    tab.run = (action) => turn.run(tab, action);
    tab.receive = (text, browser = tab.browser) =>
      tab.run(() => browser.onmessage({ data: text }));
    const store = new CloudStorage({
      user: { id: member.id, orgId: 'org', role: 'owner' },
      projects: [],
    });
    opened.push(store);
    tab.store = store;
    await store.open(id);
    await tab.run(async () => {
      tab.session = store.attach(await store.load(), {});
    });
    tab.session.onChange(() => tab.renders++);
    await settle(15);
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
  return {
    world,
    live,
    open,
    save,
    exact,
    requests,
    revoked,
    checks,
    tabs,
    network,
  };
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
  tab.run(() => tab.store.catchUp());
  await settle(20);
  await exact(tab);
  assert.deepEqual(requests, []);

  drafting = true;
  for (let i = 0; i < 60; i++) await save(partner, ...rename('L' + i));
  assert.deepEqual(requests, []);
  drafting = false;
  tab.run(() => tab.store.catchUp());
  await settle();
  await exact(tab);
  assert.deepEqual(requests, ['after=3']);
});

test('a tab saving, loading or holding a bad copy still ends exact', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(owner);
  const other = await open(partner);
  const edit = (...call) =>
    tab.run(() =>
      tab.session.dispatchWithoutProject({
        ...tab.session.observation,
        name: call[0],
        payload: call[1],
      }),
    );
  // The author hears of the edit twice: in the notice and in the reply.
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
  tab.run(() => tab.store.refresh());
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
  const first = await open(owner);
  const removed = await open(partner);
  revoked.add('partner/' + tabs.indexOf(removed));
  await save(owner, ...rename('Private'));
  assert.equal(first.inbox.length, 1);
  assert.equal(removed.inbox.length, 0);
  assert.equal(removed.socket.readyState, 3);
  // The directory closes a project a moment before its sockets close.
  const third = await open(owner);
  const fourth = await open(owner);
  checks.trashed = id;
  await save(owner, ...rename('Trashed'));
  assert.equal(third.inbox.length + fourth.inbox.length, 0);
  checks.trashed = undefined;

  const [tab, second] = [await open(owner), await open(owner)];
  let release;
  checks.hold = new Promise((resolve) => (release = resolve));
  // Trashing a project closes its sockets, even with a notice on its way.
  unwrap(
    await live().edit(owner, {
      name: 'project.rename',
      payload: { name: 'Late' },
      expectedRevision: 2,
      operationId: 'late',
    }),
  );
  live().disconnect();
  release();
  await settle(10);
  assert.equal(tab.inbox.length + second.inbox.length, 0);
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
  tab.run(() => tab.store.refresh());
  await settle();
  assert.ok(shown.every((text) => text === tab.session.serializeProject()));
  // Opening again compares with the server's own copy.
  const fresh = await open(owner);
  assert.ok(shown[0] === fresh.session.serializeProject());
}, 30_000);

for (const large of [false, true])
  test(`pages an agent uploads reach open tabs of a ${large ? 'large' : 'small'} project`, async () => {
    const project = source();
    for (let i = 0; large && i < 9000; i++)
      project.sheets['s' + i] = {
        ...project.sheets.plan,
        id: 's' + i,
        pageIndex: i + 1,
        name: 'x'.repeat(850),
      };
    const { world, live, open, exact, requests } = await start({
      project,
      large,
    });
    const tab = await open(owner);
    const other = await open(partner);
    let sent = 0;
    const upload = async (ids) => {
      const reply = unwrap(
        await live().edit(agent, {
          name: 'batch',
          payload: {
            commands: ids.map((id, pageIndex) => ({
              name: 'sheet.put',
              payload: { ...project.sheets.plan, id, pageIndex },
            })),
          },
          expectedRevision: 0,
          operationId: 'upload-' + sent++,
          addSheets: true,
        }),
      );
      await world.settle();
      await settle();
      return reply;
    };
    const pages = (from, n) =>
      Array.from({ length: n }, (_, i) => 'p' + (from + i));
    const same = async () => {
      // A large project streams, so compare it with a newly opened tab.
      if (!large) for (const each of [tab, other]) await exact(each);
      else {
        const fresh = await open(owner);
        for (const each of [tab, other])
          assert.ok(
            each.session.serializeProject() ===
              fresh.session.serializeProject(),
          );
        await fresh.store.close();
      }
    };
    await upload(pages(0, 3));
    assert.deepEqual(requests, []);
    assert.equal(JSON.parse(tab.inbox.at(-1)).sync.changes.length, 1);
    await same();
    // An interrupted upload repeats pages. Only the missing one is an edit.
    await upload(pages(0, 4));
    assert.deepEqual(requests, []);
    assert.equal(tab.session.project.sheets.p3.order > 0, true);
    await same();
    const heard = tab.inbox.length;
    assert.equal((await upload(pages(0, 4))).result.changed, false);
    assert.equal(tab.inbox.length, heard);
    // A long drawing set is fetched, as before.
    await upload(pages(10, 400));
    assert.equal(JSON.parse(tab.inbox.at(-1)).sync, undefined);
    assert.deepEqual(requests, ['after=2', 'after=2']);
    await same();
  }, 30_000);

/** A small repeatable generator, so a failing seed can be run again. */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const seeds = (process.env.LIVE_SEEDS ?? '1,2,3,4').split(',').map(Number);
for (const seed of seeds)
  test(`no order or loss of notices leaves a tab different from the server (seed ${String(seed)})`, async () => {
    const next = random(seed);
    const below = (n) => Math.floor(next() * n);
    const { world, live, open, save, exact, requests, network } = await start();
    const tabs = [];
    for (const member of [owner, owner, partner, partner])
      tabs.push(await open(member));
    // Every state the server has held, and what each member could undo in it.
    const truth = new Map();
    const record = () => {
      const { ledger } = live();
      const history = (member) => plain(ledger.sync(member, -1, 2).history);
      truth.set(ledger.head, {
        project: plain(ledger.snapshot(ledger.head)),
        history: { owner: history(owner), partner: history(partner) },
      });
    };
    record();
    network.committed = record;
    const seen = [];
    let calm = false;
    for (const tab of tabs) {
      tab.busy = false;
      tab.store.drafting = () => tab.busy;
      tab.session.onChange(() =>
        seen.push({
          member: tab.member.id,
          project: JSON.parse(tab.session.serializeProject()),
          history: plain(tab.session.history),
        }),
      );
      tab.deliver = (text, browser) => {
        const send = (value = text) => tab.receive(value, browser);
        const notice = JSON.parse(text);
        const change = (edit) => {
          edit(notice);
          send(JSON.stringify(notice));
        };
        const fate = calm ? 0 : below(20);
        if (fate < 9) send();
        else if (fate < 12) setTimeout(send, below(70));
        else if (fate < 14) return;
        else if (fate < 16) {
          send();
          setTimeout(send, below(70));
        } else if (fate === 16) send(text.slice(0, below(text.length)));
        else if (fate === 17) change((n) => delete n.sync);
        else if (!notice.sync) send();
        else if (fate === 18)
          change((n) => {
            if (below(2)) delete n.sync.history;
            else n.sync.changes = below(2) ? null : [];
          });
        else
          change(({ sync: { changes } }) => {
            const [entry] = changes;
            if (entry.spans?.length) entry.spans[0][4] ^= 1;
            else entry.revision += below(2) ? 1 : -1;
          });
      };
    }
    network.before = async () => {
      await settle(calm ? 0 : below(25));
      if (!calm && !below(15)) throw new TypeError('offline');
    };
    const removed = Array.from({ length: 150 }, (_, i) => i);
    const command = (n) => {
      const kind = below(12);
      if (kind < 3) return rename('R' + n);
      if (kind < 6) return count('s' + seed + '-' + n);
      if (kind < 8)
        return ['geometry.delete', { id: 'c' + removed.pop() }, 'co'];
      if (kind < 9)
        return ['group.updateMembers', { id: 'all', remove: ['g' + n] }];
      if (kind < 11) return ['history.undo', {}];
      return ['history.redo', {}];
    };
    let trashes = 0;
    for (let n = 0; n < 130; n++) {
      const action = below(100);
      const tab = tabs[below(tabs.length)];
      if (action < 60) {
        const [name, ...rest] = command(n);
        const actor = name.startsWith('history.')
          ? [owner, partner][below(2)]
          : [agent, partner][below(2)];
        // Undo is refused unless it is this member's turn.
        await save(actor, name, ...rest).then(record, () => {});
      } else if (action < 72) {
        const [name, payload, takeoffId] = command(1000 + n);
        void tab
          .run(() =>
            tab.session.dispatchWithoutProject({
              ...tab.session.observation,
              name,
              payload,
              ...(takeoffId ? { takeoffId } : {}),
            }),
          )
          .catch(() => {});
      } else if (action < 82) {
        tab.busy = !tab.busy;
        if (!tab.busy) tab.run(() => tab.store.catchUp());
      } else if (action < 88) {
        if (tab.socket.readyState === 1) tab.socket.close();
      } else if (action < 90) {
        trashes++;
        network.trashed = true;
        live().disconnect();
        await settle(below(60));
        network.trashed = false;
        for (const tab of tabs) tab.run(() => tab.store.online());
      } else if (action < 94) world.evict();
      await settle(below(12));
    }
    calm = true;
    for (const tab of tabs) {
      tab.busy = false;
      tab.run(() => {
        tab.store.catchUp();
        if (!tab.store.ready) tab.store.online();
      });
    }
    const until = async (ready) => {
      for (let i = 0; i < 100 && !tabs.every(ready); i++) await settle(50);
      assert.ok(tabs.every(ready), 'a tab is stuck');
    };
    // A tab may still be waiting to reconnect.
    await until(({ store }) => store.status === 'Live');
    // One ordinary notice is enough to repair whatever was lost before it.
    await save(partner, ...rename('Last'));
    record();
    await until(
      ({ session }) =>
        session.observation.expectedRevision === live().ledger.head,
    );
    const head = live().ledger.head;
    for (const tab of tabs) {
      assert.equal(tab.session.observation.expectedRevision, head);
      await exact(tab);
    }
    for (const { member, project, history } of seen) {
      const saved = truth.get(project.revision);
      assert.ok(
        isDeepStrictEqual(project, saved.project),
        `a tab showed a different revision ${String(project.revision)}`,
      );
      assert.deepEqual(history, saved.history[member]);
    }
    if (process.env.LIVE_SEEDS)
      console.log({
        seed,
        head,
        updates: seen.length,
        trashes,
        requests: requests.length,
      });
  }, 30_000);

test('an unreadable or unusable edit is fetched at once', async () => {
  const { open, save, exact, requests } = await start();
  const tab = await open(owner);
  tab.deliver = false;
  const broken = [
    (text) => text.slice(0, -20),
    (text, notice) => {
      notice.sync.changes = [null];
      return JSON.stringify(notice);
    },
    (text, notice) => {
      delete notice.sync.changes[0].changes;
      return JSON.stringify(notice);
    },
    (text, notice) => {
      delete notice.sync.history.redo;
      return JSON.stringify(notice);
    },
  ];
  for (const damage of broken) {
    await save(partner, ...rename('Next'));
    const text = tab.inbox.at(-1);
    tab.receive(damage(text, JSON.parse(text)));
    await settle();
    await exact(tab);
    assert.equal(requests.splice(0).length, 1);
    assert.equal(tab.store.status, 'Live');
  }
});

test('a phone that stops answering gets short notices until it answers again', async () => {
  const { open, save, exact } = await start();
  const phone = await open(owner);
  const desk = await open(partner);
  phone.deliver = false;
  for (let i = 0; i < 40; i++) {
    await save(agent, 'batch', {
      commands: Array.from({ length: 60 }, (_, j) => {
        const [name, payload] = count(`p${String(i)}-${String(j)}`);
        return { name, payload };
      }),
    });
    desk.socket.pinged = new Date(i);
  }
  const waiting = phone.inbox.reduce((sum, text) => sum + text.length, 0);
  assert.ok(waiting < 210_000, `${String(waiting)} characters are waiting`);
  assert.ok(phone.inbox.length === 40 && !JSON.parse(phone.inbox.at(-1)).sync);
  assert.ok(desk.inbox.every((text) => JSON.parse(text).sync));
  // It wakes, reads everything that waited and answers a ping.
  for (const text of phone.inbox.splice(0)) phone.receive(text);
  await settle();
  await exact(phone);
  phone.socket.pinged = new Date(1);
  await save(agent, ...rename('Awake'));
  assert.ok(JSON.parse(phone.inbox.at(-1)).sync);
});

test('an edit reaches exactly the sockets that could fetch it now', async () => {
  const db = new Database(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  const other = '00000000-0000-4000-8000-000000000002';
  db.exec(`INSERT INTO organizations(id,name) VALUES('org','A'),('peer','B');
    INSERT INTO members(id,org_id,name,role) VALUES('a','org','A','owner'),('b','org','B','viewer'),('x','peer','X','owner');
    INSERT INTO projects(id,org_id,name,creator,ready) VALUES('${id}','org','Plans','a',1),('${other}','org','Other','a',1);`);
  for (const [key, member] of [
    ['a1', 'a'],
    ['a2', 'a'],
    ['b1', 'b'],
    ['x1', 'x'],
  ])
    db.query(
      `INSERT INTO credentials(id,member_id,kind,digest,label,writable,expires) VALUES(?,?,'session',?,'Web',1,unixepoch()+60)`,
    ).run(key, member, await hash(key));
  const env = {
    DIRECTORY: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => db.query(sql).get(...args),
          all: async () => ({ results: db.query(sql).all(...args) }),
        }),
      }),
    },
  };
  const fetches = async (key) => {
    try {
      const request = new Request('https://example.test/', {
        headers: { cookie: '__Host-bluewing=' + key },
      });
      await checkProject(env, await session(env, request), id);
      return true;
    } catch {
      return false;
    }
  };
  const reach = async (keys) => {
    const got = [];
    const sockets = keys.map(([key, device = 'watch']) => {
      let data = { key, member: key[0], device };
      return {
        readyState: 1,
        deserializeAttachment: () => data,
        serializeAttachment: (value) => (data = value),
        send: (text) => got.push([key, text]),
        close() {},
      };
    });
    const devices = new Devices(
      {
        setWebSocketAutoResponse() {},
        getWebSocketAutoResponseTimestamp: () => null,
        getWebSockets: () => sockets,
      },
      env,
    );
    await devices.broadcast({ kind: 'revision' }, undefined, {
      projectId: id,
      text: () => 'edit',
    });
    assert.ok(got.every(([, text]) => text === 'edit'));
    return got.map(([key]) => key);
  };
  const keys = ['a1', 'a2', 'b1', 'x1'];
  let refused = 0;
  for (const change of [
    'SELECT 1',
    `DELETE FROM credentials WHERE id='a2'`,
    `UPDATE credentials SET expires=unixepoch()-1 WHERE id='a1'`,
    `UPDATE members SET disabled=1 WHERE id='b'`,
    `UPDATE members SET org_id='peer' WHERE id='b'`,
    `UPDATE credentials SET project_id='${other}' WHERE id='a1'`,
    `UPDATE credentials SET project_id='${id}' WHERE id='a1'`,
    `UPDATE credentials SET kind='token' WHERE id='a1'`,
    `UPDATE projects SET ready=2 WHERE id='${id}'`,
    `UPDATE projects SET ready=4 WHERE id='${id}'`,
  ]) {
    db.exec('SAVEPOINT s');
    db.exec(change);
    const allowed = [];
    for (const key of keys) {
      const can = await fetches(key);
      if (can) allowed.push(key);
      else refused++;
      // One open tab is checked with a different query from several.
      assert.deepEqual(await reach([[key]]), can ? [key] : [], change);
    }
    assert.deepEqual(await reach(keys.map((key) => [key])), allowed, change);
    db.exec('ROLLBACK TO s; RELEASE s');
  }
  assert.ok(refused > 15);
  assert.deepEqual(await reach([['a1', 'helper'], ['a2', 'team'], ['b1']]), [
    'b1',
  ]);
});
