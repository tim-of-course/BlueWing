import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { agent, owner, rooms } from './rooms.mjs';
import { room } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import { createProject } from '../../src/core/geometry.ts';

/** Let every reply, timer and queued write that can run do so. */
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((done) => setTimeout(done, 1));
};
const status = (reply) => (reply.ok ? 200 : reply.status);

/** D1 decides as soon as a query arrives. The test chooses when it replies,
 * so a held reply can already be out of date. */
async function open({ tickets = 0 } = {}) {
  const { env } = rooms();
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

test('100 agents that claim together share a few checks', async () => {
  const p = await open({ tickets: 100 });
  const claims = Array.from({ length: 100 }, () => p.claim());
  const replies = (await Promise.all(claims)).map(unwrap);
  assert.equal(new Set(replies.map((r) => r.assignment.workId)).size, 100);
  // At most 32 use one check.
  assert.equal(p.checks.length, 4);
  // An answer is never kept for a later claim.
  p.revoked.add(agent.key);
  assert.equal(status(await p.claim()), 403);
  assert.equal(p.checks.length, 5);
});

test('a claim never uses a check that started before it arrived', async () => {
  const p = await open({ tickets: 20 });
  p.held.add(agent.key);
  const early = [p.claim(), p.claim()];
  await settle();
  assert.equal(p.checks.length, 1);
  p.revoked.add(agent.key);
  const late = [p.claim(), p.claim()];
  await settle();
  p.held.clear();
  p.checks[0].reply();
  assert.deepEqual((await Promise.all(early)).map(status), [200, 200]);
  assert.deepEqual((await Promise.all(late)).map(status), [403, 403]);
});

test('access lost during a slow write stops every claim queued behind it', async () => {
  const p = await open({ tickets: 20 });
  const ahead = p.claim();
  const slow = p.attach(0);
  const behind = [p.claim(), p.claim(), p.claim()];
  await settle();
  // The claims behind have not been checked yet, however long this takes.
  assert.equal(p.files.length, 1);
  assert.equal(p.checks.length, 2);
  p.revoked.add(agent.key);
  p.files[0].reply();
  assert.equal(status(await ahead), 200);
  assert.equal(status(await slow), 200);
  assert.deepEqual((await Promise.all(behind)).map(status), [403, 403, 403]);
});

test('any other queued action ends the sharing and keeps its place', async () => {
  const p = await open({ tickets: 20 });
  const read = () => p.live().query({});
  const between = [
    () => p.rename(0, agent),
    () => p.say(agent, 'Hi'),
    read,
    () => p.live().inbox(owner),
  ];
  for (const [index, action] of between.entries()) {
    p.checks.length = 0;
    const replies = [p.claim(), action(), p.claim(), p.claim()];
    assert.ok((await Promise.all(replies)).every((r) => r.ok));
    assert.equal(p.checks.length, index < 2 ? 3 : 2);
  }
});

test('a pause stops the claims queued after it', async () => {
  const p = await open({ tickets: 20 });
  p.held.add(agent.key);
  const replies = [
    p.claim(),
    p.claim(),
    p.live().pause(owner, true),
    p.claim(),
    p.claim(),
  ];
  await settle();
  p.held.clear();
  p.checks[0].reply();
  assert.deepEqual(
    (await Promise.all(replies)).map(status),
    [200, 200, 200, 409, 409],
  );
  assert.equal(p.checks.length, 1);
});

test('edits and messages are each checked at the front of the queue', async () => {
  const p = await open();
  const edits = Array.from({ length: 6 }, (_, i) => p.rename(i));
  const messages = Array.from({ length: 3 }, () => p.say(agent, 'Hi'));
  const replies = await Promise.all([...edits, ...messages]);
  assert.ok(replies.every((r) => r.ok));
  assert.equal(p.checks.length, 9);
});

test('after a failed check the next claim makes its own', async () => {
  const p = await open({ tickets: 20 });
  p.held.add(agent.key);
  const claims = [p.claim(agent, 'first', 'w'), p.claim(), p.claim()];
  await settle();
  p.held.clear();
  p.checks[0].fail(new Error('D1_ERROR: unavailable'));
  assert.deepEqual((await Promise.all(claims)).map(status), [500, 200, 200]);
  assert.equal(p.checks.length, 2);
  // Nothing was saved for the failed claim, so its retry gets a task.
  const retry = unwrap(await p.claim(agent, 'first', 'w'));
  assert.equal(retry.counts.claimed, 3);
});

test('credentials never share a check', async () => {
  const p = await open({ tickets: 20 });
  const grant = { ...agent, key: 'grant', kind: 'grant' };
  const draft = { ...agent, key: 'draft', writable: false, draftOnly: true };
  const viewer = { ...agent, key: 'viewer', id: 'viewer', role: 'viewer' };
  const removed = { ...agent, key: 'removed', id: 'removed' };
  const broken = { ...agent, key: 'broken', id: 'broken' };
  p.revoked.add('removed');
  p.broken.add('broken');
  const list = [grant, removed, draft, viewer, broken, owner, removed, agent];
  const replies = await Promise.all(list.map((who) => p.claim(who)));
  assert.deepEqual(
    replies.map(status),
    [200, 403, 200, 403, 500, 200, 403, 200],
  );
  // The viewer is refused without asking D1. Order is unchanged.
  assert.deepEqual(
    p.checks.map((c) => c.key),
    list.filter((who) => who !== viewer).map((who) => who.key),
  );
});

test('a retry beside the first request replays its result', async () => {
  const p = await open({ tickets: 20 });
  const [, a, b] = await Promise.all([
    p.claim(),
    p.claim(agent, 'same', 'w'),
    p.claim(agent, 'same', 'w'),
  ]);
  assert.equal(p.checks.length, 1);
  assert.deepEqual(unwrap(a), unwrap(b));
  assert.equal(unwrap(await p.claim()).counts.claimed, 3);
});
