import { afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { Pool, RendererBusy } from '../renderer/src/pool.ts';
import { Models } from '../renderer/src/models.ts';
import { createProject } from '../../src/core/geometry.ts';
import { createLibrary } from '../../src/core/assemblies.ts';
import { populate } from './wall-model.mjs';
import { agent } from './rooms.mjs';

const { compute, RenderHost } = await import('../src/compute.ts');

test('renderer saturation and queue expiry are retryable without starting another thread', async () => {
  // Zero slots make the queue deterministic. No PDF, worker or real wait.
  const pool = new Pool(0);
  const submit = () =>
    pool.run('test', 0, {}, () => assert.fail('unexpected PDF access'));
  const first = submit();
  pool.queue[0].queuedAt -= 46000;
  const queued = Array.from({ length: 48 }, submit);
  await assert.rejects(first, RendererBusy);
  await assert.rejects(submit(), RendererBusy);
  assert.equal(pool.slots.length, 0);
  for (const item of pool.queue) item.queuedAt -= 46000;
  pool.pump();
  await Promise.all(queued.map((job) => assert.rejects(job, RendererBusy)));
  assert.equal(pool.queue.length, 0);
  assert.equal(pool.slots.length, 0);
});

test('sixteen later warm requests can pass a cold one, and the seventeenth waits', () => {
  const pool = new Pool(1);
  const slot = { key: 'plan', size: 1, busy: true, models: [] };
  pool.slots.push(slot);
  const started = [];
  pool.start = (worker, item) => {
    worker.busy = true;
    started.push(item.key);
  };
  void pool.run('model', 0, { kind: 'calculate', takeoffId: 'a', project: {} });
  for (let i = 0; i < 20; i++) void pool.run('plan', 1, { kind: 'text' });
  while (pool.queue.length) {
    slot.busy = false;
    pool.pump();
  }
  assert.equal(started.indexOf('model'), 16);
  assert.equal(started.length, 21);
});

test('a second very large plan waits while other work uses the free thread', () => {
  const pool = new Pool(2);
  const size = 300 * 1024 * 1024;
  const other = { key: 'other', size: 0, busy: false, models: [] };
  pool.slots.push({ key: 'plan', size, busy: true, models: [] }, other);
  const started = [];
  pool.start = (slot, item) => {
    slot.busy = true;
    started.push(item.key);
  };
  void pool.run('second', size, { kind: 'text' });
  void pool.run('other', 1, { kind: 'text' });
  assert.deepEqual(started, ['other']);
  assert.equal(pool.queue[0].key, 'second');
});

test('kept calculations are limited by their pieces, and the latest always stays', () => {
  const project = createProject('Steel');
  populate(project, 'source', createLibrary(), 3000, 484);
  const text = JSON.stringify(project);
  const models = new Models();
  const open = (model) =>
    models.open({ model, project: text, takeoffId: 'main' });
  const first = open('0');
  assert.equal(open('0'), first);
  for (const id of ['1', '2', '3']) open(id);
  assert.deepEqual(models.ids, ['1', '2', '3']);
});

test('model affinity distinguishes same-revision drafts and takeoffs on PDF workers', () => {
  const pool = new Pool(2);
  const first = { key: 'a', busy: true, models: [] };
  const second = { key: 'b', busy: true, models: [] };
  pool.slots.push(first, second);
  const submit = (x, takeoffId = 'main') =>
    pool.run('model', 0, {
      kind: 'calculate',
      project: { id: 'shared', revision: 1, x },
      takeoffId,
    });
  void submit(1);
  void submit(2);
  void submit(2, 'phase');
  const keys = pool.queue.map((item) => item.task.model);
  assert.equal(new Set(keys).size, 3);
  second.models.push(keys[1]);
  second.busy = false;
  const started = [];
  pool.start = (slot, item) => {
    slot.busy = true;
    started.push(item.task.model);
  };
  pool.pump();
  assert.deepEqual(started, [keys[1]]);
});

test('a named calculation waits for its own thread and fails once it is dropped', async () => {
  const pool = new Pool(2);
  const task = { kind: 'calculate', takeoffId: 'main', model: 'kept' };
  await assert.rejects(pool.reuse(task), /not open/);
  const owner = { key: 'a', size: 0, busy: true, models: ['kept'] };
  const other = { key: 'b', size: 0, busy: false, models: [] };
  pool.slots.push(owner, other);
  const started = [];
  pool.start = (slot, item) => {
    slot.busy = true;
    started.push(slot);
    item.resolve(new Uint8Array());
  };
  const first = pool.reuse(task);
  assert.deepEqual(started, []);
  await pool.run('b', 1, { kind: 'text' });
  owner.busy = false;
  pool.pump();
  await first;
  assert.deepEqual(started, [other, owner]);
  const second = pool.reuse(task);
  owner.models = [];
  owner.busy = false;
  pool.pump();
  await assert.rejects(second, /not open/);
  assert.equal(started.length, 2);
});

/** Two real render hosts with a renderer that answers only when told to. */
function hosts(limit = 600) {
  const live = new Map();
  const used = { tokens: 0, jobs: 0 };
  const open = [];
  const env = {
    LOCAL_RENDERER: 'http://renderer',
    CLOUD_LIMIT: {
      limit: async () => {
        const success = ++used.tokens <= limit;
        await new Promise((resolve) => setImmediate(resolve));
        return { success };
      },
    },
    DIRECTORY: {
      prepare: () => ({
        bind: () => ({
          run: () => {
            used.jobs++;
            return Promise.resolve({ meta: { changes: 1 } });
          },
        }),
      }),
    },
    FILES: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
    PROJECTS: { getByName: () => ({ device: () => Promise.resolve(null) }) },
    RENDER: {
      getByName(name) {
        let host = live.get(name);
        if (!host) {
          host = new RenderHost({ id: { name }, waitUntil() {} }, env);
          live.set(name, host);
        }
        return host;
      },
    },
  };
  globalThis.fetch = () => {
    const on = {};
    return Promise.resolve({
      webSocket: {
        addEventListener: (name, listener) => (on[name] = listener),
        accept() {},
        close() {},
        send(text) {
          const { task } = JSON.parse(text);
          open.push({
            task,
            finish: () =>
              on.message({ data: new TextEncoder().encode('{}').buffer }),
          });
        },
      },
    });
  };
  return { env, used, open, host: env.RENDER.getByName('render-0') };
}
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 2));
const input = (key, more) => ({
  key,
  source: null,
  orgId: 'org',
  characters: 1,
  task: { kind: 'calculate', key },
  ...more,
});
/** Answer every render, including those that start later. */
async function drain({ open }) {
  let count = 0;
  for (let idle = 0; idle < 3; idle++) {
    await settle();
    for (const job of open.splice(0)) {
      job.finish();
      count++;
      idle = 0;
    }
  }
  return count;
}

test('identical cold requests use one token, and 601 different ones are refused at the limit', async () => {
  const cloud = hosts();
  const job = (takeoffId) => ({
    projectId: 'job',
    task: { kind: 'calculate', takeoffId, project: {} },
  });
  const ask = (name) => compute(cloud.env, agent, job(name), 'cloud');
  const same = Array.from({ length: 12 }, () => ask('same'));
  assert.equal(await drain(cloud), 1);
  for (const { source } of await Promise.all(same))
    assert.equal(source, 'cloud');
  assert.deepEqual(cloud.used, { tokens: 1, jobs: 1 });
  for (let i = 1; i < 600; i += 16) {
    const batch = Array.from({ length: Math.min(16, 600 - i) }, (_, n) =>
      ask(String(i + n)),
    );
    await drain(cloud);
    await Promise.all(batch);
  }
  assert.deepEqual(cloud.used, { tokens: 600, jobs: 600 });
  // Everyone who joined the refused job learns why. It costs no allowance.
  const refused = await Promise.allSettled([ask('last'), ask('last')]);
  for (const { reason } of refused) {
    assert.equal(reason.status, 429);
    assert.match(reason.message, /Wait a minute/);
  }
  assert.deepEqual(cloud.used, { tokens: 601, jobs: 600 });
  await assert.rejects(
    compute(cloud.env, { ...agent, noCloudJobs: 1 }, job('own'), 'cloud'),
    { status: 403 },
  );
  assert.equal(cloud.used.tokens, 601);
});

test('a job sent to the other host is counted once', async () => {
  const cloud = hosts();
  const jobs = Array.from({ length: 20 }, (_, i) =>
    cloud.host.render(input(String(i)), 1),
  );
  assert.equal(await drain(cloud), 20);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.deepEqual(cloud.used, { tokens: 20, jobs: 20 });
});
