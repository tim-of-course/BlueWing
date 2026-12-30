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
async function using(capacity, run) {
  const pool = new Pool(capacity);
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
    const names = Array.from({ length: 30 }, (_, i) => 'P' + i);
    await Promise.all(
      names.map((name) => draw(pool, name, 'org', image, small.A)),
    );
    for (const name of names) await draw(pool, name, 'org', image, small.A);
    assert.equal(started(), 2);
  }));

test('a thread closes its oldest PDFs by count and by size, and can reopen them', () =>
  using(1, async (pool, started) => {
    const expected = await draw(pool, 'A', 'org');
    for (let i = 0; i < 23; i++)
      await draw(pool, 'P' + i, 'org', image, small.B);
    await draw(pool, 'A', 'org');
    assert.equal(pool.slots[0].keys.length, 24);
    await draw(pool, 'C', 'org');
    const { keys } = pool.slots[0];
    assert.equal(keys.length, 24);
    assert.ok(!keys.includes('P0') && keys.includes('P1'));
    const [first, second] = [plan('X', 18_000_000), plan('Y', 18_000_000)];
    await draw(pool, 'X', 'org', image, first);
    assert.ok(pool.slots[0].keys.includes('A'));
    await draw(pool, 'Y', 'org', image, second);
    assert.deepEqual(pool.slots[0].keys, ['Y']);
    assert.deepEqual(await draw(pool, 'A', 'org'), expected);
    assert.equal(started(), 1);
  }));

test('a reopened PDF gets its directory again, and an open one does not', () =>
  using(1, async (pool) => {
    const bytes = plan('D', 6_000_000);
    const index = packIndex(bytes, 0, [0]);
    const indexed = () =>
      pool.run(
        'D',
        bytes.length,
        image,
        reader(bytes),
        () => Promise.resolve(index),
        'org',
      );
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
    await draw(pool, 'X', 'org', image, plan('X', 30_000_000));
    assert.deepEqual(await indexed(), first);
    assert.deepEqual(sent, [true, false, false, true]);
  }));

test('a thread with a grown heap is replaced before it opens another PDF', () =>
  using(1, async (pool, started) => {
    await draw(pool, 'A', 'org');
    assert.ok(pool.slots[0].heap > 0);
    pool.slots[0].heap = 257 * 1024 * 1024;
    await draw(pool, 'A', 'org');
    assert.equal(started(), 1);
    pool.slots[0].heap = 257 * 1024 * 1024;
    await draw(pool, 'B', 'org');
    assert.equal(started(), 2);
  }));

test('PDFs of two organizations never share a thread', () =>
  using(1, async (pool, started) => {
    const expected = { A: await draw(pool, 'A'), B: await draw(pool, 'B') };
    const owners = new Map();
    for (const scope of ['one', 'two', 'one'])
      // Even the same key belongs to one organization only.
      for (const name of ['A', 'B', 'A']) {
        assert.deepEqual(await draw(pool, name, scope), expected[name]);
        const { worker } = pool.slots[0];
        assert.equal(owners.get(worker) ?? scope, scope);
        owners.set(worker, scope);
      }
    assert.equal(owners.size, 3);
    assert.equal(started(), 5);
  }));

test('two organizations taking turns each keep a thread', () =>
  using(2, async (pool, started) => {
    for (let i = 0; i < 4; i++)
      for (const name of ['A', 'B', 'C']) {
        await draw(pool, name, 'one');
        await draw(pool, name, 'two');
      }
    assert.equal(started(), 2);
  }));

test('two busy organizations keep a thread each, and a third gets its turn', () =>
  using(2, async (pool, started) => {
    const burst = (scopes) =>
      Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          draw(pool, 'P' + i, scopes[i % scopes.length], image, small.A),
        ),
      );
    await burst(['one', 'two']);
    await burst(['one', 'two']);
    assert.equal(started(), 2);
    await burst(['one', 'two', 'three']);
    assert.ok(started() > 2);
  }));

test('at most sixteen later PDFs pass one from an organization with a busy thread', () =>
  using(2, async (pool) => {
    await Promise.all([draw(pool, 'A', 'one'), draw(pool, 'B', 'two')]);
    const free = pool.slots.find((slot) => slot.scope === 'one');
    pool.slots.find((slot) => slot !== free).busy = true;
    free.busy = true;
    const order = [];
    pool.start = (slot, item) => {
      slot.busy = true;
      order.push(item.key);
    };
    void draw(pool, 'waiting', 'two', image, small.C);
    for (let i = 0; i < 20; i++)
      void draw(pool, 'P' + i, 'one', image, small.A);
    while (!order.includes('waiting')) {
      free.busy = false;
      pool.pump();
    }
    assert.equal(order.indexOf('waiting'), 16);
  }));

test('without a scope every PDF gets its own thread', () =>
  using(1, async (pool, started) => {
    for (const [name, scope] of [
      ['A'],
      ['A'],
      ['B'],
      ['A', 'org'],
      ['B', 'org'],
      ['B'],
      ['A'],
    ])
      await draw(pool, name, scope);
    assert.equal(started(), 5);
  }));

test('a calculation borrows a thread and leaves its PDFs and organization alone', () =>
  using(1, async (pool, started) => {
    await draw(pool, 'A', 'one');
    const [slot] = pool.slots;
    const start = pool.start.bind(pool);
    const borrowed = [];
    pool.start = (thread, item) => {
      if (item.task.kind !== 'calculate') return start(thread, item);
      borrowed.push(thread);
      item.resolve(new Uint8Array());
    };
    await pool.run('model', 0, calculation, reader(small.A), undefined, 'two');
    assert.deepEqual(borrowed, [slot]);
    assert.equal(slot.scope, 'one');
    await draw(pool, 'B', 'one');
    assert.deepEqual(slot.keys, ['A', 'B']);
    assert.equal(started(), 1);
  }));

test('a PDF over 128 MiB closes another idle one, also when a thread is reused', () =>
  using(2, async (pool, started) => {
    await draw(pool, 'A', 'org');
    await Promise.all([draw(pool, 'B', 'org'), draw(pool, 'C', 'org')]);
    const [first, second] = pool.slots;
    first.size = 200 * 1024 * 1024;
    first.last = 2;
    second.last = 1;
    pool.start = (slot, item) => {
      item.resolve(new Uint8Array());
      assert.equal(slot, second);
    };
    await pool.run(
      'huge',
      200 * 1024 * 1024,
      image,
      reader(small.A),
      undefined,
      'org',
    );
    assert.deepEqual(pool.slots, [second]);
    assert.equal(started(), 2);
  }));

test('a failed PDF or read discards the thread, and the next PDF is exact', () =>
  using(1, async (pool, started) => {
    const expected = await draw(pool, 'A', 'org');
    await assert.rejects(
      draw(pool, 'bad', 'org', image, Buffer.alloc(5000, 65)),
    );
    assert.deepEqual(await draw(pool, 'A', 'org'), expected);
    assert.equal(started(), 2);
    const gone = () => Promise.reject(new Error('Disconnected'));
    await assert.rejects(pool.run('B', 900, image, gone, undefined, 'org'));
    // An interrupted host answers its pending read with nothing.
    const empty = () => Promise.resolve(new Uint8Array());
    await assert.rejects(pool.run('B', 900, image, empty, undefined, 'org'));
    assert.deepEqual(await draw(pool, 'A', 'org'), expected);
    assert.equal(started(), 4);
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
