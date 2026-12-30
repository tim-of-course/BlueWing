import { afterAll, afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { agent, owner, rooms } from './rooms.mjs';
import { room } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';

const realNow = Date.now;
let skipped = 0;
Date.now = () => realNow() + skipped;
afterEach(() => {
  skipped = 0;
});
afterAll(() => {
  Date.now = realNow;
});
/** Let every reply, timer and queued write that can run do so. */
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((done) => setTimeout(done, 1));
};
const status = (reply) => (reply.ok ? 200 : reply.status);

/** D1 decides as soon as a query arrives. The test chooses when it replies,
 * so a held reply can already be out of date. */
async function open({ tickets = 0 } = {}) {
  const { env, evict } = rooms();
  const state = { revoked: new Set(), broken: new Set(), held: new Set() };
  const checks = [];
  const files = [];
  const hold = (list, entry) =>
    new Promise((resolve, reject) =>
      list.push({ ...entry, reply: resolve, fail: reject }),
    );
  env.DIRECTORY.prepare = (sql) => ({
    bind: (...values) => ({
      run: () => Promise.resolve({ meta: { changes: 1 } }),
      all: async () => {
        if (state.slowFiles) await hold(files, {});
        return { results: [{ id: 'asset' }] };
      },
      first: async () => {
        assert.match(sql, /FROM credentials/);
        const key = values[3];
        const valid = state.revoked.has(key) ? null : { 1: 1 };
        const broken = state.broken.has(key);
        const wait = state.held.has(key) && hold(checks, { key });
        if (!wait) checks.push({ key });
        await wait;
        if (broken) throw new Error('D1_ERROR: unavailable');
        return valid;
      },
    }),
  });
  const live = () => room(env, owner, 'job');
  unwrap(await live().initialize(createProject('Job', 'job')));
  for (let i = 0; i < tickets; i += 20)
    unwrap(
      await live().start(
        agent,
        'start-' + i,
        Array.from({ length: 20 }, (_, k) => ({
          agent: 'A',
          takeoffId: 'main',
          scope: 'Zone ' + (i + k),
        })),
        'q',
      ),
    );
  await settle();
  checks.length = 0;
  let id = 0;
  return Object.assign(state, {
    evict,
    checks,
    files,
    live,
    claim: (who = agent, operationId = 'claim-' + id++, worker = operationId) =>
      live().next(who, operationId, { queue: 'q', worker, takeNext: true }),
    say: (who, text) => live().send(who, 'say-' + id++, { text }),
    rename: (expectedRevision, who = agent) =>
      live().edit(who, {
        expectedRevision,
        name: 'project.rename',
        payload: { name: 'Name ' + expectedRevision },
        operationId: 'rename-' + id++,
      }),
    /** An edit that stays in the queue until its PDF lookup replies. */
    attach: (expectedRevision) => {
      state.slowFiles = true;
      return live().edit(owner, {
        expectedRevision,
        name: 'sheet.put',
        payload: {
          id: 'sheet',
          assetId: 'asset',
          pageIndex: 0,
          name: 'A1',
          width: 612,
          height: 792,
          calibration: { feetPerUnit: 0.1 },
        },
        operationId: 'attach-' + id++,
      });
    },
  });
}

test('100 agents that claim together share two checks', async () => {
  const p = await open({ tickets: 100 });
  p.held.add(agent.key);
  const claims = Array.from({ length: 100 }, () => p.claim());
  // The queue is free while D1 is asked.
  assert.equal(unwrap(await p.live().query({})).revision, 0);
  p.held.clear();
  p.checks[0].reply();
  const replies = (await Promise.all(claims)).map(unwrap);
  assert.equal(new Set(replies.map((r) => r.assignment.workId)).size, 100);
  assert.ok(p.checks.length <= 2, String(p.checks.length));
  // Nothing is kept for a later write.
  unwrap(await p.say(agent, 'Later'));
  assert.ok(p.checks.length <= 3);
  await settle();
  assert.equal(p.live().writes.groups.size, 0);
});

test('a write never uses a check that started before it arrived', async () => {
  const p = await open({ tickets: 20 });
  p.held.add(agent.key);
  const early = p.claim();
  await settle();
  assert.equal(p.checks.length, 1);
  p.revoked.add(agent.key);
  const late = [p.claim(), p.claim(), p.say(agent, 'Hi')];
  await settle();
  assert.equal(p.checks.length, 1);
  p.held.clear();
  p.checks[0].reply();
  assert.equal(status(await early), 200);
  assert.deepEqual((await Promise.all(late)).map(status), [403, 403, 403]);
  assert.equal(p.checks.length, 2);
  assert.equal(status(await p.claim()), 403);
});

test('access lost while the previous group is writing stops the next group', async () => {
  const p = await open();
  const slow = p.attach(0);
  await settle();
  assert.equal(p.files.length, 1);
  const next = p.rename(1, owner);
  await settle();
  // Its check waits for the edit ahead, not only for the reply before that.
  assert.equal(p.checks.length, 1);
  p.revoked.add(owner.key);
  p.files[0].reply();
  assert.equal(status(await slow), 200);
  assert.equal(status(await next), 403);
  assert.equal(p.live().ledger.head, 1);
});

test('a check over a second old is repeated once for the writes behind a slow one', async () => {
  for (const [wait, revoke, expected, total] of [
    [900, true, 200, 2],
    [1000, false, 200, 3],
    [1000, true, 403, 3],
  ]) {
    const p = await open();
    p.held.add(owner.key);
    const first = p.live().edit(owner, {
      expectedRevision: 0,
      name: 'project.rename',
      payload: { name: 'First' },
      operationId: 'first',
    });
    await settle();
    const slow = p.attach(1);
    const behind = [p.rename(2, owner), p.rename(3, owner), p.rename(4, owner)];
    p.held.clear();
    p.checks[0].reply();
    unwrap(await first);
    await settle();
    assert.equal(p.files.length, 1);
    assert.equal(p.checks.length, 2);
    if (revoke) p.revoked.add(owner.key);
    skipped += wait;
    p.files[0].reply();
    unwrap(await slow);
    assert.deepEqual(
      (await Promise.all(behind)).map(status),
      behind.map(() => expected),
    );
    assert.equal(p.checks.length, total);
    assert.equal(p.live().ledger.head, expected === 200 ? 5 : 2);
    skipped = 0;
  }
});

test('writes from one client commit in the order they were sent', async () => {
  const p = await open();
  const edits = [];
  for (let i = 0; i < 12; i++) {
    edits.push(p.rename(i));
    if (i % 5 === 0) await settle();
  }
  const replies = (await Promise.all(edits)).map(unwrap);
  assert.deepEqual(
    replies.map((r) => r.revision),
    replies.map((_, i) => i + 1),
  );
});

test('a retry in the same group replays the first result', async () => {
  const p = await open({ tickets: 20 });
  const [, a, b] = await Promise.all([
    p.claim(),
    p.claim(agent, 'same', 'w'),
    p.claim(agent, 'same', 'w'),
  ]);
  assert.deepEqual(unwrap(a), unwrap(b));
  assert.equal(unwrap(await p.claim()).counts.claimed, 3);
});

test('a pause applies to writes that were already waiting', async () => {
  const p = await open({ tickets: 20 });
  p.held.add(agent.key);
  const waiting = [p.claim(), p.claim()];
  await settle();
  unwrap(await p.live().pause(owner, true));
  p.held.clear();
  p.checks[0].reply();
  assert.deepEqual((await Promise.all(waiting)).map(status), [409, 409]);
});

test('each credential waits, fails and commits on its own', async () => {
  const p = await open({ tickets: 20 });
  const grant = { ...agent, key: 'grant', kind: 'grant' };
  const draft = { ...agent, key: 'draft', writable: false, draftOnly: true };
  const viewer = { ...agent, key: 'viewer', id: 'viewer', role: 'viewer' };
  const removed = { ...agent, key: 'removed', id: 'removed' };
  const stuck = { ...agent, key: 'stuck', id: 'stuck' };
  const broken = { ...agent, key: 'broken', id: 'broken' };
  p.revoked.add('removed');
  p.broken.add('broken');
  p.held.add('stuck');
  let answered = 0;
  const waiting = Array.from({ length: 50 }, () =>
    p.say(stuck, 'Wait').then((reply) => {
      answered++;
      return reply;
    }),
  );
  const replies = await Promise.all([
    p.rename(0, owner),
    p.claim(grant),
    p.claim(removed),
    p.rename(1, draft),
    p.say(draft, 'Draft'),
    p.claim(broken),
    p.say(viewer, 'View'),
    p.rename(1, grant),
    p.say(broken, 'Again'),
    p.claim(agent),
  ]);
  assert.deepEqual(
    replies.map(status),
    [200, 200, 403, 403, 200, 500, 403, 200, 500, 200],
  );
  // A stuck check holds one query, one group and nobody else.
  await settle();
  assert.equal(answered, 0);
  assert.equal(p.checks.filter((c) => c.key === 'stuck').length, 1);
  assert.equal(p.live().writes.groups.size, 1);
  p.broken.clear();
  assert.equal(status(await p.claim(broken)), 200);
  p.held.clear();
  p.checks.find((c) => c.key === 'stuck').reply();
  assert.ok((await Promise.all(waiting)).every((r) => r.ok));
});

test('a reset while writes wait saves nothing, and a retry succeeds', async () => {
  const p = await open({ tickets: 20 });
  p.held.add(agent.key);
  void p.claim(agent, 'lost', 'w');
  await settle();
  p.held.clear();
  p.evict();
  assert.equal(unwrap(await p.claim(agent, 'lost', 'w')).counts.claimed, 1);
});
