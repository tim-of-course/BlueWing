import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Sheet } from '../../src/core/types';
import {
  PageImages,
  pageImageDimension,
  PAGE_PREVIEW_DIMENSION,
  type SharedPreviews,
} from '../../src/pdf/page-images';
import type { RasterImage } from '../../src/pdf/worker-protocol';
import { sharedPreviews } from '../../src/cloud/previews';
import { maxPreview } from '../../src/cloud/protocol';
import { SheetThumbnails } from '../../src/components/sheet-thumbnails';

const SHARED = 7;
const LOCAL = 9;
const CORRUPT = 0;
const page: Sheet = {
  id: 'sheet',
  name: 'sheet',
  assetId: 'plan',
  pageIndex: 3,
  width: 1188,
  height: 594,
};
const bitmap = (width: number, height: number) =>
  ({ width, height, close() {} }) as unknown as ImageBitmap;

/** Decodes any byte except CORRUPT, like the image worker does for a PNG. */
class Decoder {
  onmessage?: (event: MessageEvent) => void;
  postMessage(message: {
    type: string;
    id: number;
    width: number;
    height: number;
    bytes: Uint8Array;
  }) {
    if (message.type !== 'decode') return;
    const { id, bytes, width, height } = message;
    const data =
      bytes[0] === CORRUPT
        ? { id, error: 'Invalid image' }
        : { id, bytes, bitmap: bitmap(width, height) };
    queueMicrotask(() => this.onmessage?.({ data } as MessageEvent));
  }
  terminate() {}
}
const originals = {
  Worker: globalThis.Worker,
  fetch: globalThis.fetch,
  Image: globalThis.Image,
};
beforeEach(() => {
  globalThis.Worker = Decoder as unknown as typeof Worker;
});
afterEach(() => {
  Object.assign(globalThis, originals);
});

function setup(read: SharedPreviews['read']) {
  const calls = { renders: 0, discards: 0, written: [] as number[] };
  let finish!: () => void;
  const drawing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const images = new PageImages(
    async (sheet, dimension, signal): Promise<RasterImage> => {
      calls.renders++;
      await new Promise<void>((resolve, reject) => {
        void drawing.then(resolve);
        signal.addEventListener('abort', () => {
          reject(new Error('Render cancelled'));
        });
      });
      return {
        bitmap: bitmap(dimension, dimension / 2),
        // The worker makes a separate preview only for larger images.
        ...(dimension > PAGE_PREVIEW_DIMENSION
          ? { previewBitmap: bitmap(640, 320) }
          : {}),
        encoded: Promise.resolve({
          bytes: new Uint8Array([1]),
          previewBytes: new Uint8Array([LOCAL, sheet.pageIndex]),
        }),
      };
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read,
      discard: () => {
        calls.discards++;
      },
      write: (_sheet, bytes) => {
        calls.written.push(bytes[0] ?? -1);
        return Promise.resolve();
      },
    },
  );
  return { images, calls, finish };
}

void test('a shared preview shows without a render, then the sharp page replaces it', async () => {
  const { images, calls, finish } = setup(() =>
    Promise.resolve(new Uint8Array([SHARED])),
  );
  assert.deepEqual(await images.preview(page), new Uint8Array([SHARED]));
  assert.equal(calls.renders, 0);
  const sharp = images.acquire(page);
  finish();
  const lease = await sharp;
  assert.equal(lease.width, pageImageDimension(page));
  lease.release();
  assert.equal((await images.preview(page))[0], LOCAL);
  assert.deepEqual(calls.written, [LOCAL]);
});

void test('missing, failed and corrupt previews fall back to the local render', async () => {
  for (const [read, discards] of [
    [() => Promise.resolve(null), 0],
    [() => Promise.reject(new Error('Connection dropped')), 0],
    [() => Promise.resolve(new Uint8Array([CORRUPT])), 1],
  ] as const) {
    const { images, calls, finish } = setup(read);
    finish();
    assert.equal((await images.preview(page))[0], LOCAL);
    assert.equal(calls.renders, 1);
    assert.equal(calls.discards, discards);
  }
});

void test('a late preview never replaces pixels this device already rendered', async () => {
  let arrive!: (bytes: Uint8Array) => void;
  const { images, finish } = setup(
    () =>
      new Promise((resolve) => {
        arrive = resolve;
      }),
  );
  const preview = images.preview(page);
  finish();
  (await images.acquire(page)).release();
  arrive(new Uint8Array([SHARED]));
  assert.equal((await preview)[0], LOCAL);
  assert.equal((await images.preview(page))[0], LOCAL);
});

void test('only the preview size reads shared images, and only a full render is shared', async () => {
  let reads = 0;
  const { images, calls, finish } = setup(() => {
    reads++;
    return Promise.resolve(new Uint8Array([SHARED]));
  });
  finish();
  // Snapshots, phone overviews and crops need pixels from the PDF itself.
  for (const dimension of [1200, 2048])
    (await images.acquire(page, dimension)).release();
  assert.equal(
    await images.renderCachedRegion(
      page,
      { x: 0, y: 0, width: 1188, height: 594 },
      PAGE_PREVIEW_DIMENSION,
    ),
    null,
  );
  // A small sheet's sharp image can be the same size as a preview.
  const small = { ...page, width: 230.4, height: 115.2 };
  assert.equal(pageImageDimension(small), PAGE_PREVIEW_DIMENSION);
  (await images.acquire(small)).release();
  assert.equal(reads, 0);
  assert.deepEqual(calls.written, []);
});

void test('editors list a PDF once, add only missing pages, and viewers never write', async () => {
  const requests: string[] = [];
  globalThis.fetch = ((input: string, init: RequestInit) => {
    requests.push(`${String(init.method)} ${input.split('?')[0] ?? ''}`);
    return Promise.resolve(
      input.includes('/preview?')
        ? Response.json({ pages: [3], limit: 6 })
        : new Response(new Uint8Array([SHARED])),
    );
  }) as typeof fetch;
  const base = '/api/projects/p/assets/plan/preview';
  const editor = sharedPreviews(
    () => 'projects/p',
    () => true,
  );
  assert.deepEqual(await editor.read(page), new Uint8Array([SHARED]));
  assert.equal(await editor.read({ ...page, pageIndex: 4 }), null);
  await editor.write(page, new Uint8Array([LOCAL]));
  await editor.write({ ...page, pageIndex: 4 }, new Uint8Array([LOCAL]));
  await editor.write({ ...page, pageIndex: 4 }, new Uint8Array([LOCAL]));
  await editor.write({ ...page, pageIndex: 5 }, new Uint8Array(maxPreview + 1));
  await editor.write({ ...page, pageIndex: 6 }, new Uint8Array([LOCAL]));
  assert.deepEqual(requests, [`GET ${base}`, `GET ${base}-3`, `PUT ${base}-4`]);
  requests.length = 0;
  const viewer = sharedPreviews(
    () => 'projects/p',
    () => false,
  );
  await viewer.write({ ...page, pageIndex: 5 }, new Uint8Array([LOCAL]));
  assert.deepEqual(requests, []);
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
/** Rows 10 and 11 are on screen while page 3 opens. */
function openProject() {
  const reads: number[] = [];
  const test = setup((sheet) => {
    reads.push(sheet.pageIndex);
    return Promise.resolve(new Uint8Array([SHARED]));
  });
  const waiting: Promise<void>[] = [];
  const row = (pageIndex: number, signal = new AbortController().signal) => {
    const sheet = { ...page, pageIndex };
    const turn = test.images
      .yieldToFirstPage(sheet, signal)
      .then(() => test.images.preview(sheet, signal))
      .then(() => undefined);
    waiting.push(turn);
    return turn;
  };
  return { ...test, reads, row, rows: () => Promise.all(waiting) };
}

void test('row previews wait for the first page, but hovered and opening pages do not', async () => {
  const { images, finish, reads, row, rows } = openProject();
  const sharp = images.acquire(page);
  void row(10);
  void row(11);
  (await images.acquire(page, PAGE_PREVIEW_DIMENSION)).release();
  await images.preview({ ...page, pageIndex: 20 });
  await settle();
  assert.deepEqual(reads, [3, 20]);
  finish();
  (await sharp).release();
  await rows();
  assert.deepEqual(reads, [3, 20, 10, 11]);
  // Only the first page is protected. Later pages load beside the rows.
  void images.acquire({ ...page, pageIndex: 30 }).then((r) => {
    r.release();
  });
  await row(12);
  assert.equal(reads.at(-1), 12);
});

void test('waiting rows proceed when the first page fails, is cancelled or never opens', async () => {
  const idle = openProject();
  await idle.row(10);
  assert.deepEqual(idle.reads, [10]);

  const cancelled = openProject();
  const abort = new AbortController();
  const opening = cancelled.images.acquire(page, undefined, abort.signal);
  void cancelled.row(10);
  await settle();
  // Choosing another page before the first is sharp keeps the rows waiting.
  const next = new AbortController();
  const second = cancelled.images.acquire(
    { ...page, pageIndex: 4 },
    undefined,
    next.signal,
  );
  abort.abort();
  await assert.rejects(opening);
  await settle();
  assert.deepEqual(cancelled.reads, []);
  next.abort();
  await assert.rejects(second);
  await cancelled.rows();
  assert.deepEqual(cancelled.reads, [10]);

  let fail!: (error: Error) => void;
  const failed = new PageImages(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    undefined,
    undefined,
    undefined,
    undefined,
    { read: () => Promise.resolve(null), discard() {}, write: async () => {} },
  );
  const broken = failed.acquire(page);
  const turn = failed.yieldToFirstPage(
    { ...page, pageIndex: 10 },
    new AbortController().signal,
  );
  await settle();
  fail(new Error('Unreadable PDF'));
  await assert.rejects(broken, /Unreadable PDF/);
  await turn;
});

void test('switching projects drops waiting rows and protects the next first page', async () => {
  const { images, finish, reads, row } = openProject();
  const old = images.acquire(page);
  const abort = new AbortController();
  const dropped = row(10, abort.signal);
  await settle();
  abort.abort();
  images.clear();
  await assert.rejects(dropped);
  const opening = images.acquire({ ...page, pageIndex: 4 });
  void row(11);
  await assert.rejects(old);
  await settle();
  assert.deepEqual(reads, []);
  finish();
  (await opening).release();
  await settle();
  assert.deepEqual(reads, [11]);
});

void test('a request left over from a closed project cannot hold the next one', async () => {
  let settleOld!: () => void;
  const images = new PageImages(
    (sheet) =>
      new Promise((_resolve, reject) => {
        const fail = () => {
          reject(new Error('Unreadable PDF'));
        };
        // The first project's worker ignores its cancellation for a while.
        if (sheet.pageIndex === 3) settleOld = fail;
        else setTimeout(fail, 5);
      }),
    undefined,
    undefined,
    undefined,
    undefined,
    { read: () => Promise.resolve(null), discard() {}, write: async () => {} },
  );
  const old = images.acquire(page);
  await settle();
  images.clear();
  const opening = images.acquire({ ...page, pageIndex: 4 });
  const turn = images.yieldToFirstPage(
    { ...page, pageIndex: 11 },
    new AbortController().signal,
  );
  await assert.rejects(opening);
  await turn;
  settleOld();
  await assert.rejects(old);
});

void test('a row that leaves during its image decode does not stop later previews', async () => {
  // Chromium leaves decode() pending after the source is removed.
  const decodes = [new Promise<void>(() => undefined), Promise.resolve()];
  globalThis.Image = class {
    decode = () => decodes.shift();
    removeAttribute() {}
  } as unknown as typeof Image;
  const [first, second] = [10, 11].map((pageIndex) => ({ ...page, pageIndex }));
  assert.ok(first && second);
  const thumbnails = new SheetThumbnails(
    () => Promise.resolve(new Uint8Array([SHARED])),
    () => undefined,
  );
  const wait = () => new Promise((resolve) => setTimeout(resolve, 80));
  thumbnails.sync('project', [first]);
  await wait();
  thumbnails.sync('project', [second]);
  await wait();
  assert.ok(thumbnails.get(second)?.source);
  thumbnails.clear();
});

void test('hovering any row loads it while the other rows wait', async () => {
  const loaded: number[] = [];
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const sheets = [10, 11, 12].map((pageIndex) => ({ ...page, pageIndex }));
  const thumbnails = new SheetThumbnails(
    (sheet) => {
      loaded.push(sheet.pageIndex);
      return Promise.reject(new Error('No image in this test'));
    },
    () => undefined,
    (_sheet, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('Aborted'));
        });
        void opened.then(resolve);
      }),
  );
  const wait = () => new Promise((resolve) => setTimeout(resolve, 80));
  thumbnails.sync('project', sheets);
  await wait();
  assert.deepEqual(loaded, []);
  // First the row that is itself waiting, then one behind it.
  for (const [hovered, expected] of [
    [sheets[0], [10]],
    [sheets[2], [10, 12]],
  ] as const) {
    thumbnails.sync('project', sheets, hovered);
    await wait();
    assert.deepEqual(loaded, expected);
  }
  thumbnails.sync('project', sheets);
  open();
  await wait();
  assert.deepEqual(loaded, [10, 12, 11]);
});
