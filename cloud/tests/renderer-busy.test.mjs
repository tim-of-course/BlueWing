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
    FILES: {
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      head: () => Promise.resolve({ size: 1 }),
    },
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
  const answer = new TextEncoder().encode('{"text":"","truncated":false}');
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
            finish: () => on.message({ data: answer.buffer }),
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
/** What a tool call does for one calculation. A refusal lasts for a moment, so
 * every test uses its own organization. */
const asks = (cloud, orgId) => (takeoffId) =>
  compute(
    cloud.env,
    { ...agent, orgId },
    { projectId: 'job', task: { kind: 'calculate', takeoffId, project: {} } },
    'cloud',
  );

test('jobs that join another and saved results are free', async () => {
  const cloud = hosts();
  const ask = asks(cloud, 'joins');
  const same = Array.from({ length: 12 }, () => ask('same'));
  assert.equal(await drain(cloud), 1);
  for (const { source } of await Promise.all(same))
    assert.equal(source, 'cloud');
  assert.deepEqual(cloud.used, { tokens: 1, jobs: 1 });

  const sheet = { id: 's', assetId: 'a', pageIndex: 0, width: 9, height: 9 };
  const bounds = { x: 1, y: 1, width: 2, height: 2 };
  const task = { kind: 'text', mode: 'plan', sheet, bounds };
  const read = () =>
    compute(
      cloud.env,
      { ...agent, orgId: 'joins' },
      { projectId: 'job', task },
      'cloud',
    );
  const first = read();
  await drain(cloud);
  assert.equal((await first).source, 'cloud');
  // The host still has this one. Later it comes from storage.
  assert.equal((await read()).source, 'cache');
  cloud.env.FILES.get = () =>
    Promise.resolve({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) });
  assert.equal((await read()).source, 'cache');
  assert.deepEqual(cloud.used, { tokens: 2, jobs: 2 });
});

test('the limit is exact for simultaneous jobs, and a refused job still uses it', async () => {
  const cloud = hosts();
  const jobs = Array.from({ length: 700 }, (_, i) =>
    cloud.host.admit(input(String(i)), 1),
  );
  assert.equal(await drain(cloud), 32);
  const count = { rendered: 0, full: 0, limited: 0 };
  for (const reply of await Promise.all(jobs)) {
    if (reply.ok) count.rendered++;
    else {
      assert.equal(reply.status, 429);
      if (/queue is full/.test(reply.message)) count.full++;
      if (/Wait a minute/.test(reply.message)) count.limited++;
    }
  }
  assert.deepEqual(count, { rendered: 32, full: 568, limited: 100 });
  assert.deepEqual(cloud.used, { tokens: 700, jobs: 32 });
  const other = hosts();
  const large = input('large', { characters: 12_000_001 });
  assert.equal((await other.host.admit(large, 1)).status, 429);
  assert.deepEqual(other.used, { tokens: 1, jobs: 0 });
});

test('a job sent to the other host is counted once', async () => {
  const cloud = hosts();
  const jobs = Array.from({ length: 20 }, (_, i) =>
    cloud.host.admit(input(String(i)), 1),
  );
  assert.equal(await drain(cloud), 20);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.deepEqual(cloud.used, { tokens: 20, jobs: 20 });
});

test('over the limit, everyone who joined hears why and repeats do not reach the host', async () => {
  const cloud = hosts(0);
  let calls = 0;
  for (const name of ['render-0', 'render-1']) {
    const host = cloud.env.RENDER.getByName(name);
    const { admit } = host;
    host.admit = (...args) => {
      calls++;
      return admit.apply(host, args);
    };
  }
  const ask = asks(cloud, 'eager');
  const refused = { status: 429, message: /Wait a minute/ };
  await Promise.all([1, 2].map(() => assert.rejects(ask('same'), refused)));
  assert.equal(calls, 2);
  assert.equal(cloud.used.tokens, 1);
  for (let i = 0; i < 20; i++) await assert.rejects(ask(String(i)), refused);
  assert.equal(calls, 2);
  await assert.rejects(asks(cloud, 'second')('same'), refused);
  assert.equal(calls, 3);
  assert.equal(cloud.used.jobs, 0);
});

test('a Worker and a host from either side of a deploy count a job once', async () => {
  // A Worker from before admit has charged the job, and calls render.
  const after = hosts();
  const reply = after.host.render(input('old Worker'), 1);
  await drain(after);
  assert.ok((await reply).ok);
  assert.deepEqual(after.used, { tokens: 0, jobs: 1 });

  const before = hosts(1);
  let renders = 0;
  for (const name of ['render-0', 'render-1']) {
    const host = before.env.RENDER.getByName(name);
    const { render } = host;
    host.admit = () =>
      Promise.reject(
        new TypeError(
          'The RPC receiver does not implement the method "admit".',
        ),
      );
    host.render = (...args) => {
      renders++;
      return render.apply(host, args);
    };
  }
  const ask = asks(before, 'deploy');
  const first = ask('new Worker');
  await drain(before);
  assert.equal((await first).source, 'cloud');
  assert.deepEqual(before.used, { tokens: 1, jobs: 1 });
  await assert.rejects(ask('over'), { status: 429 });
  assert.deepEqual(before.used, { tokens: 2, jobs: 1 });
  // Any other failure may have started the job. It is not repeated.
  for (const name of ['render-0', 'render-1'])
    before.env.RENDER.getByName(name).admit = () =>
      Promise.reject(new Error('The object was reset'));
  await assert.rejects(ask('lost'), /reset/);
  assert.equal(renders, 1);
});
