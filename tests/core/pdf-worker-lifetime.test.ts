import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Sheet } from '../../src/core/types';
import { PdfDocuments } from '../../src/pdf/documents';
import { smallFile } from '../../src/pdf/seek-index';
import { PdfWorkerClient } from '../../src/pdf/worker-client';
import type {
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../../src/pdf/worker-protocol';

const sheet: Sheet = {
  id: 'page',
  name: 'Page',
  assetId: 'plan',
  pageIndex: 0,
  width: 720,
  height: 480,
};

class FakeWorker {
  static current: FakeWorker;
  onmessage: ((event: MessageEvent<PdfWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  messages: PdfWorkerRequest[] = [];
  terminated = false;
  failNext = false;

  constructor() {
    FakeWorker.current = this;
  }

  postMessage(message: PdfWorkerRequest) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('Cannot transfer render request');
    }
    this.messages.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  receive(data: PdfWorkerResponse) {
    this.onmessage?.({ data } as MessageEvent<PdfWorkerResponse>);
  }
}

void test('cancelled render stays busy until worker cleanup is acknowledged', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    let idle = 0;
    const client = new PdfWorkerClient(undefined, () => idle++);
    const abort = new AbortController();
    const request = client.render(
      sheet,
      { x: 0, y: 0, width: 720, height: 480 },
      1440,
      abort.signal,
    );
    const worker = FakeWorker.current;
    const render = worker.messages.find((message) => message.type === 'render');
    assert.ok(render);
    abort.abort();
    await assert.rejects(request);
    assert.equal(client.busy, true);
    assert.equal(idle, 0);
    assert.ok(
      worker.messages.some(
        (message) => message.type === 'cancel' && message.id === render.id,
      ),
    );
    worker.receive({ type: 'render-settled', id: render.id });
    assert.equal(client.busy, false);
    assert.equal(idle, 1);
    client.destroy();
    assert.equal(worker.terminated, true);
    assert.equal(idle, 1);
  } finally {
    globalThis.Worker = original;
  }
});

void test('synchronous render transfer failure clears busy state and abort listener', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    let idle = 0;
    const client = new PdfWorkerClient(undefined, () => idle++);
    const worker = FakeWorker.current;
    worker.failNext = true;
    const abort = new AbortController();
    const request = client.render(
      sheet,
      { x: 0, y: 0, width: 720, height: 480 },
      1440,
      abort.signal,
    );
    await assert.rejects(request, /Cannot transfer render request/);
    assert.equal(client.busy, false);
    assert.equal(idle, 1);
    abort.abort();
    assert.equal(worker.messages.length, 0);
    client.destroy();
    assert.equal(idle, 1);
  } finally {
    globalThis.Worker = original;
  }
});

void test('encoded render remains busy until worker cleanup follows delivery', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    let idle = 0;
    const client = new PdfWorkerClient(undefined, () => idle++);
    const request = client.render(
      sheet,
      { x: 0, y: 0, width: 720, height: 480 },
      1440,
    );
    const worker = FakeWorker.current;
    const render = worker.messages.find((message) => message.type === 'render');
    assert.ok(render);
    const bitmap = { width: 1440, height: 960, close() {} } as ImageBitmap;
    const timings = {
      thread: 'worker' as const,
      drawMs: 1,
      resizeMs: 1,
      encodeMs: 1,
      totalMs: 3,
    };
    worker.receive({ type: 'raster', id: render.id, bitmap, timings });
    const result = await request;
    let encodedResolved = false;
    const encoded = result.encoded.then(() => {
      encodedResolved = true;
    });
    worker.receive({
      type: 'encoded',
      id: render.id,
      bytes: new Uint8Array([1]),
      timings,
    });
    await Promise.resolve();
    assert.equal(encodedResolved, false);
    assert.equal(client.busy, true);
    assert.equal(idle, 0);
    worker.receive({ type: 'render-settled', id: render.id });
    await encoded;
    assert.equal(encodedResolved, true);
    assert.equal(client.busy, false);
    assert.equal(idle, 1);
    client.destroy();
  } finally {
    globalThis.Worker = original;
  }
});

void test('pixel-only rendering delivers pixels after worker cleanup', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    const client = new PdfWorkerClient();
    let resolved = false;
    const request = client
      .renderPixels(sheet, { x: 0, y: 0, width: 720, height: 480 }, 1440)
      .then((value) => {
        resolved = true;
        return value;
      });
    const worker = FakeWorker.current;
    const render = worker.messages.find((message) => message.type === 'render');
    assert.ok(render);
    const bitmap = { width: 1440, height: 960, close() {} } as ImageBitmap;
    const timings = {
      thread: 'worker' as const,
      drawMs: 1,
      resizeMs: 1,
      encodeMs: 0,
      totalMs: 2,
    };
    worker.receive({ type: 'raster', id: render.id, bitmap, timings });
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(client.busy, true);
    worker.receive({ type: 'render-settled', id: render.id });
    assert.equal((await request).bitmap, bitmap);
    assert.equal(client.busy, false);
    client.destroy();
  } finally {
    globalThis.Worker = original;
  }
});

void test('cancelling undelivered pixels closes the bitmap', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    const client = new PdfWorkerClient();
    const abort = new AbortController();
    const request = client.renderPixels(
      sheet,
      { x: 0, y: 0, width: 720, height: 480 },
      1440,
      abort.signal,
    );
    const worker = FakeWorker.current;
    const render = worker.messages.find((message) => message.type === 'render');
    assert.ok(render);
    let closed = 0;
    const bitmap = {
      width: 1440,
      height: 960,
      close() {
        closed++;
      },
    } as ImageBitmap;
    const timings = {
      thread: 'worker' as const,
      drawMs: 1,
      resizeMs: 1,
      encodeMs: 0,
      totalMs: 2,
    };
    worker.receive({ type: 'raster', id: render.id, bitmap, timings });
    abort.abort();
    await assert.rejects(request);
    assert.equal(closed, 1);
    assert.equal(client.busy, true);
    worker.receive({ type: 'render-settled', id: render.id });
    assert.equal(client.busy, false);
    client.destroy();
  } finally {
    globalThis.Worker = original;
  }
});

/** Answers every request at once, like a worker with a parsed document. */
class ReadyWorker extends FakeWorker {
  static all: ReadyWorker[] = [];
  static failImport = '';
  static retireImport = '';
  constructor() {
    super();
    ReadyWorker.all.push(this);
  }
  override postMessage(message: PdfWorkerRequest) {
    super.postMessage(message);
    if (!('id' in message)) return;
    const { id } = message;
    queueMicrotask(() => {
      if (message.type === 'open')
        this.receive({
          type: 'ready',
          id,
          value: { numPages: 1, version: 'test' },
        });
      else if (message.type === 'render') {
        this.receive({
          type: 'raster',
          id,
          bitmap: { close() {} } as ImageBitmap,
          timings: {
            thread: 'worker',
            drawMs: 0,
            resizeMs: 0,
            encodeMs: 0,
            totalMs: 0,
          },
        });
        this.receive({ type: 'render-settled', id });
      } else if (
        message.type === 'import' &&
        message.assetId === ReadyWorker.failImport
      )
        this.receive({
          type: 'error',
          id,
          error: { name: 'Error', message: 'Damaged' },
        });
      else {
        if (
          message.type === 'import' &&
          message.assetId === ReadyWorker.retireImport
        )
          this.receive({ type: 'retire' });
        this.receive({ type: 'result', id, value: [] });
      }
    });
  }
  get opened() {
    return this.messages.filter((message) => message.type === 'open').length;
  }
}
async function withReadyWorkers(run: (pdf: PdfDocuments) => Promise<void>) {
  const original = globalThis.Worker;
  globalThis.Worker = ReadyWorker as unknown as typeof Worker;
  ReadyWorker.all = [];
  ReadyWorker.failImport = ReadyWorker.retireImport = '';
  const pdf = new PdfDocuments(() => Promise.resolve(new Uint8Array(8)));
  try {
    await run(pdf);
  } finally {
    await pdf.clear();
    assert.ok(ReadyWorker.all.every((worker) => worker.terminated));
    globalThis.Worker = original;
  }
}

void test('small PDFs opened in turn share the workers of idle documents', async () => {
  await withReadyWorkers(async (pdf) => {
    let closed = 0;
    for (let index = 0; index < 20; index++)
      await pdf.import(`plan-${String(index)}`, 'Plan.pdf', {
        length: 8,
        read: () => Promise.resolve(new Uint8Array(8)),
        close: () => {
          closed++;
          return Promise.resolve();
        },
      });
    assert.equal(ReadyWorker.all.length, 2);
    assert.equal(closed, 18);
    // Only the two latest documents are still open. An earlier one reopens.
    await pdf.text({ ...sheet, assetId: 'plan-19' });
    await pdf.text({ ...sheet, assetId: 'plan-18' });
    const opened = () =>
      ReadyWorker.all.reduce((sum, worker) => sum + worker.opened, 0);
    assert.equal(opened(), 20);
    await pdf.text({ ...sheet, assetId: 'plan-0' });
    assert.equal(opened(), 21);
  });
});

void test('workers that drew a page, failed, recovered or held a large PDF are replaced', async () => {
  const bounds = { x: 0, y: 0, width: 720, height: 480 };
  const small = () => new Uint8Array(8);
  await withReadyWorkers(async (pdf) => {
    for (const assetId of ['a', 'b', 'c'])
      await pdf.renderPixels({ ...sheet, assetId }, bounds, 720);
    assert.deepEqual(
      ReadyWorker.all.map((worker) => [worker.opened, worker.terminated]),
      [
        [1, true],
        [1, false],
        [1, false],
      ],
    );
  });
  await withReadyWorkers(async (pdf) => {
    ReadyWorker.failImport = 'b';
    await pdf.import('a', 'Plan.pdf', small());
    await assert.rejects(pdf.import('b', 'Plan.pdf', small()), /Damaged/);
    await pdf.import('c', 'Plan.pdf', small());
    // The third PDF takes the first worker, never the one that failed.
    assert.deepEqual(
      ReadyWorker.all.map((worker) => worker.opened),
      [2, 1],
    );
  });
  await withReadyWorkers(async (pdf) => {
    ReadyWorker.retireImport = 'a';
    for (const id of ['a', 'b', 'c', 'd'])
      await pdf.import(id, 'Plan.pdf', small());
    // The first import worked, but only after its worker discarded a document.
    assert.deepEqual(
      ReadyWorker.all.map((worker) => worker.opened),
      [1, 3],
    );
  });
  await withReadyWorkers(async (pdf) => {
    for (const id of ['a', 'b', 'c'])
      await pdf.import(id, 'Plan.pdf', new Uint8Array(smallFile + 1));
    assert.ok(ReadyWorker.all.every((worker) => worker.opened === 1));
    assert.equal(ReadyWorker.all.length, 3);
  });
});
