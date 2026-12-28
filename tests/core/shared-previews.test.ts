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
const originals = { Worker: globalThis.Worker, fetch: globalThis.fetch };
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
    async (sheet, dimension): Promise<RasterImage> => {
      calls.renders++;
      await drawing;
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
        ? Response.json({ pages: [3] })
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
  assert.deepEqual(requests, [`GET ${base}`, `GET ${base}-3`, `PUT ${base}-4`]);
  requests.length = 0;
  const viewer = sharedPreviews(
    () => 'projects/p',
    () => false,
  );
  await viewer.write({ ...page, pageIndex: 5 }, new Uint8Array([LOCAL]));
  assert.deepEqual(requests, []);
});
