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
const waiting = (worker, more = {}) => ({
  queue,
  worker,
  takeNext: true,
  waitSeconds: 4,
  ...more,
});
const names = (n) => Array.from({ length: n }, (_, i) => 'W' + String(i));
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
            storage: {
              kv,
              rows,
              transactionSync: (save) => save(),
              setAlarm: () => Promise.resolve(),
            },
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
  const project = createProject('Job', 'job');
  project.sheets.plan = {
    id: 'plan',
    assetId: 'file',
    name: 'Plan',
    pageIndex: 0,
    width: 600,
    height: 600,
  };
  unwrap(await room.initialize(project));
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
  /** One work_next call with waitSeconds, in the order the MCP tool runs it. */
  const call = async (input, op = uuid(), actor = lead) => {
    let reply = unwrap(await room.next(actor, op, input));
    if (reply.handoff)
      reply = unwrap(
        await env.WORK.getByName('org:job:' + reply.handoff).next(
          actor,
          'job',
          op,
          input,
          reply.handoff,
        ),
      );
    return reply.waiting
      ? unwrap(
          await room.standby(
            actor,
            input.queue,
            input.worker,
            input.waitSeconds,
          ),
        )
      : reply;
  };
  /** A worker that repeats the identical call while it is told to. */
  const worker = async (name, more = {}, actor = lead) => {
    const input = waiting(name, more);
    const op = uuid();
    for (let calls = 1; ; calls++) {
      const reply = await call(input, op, actor);
      if (!reply.waiting) return { ...reply, calls };
    }
  };
  return { room, env, access, start, pull, report, rename, call, worker };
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
  const batch = room.activity(lead, 0, 5, {
    queue,
    queueView: 'counts',
    waitForBatch: true,
  });
  for (let i = 0; i < 5; i++) await rename();
  assert.ok(await asleep(room, batch));
  unwrap(await report(assignment, 'ready'));
  const settled = unwrap(await batch);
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

test('everything that concerns a queue still ends its batch wait', async () => {
  const setup = async (leaseSeconds) => {
    const context = await open();
    const { room, env, start, pull } = context;
    await start(2);
    const job = (await pull('A', { leaseSeconds })).assignment;
    const other = (await pull('B')).assignment;
    // Finish the second task, so it is ready to approve.
    const draft = env.WORK.getByName('org:job:' + other.workId);
    const point = { id: 'dot', name: 'Dot', kind: 'count', sheetId: 'plan' };
    const done = unwrap(
      await draft.next(lead, 'job', uuid(), {
        queue,
        worker: 'B',
        takeNext: false,
        report: {
          workId: other.workId,
          attempt: 1,
          expectedRevision: 0,
          status: 'finish',
          commands: [
            {
              name: 'geometry.put',
              payload: { ...point, points: [{ x: 9, y: 9 }] },
            },
          ],
        },
      }),
    );
    assert.equal(done.saved.status, 'ready');
    const batch = room.activity(lead, 0, 5, { queue, waitForBatch: true });
    if (!leaseSeconds) assert.ok(await asleep(room, batch));
    return { ...context, job, other, draft, batch };
  };
  const cases = {
    settled: ({ room, job }) => room.discard(lead, uuid(), job.workId, 0, 0, 1),
    blocked: ({ report, job }) => report(job, 'blocked'),
    control: ({ room }) => room.pause(editor, true),
    message: ({ room }) => room.send(editor, uuid(), { id: 1, text: 'Hi' }),
    revision: ({ draft, other }) =>
      draft.submit(
        lead,
        { projectId: 'job', workId: other.workId },
        uuid(),
        1,
        undefined,
        true,
        1,
      ),
  };
  for (const [reason, act] of Object.entries(cases)) {
    const context = await setup();
    unwrap(await act(context));
    assert.equal(unwrap(await context.batch).reason, reason);
  }
  const { batch } = await setup(1);
  assert.equal(unwrap(await batch).reason, 'lease');
});

test('each free task wakes one waiting worker', async () => {
  const { room, start, report, worker } = await open();
  const next = room.next.bind(room);
  let pulls = 0;
  room.next = (...args) => {
    pulls++;
    return next(...args);
  };
  const all = names(6).map((name) => worker(name));
  assert.ok(await asleep(room, Promise.race(all)));
  assert.equal(pulls, 6);
  await start(2);
  const [first, second] = await Promise.all(all.slice(0, 2));
  assert.notEqual(first.assignment.workId, second.assignment.workId);
  assert.equal(first.calls, 2);
  assert.ok(await asleep(room, Promise.race(all.slice(2))));
  assert.equal(pulls, 8);
  // A released task wakes the next worker. A blocked or discarded one does not.
  unwrap(await report(first.assignment, 'release'));
  const third = (await all[2]).assignment;
  assert.equal(third.workId, first.assignment.workId);
  unwrap(await report(third, 'blocked'));
  unwrap(await room.discard(lead, uuid(), third.workId, 0, 0, 2));
  assert.ok(await asleep(room, Promise.race(all.slice(3))));
  assert.equal(pulls, 11);
  await start(3);
  await Promise.all(all.slice(3));
});
test('no task is missed as workers go to sleep', async () => {
  const { room, start, worker } = await open();
  for (let gap = 0; gap < 25; gap++) {
    const crew = names(3).map((name) => worker(name + '-' + String(gap)));
    // Vary where a start lands between an empty pull and its wait.
    for (let i = 0; i < gap; i++) await Promise.resolve();
    const begun = Date.now();
    const work = await Promise.all([start(), start(), start()]);
    const taken = await Promise.all(crew);
    assert.deepEqual(
      taken.map((r) => r.assignment.workId).sort(),
      work.map(([w]) => w.id).sort(),
    );
    assert.ok(Date.now() - begun < 2000);
  }
  // Exactly between the two, the wait has to look before it sleeps.
  const input = waiting('Last');
  assert.equal(unwrap(await room.next(lead, 'last', input)).waiting, true);
  await start();
  assert.ok(!(await asleep(room, room.standby(lead, queue, 'Last', 4))));
});
test('a client that vanished while waiting is never given a task', async () => {
  const { room, start, call, pull } = await open();
  // It asked once, slept, and never hears or repeats anything again.
  const input = waiting('Gone');
  const gone = call(input, 'gone');
  assert.ok(await asleep(room, gone));
  const [{ id }] = await start();
  assert.equal((await gone).waiting, true);
  assert.equal((await gone).counts.pending, 1);
  // Anyone who asks gets it at once. Its place in line held nothing back.
  assert.equal((await pull('Other')).assignment.workId, id);
  // If it comes back after all, the same call simply asks again.
  const back = call(input, 'gone');
  assert.ok(await asleep(room, back));
  const [second] = await start();
  assert.equal((await back).waiting, true);
  const claim = await call(input, 'gone');
  assert.equal(claim.assignment.workId, second.id);
  assert.deepEqual(await call(input, 'gone'), claim);
});
test('a task its first worker leaves alone is offered to the next', async () => {
  const { room, start, call, worker } = await open();
  const gone = call(waiting('Gone'));
  assert.ok(await asleep(room, gone));
  const patient = worker('Patient');
  assert.ok(await asleep(room, patient));
  await start();
  await gone;
  // Unrelated queue work must not wake a second worker for the same task.
  unwrap(
    await room.start(
      lead,
      uuid(),
      [{ agent: 'x', takeoffId: 'main', scope: 'x' }],
      'Windows',
    ),
  );
  assert.ok(await asleep(room, patient));
  // Skip ahead rather than sleeping for the 15 seconds.
  const real = Date.now;
  Date.now = () => real() + 15_000;
  try {
    room.standbys.check();
  } finally {
    Date.now = real;
  }
  assert.ok((await patient).assignment);
});
test('a repeat during the wait never takes a second task', async () => {
  const { room, start, call, pull } = await open();
  const input = waiting('A');
  const lost = call(input, 'same');
  assert.ok(await asleep(room, lost));
  const retry = call(input, 'same');
  // The retry takes the place over. An error keeps the two from alternating.
  await assert.rejects(lost, { status: 409 });
  assert.ok(await asleep(room, retry));
  await start(2);
  assert.equal((await retry).waiting, true);
  const [a, b] = await Promise.all([call(input, 'same'), call(input, 'same')]);
  assert.ok(a.assignment);
  assert.deepEqual(a, b);
  assert.ok((await pull('B')).assignment);
  assert.equal((await pull('C')).assignment, null);
  const changed = await room.next(lead, 'same', waiting('Changed'));
  assert.equal(changed.status, 409);
});
test('an ordinary empty pull is still final', async () => {
  const { room, start } = await open();
  const input = { queue, worker: 'A', takeNext: true };
  const empty = unwrap(await room.next(lead, 'empty', input));
  assert.equal(empty.assignment, null);
  assert.equal(empty.waiting, undefined);
  await start();
  assert.deepEqual(unwrap(await room.next(lead, 'empty', input)), empty);
});
test('a lapsed lease wakes one worker, on a large project too', async () => {
  const { room, start, pull, worker } = await open();
  const [{ id }] = await start();
  await pull('Lost', { leaseSeconds: 1 });
  // The project server is missing here, so any use of it would fail.
  const { kv } = room.ledger;
  kv.put('large', true);
  kv.put('snapshot:0', { lines: 1, length: 1 });
  assert.ok(room.ledger.remote);
  const crew = names(3).map((name) => worker(name));
  const begun = Date.now();
  const { assignment } = await Promise.race(crew);
  assert.ok(Date.now() - begun < 2500);
  assert.equal(assignment.workId, id);
  assert.equal(assignment.attempt, 2);
  assert.ok(await asleep(room, Promise.race(crew.slice(1))));
  void room.pause(editor, true);
  await Promise.allSettled(crew);
});
test('a pause, a message or lost access ends the wait', async () => {
  const { room, access, call } = await open();
  const child = { ...lead, key: 'child', parentId: 'key' };
  const paused = call(waiting('A'));
  assert.ok(await asleep(room, paused));
  unwrap(await room.pause(editor, true));
  await assert.rejects(paused, { status: 409 });
  unwrap(await room.pause(editor, false));

  const told = call(waiting('B'));
  const revoked = call(waiting('C', { waitSeconds: 1 }), uuid(), child);
  assert.ok(await asleep(room, Promise.race([told, revoked])));
  unwrap(await room.send(editor, uuid(), { id: 1, text: 'Stop.' }));
  assert.equal((await told).waiting, true);
  assert.equal(room.contact(lead, 'work_next').unread, 1);
  // A subagent has no messages of its own, and learns nothing once revoked.
  access.left = 0;
  await assert.rejects(revoked, { status: 403 });
});
test('a proposal connection wakes only for its own proposals', async () => {
  const { room, start, worker } = await open();
  const draft = { ...lead, key: 'draft', writable: false, draftOnly: true };
  const mine = worker('Draft', {}, draft);
  const stranger = { ...lead, id: 'other', key: 'other' };
  const foreign = worker('Other', {}, stranger);
  assert.ok(await asleep(room, Promise.race([mine, foreign])));
  await start();
  assert.ok(await asleep(room, Promise.race([mine, foreign])));
  const [proposal] = await start(1, draft);
  assert.equal((await mine).assignment.workId, proposal.id);
  assert.equal((await mine).calls, 2);
  assert.ok(await asleep(room, foreign));
  void room.pause({ ...editor, id: 'other' }, true);
  await assert.rejects(foreign, { status: 409 });
});
test('waiting workers cannot use up the places of other waits', async () => {
  const { room, start, call, worker } = await open();
  const crew = names(100).map((name) => worker(name));
  assert.ok(await asleep(room, Promise.race(crew)));
  // Past its own limit a pull answers at once, as it does without waiting.
  const extra = await call(waiting('Extra'));
  assert.equal(extra.assignment, null);
  assert.equal(extra.waiting, undefined);
  // A worker whose client timed out still has its place, first in line.
  const input = waiting('Retry');
  const other = await open();
  const lost = other.call(input, 'retry');
  assert.ok(await asleep(other.room, lost));
  const rest = names(99).map((name) => other.call(waiting(name)));
  assert.ok(await asleep(other.room, Promise.race(rest)));
  const retry = other.call(input, 'retry');
  await assert.rejects(lost, { status: 409 });
  assert.ok(await asleep(other.room, Promise.race([retry, ...rest])));
  await other.start();
  assert.equal((await retry).waiting, true);
  assert.ok(await asleep(other.room, Promise.race(rest)));
  void other.room.pause(editor, true);
  await Promise.allSettled(rest);
  const watching = names(128).map(() => room.activity(lead, 0, 3));
  assert.ok(await asleep(room, Promise.race(watching)));
  assert.equal((await room.activity(lead, 0, 3)).status, 429);
  await start(32);
  const claims = await Promise.all(crew.slice(0, 32));
  assert.equal(new Set(claims.map((c) => c.assignment.workId)).size, 32);
  void room.pause(editor, true);
  await Promise.allSettled([...crew, ...watching]);
});
