import { mock, test } from 'bun:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createProject } from '../../src/core/geometry.ts';
import { unwrap } from '../src/ledger.ts';

void mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx, env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
globalThis.WebSocketRequestResponsePair ??= class {};
const { ProjectRoom, WorkRoom } = await import('../src/rooms.ts');

const lead = {
  id: 'tester',
  name: 'Tester',
  kind: 'token',
  key: 'key',
  orgId: 'org',
  role: 'owner',
  writable: true,
};
const editor = { ...lead, kind: 'session', key: 'web' };
const queue = 'Doors';
let operations = 0;
const uuid = () => 'op-' + String(++operations);

/** The real rooms on in-memory rows, wired to each other by name. */
async function open() {
  const access = { left: Infinity };
  const env = {
    MEMBERSHIP_JOURNAL: 'compact',
    WORKSPACE_STORAGE: 'pinned',
    DIRECTORY: {
      prepare: () => ({
        bind: () => ({
          first: () => Promise.resolve(access.left-- > 0 ? { 1: 1 } : null),
          run: () => Promise.resolve({}),
        }),
      }),
    },
  };
  const objects = (Room) => {
    const opened = new Map();
    return {
      getByName(name) {
        if (!opened.has(name)) {
          const rows = new Map();
          const kv = {
            get: (key) => structuredClone(rows.get(key)),
            put: (key, value) => rows.set(key, structuredClone(value)),
            delete: (key) => rows.delete(key),
            list: ({ prefix }) =>
              structuredClone(
                [...rows].filter(([key]) => key.startsWith(prefix)),
              ),
          };
          const ctx = {
            storage: { kv, rows, transactionSync: (save) => save() },
            id: { name },
            waitUntil() {},
            setWebSocketAutoResponse() {},
            getWebSockets: () => [],
          };
          opened.set(name, new Room(ctx, env));
        }
        return opened.get(name);
      },
    };
  };
  env.PROJECTS = objects(ProjectRoom);
  env.WORK = objects(WorkRoom);
  const room = env.PROJECTS.getByName('org:job');
  unwrap(await room.initialize(createProject('Job', 'job')));
  const start = async (count = 1, actor = lead) =>
    unwrap(
      await room.start(
        actor,
        uuid(),
        Array.from({ length: count }, () => ({
          agent: uuid(),
          takeoffId: 'main',
          scope: uuid(),
        })),
        queue,
      ),
    );
  const pull = async (worker, more = {}, actor = lead) =>
    unwrap(
      await room.next(actor, uuid(), {
        queue,
        worker,
        takeNext: true,
        ...more,
      }),
    );
  const report = (job, status, actor = lead) =>
    env.WORK.getByName('org:job:' + job.workId).next(actor, 'job', uuid(), {
      queue,
      worker: job.ticket.worker,
      takeNext: false,
      report: {
        workId: job.workId,
        attempt: job.attempt,
        expectedRevision: job.revision,
        status,
        ...(status === 'blocked' ? { note: 'Check the scale.' } : {}),
      },
    });
  let revision = 0;
  const rename = async () =>
    unwrap(
      await room.edit(editor, {
        name: 'project.rename',
        payload: { name: uuid() },
        expectedRevision: revision++,
        operationId: uuid(),
      }),
    );
  return { room, env, access, start, pull, report, rename };
}
/** Whether a call is still asleep after everything queued has run. */
async function asleep(room, call) {
  for (let i = 0; i < 5; i++) {
    await delay(2);
    await room.ledger.run(() => {});
  }
  const idle = Symbol('idle');
  return (await Promise.race([call, delay(0, idle)])) === idle;
}

test('live edits do not end a batch wait', async () => {
  const { room, start, pull, report, rename } = await open();
  await start();
  const { assignment } = await pull('A');
  // Already behind when it asks, then more edits land while it sleeps.
  await rename();
  const waiting = room.activity(lead, 0, 5, {
    queue,
    queueView: 'counts',
    waitForBatch: true,
  });
  for (let i = 0; i < 5; i++) await rename();
  assert.ok(await asleep(room, waiting));
  unwrap(await report(assignment, 'ready'));
  const settled = unwrap(await waiting);
  assert.equal(settled.reason, 'settled');
  assert.equal(settled.revision, 6);
  assert.equal(settled.counts.ready, 1);
});
test('an edit still ends an ordinary wait, and a message ends a batch wait', async () => {
  const { room, start, rename } = await open();
  await start();
  const ordinary = room.activity(lead, 0, 5);
  const batch = room.activity(lead, 0, 5, { queue, waitForBatch: true });
  await rename();
  assert.equal(unwrap(await ordinary).reason, 'revision');
  assert.ok(await asleep(room, batch));
  unwrap(await room.send(editor, uuid(), { id: 1, text: 'Stop.' }));
  const woken = unwrap(await batch);
  assert.equal(woken.reason, 'message');
  assert.equal(woken.unreadUserMessage, 1);
  assert.equal(woken.edits.length, 1);
});

// Pulls that wait. A lease is required, so every held pull carries one.
const holding = (worker, more = {}) => ({
  queue,
  worker,
  takeNext: true,
  leaseSeconds: 600,
  waitSeconds: 5,
  ...more,
});
const names = (n) => Array.from({ length: n }, (_, i) => 'W' + String(i));
const taken = (replies) =>
  replies.map((r) => unwrap(r).assignment?.workId).filter(Boolean);
const count = (room, name) => {
  const real = room[name].bind(room);
  const calls = { count: 0 };
  room[name] = (...args) => {
    calls.count++;
    return real(...args);
  };
  return calls;
};

test('each free task wakes one waiting worker', async () => {
  const { room, start, pull, report } = await open();
  const pulls = count(room, 'next');
  const held = names(6).map((w) => room.hold(lead, uuid(), holding(w)));
  assert.ok(await asleep(room, Promise.race(held)));
  assert.equal(pulls.count, 6);
  // Two tasks in one call, then a release and a task taken by someone else.
  await start(2);
  const first = await Promise.all(held.slice(0, 2));
  assert.equal(new Set(taken(first)).size, 2);
  assert.ok(await asleep(room, Promise.race(held.slice(2))));
  assert.equal(pulls.count, 8);
  const job = unwrap(first[0]).assignment;
  unwrap(await report(job, 'release'));
  const third = unwrap(await held[2]).assignment;
  assert.equal(third.workId, job.workId);
  assert.equal(third.attempt, 2);
  unwrap(await report(third, 'blocked'));
  assert.ok(await asleep(room, Promise.race(held.slice(3))));
  // The release and the blocked report are pulls too, but wake nobody else.
  assert.equal(pulls.count, 11);
  // Discarding work frees nothing, and starting it again wakes the next one.
  unwrap(await room.discard(lead, uuid(), third.workId, 0, 0, 2));
  assert.ok(await asleep(room, Promise.race(held.slice(3))));
  await start(4);
  assert.equal(taken(await Promise.all(held.slice(3))).length, 3);
  assert.ok((await pull('Late')).assignment);
});
test('no task is missed or shared when work arrives as pulls go to sleep', async () => {
  const { room, start } = await open();
  // Vary where each start lands between a pull's check and its registration.
  for (let gap = 0; gap < 25; gap++) {
    const held = names(3).map((w) =>
      room.hold(lead, uuid(), holding(w + '-' + String(gap))),
    );
    for (let i = 0; i < gap; i++) await Promise.resolve();
    const work = await Promise.all([start(1), start(1), start(1)]);
    assert.deepEqual(
      taken(await Promise.all(held)).sort(),
      work.map(([w]) => w.id).sort(),
    );
  }
});
test('a waiting pull never blocks edits or other pulls', async () => {
  const { room, start, pull, rename } = await open();
  const held = room.hold(lead, uuid(), holding('Held'));
  assert.ok(await asleep(room, held));
  await rename();
  assert.equal((await pull('Quick')).assignment, null);
  assert.ok(await asleep(room, held));
  await start();
  assert.ok(unwrap(await held).assignment);
});
test('a retry while the first call is held shares its one task', async () => {
  const { room, start, pull } = await open();
  const input = holding('A');
  const first = room.hold(lead, 'same', input);
  assert.ok(await asleep(room, first));
  const retry = room.hold(lead, 'same', { ...input, waitSeconds: 4 });
  assert.ok(await asleep(room, retry));
  await start(2);
  const [a, b] = await Promise.all([first, retry]);
  assert.deepEqual(unwrap(a), unwrap(b));
  assert.ok(unwrap(a).assignment);
  // The second task stayed free, and a late retry still gets the receipt.
  assert.deepEqual(unwrap(await room.hold(lead, 'same', input)), unwrap(a));
  const other = (await pull('B')).assignment;
  assert.notEqual(other.workId, unwrap(a).assignment.workId);
  const changed = await room.hold(lead, 'same', holding('C'));
  assert.equal(changed.status, 409);
});
test('an empty wait is recorded once, so a late retry cannot claim', async () => {
  const { room, start } = await open();
  const input = holding('A', { waitSeconds: 0.05 });
  const empty = unwrap(await room.hold(lead, 'empty', input));
  assert.equal(empty.assignment, null);
  await start();
  assert.deepEqual(unwrap(await room.hold(lead, 'empty', input)), empty);
});
test('a lapsed lease wakes one waiter and keeps the last save', async () => {
  const { room, start, pull } = await open();
  const [{ id }] = await start();
  // A client that vanished while holding a task leaves nothing but its lease.
  const lost = (await pull('Lost', { leaseSeconds: 1 })).assignment;
  assert.equal(lost.workId, id);
  const pulls = count(room, 'next');
  const held = names(3).map((w) => room.hold(lead, uuid(), holding(w)));
  const next = unwrap(await Promise.race(held)).assignment;
  assert.equal(next.workId, id);
  assert.equal(next.attempt, 2);
  assert.ok(await asleep(room, Promise.race(held.slice(1))));
  // Three first looks, one wake, and its handoff through the draft.
  assert.equal(pulls.count, 5);
  unwrap(await room.pause(editor, true));
  await Promise.all(held);
});
test('waiting on a large project never loads it here', async () => {
  const { room, start, pull } = await open();
  await start();
  await pull('Lost', { leaseSeconds: 1 });
  const { kv } = room.ledger;
  kv.put('large', true);
  kv.put('snapshot:0', { lines: 1, length: 1 });
  assert.ok(room.ledger.remote);
  // Neither the handoff of a lapsed claim nor the wait asks the project
  // server, which this environment does not have.
  const held = room.hold(lead, uuid(), holding('Next'));
  assert.equal(unwrap(await held).assignment.attempt, 2);
});
test('a renewed lease keeps its worker and the waiter asleep', async () => {
  const { room, env, start, pull } = await open();
  await start();
  const job = (await pull('Busy', { leaseSeconds: 1 })).assignment;
  const held = room.hold(lead, uuid(), holding('Next', { waitSeconds: 1.6 }));
  assert.ok(await asleep(room, held));
  unwrap(
    await env.WORK.getByName('org:job:' + job.workId).next(
      lead,
      'job',
      uuid(),
      {
        queue,
        worker: 'Busy',
        takeNext: false,
        leaseSeconds: 600,
        report: {
          workId: job.workId,
          attempt: 1,
          expectedRevision: 0,
          status: 'renew',
        },
      },
    ),
  );
  assert.equal(unwrap(await held).assignment, null);
});
test('a pause or a message ends the wait', async () => {
  const { room, start } = await open();
  const paused = room.hold(lead, uuid(), holding('A'));
  assert.ok(await asleep(room, paused));
  unwrap(await room.pause(editor, true));
  assert.equal((await paused).status, 409);
  unwrap(await room.pause(editor, false));

  const told = room.hold(lead, uuid(), holding('B'));
  // A terminal subagent gets no messages. Its lead does.
  const child = { ...lead, key: 'child', parentId: 'key' };
  const worker = room.hold(child, uuid(), holding('C'));
  assert.ok(await asleep(room, Promise.race([told, worker])));
  unwrap(await room.send(editor, uuid(), { id: 1, text: 'Stop.' }));
  assert.equal(unwrap(await told).assignment, null);
  assert.equal(room.contact(lead, 'work_next').unread, 1);
  assert.ok(await asleep(room, worker));

  const [work] = await start();
  assert.equal(unwrap(await worker).assignment.workId, work.id);
});
test('revoked access leaves the task for someone else', async () => {
  const { room, access, start, pull } = await open();
  const held = room.hold(lead, uuid(), holding('A'));
  assert.ok(await asleep(room, held));
  // The start passes its own check. The waiter's check comes after it.
  access.left = 1;
  const [work] = await start();
  assert.equal((await held).status, 403);
  access.left = Infinity;
  assert.equal((await pull('B')).assignment.workId, work.id);
});
test('a proposal connection waits only for its own proposals', async () => {
  const { room, start } = await open();
  const draft = { ...lead, key: 'draft', writable: false, draftOnly: true };
  const held = room.hold(draft, uuid(), holding('Draft'));
  const stranger = { ...lead, id: 'other', key: 'other' };
  const foreign = room.hold(stranger, uuid(), holding('Other'));
  assert.ok(await asleep(room, Promise.race([held, foreign])));
  const [ordinary] = await start();
  assert.ok(await asleep(room, Promise.race([held, foreign])));
  const [proposal] = await start(1, draft);
  assert.equal(unwrap(await held).assignment.workId, proposal.id);
  assert.notEqual(proposal.id, ordinary.id);
  assert.ok(await asleep(room, foreign));
  unwrap(await room.pause({ ...editor, id: 'other' }, true));
  await foreign;
});
test('waiting calls share one limit, and a refusal records nothing', async () => {
  const { room, start } = await open();
  const watching = names(100).map(() => room.activity(lead, 0, 5));
  const held = names(28).map((w) => room.hold(lead, uuid(), holding(w)));
  assert.ok(await asleep(room, Promise.race([...watching, ...held])));
  assert.equal((await room.activity(lead, 0, 5)).status, 429);
  const refused = await room.hold(lead, 'later', holding('Later'));
  assert.equal(refused.status, 429);
  await start(29);
  assert.equal(taken(await Promise.all(held)).length, 28);
  // The same operation can still claim, and a free task needs no seat.
  const retry = await room.hold(lead, 'later', holding('Later'));
  assert.ok(unwrap(retry).assignment);
  await Promise.all(watching);
});
test('a wait needs a lease and cannot carry a report', async () => {
  const { room, start, pull } = await open();
  await start();
  const job = (await pull('A')).assignment;
  const bare = holding('B', { leaseSeconds: undefined });
  assert.equal((await room.hold(lead, uuid(), bare)).status, 400);
  const report = {
    workId: job.workId,
    attempt: 1,
    expectedRevision: 0,
    status: 'ready',
  };
  const both = await room.hold(lead, uuid(), holding('A', { report }));
  assert.equal(both.status, 400);
  assert.match(both.message, /Report without waitSeconds/);
});
