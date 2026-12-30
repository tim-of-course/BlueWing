import { pdfFile } from '../tests/studio-plan.mjs';
import { packIndex } from '../../src/pdf/seek-index.ts';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import process from 'node:process';
import { after, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';

// The pool starts the built engine beside it, so bundle it into that folder.
const bundle = new URL('./build/pool-test.mjs', import.meta.url);
execFileSync('bun', [
  'build',
  fileURLToPath(new URL('./src/pool.ts', import.meta.url)),
  '--target=node',
  '--packages=external',
  '--outfile=' + fileURLToPath(bundle),
]);
const { Pool } = await import(bundle.href);
after(() => rmSync(bundle));
let spawns = 0;
process.on('worker', () => {
  spawns++;
});

/** A one-page plan with its own label and lines, and optional unused bytes. */
function plan(name, padding = 0) {
  const n = name.charCodeAt(0);
  const drawing =
    '2 w ' +
    Array.from(
      { length: 12 },
      (_, i) => `${10 + n} ${20 + i * 14} m ${250 + i} ${30 + i * (n % 9)} l S`,
    ).join(' ') +
    ` BT /F 18 Tf 60 150 Td (PLAN ${name}) Tj ET`;
  return pdfFile([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${padding} >>\nstream\n${' '.repeat(padding)}\nendstream`,
  ]);
}
const sheet = { id: 's', name: 'A', width: 300, height: 200, pageIndex: 0 };
const bounds = { x: 0, y: 0, width: 300, height: 200 };
const image = {
  kind: 'image',
  mode: 'plan',
  dimension: 600,
  sheet,
  bounds: { x: 20, y: 10, width: 240, height: 160 },
};
const overlay = {
  geometries: [
    {
      id: 'g',
      kind: 'path',
      points: [
        { x: 30, y: 30 },
        { x: 200, y: 120 },
      ],
    },
  ],
  colors: {},
  highlights: [],
  deductions: [],
  annotations: [],
};
const tasks = [
  image,
  { ...image, bounds },
  { ...image, mode: 'combined', overlay },
  { ...image, jpegQuality: 80 },
  { ...image, kind: 'text', bounds },
  { ...image, kind: 'text', bounds, needle: 'plan' },
  {
    ...image,
    kind: 'lines',
    probe: { limit: 20, axis: 'any', minLength: 0, bounds },
  },
];
const calculation = {
  kind: 'calculate',
  takeoffId: 'main',
  project: { id: 'missing' },
};
const reader = (bytes) => (begin, end) =>
  Promise.resolve(bytes.subarray(begin, end));
const small = Object.fromEntries(['A', 'B', 'C'].map((n) => [n, plan(n)]));
const draw = (pool, name, scope, task = image, bytes = small[name]) =>
  pool.run(name, bytes.length, task, reader(bytes), undefined, scope);
/** Threads started while running this on a new pool, stopped afterwards. */
async function using(capacity, run, memory = () => 0) {
  const pool = new Pool(capacity, memory);
  const before = spawns;
  try {
    await run(pool, () => spawns - before);
  } finally {
    await Promise.all(pool.slots.map((slot) => slot.worker.terminate()));
  }
}

test('PDFs swapped inside one thread give the same results as a thread each', async () => {
  // Over 4 MiB a file is read in ranges, with or without its directory.
  const files = {
    ...small,
    large: plan('L', 6_000_000),
    indexed: plan('M', 6_000_000),
  };
  const last = Math.floor((files.indexed.length - 1) / 4096);
  const index = packIndex(files.indexed, 0, [0, last - 1, last]);
  const run = (pool, name, task, scope) =>
    pool.run(
      name,
      files[name].length,
      task,
      reader(files[name]),
      name === 'indexed' ? () => Promise.resolve(index) : undefined,
      scope,
    );
  const order = ['A', 'B', 'A', 'large', 'indexed', 'C', 'large', 'indexed'];
  const alone = new Map();
  await using(1, async (pool, started) => {
    for (const name of Object.keys(files))
      for (const [i, task] of tasks.entries())
        alone.set(name + i, await run(pool, name, task));
    assert.equal(started(), 5);
  });
  assert.notDeepEqual(alone.get('A0'), alone.get('B0'));
  await using(1, async (pool, started) => {
    for (const name of [...order, ...order])
      for (const [i, task] of tasks.entries())
        assert.deepEqual(
          await run(pool, name, task, 'org'),
          alone.get(name + i),
          `${name}, task ${i}`,
        );
    assert.equal(started(), 1);
  });
});

test('one organization moving across many PDFs starts only the pool’s threads', () =>
  using(2, async (pool, started) => {
    for (let i = 0; i < 40; i++)
      await draw(pool, 'P' + (i % 15), 'org', image, small.A);
    assert.equal(started(), 2);
  }));

test('a reopened PDF gets its directory again, and an open one does not', () =>
  using(1, async (pool) => {
    const bytes = plan('D', 6_000_000);
    const index = packIndex(bytes, 0, [0]);
    const directory = () => Promise.resolve(index);
    const indexed = () =>
      pool.run('D', bytes.length, image, reader(bytes), directory, 'org');
    await draw(pool, 'A', 'org');
    const sent = [];
    const { worker } = pool.slots[0];
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message) => {
      sent.push(!!message.directory);
      post(message);
    };
    const first = await indexed();
    await indexed();
    await draw(pool, 'A', 'org');
    assert.deepEqual(await indexed(), first);
    assert.deepEqual(sent, [true, false, false, true]);
  }));

test('every PDF gets a new thread once the process holds 1 GiB', async () => {
  let held = 0;
  await using(
    1,
    async (pool, started) => {
      const expected = await draw(pool, 'A', 'org');
      await draw(pool, 'B', 'org');
      assert.equal(started(), 1);
      held = 1024 ** 3;
      assert.deepEqual(await draw(pool, 'A', 'org'), expected);
      await draw(pool, 'B', 'org');
      await draw(pool, 'B', 'org');
      assert.equal(started(), 3);
      held = 0;
      await draw(pool, 'A', 'org');
      assert.equal(started(), 3);
    },
    () => held,
  );
});

test('a thread that opened a damaged PDF opens no other', () =>
  using(1, async (pool, started) => {
    const expected = await draw(pool, 'A', 'org');
    // PDFium finds the objects again if this points to the wrong place.
    const damaged = Buffer.from(
      small.B.toString('latin1').replace(/startxref\n\d+/, 'startxref\n9'),
      'latin1',
    );
    await draw(pool, 'damaged', 'org', image, damaged);
    await draw(pool, 'damaged', 'org', image, damaged);
    assert.equal(started(), 1);
    assert.deepEqual(await draw(pool, 'A', 'org'), expected);
    assert.equal(started(), 2);
  }));

test('PDFs of two organizations never share a thread', () =>
  using(2, async (pool, started) => {
    const owners = new Map();
    const start = pool.start.bind(pool);
    pool.start = (slot, item) => {
      const seen = owners.get(slot.worker) ?? item.scope;
      assert.equal(seen, item.scope);
      owners.set(slot.worker, item.scope);
      start(slot, item);
    };
    const scopes = ['one', 'two', 'three', undefined];
    const run = (i) => {
      const scope = scopes[(i * i + (i >> 2)) % 4];
      return draw(pool, `${scope}/${i % 5}`, scope, image, small.A);
    };
    for (let i = 0; i < 12; i++) await run(i);
    await Promise.all(Array.from({ length: 36 }, (_, i) => run(i)));
    assert.equal(owners.size, started());
    assert.ok(owners.size > 4);
  }));

test('two organizations taking turns each keep a thread', () =>
  using(2, async (pool, started) => {
    for (let i = 0; i < 12; i++)
      for (const scope of ['one', 'two'])
        await draw(pool, scope + (i % 3), scope, image, small.A);
    assert.equal(started(), 2);
  }));

test('without a scope every PDF gets its own thread', () =>
  using(1, async (pool, started) => {
    for (const [name, scope] of [
      ['A'],
      ['A'],
      ['B'],
      ['A', 'org'],
      ['C', 'org'],
      ['B'],
      ['A'],
    ])
      await draw(pool, name, scope);
    assert.equal(started(), 5);
  }));

test('jobs start in the same order with and without a scope', async () => {
  // Three organizations, warm and cold PDFs, estimates and a very large file.
  const jobs = Array.from({ length: 40 }, (_, i) => ({
    scope: 'org' + (i % 3),
    key: i % 7 === 6 ? 'model' : `${i % 3}/${(i * i) % 4}`,
    size: i % 7 === 6 ? 0 : i % 11 === 10 ? 200 * 1024 * 1024 : 1000,
  }));
  const simulate = (scoped) =>
    using(2, (pool) => {
      const order = [];
      let clock = 0;
      pool.start = (slot, item) => {
        slot.busy = true;
        order.push([pool.slots.indexOf(slot), item.name]);
      };
      jobs.forEach(({ key, size, scope }, i) => {
        const task = size ? image : calculation;
        void pool.run(
          key,
          size,
          task,
          reader(small.A),
          undefined,
          scoped ? scope : undefined,
        );
        const item = pool.queue.at(-1);
        if (item) item.name = i;
      });
      while (pool.queue.length) {
        // The thread that started first finishes first.
        const slot = pool.slots
          .filter((s) => s.busy)
          .sort((a, b) => a.last - b.last)[0];
        slot.busy = false;
        slot.last = ++clock;
        pool.pump();
      }
      simulated.push(order);
      return Promise.resolve();
    });
  const simulated = [];
  await simulate(true);
  await simulate(false);
  assert.ok(simulated[0].length > 30);
  assert.deepEqual(
    simulated[0].map(([, name]) => name),
    simulated[1].map(([, name]) => name),
  );
});

test('a calculation borrows a thread and leaves its PDF and organization alone', () =>
  using(1, async (pool, started) => {
    await draw(pool, 'A', 'one');
    const [slot] = pool.slots;
    const start = pool.start.bind(pool);
    pool.start = (thread, item) => {
      if (item.task.kind !== 'calculate') return start(thread, item);
      assert.equal(thread, slot);
      thread.models = [item.task.model];
      item.resolve(new Uint8Array());
    };
    await pool.run('model', 0, calculation, reader(small.A), undefined, 'two');
    assert.deepEqual([slot.scope, slot.key], ['one', 'A']);
    await draw(pool, 'B', 'one');
    assert.deepEqual([slot.scope, slot.key, slot.models], ['one', 'B', []]);
    assert.equal(started(), 1);
  }));

test('a PDF over 128 MiB closes another idle one, also when a thread is reused', () =>
  using(2, async (pool, started) => {
    await Promise.all([draw(pool, 'A', 'org'), draw(pool, 'B', 'org')]);
    const [first, second] = pool.slots;
    first.size = 200 * 1024 * 1024;
    first.last = 2;
    second.last = 1;
    pool.start = (slot, item) => {
      item.resolve(new Uint8Array());
      assert.equal(slot, second);
    };
    const size = 200 * 1024 * 1024;
    await pool.run('huge', size, image, reader(small.A), undefined, 'org');
    assert.deepEqual(pool.slots, [second]);
    assert.equal(started(), 2);
  }));

test('a failure in a reused thread is tried once more in a new one', () =>
  using(1, async (pool, started) => {
    const expected = await draw(pool, 'B');
    await draw(pool, 'A', 'org');
    const before = started();
    // The first thread fails only because of what it did earlier.
    const { worker } = pool.slots[0];
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message) => post({ ...message, size: -1 });
    assert.deepEqual(await draw(pool, 'B', 'org'), expected);
    assert.equal(started(), before + 1);
    // A crash of a reused thread fails no job, and a bad PDF fails only its own.
    await draw(pool, 'A', 'org');
    const lost = draw(pool, 'B', 'org');
    pool.slots[0].worker.emit('error', new Error('Out of memory'));
    assert.deepEqual(await lost, expected);
    await draw(pool, 'A', 'org');
    const junk = Buffer.alloc(5000, 65);
    const [bad, good] = await Promise.allSettled([
      draw(pool, 'bad', 'org', image, junk),
      draw(pool, 'B', 'org'),
    ]);
    assert.match(bad.reason.message, /Invalid PDF file/);
    assert.deepEqual(good.value, expected);
    // A new thread reports a failure at once, like a pool without reuse.
    const now = started();
    await assert.rejects(draw(pool, 'bad', 'other', image, junk));
    assert.equal(started(), now + 1);
  }));

test('a read that fails or comes back empty fails only its own job', () =>
  using(1, async (pool) => {
    const expected = await draw(pool, 'A', 'org');
    const gone = () => Promise.reject(new Error('Disconnected'));
    // An interrupted host answers its pending read with nothing.
    const empty = () => Promise.resolve(new Uint8Array());
    for (const read of [gone, empty]) {
      await assert.rejects(pool.run('B', 900, image, read, undefined, 'org'));
      assert.deepEqual(await draw(pool, 'A', 'org'), expected);
    }
  }));

test('a thread that stops while idle is replaced', () =>
  using(1, async (pool, started) => {
    const expected = await draw(pool, 'A', 'org');
    await pool.slots[0].worker.terminate();
    assert.equal(pool.slots.length, 0);
    assert.deepEqual(await draw(pool, 'A', 'org'), expected);
    assert.equal(started(), 2);
  }));

test('a late range for one PDF never reaches the next', () =>
  using(1, async (pool) => {
    // Under another key, so the held read below is not answered by the cache.
    const expected = await draw(pool, 'same', 'other', image, small.B);
    /** Hold a job at its first read. */
    const hold = (name) => {
      const read = Promise.withResolvers();
      const asked = Promise.withResolvers();
      const result = pool.run(
        name,
        small[name].length,
        image,
        () => {
          asked.resolve();
          return read.promise;
        },
        undefined,
        'org',
      );
      return {
        result,
        asked: asked.promise,
        reply: () => read.resolve(small[name]),
      };
    };
    const lost = hold('A');
    await lost.asked;
    pool.slots[0].worker.emit('error', new Error('Lost'));
    await assert.rejects(lost.result, /Lost/);
    const next = hold('B');
    await next.asked;
    lost.reply();
    // A read of a PDF that is not the job's own fails without being fetched.
    const buffer = new SharedArrayBuffer(4 + 8);
    pool.slots[0].worker.emit('message', {
      range: { begin: 0, end: 8, buffer },
      key: 'A',
    });
    assert.equal(new Int32Array(buffer, 0, 1)[0], -1);
    next.reply();
    assert.deepEqual(await next.result, expected);
  }));
