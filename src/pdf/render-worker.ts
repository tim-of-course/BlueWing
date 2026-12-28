import { imageDimension, PAGE_PREVIEW_DIMENSION } from './image-resolution';
import wasmUrl from '@embedpdf/engine-runtime-wasm32/embedpdf.wasm?url';
import { PdfiumDocument, PDFIUM_VERSION } from './pdfium-document';
import type { PdfRuntimeModule } from '@embedpdf/engine-runtime';
import { customFile } from './file-access';
import { openFile } from './random-file';
import { observeDirectory, smallFile } from './seek-index';
import type { PdfiumSource } from './pdfium-source';
import type {
  PdfWorkerError,
  PdfWorkerRequest,
  PdfWorkerResponse,
  PdfWorkerTimings,
} from './worker-protocol';

// Use the existing DOM-only tsconfig without introducing conflicting worker libs.
interface RenderWorkerScope {
  postMessage(message: PdfWorkerResponse, transfer: Transferable[]): void;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<PdfWorkerRequest>) => void,
  ): void;
}
const scope = globalThis as unknown as RenderWorkerScope;
type RenderRequest = Extract<PdfWorkerRequest, { type: 'render' }>;
interface RenderJob extends RenderRequest {
  cancelled: boolean;
  preempted: boolean;
  stage: 'queued' | 'drawing' | 'encoding';
  interrupt: (() => void) | undefined;
}
interface Operation {
  cancelled: boolean;
}
const jobs = new Map<number, RenderJob>();
const operations = new Map<number, Operation>();
let pdf: PdfiumDocument | undefined;
let rangeTransport: PdfiumSource | undefined;
// This document blocks the thread for each range it needs. After one failed
// read its results are unusable, so `recovery` replaces it.
let seeking: { pdf: PdfiumDocument; length: number } | undefined;
let seekFailed = false;
let recovery: Promise<void> | undefined;
let capture: ReturnType<typeof observeDirectory> | undefined;
let active: RenderJob | undefined;
let opened = false;
let pumping = false;
let fatalError: Error | undefined;
const MAX_ENCODING_JOBS = 1;
let encodingJobs = 0;

function post(message: PdfWorkerResponse, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

function errorDetails(error: unknown): PdfWorkerError {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) };
}

function reportError(id: number, error: unknown): void {
  if (!fatalError) post({ type: 'error', id, error: errorDetails(error) });
}

function abortError(): DOMException {
  return new DOMException('PDF operation cancelled', 'AbortError');
}

function fatal(error: Error): void {
  if (fatalError) return;
  fatalError = error;
  for (const operation of operations.values()) operation.cancelled = true;
  for (const job of jobs.values()) {
    job.cancelled = true;
    job.interrupt?.();
  }
  jobs.clear();
  // The client settles every pending RPC and terminates the worker.
  post({ type: 'fatal', error: errorDetails(error) });
}

function documentProxy(): PdfiumDocument {
  if (fatalError) throw fatalError;
  if (!pdf) throw new Error('Open the PDF before requesting page operations');
  return pdf;
}

async function operation(
  id: number,
  run: (check: () => void) => Promise<void>,
): Promise<void> {
  const state: Operation = { cancelled: false };
  operations.set(id, state);
  const check = () => {
    if (fatalError) throw fatalError;
    if (state.cancelled) throw abortError();
  };
  try {
    check();
    await run(check);
  } catch (error) {
    if (!state.cancelled) reportError(id, error);
  } finally {
    operations.delete(id);
  }
}

function openDocument(
  input: Parameters<typeof PdfiumDocument.open>[0],
  check: () => void,
  warm?: PdfRuntimeModule,
): Promise<PdfiumDocument> {
  return PdfiumDocument.open(
    input,
    (rangeId, begin, end) => {
      post({ type: 'range', rangeId, begin, end });
    },
    (source) => {
      rangeTransport = source;
    },
    check,
    wasmUrl,
    warm,
  );
}

/** Damaged or unreadable files are left to the ranged reader and its errors. */
async function openSeeking(
  length: number,
  directory: Uint8Array | undefined,
  check: () => void,
  warm: PdfRuntimeModule | undefined,
): Promise<PdfiumDocument | undefined> {
  try {
    const document = await openDocument(
      {
        openFile: (runtime) =>
          openFile(
            runtime,
            (range) => {
              post({ type: 'block', range });
            },
            length,
            directory,
            () => {
              seekFailed = true;
              post({ type: 'retire' });
            },
          ),
      },
      check,
      warm,
    );
    // Indexed cloud plans were already opened whole when they were imported.
    if (!seekFailed && (directory || document.intact)) {
      seeking = { pdf: document, length };
      return document;
    }
  } catch {
    check();
  }
  post({ type: 'retire' });
  return undefined;
}

async function recover(length: number): Promise<void> {
  try {
    pdf = await openDocument({ length }, () => {
      if (fatalError) throw fatalError;
    });
  } catch (error) {
    fatal(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

/** PDFium can report success with content missing after a failed read. Discard
 * that result and repeat the operation with the ranged document. */
async function usePdf<T>(
  check: () => void,
  run: (pdf: PdfiumDocument) => Promise<T>,
): Promise<T> {
  const current = documentProxy();
  const source = current === seeking?.pdf ? seeking : undefined;
  try {
    const value = await run(current);
    if (!source || !seekFailed) return value;
  } catch (error) {
    if (!source || !seekFailed) throw error;
  }
  check();
  await (recovery ??= recover(source.length));
  check();
  return run(documentProxy());
}

async function open(
  message: Extract<PdfWorkerRequest, { type: 'open' }>,
  check: () => void,
): Promise<void> {
  if (opened && !pdf) throw new Error('The previous PDF did not open');
  opened = true;
  // The client sends another PDF only after every request for this one settled.
  const warm = pdf?.close();
  pdf = rangeTransport = capture = seeking = recovery = undefined;
  seekFailed = false;
  const data = 'bytes' in message.source ? message.source.bytes : undefined;
  if (
    import.meta.env.VITE_BLUEWING_CLOUD === '1' &&
    data &&
    data.length > smallFile
  ) {
    capture = observeDirectory((offset, length) =>
      data.subarray(offset, offset + length),
    );
  }
  const tracked = capture;
  const source = message.source;
  const seekable =
    'length' in source &&
    // Over a network, unindexed plans reread too much after cache eviction.
    (source.directory || import.meta.env.VITE_BLUEWING_CLOUD !== '1') &&
    globalThis.crossOriginIsolated &&
    typeof SharedArrayBuffer === 'function';
  if (seekable)
    pdf = await openSeeking(source.length, source.directory, check, warm);
  pdf ??= await openDocument(
    tracked && data
      ? {
          openFile: (runtime) => customFile(runtime, data.length, tracked.read),
        }
      : source,
    check,
    // A discarded seeking document leaves its runtime behind.
    seekable ? undefined : warm,
  );
  check();
  post({
    type: 'ready',
    id: message.id,
    value: { numPages: pdf.numPages, version: PDFIUM_VERSION },
  });
}

async function importSheets(
  message: Extract<PdfWorkerRequest, { type: 'import' }>,
  check: () => void,
): Promise<void> {
  const sheets = await usePdf(check, (pdf) =>
    pdf.import(message.assetId, message.name, check),
  );
  check();
  const blocks = capture?.finish();
  post({
    type: 'result',
    id: message.id,
    value: blocks ? { sheets, blocks } : sheets,
  });
}

function cancel(id: number): void {
  const operation = operations.get(id);
  if (operation && !operation.cancelled) {
    operation.cancelled = true;
    reportError(id, abortError());
  }
  const job = jobs.get(id);
  if (!job) return;
  job.cancelled = true;
  jobs.delete(id);
  job.interrupt?.();
  // After raster delivery the host rejects only the outstanding encoded result.
  reportError(id, abortError());
  // Queued work holds no canvas. Active work acknowledges its own cleanup.
  if (job.stage === 'queued') post({ type: 'render-settled', id });
}

/** A busy encoder holds back only jobs that will also need to encode. */
function nextJob(): RenderJob | undefined {
  const encoding = encodingJobs < MAX_ENCODING_JOBS;
  let next: RenderJob | undefined;
  for (const job of jobs.values()) {
    if (job.stage !== 'queued' || job.paused || job.cancelled) continue;
    if (job.encode && !encoding) continue;
    if (!next || job.priority > next.priority) next = job;
  }
  return next;
}

function preempt(): void {
  if (
    !active ||
    active.cancelled ||
    active.preempted ||
    active.stage !== 'drawing'
  )
    return;
  const next = nextJob();
  // Compare against a different queued job. Promoting active work cannot cancel it.
  if (
    active.paused ||
    (next && next.id !== active.id && next.priority > active.priority)
  ) {
    active.preempted = true;
    active.interrupt?.();
  }
}

function checkJob(job: RenderJob): void {
  if (fatalError) throw fatalError;
  if (job.cancelled || job.preempted) throw abortError();
}

function releaseCanvas(canvas: OffscreenCanvas | undefined): void {
  if (canvas) canvas.width = canvas.height = 0;
}

function renderFinished(job: RenderJob): boolean {
  return job.stage !== 'encoding' && !jobs.has(job.id);
}

async function encode(
  job: RenderJob,
  canvas: OffscreenCanvas,
  preview: OffscreenCanvas | undefined,
  timings: PdfWorkerTimings,
  started: number,
): Promise<void> {
  encodingJobs++;
  const encodingStarted = performance.now();
  try {
    checkJob(job);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    checkJob(job);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    checkJob(job);
    let previewBytes: Uint8Array | undefined;
    if (preview) {
      const previewBlob = await preview.convertToBlob({ type: 'image/png' });
      checkJob(job);
      previewBytes = new Uint8Array(await previewBlob.arrayBuffer());
      checkJob(job);
    }
    const transfer: Transferable[] = [bytes.buffer];
    if (previewBytes) transfer.push(previewBytes.buffer);
    post(
      {
        type: 'encoded',
        id: job.id,
        bytes,
        ...(previewBytes ? { previewBytes } : {}),
        timings: {
          ...timings,
          encodeMs: performance.now() - encodingStarted,
          totalMs: performance.now() - started,
        },
      },
      transfer,
    );
  } catch (error) {
    if (!job.cancelled) reportError(job.id, error);
  } finally {
    releaseCanvas(canvas);
    releaseCanvas(preview);
    jobs.delete(job.id);
    encodingJobs--;
    post({ type: 'render-settled', id: job.id });
    void pump();
  }
}

async function raster(job: RenderJob): Promise<void> {
  const started = performance.now();
  let canvas: OffscreenCanvas | undefined;
  let preview: OffscreenCanvas | undefined;
  let bitmap: ImageBitmap | undefined;
  let previewBitmap: ImageBitmap | undefined;
  let encodingOwnsCanvases = false;
  const interrupted = new Promise<never>((_resolve, reject) => {
    job.interrupt = () => {
      reject(abortError());
    };
  });
  void interrupted.catch(() => undefined);
  try {
    const { bounds } = job;
    const scale =
      (job.encode
        ? imageDimension(bounds, job.dimension)
        : Math.min(4096, Math.max(64, job.dimension))) /
      Math.max(bounds.width, bounds.height);
    const check = () => {
      checkJob(job);
    };
    canvas = await usePdf(check, (pdf) =>
      pdf.draw(job.sheet, bounds, scale, check, (pending) =>
        Promise.race([pending, interrupted]),
      ),
    );
    check();
    const drawMs = performance.now() - started;
    if (job.encode && job.dimension > PAGE_PREVIEW_DIMENSION) {
      // Match the cache's dimensions without compounding full-raster rounding.
      const previewScale =
        PAGE_PREVIEW_DIMENSION / Math.max(bounds.width, bounds.height);
      preview = new OffscreenCanvas(
        Math.ceil(bounds.width * previewScale),
        Math.ceil(bounds.height * previewScale),
      );
      const context = preview.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('PDF preview context unavailable');
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(canvas, 0, 0, preview.width, preview.height);
    }
    // Snapshot without consuming the canvas: encoding still needs its pixels.
    bitmap = await createImageBitmap(canvas);
    checkJob(job);
    if (preview) {
      previewBitmap = await createImageBitmap(preview);
      checkJob(job);
    }
    const timings: PdfWorkerTimings = {
      thread: 'worker',
      drawMs,
      resizeMs: performance.now() - started - drawMs,
      encodeMs: 0,
      totalMs: performance.now() - started,
    };
    const transfer: Transferable[] = [bitmap];
    if (previewBitmap) transfer.push(previewBitmap);
    post(
      {
        type: 'raster',
        id: job.id,
        bitmap,
        ...(previewBitmap ? { previewBitmap } : {}),
        timings,
      },
      transfer,
    );
    bitmap = previewBitmap = undefined;
    if (job.encode) {
      job.stage = 'encoding';
      encodingOwnsCanvases = true;
      // PNG conversion runs off the UI thread and does not occupy the raster slot.
      void encode(job, canvas, preview, timings, started);
    } else jobs.delete(job.id);
  } finally {
    job.interrupt = undefined;
    bitmap?.close();
    previewBitmap?.close();
    if (!encodingOwnsCanvases) {
      releaseCanvas(canvas);
      releaseCanvas(preview);
    }
  }
}

async function pump(): Promise<void> {
  if (pumping || fatalError) return;
  pumping = true;
  try {
    let job: RenderJob | undefined;
    // Cancelled encoders retain their slot until convertToBlob releases pixels.
    // Bound canvas memory while delivering each raster before its own PNG work.
    // Raster-only crops never encode, so they proceed beside a busy encoder.
    while ((job = nextJob())) {
      active = job;
      job.preempted = false;
      job.stage = 'drawing';
      try {
        await raster(job);
      } catch (error) {
        recoverRaster(job, error);
      } finally {
        active = undefined;
        // Preempted work remains queued; encoding owns its canvases separately.
        if (renderFinished(job)) post({ type: 'render-settled', id: job.id });
      }
    }
  } finally {
    pumping = false;
  }
}

function recoverRaster(job: RenderJob, error: unknown): void {
  // Control messages can change these fields while raster() yields.
  if (job.preempted && !job.cancelled && !fatalError) {
    job.stage = 'queued';
  } else {
    jobs.delete(job.id);
    if (!job.cancelled) reportError(job.id, error);
  }
}

scope.addEventListener('message', ({ data: message }) => {
  switch (message.type) {
    case 'range-result':
      if (rangeTransport?.receive(message) && message.error !== undefined)
        fatal(new Error(message.error));
      break;
    case 'cancel':
      cancel(message.id);
      break;
    case 'pause': {
      const job = jobs.get(message.id);
      if (job) job.paused = message.paused;
      preempt();
      void pump();
      break;
    }
    case 'priority': {
      const job = jobs.get(message.id);
      if (job) job.priority = message.priority;
      preempt();
      void pump();
      break;
    }
    case 'open':
      void operation(message.id, (check) => open(message, check));
      break;
    case 'import':
      void operation(message.id, (check) => importSheets(message, check));
      break;
    case 'lines':
      void operation(message.id, async (check) => {
        const value = await usePdf(check, (pdf) =>
          pdf.lines(message.sheet, message.probe, check),
        );
        check();
        post({ type: 'result', id: message.id, value });
      });
      break;
    case 'find':
      void operation(message.id, async (check) => {
        const value = await usePdf(check, (pdf) =>
          pdf.find(message.sheet, message.needle, check),
        );
        check();
        post({ type: 'result', id: message.id, value });
      });
      break;
    case 'text':
      void operation(message.id, async (check) => {
        const value = await usePdf(check, (pdf) =>
          pdf.text(
            message.sheet,
            check,
            message.region,
            message.region ? 12000 : undefined,
          ),
        );
        check();
        post({ type: 'result', id: message.id, value });
      });
      break;
    case 'render':
      if (!pdf || fatalError) {
        reportError(
          message.id,
          fatalError ?? new Error('Open the PDF before rendering'),
        );
        post({ type: 'render-settled', id: message.id });
        break;
      }
      jobs.set(message.id, {
        ...message,
        cancelled: false,
        preempted: false,
        stage: 'queued',
        interrupt: undefined,
      });
      preempt();
      void pump();
      break;
  }
});
