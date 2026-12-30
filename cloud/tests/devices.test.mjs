// Routing to devices, with a clock and sockets controlled by the test.
import { afterAll, beforeAll, beforeEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { Devices } from '../src/devices.ts';

const actor = { id: 'm', key: 'k', noCloudJobs: 0 };
const restricted = { ...actor, noCloudJobs: 1 };
const real = {};
let clock, timers, opened;

class Socket {
  readyState = 1;
  sent = [];
  ping = null;
  /** How this device responds to a job. Silence by default. */
  answer = () => {};
  serializeAttachment(value) {
    this.saved = JSON.stringify(value);
  }
  deserializeAttachment() {
    return JSON.parse(this.saved);
  }
  send(text) {
    const message = JSON.parse(text);
    this.sent.push(message);
    this.answer(message);
  }
  close() {
    this.readyState = 2;
  }
}
const stubs = {
  setTimeout: (run, ms) => {
    const id = {};
    timers.set(id, { run, at: clock + ms });
    return id;
  },
  clearTimeout: (id) => timers.delete(id),
  WebSocketRequestResponsePair: class {},
  WebSocketPair: class {
    0 = {};
    1 = (opened = new Socket());
  },
  Response: class {
    constructor(_, { status }) {
      this.status = status;
    }
  },
};
const now = Date.now;
beforeAll(() => {
  for (const [name, value] of Object.entries(stubs)) {
    real[name] = globalThis[name];
    globalThis[name] = value;
  }
  Date.now = () => clock;
});
afterAll(() => {
  Object.assign(globalThis, real);
  Date.now = now;
});
beforeEach(() => {
  clock = 1_800_000_000_000;
  timers = new Map();
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function pass(ms) {
  const end = clock + ms;
  await settle();
  for (;;) {
    const [next] = [...timers].sort((a, b) => a[1].at - b[1].at);
    if (!next || next[1].at > end) break;
    clock = next[1].at;
    timers.delete(next[0]);
    next[1].run();
    await settle();
  }
  clock = end;
}
const bytes = (id) => new TextEncoder().encode(id + 'x').buffer;

function room() {
  const sockets = [];
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSocketAutoResponseTimestamp: (s) => s.ping && new Date(s.ping),
    getWebSockets: (tag) => sockets.filter((s) => !tag || s.tags.includes(tag)),
    acceptWebSocket(socket, tags) {
      socket.tags = tags;
      sockets.push(socket);
    },
  };
  const env = {
    DIRECTORY: {
      prepare: () => ({
        bind: () => ({
          first: async () => ({}),
          all: async () => ({ results: [{ id: 'k', member: 'm' }] }),
        }),
      }),
    },
  };
  const make = () => new Devices(ctx, env);
  const it = {
    sockets,
    devices: make(),
    /** The object was evicted. Only sockets and attachments remain. */
    hibernate() {
      it.devices = make();
    },
    add(device = 'helper', slots = device === 'web' ? 1 : 2) {
      it.status = it.devices.connect(actor, device).status;
      const socket = opened;
      it.devices.message(socket, 'ready:' + slots);
      socket.replies = (ms) => {
        socket.answer = ({ jobId }) =>
          stubs.setTimeout(() => it.devices.message(socket, bytes(jobId)), ms);
      };
      return socket;
    },
    /** Milliseconds until the answer, and which kind of device sent it. */
    async run(route = {}, job = {}, wait = 30_000) {
      const start = clock;
      let result;
      const { width = Math.random(), ...rest } = job;
      void it.devices
        .run(
          actor,
          { projectId: 'p', revision: 1, task: { kind: 'image' }, ...rest },
          'job' + width,
          { deviceOnly: false, team: false, small: true, ...route },
        )
        .then((reply) => {
          result = [clock - start, reply?.source ?? null];
        });
      await settle();
      while (!result && clock - start < wait) await pass(1);
      return result;
    },
  };
  return it;
}
const required = { deviceOnly: true };

test('A device that stops answering costs one timeout, not one per job', async () => {
  for (const [device, limit] of [
    ['helper', 6500],
    ['web', 2400],
  ]) {
    const it = room();
    const socket = it.add(device);
    socket.ping = clock;
    assert.deepEqual(await it.run(), [limit, null]);
    for (let i = 0; i < 3; i++) assert.deepEqual(await it.run(), [0, null]);
    it.hibernate();
    assert.deepEqual(await it.run(), [0, null]);
    assert.equal(socket.sent.length, 1);
    // The next ping is enough to get work again.
    socket.ping = clock + 1;
    socket.replies(50);
    await pass(10);
    assert.deepEqual(await it.run(), [50, device]);
  }
});

test('A reconnected helper is used before its old connection', async () => {
  const it = room();
  const old = it.add();
  old.ping = clock;
  await pass(1000);
  it.add().replies(50);
  for (let i = 0; i < 3; i++) assert.deepEqual(await it.run(), [50, 'helper']);
  assert.equal(old.sent.length, 0);
});

test('A device whose pings stopped gets no work and offers nothing', async () => {
  for (const route of [{}, required]) {
    const it = room();
    const socket = it.add();
    it.devices.message(socket, 'batch:text');
    it.devices.message(socket, 'bases::4');
    socket.ping = clock;
    await pass(62_500);
    const look = () => [
      it.devices.ready(actor),
      it.devices.ready(restricted),
      it.devices.batches(actor, false),
      !!it.devices.offer(actor, '', false),
      it.devices.status(actor)[0].ready,
    ];
    assert.deepEqual(look(), [true, true, true, true, true]);
    assert.equal((await it.devices.available(actor)).helper, 2);
    await pass(1);
    assert.deepEqual(look(), [false, false, false, false, false]);
    assert.equal((await it.devices.available(actor)).helper, 0);
    assert.deepEqual(await it.run(route), [0, null]);
    assert.equal(socket.sent.length, 0);
    // A tab that wakes says it is ready before its timers ping again.
    it.devices.message(socket, 'ready:2');
    assert.deepEqual(look(), [true, true, true, true, true]);
  }
});

test('A silent device offers nothing but a restricted key can retry it', async () => {
  const it = room();
  const socket = it.add();
  it.devices.message(socket, 'batch:text');
  it.devices.message(socket, 'bases::4');
  await it.run();
  assert.equal(it.devices.ready(actor), false);
  assert.equal(it.devices.ready(restricted), true);
  assert.equal(it.devices.batches(actor, false), false);
  assert.equal(it.devices.offer(actor, '', false), undefined);
  assert.equal(it.devices.status(actor)[0].ready, false);
  assert.equal((await it.devices.available(actor)).helper, 0);
});

test('An older helper that never pings is judged by its answers', async () => {
  const it = room();
  const socket = it.add();
  socket.replies(50);
  await pass(3_600_000);
  assert.deepEqual(await it.run(), [50, 'helper']);
  socket.answer = () => {};
  await it.run();
  it.devices.message(socket, 'bases:');
  socket.replies(50);
  await pass(3_600_000);
  assert.deepEqual(await it.run(), [50, 'helper']);
});

test('A late answer is dropped and brings a slow helper back', async () => {
  const it = room();
  const socket = it.add();
  socket.ping = clock;
  socket.replies(6900);
  assert.deepEqual(await it.run(), [6500, null]);
  await pass(300);
  assert.deepEqual(await it.run(), [0, null]);
  await pass(100);
  socket.replies(50);
  assert.deepEqual(await it.run(), [50, 'helper']);
  assert.equal(socket.sent.length, 2);
});

test('Device-only and team jobs retry a cold device that missed one', async () => {
  for (const [device, route] of [
    ['helper', required],
    ['team', { deviceOnly: true, team: true }],
  ]) {
    const it = room();
    const socket = it.add(device);
    socket.ping = clock;
    assert.deepEqual(await it.run(route), [6500, null]);
    socket.replies(50);
    assert.deepEqual(await it.run(route), [50, device]);
  }
});

test('Device-only jobs prefer, and wait for, a device that answers', async () => {
  const it = room();
  const tab = it.add('web');
  tab.replies(50);
  const helper = it.add();
  assert.deepEqual(await it.run(required), [6500, null]);
  assert.deepEqual(await it.run(required), [50, 'web']);
  const both = [it.run(required), it.run(required)];
  assert.deepEqual(
    (await Promise.all(both)).map((r) => r[1]),
    ['web', 'web'],
  );
  assert.equal(helper.sent.length, 1);
});

test('With two helpers, one that sleeps does not stop the other', async () => {
  const it = room();
  it.add('helper', 1).replies(50);
  await pass(1000);
  const newest = it.add('helper', 1);
  assert.deepEqual(await it.run(), [6500, null]);
  for (let i = 0; i < 3; i++) assert.deepEqual(await it.run(), [50, 'helper']);
  newest.ping = clock + 1;
  newest.replies(20);
  await pass(10);
  assert.deepEqual(await it.run(), [20, 'helper']);
});

test('Jobs queued behind a silent helper move on when it times out', async () => {
  const it = room();
  it.add('helper', 1);
  const first = it.run();
  await pass(6000);
  const second = it.run();
  assert.deepEqual(await first, [6500, null]);
  assert.deepEqual((await second)[1], null);
  assert.deepEqual(await it.run(), [0, null]);
  assert.equal(it.sockets[0].sent.length, 1);
});

test('Large projects keep their longer limits', async () => {
  for (const [device, limit] of [
    ['helper', 20_000],
    ['web', 10_000],
  ]) {
    const it = room();
    const socket = it.add(device);
    const model = 'model::1';
    it.devices.message(socket, model);
    const large = { large: true, task: { kind: 'calculate' } };
    socket.replies(limit - 1);
    assert.deepEqual(await it.run({}, large), [limit - 1, device]);
    socket.answer = () => {};
    assert.deepEqual(await it.run({}, large), [limit, null]);
    assert.deepEqual(await it.run({}, large), [0, null]);
  }
});

test('Dead connections do not use up the connection limit', () => {
  const it = room();
  for (let i = 0; i < 20; i++) it.add().ping = clock;
  it.add();
  assert.equal(it.status, 429);
  clock += 62_501;
  it.sockets[0].ping = clock;
  it.add();
  assert.equal(it.status, 101);
  assert.equal(it.sockets.filter((s) => s.readyState === 1).length, 2);
});

test('The largest saved state fits the 2,048 byte limit', async () => {
  const it = room();
  const id = '00000000-0000-4000-8000-000000000000';
  it.devices.connect({ id, key: id }, 'helper');
  const socket = opened;
  for (const text of ['batch:text', 'survey:1', 'pull:1', 'members:2'])
    it.devices.message(socket, text);
  it.devices.message(socket, `model:${'a'.repeat(64)}:999999999999`);
  const bases = Array(16).fill(id + ':999999999999');
  it.devices.message(socket, 'bases:' + bases.join());
  // A device has at most one of each time.
  const saved = {
    ...socket.deserializeAttachment(),
    heard: clock,
    silent: clock,
  };
  assert.equal(saved.bases.length, 16);
  // JSON is a little larger than the structured clone that is stored.
  assert.ok(JSON.stringify(saved).length <= 2048);
});
