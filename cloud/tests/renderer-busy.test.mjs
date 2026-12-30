import { afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { Pool, RendererBusy } from '../renderer/src/pool.ts';
import { Models } from '../renderer/src/models.ts';
import { createProject } from '../../src/core/geometry.ts';
import { createLibrary } from '../../src/core/assemblies.ts';
import { populate } from './wall-model.mjs';
import { agent, rooms } from './rooms.mjs';

const { compute, RenderHost } = await import('../src/compute.ts');
const { mcp } = await import('../src/mcp.ts');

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

const patience = 20_000;
/** Fill every place on host 0: 16 of its own and 16 on the other host. */
async function fill(cloud, more) {
  const jobs = Array.from({ length: 32 }, (_, i) =>
    cloud.host.render(input('first ' + i, more), 1),
  );
  await settle();
  assert.equal(cloud.open.length, 32);
  return jobs;
}
const finish = async ({ open }, count = 1) => {
  for (const job of open.splice(0, count)) job.finish();
  await settle();
};
const started = ({ open }) => open.map(({ task }) => task.key);

test('a burst waits in order for a place, and repeats join a waiting job', async () => {
  const cloud = hosts();
  const jobs = await fill(cloud);
  const names = Array.from({ length: 68 }, (_, i) => String(i));
  for (const key of [...names, ...names])
    jobs.push(cloud.host.render(input(key, { patience }), 1));
  await settle();
  assert.equal(cloud.open.length, 32);
  assert.deepEqual(cloud.used, { tokens: 32, jobs: 32 });
  await finish(cloud, 3);
  assert.deepEqual(started(cloud).slice(-3), ['0', '1', '2']);
  assert.equal(await drain(cloud), 97);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.deepEqual(cloud.used, { tokens: 100, jobs: 100 });
  assert.equal(cloud.host.queuedCharacters, 0);
});

test('waiting ends on time, and a job that never started costs nothing', async () => {
  const cloud = hosts();
  const jobs = await fill(cloud);
  // A Worker from before this change does not say how long it can wait.
  for (const more of [{}, { patience: 20 }, { patience, waited: patience }]) {
    const reply = await cloud.host.render(input('late', more), 1);
    assert.equal(reply.status, 429);
    assert.equal(reply.details.retryAfterSeconds, 10);
  }
  assert.deepEqual(cloud.used, { tokens: 32, jobs: 32 });
  assert.equal(cloud.host.queuedCharacters, 32);
  await drain(cloud);
  await Promise.all(jobs);
});

test('one organization cannot fill the line or hold up another', async () => {
  const cloud = hosts();
  const jobs = await fill(cloud);
  const ask = (key, more) =>
    cloud.host.render(input(key, { patience, ...more }), 1);
  for (let i = 0; i < 128; i++) jobs.push(ask(String(i)));
  assert.equal((await ask('over')).status, 429);
  jobs.push(ask('other', { orgId: 'other' }));
  await settle();
  await finish(cloud);
  assert.equal(started(cloud).at(-1), 'other');
  await drain(cloud);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
});

test('waiting models stay within the memory limit of running ones', async () => {
  const cloud = hosts();
  const million = 1_000_000;
  const jobs = await fill(cloud, { characters: 300_000 });
  const ask = (key, orgId) =>
    cloud.host.render(input(key, { patience, orgId, characters: million }), 1);
  jobs.push(ask('a0', 'a'), ask('a1', 'a'));
  assert.equal((await ask('a2', 'a')).status, 429);
  // This line has room for another model, but the host's memory does not.
  assert.equal((await ask('b', 'b')).status, 429);
  assert.equal(cloud.host.queuedCharacters, 11.6 * million);
  await drain(cloud);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.equal(cloud.host.queuedCharacters, 0);
});

test('a job waits on a full second host, and a reset there frees its place', async () => {
  const cloud = hosts();
  const other = cloud.env.RENDER.getByName('render-1');
  const jobs = Array.from({ length: 24 }, (_, i) =>
    other.render(input('other ' + i, { orgId: 'other' })),
  );
  for (let i = 0; i < 40; i++)
    jobs.push(cloud.host.render(input(String(i), { patience }), 1));
  await settle();
  assert.equal(cloud.open.length, 40);
  assert.equal(await drain(cloud), 64);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.deepEqual(cloud.used, { tokens: 64, jobs: 64 });

  const { render } = other;
  other.render = () => Promise.reject(new Error('reset because of a deploy'));
  const again = Array.from({ length: 40 }, (_, i) =>
    cloud.host.render(input('again ' + i, { patience }), 1),
  );
  await drain(cloud);
  other.render = render;
  const lost = (await Promise.all(again)).filter((reply) => !reply.ok);
  assert.ok(lost.length > 0 && lost.length < 40);
  assert.equal(cloud.host.inflight.size, 0);
  assert.equal(cloud.host.forwarded, 0);
  assert.equal(cloud.used.jobs, 64 + 40 - lost.length);
});

test('a finished estimate lookup also makes room', async () => {
  const cloud = hosts();
  let answer;
  cloud.host.ask = () => new Promise((resolve) => (answer = resolve));
  const lookup = cloud.host.reuse('org', { model: 'kept', task: {} });
  await settle();
  const jobs = Array.from({ length: 32 }, (_, i) =>
    cloud.host.render(input(String(i), { patience }), 1),
  );
  await settle();
  assert.equal(cloud.open.length, 31);
  answer({ source: 'cloud' });
  await lookup;
  await settle();
  assert.equal(cloud.open.length, 32);
  await drain(cloud);
  await Promise.all(jobs);
});

test('agents hear a short retry time for a full queue, and a minute at the limit', async () => {
  const { env } = rooms();
  const cloud = hosts(0);
  const { DIRECTORY, PROJECTS } = env;
  Object.assign(env, cloud.env, { DIRECTORY, PROJECTS });
  const project = createProject('Queue', 'job');
  await env.PROJECTS.getByName('org:job').initialize(project);
  const ask = async () => {
    const message = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'estimate',
        arguments: { projectId: 'job', name: 'pieces', compute: 'cloud' },
      },
    };
    const reply = await mcp(
      env,
      agent,
      new Request('http://bluewing/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(message),
      }),
      { waitUntil() {} },
    );
    const text = (await reply.text()).replace(/^[^]*?data: (?={)/, '');
    return JSON.parse(JSON.parse(text).result.content[0].text);
  };
  const limited = await ask();
  assert.equal(limited.status, 429, JSON.stringify(limited));
  assert.equal(limited.retryAfterSeconds, 60);
  for (const name of ['render-0', 'render-1'])
    env.RENDER.getByName(name).queuedCharacters = 12_000_000;
  const full = await ask();
  assert.equal(full.status, 429);
  assert.equal(full.retryAfterSeconds, 10);
});
