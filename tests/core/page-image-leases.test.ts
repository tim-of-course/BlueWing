import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Sheet } from '../../src/core/types';
import {
  displayDimension,
  detailRequest,
} from '../../src/pdf/image-resolution';
import {
  PageImages,
  pageImageDimension,
  PAGE_PREVIEW_DIMENSION,
} from '../../src/pdf/page-images';
import type { EncodedRaster, RasterImage } from '../../src/pdf/worker-protocol';

const PAGE_IMAGE_DIMENSION = 3300;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function bitmap(dimension: number) {
  let closes = 0;
  const source = {
    width: dimension,
    height: dimension / 2,
    close: () => {
      closes++;
    },
  };
  return { source: source as unknown as ImageBitmap, closes: () => closes };
}
function sheet(id: string): Sheet {
  return {
    id,
    name: id,
    assetId: 'plan',
    pageIndex: Number(id),
    width: 1188,
    height: 594,
  };
}

void test('sheet rasters follow paper dimensions at 200 DPI', () => {
  assert.equal(pageImageDimension({ width: 24 * 72, height: 36 * 72 }), 7200);
  assert.equal(pageImageDimension({ width: 48 * 72, height: 36 * 72 }), 9600);
  assert.equal(pageImageDimension({ width: 8.5 * 72, height: 11 * 72 }), 2200);
});

void test('review loads one bounded overview, then clips sharper detail to the visible paper', () => {
  const page = { width: 48 * 72, height: 36 * 72 };
  assert.equal(displayDimension(page, true), 2048);
  assert.equal(displayDimension(page, false), 9600);
  const size = { width: 390, height: 720, dpr: 3 };
  const crop = (x: number, y: number, zoom: number) =>
    detailRequest({ sheet: page, size, camera: { x, y, zoom } });
  assert.equal(crop(10, 230, 0.1), undefined);
  assert.equal(crop(390, 0, 1), undefined);
  assert.equal(crop(-4000, 0, 1), undefined);
  assert.deepEqual(crop(-700, -800, 2), {
    bounds: { x: 350, y: 400, width: 195, height: 360 },
    dimension: 2048,
  });
  assert.deepEqual(crop(90, 180, 2), {
    bounds: { x: 0, y: 0, width: 150, height: 270 },
    dimension: 1620,
  });
  assert.deepEqual(crop(-3300, -2500, 1), {
    bounds: { x: 3300, y: 2500, width: 156, height: 92 },
    dimension: 468,
  });
});

void test('a review thumbnail never decodes an oversized prepared sheet', async () => {
  let diskReads = 0;
  const cache = new PageImages(
    () => Promise.reject(new Error('Unexpected raster')),
    {
      read: () => {
        diskReads++;
        return Promise.resolve(null);
      },
      write: () => Promise.resolve(),
      exists: () => Promise.resolve(false),
    },
  );
  const page = { ...sheet('1'), width: 36 * 72, height: 24 * 72 };
  const region = { x: 0, y: 0, width: 1440, height: 720 };
  cache.setMemoryLimit(32 * 1024 * 1024);
  assert.equal(await cache.renderCachedRegion(page, region, 480), null);
  assert.equal(diskReads, 0);
  cache.setMemoryLimit(Infinity);
  assert.equal(await cache.renderCachedRegion(page, region, 480), null);
  assert.equal(diskReads, 1);
});

void test('switching to review evicts retained masters but preserves an active viewer lease', async () => {
  const source = bitmap(PAGE_IMAGE_DIMENSION);
  const cache = new PageImages(() =>
    Promise.resolve({
      bitmap: source.source,
      encoded: Promise.resolve({ bytes: new Uint8Array([1]) }),
    }),
  );
  const active = await cache.acquire(sheet('0'));
  const peek = cache.peek(sheet('0'), PAGE_IMAGE_DIMENSION);
  assert.ok(peek);
  peek.release();
  cache.setMemoryLimit(1024);
  assert.equal(cache.peek(sheet('0'), PAGE_IMAGE_DIMENSION), null);
  assert.equal(source.closes(), 0);
  active.release();
  assert.equal(source.closes(), 1);
  cache.clear();
});

void test('display leases survive eviction and cache clear, with one final pixel release', async () => {
  const sources: ReturnType<typeof bitmap>[] = [];
  const images = new PageImages(
    (_sheet, dimension) => {
      const source = bitmap(dimension);
      sources.push(source);
      return Promise.resolve({
        bitmap: source.source,
        encoded: Promise.resolve({ bytes: new Uint8Array([1]) }),
      });
    },
    undefined,
    1,
  );
  const first = await images.acquire(sheet('0'), 64);
  const second = await images.acquire(sheet('1'), 64);
  assert.ok(sources[0]);
  assert.equal(sources[0].closes(), 0);
  images.clear();
  assert.equal(sources[0].closes(), 0);
  assert.equal(sources[1]?.closes(), 0);
  first.release();
  first.release();
  second.release();
  assert.deepEqual(
    sources.map((source) => source.closes()),
    [1, 1],
  );
});

void test('full pixels display before encoding and a concurrent preview shares the full render', async () => {
  const encoding = deferred<EncodedRaster>();
  const drawing = deferred<RasterImage>();
  const calls: number[] = [];
  const full = bitmap(PAGE_IMAGE_DIMENSION),
    preview = bitmap(PAGE_PREVIEW_DIMENSION);
  const images = new PageImages((_sheet, dimension) => {
    calls.push(dimension);
    return drawing.promise;
  });
  const display = images.acquire(sheet('0'));
  const thumbnail = images.preview(sheet('0'));
  drawing.resolve({
    bitmap: full.source,
    previewBitmap: preview.source,
    encoded: encoding.promise,
  });
  const lease = await display;
  assert.equal(lease.source, full.source);
  assert.deepEqual(calls, [PAGE_IMAGE_DIMENSION]);
  encoding.resolve({
    bytes: new Uint8Array([1]),
    previewBytes: new Uint8Array([2]),
  });
  assert.deepEqual(await thumbnail, new Uint8Array([2]));
  lease.release();
  images.clear();
  assert.equal(full.closes(), 1);
  assert.equal(preview.closes(), 1);
});

void test('one cancelled viewer leaves a shared render running for the remaining viewer', async () => {
  const drawing = deferred<RasterImage>();
  const began = deferred<AbortSignal>();
  const source = bitmap(64);
  const images = new PageImages((_sheet, _dimension, signal) => {
    began.resolve(signal);
    return drawing.promise;
  });
  const abort = new AbortController();
  const cancelled = images.acquire(sheet('0'), 64, abort.signal);
  const retained = images.acquire(sheet('0'), 64);
  const workerSignal = await began.promise;
  abort.abort(new Error('Viewer left'));
  await assert.rejects(cancelled, /Viewer left/);
  assert.equal(workerSignal.aborted, false);
  drawing.resolve({
    bitmap: source.source,
    encoded: Promise.resolve({ bytes: new Uint8Array([1]) }),
  });
  const lease = await retained;
  lease.release();
  images.clear();
  assert.equal(source.closes(), 1);
});

void test('clearing a pending render discards and releases its late pixels', async () => {
  const drawing = deferred<RasterImage>(),
    began = deferred<undefined>();
  const source = bitmap(64);
  const images = new PageImages(() => {
    began.resolve(undefined);
    return drawing.promise;
  });
  const pending = images.acquire(sheet('0'), 64);
  const failure = assert.rejects(pending);
  await began.promise;
  images.clear();
  drawing.resolve({
    bitmap: source.source,
    encoded: Promise.resolve({ bytes: new Uint8Array([1]) }),
  });
  await failure;
  assert.equal(source.closes(), 1);
});

void test('failed PNG encoding preserves displayed pixels and lets a thumbnail retry', async () => {
  const encoding = deferred<EncodedRaster>();
  const full = bitmap(PAGE_IMAGE_DIMENSION),
    preview = bitmap(PAGE_PREVIEW_DIMENSION);
  const calls: number[] = [];
  const images = new PageImages((_sheet, dimension) => {
    calls.push(dimension);
    return Promise.resolve(
      calls.length === 1
        ? {
            bitmap: full.source,
            previewBitmap: preview.source,
            encoded: encoding.promise,
          }
        : {
            bitmap: bitmap(dimension).source,
            previewBitmap: bitmap(PAGE_PREVIEW_DIMENSION).source,
            encoded: Promise.resolve({
              bytes: new Uint8Array([1]),
              previewBytes: new Uint8Array([3]),
            }),
          },
    );
  });
  const display = await images.acquire(sheet('0'));
  const thumbnail = images.preview(sheet('0'));
  encoding.reject(new Error('PNG encoding failed'));
  await assert.rejects(thumbnail, /PNG encoding failed/);
  assert.equal(full.closes(), 0);
  assert.deepEqual(await images.preview(sheet('0')), new Uint8Array([3]));
  assert.deepEqual(calls, [PAGE_IMAGE_DIMENSION, PAGE_IMAGE_DIMENSION]);
  images.clear();
  display.release();
  assert.equal(full.closes(), 1);
});

void test('thumbnail-only work pauses after its selected viewer leaves', async () => {
  const drawing = deferred<RasterImage>();
  const began = deferred<undefined>();
  let paused!: () => boolean;
  let priority!: () => number;
  const images = new PageImages((_sheet, _dimension, _signal, pause, rank) => {
    paused = pause;
    priority = rank;
    began.resolve(undefined);
    return drawing.promise;
  });
  const abort = new AbortController();
  const selected = images.acquire(sheet('0'), undefined, abort.signal);
  const cancelled = assert.rejects(selected, /Viewer left/);
  await began.promise;
  const thumbnail = images.preview(sheet('0'));
  await Promise.resolve();
  await Promise.resolve();
  abort.abort(new Error('Viewer left'));
  await cancelled;
  images.setPreparationPaused(true);
  assert.equal(paused(), true);
  assert.equal(priority(), 40);
  drawing.resolve({
    bitmap: bitmap(PAGE_IMAGE_DIMENSION).source,
    previewBitmap: bitmap(PAGE_PREVIEW_DIMENSION).source,
    encoded: Promise.resolve({
      bytes: new Uint8Array([1]),
      previewBytes: new Uint8Array([2]),
    }),
  });
  assert.deepEqual(await thumbnail, new Uint8Array([2]));
  images.clear();
});

void test('a cold thumbnail shares its master, respects pause, and yields priority to the selected viewer', async () => {
  const drawing = deferred<RasterImage>();
  const began = deferred<undefined>();
  const calls: number[] = [];
  let paused!: () => boolean;
  let priority!: () => number;
  let workSignal!: AbortSignal;
  const full = bitmap(PAGE_IMAGE_DIMENSION);
  const preview = bitmap(PAGE_PREVIEW_DIMENSION);
  const images = new PageImages((_sheet, dimension, signal, pause, rank) => {
    calls.push(dimension);
    workSignal = signal;
    paused = pause;
    priority = rank;
    began.resolve(undefined);
    return drawing.promise;
  });
  images.setPreparationPaused(true);
  const abort = new AbortController();
  const thumbnail = images.preview(sheet('0'), abort.signal);
  const cancelled = assert.rejects(thumbnail, /Thumbnail left/);
  await began.promise;
  assert.equal(priority(), 40);
  assert.equal(paused(), true);
  const selected = images.acquire(sheet('0'));
  assert.equal(priority(), 100);
  assert.equal(paused(), false);
  abort.abort(new Error('Thumbnail left'));
  await cancelled;
  assert.equal(workSignal.aborted, false);
  drawing.resolve({
    bitmap: full.source,
    previewBitmap: preview.source,
    encoded: Promise.resolve({
      bytes: new Uint8Array([1]),
      previewBytes: new Uint8Array([2]),
    }),
  });
  const lease = await selected;
  assert.equal(lease.source, full.source);
  assert.deepEqual(await images.preview(sheet('0')), new Uint8Array([2]));
  assert.deepEqual(calls, [PAGE_IMAGE_DIMENSION]);
  images.clear();
  lease.release();
  assert.equal(full.closes(), 1);
  assert.equal(preview.closes(), 1);
});
