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
const patience = 10_000;
/** Let the hosts get as far as they can. They hash keys on another thread, so
 * this waits for hashes of its own behind them, however busy the computer is. */
async function settle() {
  for (let turn = 0; turn < 5; turn++) {
    await crypto.subtle.digest('SHA-256', new Uint8Array(1));
    await new Promise((resolve) => setTimeout(resolve));
  }
}
const input = (key, more) => ({
  key,
  source: null,
  orgId: 'org',
  member: 'one',
  characters: 1,
  patience,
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
    cloud.host.admit(input(String(i), { patience: 0 }), 1),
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

/** Fill every place on host 0: 16 of its own and 16 on the other host. */
async function fill(cloud, more) {
  const jobs = Array.from({ length: 32 }, (_, i) =>
    cloud.host.admit(input('first ' + i, more), 1),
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
    jobs.push(cloud.host.admit(input(key), 1));
  await settle();
  assert.equal(cloud.open.length, 32);
  assert.deepEqual(cloud.used, { tokens: 100, jobs: 32 });
  await finish(cloud, 3);
  assert.deepEqual(started(cloud).slice(-3), ['0', '1', '2']);
  assert.equal(await drain(cloud), 97);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.deepEqual(cloud.used, { tokens: 100, jobs: 100 });
  assert.equal(cloud.host.queuedCharacters, 0);
});

test('waiting ends on time, and a refused job uses the limit but no allowance', async () => {
  const cloud = hosts();
  const jobs = await fill(cloud);
  for (const more of [{ patience: 20 }, { waited: patience }]) {
    const reply = await cloud.host.admit(input('late', more), 1);
    assert.equal(reply.status, 429);
    assert.equal(reply.details.retryAfterSeconds, 10);
  }
  assert.deepEqual(cloud.used, { tokens: 34, jobs: 32 });
  // A Worker from before the line has charged this job, and expects no wait.
  const old = { patience: undefined };
  assert.equal((await cloud.host.render(input('old', old), 1)).status, 429);
  assert.equal(cloud.used.tokens, 34);
  assert.equal(cloud.host.queuedCharacters, 32);
  await drain(cloud);
  await Promise.all(jobs);
});

test('a job over the limit leaves the line at once, without a place', async () => {
  const cloud = hosts(33);
  const jobs = await fill(cloud);
  const waits = cloud.host.admit(input('last'), 1);
  const refused = [1, 2].map(() => cloud.host.admit(input('over'), 1));
  for (const reply of await Promise.all(refused)) {
    assert.equal(reply.status, 429);
    assert.match(reply.message, /Wait a minute/);
  }
  assert.deepEqual(cloud.used, { tokens: 34, jobs: 32 });
  assert.equal(cloud.host.waiting.size, 1);
  assert.equal(await drain(cloud), 33);
  for (const reply of await Promise.all([...jobs, waits])) assert.ok(reply.ok);
});

test('no member or organization can fill the line or hold up another', async () => {
  const cloud = hosts();
  const jobs = await fill(cloud);
  const ask = (key, more) => cloud.host.admit(input(key, more), 1);
  for (let i = 0; i < 96; i++) jobs.push(ask(String(i)));
  assert.equal((await ask('over')).status, 429);
  for (let i = 0; i < 64; i++) jobs.push(ask('two ' + i, { member: 'two' }));
  assert.equal((await ask('full', { member: 'three' })).status, 429);
  jobs.push(ask('other', { orgId: 'other' }));
  await settle();
  await finish(cloud, 3);
  // The idle organization, then the idle member, then the two in turn.
  assert.deepEqual(started(cloud).slice(-3), ['other', 'two 0', 'two 1']);
  await drain(cloud);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
});

test('waiting models stay within the memory limit of running ones', async () => {
  const cloud = hosts();
  const million = 1_000_000;
  const jobs = await fill(cloud, { characters: 300_000 });
  const ask = (key, orgId, member) =>
    cloud.host.admit(input(key, { orgId, member, characters: million }), 1);
  jobs.push(ask('a0', 'a', 'one'));
  assert.equal((await ask('a1', 'a', 'one')).status, 429);
  jobs.push(ask('a2', 'a', 'two'));
  assert.equal((await ask('a3', 'a', 'three')).status, 429);
  // The line has room for another model, but the host's memory does not.
  assert.equal((await ask('b', 'b', 'one')).status, 429);
  assert.equal(cloud.host.queuedCharacters, 11.6 * million);
  await drain(cloud);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.equal(cloud.host.queuedCharacters, 0);
});

test('a waiting job makes way for one that has a place', async () => {
  const cloud = hosts();
  const million = 1_000_000;
  const { host } = cloud;
  // Jobs from the other host take 24 places here and the next one waits.
  const jobs = Array.from({ length: 24 }, (_, i) =>
    host.render(input(String(i), { characters: 400_000 })),
  );
  const waits = host.render(input('waits', { characters: million }));
  await settle();
  jobs.push(host.render(input('main accepts', { characters: 2 * million }), 1));
  assert.equal((await waits).status, 429);
  await drain(cloud);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  assert.equal(host.queuedCharacters, 0);
});

test('callers that left cost at most one job each, and a repeat costs nothing', async () => {
  const cloud = hosts();
  void (await fill(cloud));
  // Nobody listens to these. The same agents then ask again.
  for (let i = 0; i < 68; i++) void cloud.host.admit(input(String(i)), 1);
  const again = Array.from({ length: 68 }, (_, i) =>
    cloud.host.admit(input(String(i)), 1),
  );
  assert.equal(await drain(cloud), 100);
  for (const reply of await Promise.all(again)) assert.ok(reply.ok);
  assert.deepEqual(cloud.used, { tokens: 100, jobs: 100 });
});

test('a job waits on a full second host, and a reset there frees its place', async () => {
  const cloud = hosts();
  const other = cloud.env.RENDER.getByName('render-1');
  const jobs = Array.from({ length: 24 }, (_, i) =>
    other.render(input('other ' + i, { orgId: 'other' })),
  );
  for (let i = 0; i < 40; i++) jobs.push(cloud.host.admit(input(String(i)), 1));
  await settle();
  assert.equal(cloud.open.length, 40);
  assert.equal(await drain(cloud), 64);
  for (const reply of await Promise.all(jobs)) assert.ok(reply.ok);
  // The first 24 came from a host that had already charged them.
  assert.deepEqual(cloud.used, { tokens: 40, jobs: 64 });

  const { render } = other;
  other.render = () => Promise.reject(new Error('reset because of a deploy'));
  const again = Array.from({ length: 40 }, (_, i) =>
    cloud.host.admit(input('again ' + i), 1),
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
    cloud.host.admit(input(String(i)), 1),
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
  const cloud = hosts(1);
  const { DIRECTORY, PROJECTS } = env;
  Object.assign(env, cloud.env, { DIRECTORY, PROJECTS });
  const project = createProject('Queue', 'job');
  await env.PROJECTS.getByName('queue:job').initialize(project);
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
      { ...agent, orgId: 'queue' },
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
  for (const name of ['render-0', 'render-1'])
    env.RENDER.getByName(name).queuedCharacters = 12_000_000;
  const full = await ask();
  assert.equal(full.status, 429, JSON.stringify(full));
  assert.equal(full.retryAfterSeconds, 10);
  // The refusal used the only job allowed this minute, as it always has.
  const limited = await ask();
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfterSeconds, 60);
});
