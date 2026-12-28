import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { Pool, RendererBusy } from '../renderer/src/pool.ts';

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

test('a second large plan can pass a queued calculation only for ten seconds', () => {
  const size = 300 * 1024 * 1024;
  for (const aged of [false, true]) {
    const pool = new Pool(2);
    const slot = { key: 'plan', busy: true, models: [] };
    pool.slots.push({ key: 'other', size, busy: true, models: [] }, slot);
    const started = [];
    pool.start = (worker, item) => {
      worker.busy = true;
      started.push(item.key);
    };
    void pool.run('model', 0, {
      kind: 'calculate',
      takeoffId: 'main',
      project: {},
    });
    if (aged) pool.queue[0].queuedAt -= 10000;
    void pool.run('plan', size, { kind: 'text' });
    slot.busy = false;
    pool.pump();
    assert.deepEqual(started, [aged ? 'model' : 'plan']);
  }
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
