import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execute } from '../../src/cloud/browser-compute';
import type { SheetTask } from '../../src/cloud/jobs';
import { PdfDocuments } from '../../src/pdf/documents';
import type {
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../../src/pdf/worker-protocol';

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
