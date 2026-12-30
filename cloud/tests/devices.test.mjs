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
  asked = 0;
  /** Whether anyone is behind it to answer a question at once. */
  present = false;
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
    if (message.job.workId === 'none') {
      this.asked++;
      if (this.present) this.say('miss:' + message.jobId);
      return;
    }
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
    add(device = 'helper', slots = device === 'web' ? 1 : 2, old = false) {
      it.devices.connect(actor, device);
      const socket = opened;
      socket.say = (text) => it.devices.message(socket, text);
      if (!old) socket.say(device === 'web' ? 'model::1' : 'bases:');
      socket.say('ready:' + slots);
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

const limits = [
  ['helper', 6500],
  ['web', 2400],
];

test('A device that stops answering costs one timeout, not one per job', async () => {
  for (const [device, limit] of limits) {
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

test('A slow device that is still there keeps its work', async () => {
  for (const [device, limit] of limits) {
    for (const sign of ['answer', 'ping', 'other job']) {
      const it = room();
      const socket = it.add(device);
      socket.present = sign === 'answer';
      for (let i = 1; i <= 3; i++) {
        const job = it.run();
        await pass(limit - 100);
        if (sign === 'ping') socket.ping = clock;
        if (sign === 'other job') socket.say(bytes('0'.repeat(36)));
        assert.deepEqual(await job, [limit, null]);
        assert.equal(it.devices.ready(actor), true);
        assert.equal(socket.sent.length, i);
        assert.equal(socket.asked, i);
      }
    }
  }
});

test('A job that finishes in good time asks nothing', async () => {
  const it = room();
  const socket = it.add();
  socket.replies(3000);
  assert.deepEqual(await it.run(), [3000, 'helper']);
  await pass(60_000);
  assert.equal(socket.asked, 0);
  assert.equal(timers.size, 0);
});

test('An older device that cannot answer is never skipped or asked', async () => {
  for (const [device, limit] of limits) {
    const it = room();
    const socket = it.add(device, 1, true);
    for (let i = 1; i <= 3; i++) {
      assert.deepEqual(await it.run(), [limit, null]);
      assert.equal(socket.sent.length, i);
    }
    assert.equal(socket.asked, 0);
  }
});

test('A helper that reconnects is used before its old connection', async () => {
  const it = room();
  const old = it.add();
  old.ping = clock;
  await pass(1000);
  it.add().replies(50);
  for (let i = 0; i < 3; i++) assert.deepEqual(await it.run(), [50, 'helper']);
  assert.equal(old.sent.length, 0);
  // Two working helpers keep the order they had.
  old.ping = clock;
  old.replies(20);
  assert.deepEqual(await it.run(), [20, 'helper']);
});

test('A helper that reconnects during a skip gets the next job', async () => {
  const it = room();
  const old = it.add();
  await it.run();
  assert.deepEqual(await it.run(), [0, null]);
  it.add().replies(50);
  for (const route of [{}, required])
    assert.deepEqual(await it.run(route), [50, 'helper']);
  assert.equal(old.sent.length, 1);
});

test('A silent device offers nothing but a restricted key can retry it', async () => {
  const it = room();
  const socket = it.add();
  socket.say('batch:text');
  socket.say('bases::4');
  const look = async () => [
    it.devices.ready(actor),
    it.devices.batches(actor, false),
    !!it.devices.offer(actor, '', false),
    it.devices.status(actor)[0].ready,
    (await it.devices.available(actor)).helper > 0,
  ];
  assert.deepEqual(await look(), Array(5).fill(true));
  await it.run();
  assert.deepEqual(await look(), Array(5).fill(false));
  assert.equal(it.devices.ready(restricted), true);
  it.hibernate();
  assert.deepEqual(await look(), Array(5).fill(false));
  socket.say('bases::4');
  assert.deepEqual(await look(), Array(5).fill(true));
});

test('A late answer is dropped and brings the device back', async () => {
  const it = room();
  const socket = it.add();
  socket.replies(6900);
  assert.deepEqual(await it.run(), [6500, null]);
  assert.deepEqual(await it.run(), [0, null]);
  await pass(400);
  socket.replies(50);
  assert.deepEqual(await it.run(), [50, 'helper']);
  assert.equal(socket.sent.length, 2);
});

test('Device-only and team jobs retry a silent device', async () => {
  for (const [device, route] of [
    ['helper', required],
    ['team', { deviceOnly: true, team: true }],
  ]) {
    const it = room();
    const socket = it.add(device);
    assert.deepEqual(await it.run(route), [6500, null]);
    assert.deepEqual(await it.run(route), [6500, null]);
    it.hibernate();
    socket.replies(50);
    assert.deepEqual(await it.run(route), [50, device]);
  }
});

test('Device-only jobs prefer, and wait for, a device that answers', async () => {
  const it = room();
  it.add('web').replies(50);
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
  const first = it.add('helper', 1);
  it.add('helper', 1).replies(50);
  assert.deepEqual(await it.run(), [6500, null]);
  for (let i = 0; i < 3; i++) assert.deepEqual(await it.run(), [50, 'helper']);
  first.ping = clock + 1;
  first.replies(20);
  await pass(10);
  assert.deepEqual(await it.run(), [20, 'helper']);
});

test('Large projects keep their longer limits', async () => {
  for (const [device, limit] of [
    ['helper', 20_000],
    ['web', 10_000],
  ]) {
    const it = room();
    const socket = it.add(device);
    socket.say('model::1');
    const large = { large: true, task: { kind: 'calculate' } };
    socket.replies(limit - 1);
    assert.deepEqual(await it.run({}, large), [limit - 1, device]);
    socket.answer = () => {};
    assert.deepEqual(await it.run({}, large), [limit, null]);
    assert.deepEqual(await it.run({}, large), [0, null]);
  }
});

test('Connections saved by the previous version still work', async () => {
  const it = room();
  const socket = it.add();
  const saved = socket.deserializeAttachment();
  delete saved.since;
  socket.serializeAttachment(saved);
  it.add();
  socket.replies(50);
  assert.deepEqual(await it.run(), [50, 'helper']);
});

test('The largest saved state fits the 2,048 byte limit', () => {
  const it = room();
  const id = '00000000-0000-4000-8000-000000000000';
  it.devices.connect({ id, key: id }, 'helper');
  const socket = opened;
  for (const text of ['batch:text', 'survey:1', 'pull:1', 'members:2'])
    it.devices.message(socket, text);
  it.devices.message(socket, `model:${'a'.repeat(64)}:999999999999`);
  const bases = Array(16).fill(id + ':999999999999');
  it.devices.message(socket, 'bases:' + bases.join());
  const saved = { ...socket.deserializeAttachment(), silent: clock };
  assert.equal(saved.bases.length, 16);
  // JSON is a little larger than the structured clone that is stored.
  assert.ok(JSON.stringify(saved).length <= 2048);
});
