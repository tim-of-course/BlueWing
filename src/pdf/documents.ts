import type { Sheet } from '../core/types';
import type { AssetRange } from '../platform/storage-model';
import type { PerformanceRecorder } from '../performance/recorder';
import type {
  PdfRenderBounds,
  RasterImage,
  RasterPixels,
} from './worker-protocol';
import type { Probe } from './vector-lines';
import { PdfWorkerClient } from './worker-client';

interface LoadedDocument {
  promise: Promise<PdfWorkerClient>;
  worker: PdfWorkerClient | undefined;
  users: number;
  unused?: boolean;
  reader?: AssetRange;
}

/** PDF work is isolated from the UI; imported coordinates remain top-left viewports. */
export class PdfDocuments {
  private readonly documents = new Map<string, LoadedDocument>();
  private readonly snapshots = new Map<string, AssetRange>();
  constructor(
    private readonly readAsset: (
      id: string,
    ) => Promise<Uint8Array | AssetRange>,
    private readonly recorder?: PerformanceRecorder,
    private readonly keepSnapshots = false,
  ) {}

  private document(id: string, source?: Uint8Array | AssetRange) {
    const existing = this.documents.get(id);
    if (existing && !existing.worker?.disposed) {
      this.documents.delete(id);
      this.documents.set(id, existing);
      return existing;
    }
    const entry: LoadedDocument = {
      promise: undefined as unknown as Promise<PdfWorkerClient>,
      worker: undefined,
      users: 0,
    };
    this.documents.set(id, entry);
    entry.promise = Promise.resolve().then(async () => {
      if (this.documents.get(id) !== entry)
        throw new Error('PDF loading was cancelled');
      let data = source ?? this.snapshots.get(id) ?? (await this.readAsset(id));
      if (this.documents.get(id) !== entry) {
        if (!(data instanceof Uint8Array)) await data.close?.();
        throw new Error('PDF loading was cancelled');
      }
      if (this.keepSnapshots && !(data instanceof Uint8Array)) {
        if (!source) {
          this.keepSnapshot(id, data);
          entry.reader = data;
          // A cancelled visitor can leave an uninterruptible copy in flight.
          if (!entry.users) {
            this.evict(id);
            throw new Error('PDF loading was cancelled');
          }
        }
        data = {
          ...data,
          // Eviction detaches the worker first. A fatal error invalidates its file.
          close: async () => {
            if (this.documents.get(id) === entry) await this.release(id);
          },
        };
      }
      const worker = new PdfWorkerClient(this.recorder, () => {
        this.trim();
      });
      entry.worker = worker;
      try {
        await worker.open(
          data instanceof Uint8Array && source ? data.slice() : data,
        );
        return worker;
      } catch (error) {
        worker.destroy();
        throw error;
      }
    });
    void entry.promise.catch(() => {
      if (this.documents.get(id) !== entry) return;
      // Free spare disk space for a retry if copying the BLOB failed.
      if (!entry.worker && this.keepSnapshots) this.trimSnapshots(0);
      void this.release(id);
    });
    return entry;
  }

  private async useDocument<T>(
    id: string,
    use: (worker: PdfWorkerClient, entry: LoadedDocument) => Promise<T>,
    source?: Uint8Array | AssetRange,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const entry = this.document(id, source);
    entry.users++;
    let cancel: (() => void) | undefined;
    const cancelled = signal
      ? new Promise<never>((_, reject) => {
          cancel = () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error('PDF rendering was cancelled'),
            );
          };
          signal.addEventListener('abort', cancel, { once: true });
        })
      : undefined;
    try {
      const operation = entry.promise.then((worker) => {
        signal?.throwIfAborted();
        return use(worker, entry);
      });
      return await (cancelled
        ? Promise.race([operation, cancelled])
        : operation);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      entry.users--;
      if (signal?.aborted && !entry.users && this.documents.get(id) === entry) {
        if (!this.keepSnapshots || entry.unused) await this.release(id);
        else if (entry.worker) this.evict(id);
      }
      this.trim();
    }
  }

  private trim() {
    const idle: string[] = [];
    for (const [id, entry] of this.documents) {
      if (entry.users || entry.worker?.busy) continue;
      if (entry.unused) void this.release(id);
      else if (entry.worker && !entry.worker.disposed) idle.push(id);
    }
    for (const id of idle.slice(0, -2)) this.evict(id);
  }

  private evict(id: string) {
    this.dropWorker(id);
    const snapshot = this.snapshots.get(id);
    if (snapshot) this.keepSnapshot(id, snapshot);
  }

  // Desktop files outlive PDFium workers. A worker only borrows the reader.
  keepSnapshot(id: string, snapshot: AssetRange) {
    const previous = this.snapshots.get(id);
    const entry = this.documents.get(id);
    // A borrowed file stays alive until its worker is detached.
    if (previous && previous !== snapshot && previous !== entry?.reader)
      void previous.close?.().catch(() => undefined);
    // Imports transfer ownership only after the project save succeeds.
    if (entry?.worker && !entry.reader) entry.reader = snapshot;
    this.snapshots.delete(id);
    this.snapshots.set(id, snapshot);
    this.trimSnapshots();
  }

  // Bound additional temp space beyond the files already needed by workers.
  private trimSnapshots(remaining = 1024 ** 3) {
    for (const [id, snapshot] of [...this.snapshots].reverse()) {
      if (this.documents.has(id)) continue;
      remaining -= snapshot.length;
      if (remaining < 0) void this.release(id);
    }
  }

  retainAssets(sheets: Record<string, Sheet>) {
    const used = new Set(Object.values(sheets).map((sheet) => sheet.assetId));
    for (const [id, entry] of this.documents) entry.unused = !used.has(id);
    this.trim();
    for (const id of this.snapshots.keys())
      if (!used.has(id) && !this.documents.has(id)) void this.release(id);
  }

  import(
    id: string,
    name: string,
    source: Uint8Array | AssetRange,
    index?: (blocks: number[]) => void,
  ): Promise<Sheet[]> {
    return this.useDocument(
      id,
      (worker) => worker.import(id, name, index),
      source,
    );
  }

  lines(sheet: Sheet, probe: Probe, signal?: AbortSignal) {
    return this.useDocument(
      sheet.assetId,
      (worker) => worker.lines(sheet, probe, signal),
      undefined,
      signal,
    );
  }
  find(sheet: Sheet, needle: string, signal?: AbortSignal) {
    return this.useDocument(
      sheet.assetId,
      (worker) => worker.find(sheet, needle, signal),
      undefined,
      signal,
    );
  }
  text(sheet: Sheet, signal?: AbortSignal, region?: PdfRenderBounds) {
    return this.useDocument(
      sheet.assetId,
      (worker) => worker.text(sheet, signal, region),
      undefined,
      signal,
    );
  }

  raster(
    sheet: Sheet,
    dimension: number,
    signal?: AbortSignal,
    paused?: () => boolean,
    priority: number | (() => number) = 100,
  ): Promise<RasterImage> {
    return this.rasterRegion(
      sheet,
      { x: 0, y: 0, width: sheet.width, height: sheet.height },
      dimension,
      signal,
      paused,
      priority,
    );
  }

  rasterRegion(
    sheet: Sheet,
    bounds: { x: number; y: number; width: number; height: number },
    dimension: number,
    signal?: AbortSignal,
    paused?: () => boolean,
    priority: number | (() => number) = 100,
  ): Promise<RasterImage> {
    const finish = this.recorder?.span('pdf.raster.request', {
      pageId: sheet.id,
      dimension,
      priority: typeof priority === 'function' ? priority() : priority,
    });
    return this.useDocument(
      sheet.assetId,
      (worker) =>
        worker.render(sheet, bounds, dimension, signal, paused, priority),
      undefined,
      signal,
    ).finally(() => finish?.());
  }

  /** An owned editable canvas is used only for explicit snapshots/exports. */
  async render(
    sheet: Sheet,
    maxDimension = 2400,
    signal?: AbortSignal,
    paused?: () => boolean,
  ): Promise<HTMLCanvasElement> {
    return this.renderRegion(
      sheet,
      { x: 0, y: 0, width: sheet.width, height: sheet.height },
      maxDimension,
      signal,
      paused,
    );
  }

  renderPixels(
    sheet: Sheet,
    bounds: { x: number; y: number; width: number; height: number },
    maxDimension: number,
    signal?: AbortSignal,
    paused?: () => boolean,
  ): Promise<RasterPixels> {
    const finish = this.recorder?.span('pdf.raster.request', {
      pageId: sheet.id,
      dimension: maxDimension,
      priority: 100,
    });
    return this.useDocument(
      sheet.assetId,
      (worker) =>
        worker.renderPixels(sheet, bounds, maxDimension, signal, paused),
      undefined,
      signal,
    ).finally(() => finish?.());
  }

  async renderRegion(
    sheet: Sheet,
    bounds: { x: number; y: number; width: number; height: number },
    maxDimension: number,
    signal?: AbortSignal,
    paused?: () => boolean,
  ): Promise<HTMLCanvasElement> {
    const result = await this.renderPixels(
      sheet,
      bounds,
      maxDimension,
      signal,
      paused,
    );
    try {
      signal?.throwIfAborted();
      const canvas = document.createElement('canvas');
      canvas.width = result.bitmap.width;
      canvas.height = result.bitmap.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas is unavailable');
      context.drawImage(result.bitmap, 0, 0);
      return canvas;
    } finally {
      result.bitmap.close();
      result.previewBitmap?.close();
    }
  }

  private dropWorker(id: string) {
    const entry = this.documents.get(id);
    if (entry) {
      this.documents.delete(id);
      entry.worker?.destroy();
      if (entry.reader && entry.reader !== this.snapshots.get(id))
        void entry.reader.close?.().catch(() => undefined);
    }
  }
  async release(id: string): Promise<void> {
    this.dropWorker(id);
    const snapshot = this.snapshots.get(id);
    this.snapshots.delete(id);
    await snapshot?.close?.().catch(() => undefined);
  }
  async clear(): Promise<void> {
    for (const id of this.documents.keys()) this.dropWorker(id);
    await Promise.all([...this.snapshots.keys()].map((id) => this.release(id)));
  }
}
