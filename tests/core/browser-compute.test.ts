import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeCalculator, execute } from '../../src/cloud/browser-compute';
import { calculate } from '../../src/cloud/calculate';
import type { ModelTask, SheetTask } from '../../src/cloud/jobs';
import type { Project } from '../../src/core/types';
import { PdfDocuments } from '../../src/pdf/documents';
import type {
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../../src/pdf/worker-protocol';
import { fixture as quantityProject } from '../fixtures/quantity-project';

const title: SheetTask = {
  kind: 'text',
  sheet: {
    id: 'page',
    name: 'Page',
    assetId: 'plan',
    pageIndex: 0,
    width: 720,
    height: 480,
  },
  bounds: { x: 0, y: 0, width: 720, height: 480 },
  dimension: 720,
  mode: 'plan',
};

/** Opens at once. Answers text requests only while `answers` is set. */
class PdfWorker {
  static all: PdfWorker[] = [];
  static answers = true;
  onmessage: ((event: { data: PdfWorkerResponse }) => void) | null = null;
  terminated = false;
  constructor() {
    PdfWorker.all.push(this);
  }
  postMessage(message: PdfWorkerRequest) {
    if (message.type !== 'open' && message.type !== 'text') return;
    if (message.type === 'text' && !PdfWorker.answers) return;
    queueMicrotask(() => {
      this.onmessage?.({
        data: { type: 'result', id: message.id, value: { text: 'A101' } },
      } as unknown as { data: PdfWorkerResponse });
    });
  }
  terminate() {
    this.terminated = true;
  }
}
async function withWorker(fake: unknown, run: () => Promise<void>) {
  const original = globalThis.Worker;
  globalThis.Worker = fake as typeof Worker;
  try {
    await run();
  } finally {
    globalThis.Worker = original;
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

void test('an agent job that gives up leaves its PDF loading for the next one', async () => {
  await withWorker(PdfWorker, async () => {
    PdfWorker.all = [];
    let reads = 0;
    let arrive: (data: Uint8Array) => void = () => undefined;
    const pdf = new PdfDocuments(() => {
      reads++;
      return new Promise<Uint8Array>((resolve) => (arrive = resolve));
    });
    const late = new AbortController();
    const first = execute(pdf, title, late.signal);
    await settle();
    late.abort(new Error('Too late'));
    await assert.rejects(first, /Too late/);
    arrive(new Uint8Array(4));
    await settle();

    // An open plan also survives a job that ran out of time on its page.
    PdfWorker.answers = false;
    const slow = new AbortController();
    const second = execute(pdf, title, slow.signal);
    await settle();
    slow.abort(new Error('Too slow'));
    await assert.rejects(second, /Too slow/);
    PdfWorker.answers = true;
    const result = await execute(pdf, title, new AbortController().signal);
    assert.match(new TextDecoder().decode(result), /A101/);
    assert.equal(reads, 1);
    assert.deepEqual(
      PdfWorker.all.map((worker) => worker.terminated),
      [false],
    );
    await pdf.clear();
    assert.equal(PdfWorker.all[0]?.terminated, true);
  });
});

void test('closing the project discards a PDF an abandoned job left loading', async () => {
  await withWorker(PdfWorker, async () => {
    PdfWorker.all = [];
    let arrive: (data: Uint8Array) => void = () => undefined;
    const pdf = new PdfDocuments(
      () => new Promise<Uint8Array>((resolve) => (arrive = resolve)),
    );
    const abort = new AbortController();
    const job = execute(pdf, title, abort.signal);
    await settle();
    abort.abort(new Error('Too late'));
    await assert.rejects(job);
    await pdf.clear();
    arrive(new Uint8Array(4));
    await settle();
    assert.equal(PdfWorker.all.length, 0);
  });
});

/** The real calculation worker, counting starts and project copies. */
class ModelWorker extends Worker {
  static started = 0;
  static stopped = 0;
  static projects = 0;
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    ModelWorker.started++;
  }
  override postMessage(message: { project?: string }) {
    if (message.project !== undefined) ModelWorker.projects++;
    super.postMessage(message);
  }
  override terminate() {
    ModelWorker.stopped++;
    super.terminate();
  }
}
const counts = () => [
  ModelWorker.started,
  ModelWorker.stopped,
  ModelWorker.projects,
];
const noPdf = new PdfDocuments(() => Promise.reject(new Error('No PDF')));
const estimate = (
  project: Project,
  offset = 0,
  changes: Partial<ModelTask> = {},
): ModelTask => ({
  kind: 'calculate',
  project,
  takeoffId: 'main',
  command: { name: 'totals', payload: {} },
  offset,
  limit: 1,
  ...changes,
});
const answer = async (task: ModelTask, signal = new AbortController().signal) =>
  new TextDecoder().decode(await execute(noPdf, task, signal));
const fresh = async (task: ModelTask) => JSON.stringify(await calculate(task));

void test('estimate pages share one worker but never another draft or takeoff', async () => {
  await withWorker(ModelWorker, async () => {
    ModelWorker.started = ModelWorker.stopped = ModelWorker.projects = 0;
    const project = quantityProject();
    // Same project and revision, different content: two drafts in parallel.
    const draft = structuredClone(project);
    const output = draft.recipes.tee?.outputs[0];
    assert.ok(output);
    output.formula = '80';
    draft.takeoffs.option = {
      id: 'option',
      name: 'Option',
      kind: 'phase',
      owned: {},
    };
    const option = { takeoffId: 'option' };
    try {
      for (const task of [
        estimate(project),
        estimate(project, 1),
        estimate(structuredClone(project)),
      ])
        assert.equal(await answer(task), await fresh(task));
      assert.deepEqual(counts(), [1, 0, 1]);
      assert.notEqual(
        await fresh(estimate(project)),
        await fresh(estimate(draft)),
      );
      for (const task of [
        estimate(draft),
        estimate(project),
        estimate(draft),
        estimate(draft, 0, option),
        estimate(draft),
      ])
        assert.equal(await answer(task), await fresh(task));
      assert.deepEqual(counts(), [1, 0, 4]);
      // Overlapping jobs never share a worker. Only one stays afterwards.
      const pair = [estimate(project), estimate(draft)];
      assert.deepEqual(
        await Promise.all(pair.map((task) => answer(task))),
        await Promise.all(pair.map(fresh)),
      );
      assert.deepEqual(counts().slice(0, 2), [2, 1]);
    } finally {
      closeCalculator();
    }
    assert.deepEqual(counts().slice(0, 2), [2, 2]);
  });
});

void test('an aborted, failed or closed calculation ends its worker', async () => {
  await withWorker(ModelWorker, async () => {
    ModelWorker.started = ModelWorker.stopped = ModelWorker.projects = 0;
    const task = estimate(quantityProject());
    const abort = new AbortController();
    const stopped = answer(task, abort.signal);
    abort.abort();
    await assert.rejects(stopped);
    assert.deepEqual(counts().slice(0, 2), [1, 1]);
    await assert.rejects(answer({ ...task, takeoffId: 'missing' }));
    assert.deepEqual(counts().slice(0, 2), [2, 2]);
    const closing = answer(task);
    closeCalculator();
    assert.equal(await closing, await fresh(task));
    assert.deepEqual(counts().slice(0, 2), [3, 3]);
  });
});
