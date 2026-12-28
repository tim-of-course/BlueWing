import type { AssetRange } from '../platform/storage-model';
import { provide } from './random-file';
import { smallFile } from './seek-index';
import type { Sheet } from '../core/types';
import type { LineMatches, Probe } from './vector-lines';
import type { PageText, PageMatches } from './page-text';
import type { PerformanceRecorder } from '../performance/recorder';
import type {
  EncodedRaster,
  PdfRenderBounds,
  PdfWorkerRequest,
  PdfWorkerResponse,
  RasterImage,
  RasterPixels,
} from './worker-protocol';

type Operation = Extract<
  PdfWorkerRequest,
  { type: 'open' | 'import' | 'text' | 'render' | 'find' | 'lines' }
>;
type Body<T = Operation> = T extends { id: number } ? Omit<T, 'id'> : never;
interface Pending {
  resolve(value: unknown): void;
  reject(reason: Error): void;
  // Pixel-only callers receive their bitmap after worker canvas cleanup.
  raster?: RasterPixels;
  encodedResult?: EncodedRaster;
  encode?(value: EncodedRaster): void;
  rejectEncoding?(reason: Error): void;
  encoded?: Promise<EncodedRaster>;
  cleanup(): void;
}

/** Owns one PDFium worker; PDF parsing and drawing never run on the UI. It
 * holds one document at a time and can move on to another while `reusable`. */
export class PdfWorkerClient {
  private readonly renderer = new Worker(
    new URL('./render-worker.ts', import.meta.url),
    { type: 'module' },
  );
  private readonly pending = new Map<number, Pending>();
  // Cancellation can settle the caller before the worker releases its pixels.
  private readonly renders = new Set<number>();
  private sequence = 0;
  private closed = false;
  private light = false;
  private source: AssetRange | undefined;

  constructor(
    private readonly recorder?: PerformanceRecorder,
    private readonly onIdle?: () => void,
  ) {
    this.renderer.onmessage = (event: MessageEvent<PdfWorkerResponse>) => {
      void this.receive(event.data);
    };
    this.renderer.onerror = (event) => {
      this.destroy(new Error(event.message));
    };
  }

  get busy() {
    return this.pending.size > 0 || this.renders.size > 0;
  }
  get disposed() {
    return this.closed;
  }
  /** WASM memory never shrinks, so workers that opened a large PDF or drew a
   * page are replaced. So are any with a failed or cancelled request, or that
   * had to discard a document. */
  get reusable() {
    return this.light && !this.busy && !this.closed;
  }

  async open(source: Uint8Array | AssetRange) {
    void this.source?.close?.().catch(() => undefined);
    this.source = source instanceof Uint8Array ? undefined : source;
    this.light =
      source.length <= smallFile &&
      (source instanceof Uint8Array || !source.directory);
    const bytes = source instanceof Uint8Array ? source : undefined;
    const end = this.recorder?.span('pdf.worker.open');
    try {
      return await this.request<{ numPages: number }>(
        {
          type: 'open',
          source:
            source instanceof Uint8Array
              ? { bytes: source }
              : {
                  length: source.length,
                  ...(source.directory ? { directory: source.directory } : {}),
                },
        },
        undefined,
        undefined,
        bytes ? [bytes.buffer as ArrayBuffer] : [],
      );
    } finally {
      end?.();
    }
  }

  async import(
    assetId: string,
    name: string,
    index?: (blocks: number[]) => void,
  ) {
    const result = await this.request<
      Sheet[] | { sheets: Sheet[]; blocks: number[] }
    >({ type: 'import', assetId, name });
    if (Array.isArray(result)) return result;
    index?.(result.blocks);
    return result.sheets;
  }
  lines(sheet: Sheet, probe: Probe, signal?: AbortSignal) {
    return this.request<LineMatches>({ type: 'lines', sheet, probe }, signal);
  }
  find(sheet: Sheet, needle: string, signal?: AbortSignal) {
    return this.request<PageMatches>({ type: 'find', sheet, needle }, signal);
  }
  text(sheet: Sheet, signal?: AbortSignal, region?: PdfRenderBounds) {
    return this.request<PageText>(
      { type: 'text', sheet, ...(region ? { region } : {}) },
      signal,
    );
  }
  render(
    sheet: Sheet,
    bounds: { x: number; y: number; width: number; height: number },
    dimension: number,
    signal?: AbortSignal,
    paused?: () => boolean,
    priority: number | (() => number) = 100,
  ) {
    return this.request<RasterImage>(
      {
        type: 'render',
        sheet,
        bounds,
        dimension,
        encode: true,
        paused: paused?.() ?? false,
        priority: typeof priority === 'function' ? priority() : priority,
      },
      signal,
      paused,
      [],
      typeof priority === 'function' ? priority : undefined,
    );
  }

  renderPixels(
    sheet: Sheet,
    bounds: { x: number; y: number; width: number; height: number },
    dimension: number,
    signal?: AbortSignal,
    paused?: () => boolean,
  ) {
    return this.request<RasterPixels>(
      {
        type: 'render',
        sheet,
        bounds,
        dimension,
        encode: false,
        paused: paused?.() ?? false,
        priority: 100,
      },
      signal,
      paused,
    );
  }

  private request<T>(
    body: Body,
    signal?: AbortSignal,
    paused?: () => boolean,
    transfers: Transferable[] = [],
    priority?: () => number,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) return Promise.reject(new Error('PDF worker was closed'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      const cancel = () => {
        const reason =
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('PDF rendering was cancelled', 'AbortError');
        this.fail(id, reason);
        if (!this.closed)
          this.renderer.postMessage({
            type: 'cancel',
            id,
          } satisfies PdfWorkerRequest);
      };
      const pending: Pending = {
        resolve: (value) => {
          resolve(value as T);
        },
        reject,
        cleanup: () => {
          if (timer) clearInterval(timer);
          signal?.removeEventListener('abort', cancel);
        },
      };
      if (body.type === 'render' && body.encode) {
        pending.encoded = new Promise((encode, fail) => {
          pending.encode = encode;
          pending.rejectEncoding = fail;
        });
        void pending.encoded.catch(() => undefined);
      }
      this.pending.set(id, pending);
      signal?.addEventListener('abort', cancel, { once: true });
      if (paused || priority) {
        let last = paused?.() ?? false;
        let lastPriority = priority?.();
        timer = setInterval(() => {
          const next = paused?.() ?? false;
          if (next !== last && !this.closed) {
            last = next;
            this.renderer.postMessage({
              type: 'pause',
              id,
              paused: next,
            } satisfies PdfWorkerRequest);
          }
          const nextPriority = priority?.();
          if (
            nextPriority !== lastPriority &&
            nextPriority !== undefined &&
            !this.closed
          ) {
            lastPriority = nextPriority;
            this.renderer.postMessage({
              type: 'priority',
              id,
              priority: nextPriority,
            } satisfies PdfWorkerRequest);
          }
        }, 50);
      }
      if (body.type === 'render') {
        this.renders.add(id);
        this.light = false;
      }
      try {
        this.renderer.postMessage(
          { ...body, id } satisfies PdfWorkerRequest,
          transfers,
        );
      } catch (error) {
        this.renders.delete(id);
        this.fail(
          id,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  private fail(id: number, reason: Error) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.light = false;
    this.pending.delete(id);
    pending.cleanup();
    pending.raster?.bitmap.close();
    pending.raster?.previewBitmap?.close();
    pending.reject(reason);
    pending.rejectEncoding?.(reason);
    if (!this.busy) this.onIdle?.();
  }

  private async receive(data: PdfWorkerResponse) {
    if (data.type === 'retire') {
      this.light = false;
      return;
    }
    if (data.type === 'block') {
      const range = data.range;
      const end = this.recorder?.span('pdf.range.read', {
        offset: range.begin,
        bytes: range.end - range.begin,
      });
      try {
        const length = range.end - range.begin;
        const bytes = await (range.pages
          ? this.source?.pages?.(range.begin, length)
          : this.source?.read(range.begin, length));
        provide(range, bytes);
      } catch {
        provide(range);
      } finally {
        end?.();
      }
      return;
    }
    if (data.type === 'range') {
      const end = this.recorder?.span('pdf.range.read', {
        offset: data.begin,
        bytes: data.end - data.begin,
      });
      try {
        if (!this.source) throw new Error('PDF source is unavailable');
        const bytes = await this.source.read(data.begin, data.end - data.begin);
        if (bytes.length !== data.end - data.begin)
          throw new Error('Incomplete PDF range read');
        if (!this.closed) {
          const owned = bytes.slice();
          this.renderer.postMessage(
            {
              type: 'range-result',
              rangeId: data.rangeId,
              bytes: owned,
            } satisfies PdfWorkerRequest,
            [owned.buffer],
          );
        }
      } catch (error) {
        if (!this.closed)
          this.renderer.postMessage({
            type: 'range-result',
            rangeId: data.rangeId,
            error: error instanceof Error ? error.message : String(error),
          } satisfies PdfWorkerRequest);
      } finally {
        end?.();
      }
      return;
    }
    if (data.type === 'fatal') {
      this.destroy(
        Object.assign(new Error(data.error.message), { name: data.error.name }),
      );
      return;
    }
    if (data.type === 'render-settled') {
      if (!this.renders.delete(data.id)) return;
      const pending = this.pending.get(data.id);
      if (pending?.raster) {
        this.pending.delete(data.id);
        pending.cleanup();
        pending.resolve(pending.raster);
      } else if (pending?.encodedResult) {
        this.pending.delete(data.id);
        pending.cleanup();
        pending.encode?.(pending.encodedResult);
      }
      if (!this.busy) this.onIdle?.();
      return;
    }
    const pending = this.pending.get(data.id);
    if (!pending) {
      if (data.type === 'raster') {
        data.bitmap.close();
        data.previewBitmap?.close();
      }
      return;
    }
    switch (data.type) {
      case 'raster': {
        this.recorder?.event('pdf.worker.raster', {
          ...data.timings,
          purpose: 'worker',
        });
        const raster = {
          bitmap: data.bitmap,
          ...(data.previewBitmap ? { previewBitmap: data.previewBitmap } : {}),
          ...(pending.encoded ? { encoded: pending.encoded } : {}),
        } satisfies RasterPixels | RasterImage;
        if (pending.encoded) pending.resolve(raster);
        else pending.raster = raster;
        break;
      }
      case 'encoded':
        this.recorder?.event('pdf.worker.encoded', {
          ...data.timings,
          purpose: 'worker',
        });
        pending.encodedResult = {
          bytes: data.bytes,
          ...(data.previewBytes ? { previewBytes: data.previewBytes } : {}),
        };
        break;
      case 'error':
        this.fail(
          data.id,
          Object.assign(new Error(data.error.message), {
            name: data.error.name,
          }),
        );
        break;
      case 'ready':
      case 'result':
        this.pending.delete(data.id);
        pending.cleanup();
        pending.resolve(data.value);
        if (!this.busy) this.onIdle?.();
        break;
    }
  }

  destroy(reason = new Error('PDF loading was cancelled')) {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.pending.keys()) this.fail(id, reason);
    this.renderer.terminate();
    const hadRenders = this.renders.size > 0;
    this.renders.clear();
    if (hadRenders && !this.busy) this.onIdle?.();
    void this.source?.close?.().catch(() => undefined);
    this.source = undefined;
  }
}
