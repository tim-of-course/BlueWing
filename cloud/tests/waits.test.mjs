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
  const access = { revoked: false, checks: 0 };
  const env = {
    MEMBERSHIP_JOURNAL: 'compact',
    WORKSPACE_STORAGE: 'pinned',
    DIRECTORY: {
      prepare: () => ({
        bind: () => ({
          first: () => {
            access.checks++;
            return Promise.resolve(access.revoked ? null : { 1: 1 });
          },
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
async function asleep(call) {
  const idle = Symbol('idle');
  return (await Promise.race([call, delay(20, idle)])) === idle;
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
  assert.ok(await asleep(waiting));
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
  assert.ok(await asleep(batch));
  unwrap(await room.send(editor, uuid(), { id: 1, text: 'Stop.' }));
  const woken = unwrap(await batch);
  assert.equal(woken.reason, 'message');
  assert.equal(woken.unreadUserMessage, 1);
  assert.equal(woken.edits.length, 1);
});
