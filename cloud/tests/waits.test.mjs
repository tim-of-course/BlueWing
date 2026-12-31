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
  const env = {
    MEMBERSHIP_JOURNAL: 'compact',
    WORKSPACE_STORAGE: 'pinned',
    DIRECTORY: {
      prepare: () => ({
        bind: () => ({
          first: () => Promise.resolve({ 1: 1 }),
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
  const start = async (count = 1) =>
    unwrap(
      await room.start(
        lead,
        uuid(),
        Array.from({ length: count }, () => ({
          agent: uuid(),
          takeoffId: 'main',
          scope: uuid(),
        })),
        queue,
      ),
    );
  const pull = async (worker, more = {}) =>
    unwrap(
      await room.next(lead, uuid(), {
        queue,
        worker,
        takeNext: true,
        ...more,
      }),
    );
  const report = (job, status) =>
    env.WORK.getByName('org:job:' + job.workId).next(lead, 'job', uuid(), {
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
  return { room, env, start, pull, report, rename };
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
