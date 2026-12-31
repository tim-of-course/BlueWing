import {
  createPdfRuntime,
  NULL_PTR,
  type PdfRuntimeModule,
  type Ptr,
} from '@embedpdf/engine-runtime';
import type { Sheet } from '../core/types';
import type { CustomFile } from './file-access';
import { PdfAvailabilityError, PdfiumSource } from './pdfium-source';
import type { PdfRenderBounds } from './worker-protocol';
import {
  indexLines,
  queryLines,
  type Probe,
  type LineIndex,
  type LineMatches,
  type Native,
  type Matrix,
} from './vector-lines';
import { detailRows, findScans, type Scan } from './scan-detail';
import {
  pdfTitleBlockBounds,
  searchLetters,
  titleBlockRegion,
  TITLE_TEXT_LIMIT,
  toSheetBounds,
  type PageMatches,
  type PageText,
} from './page-text';

export const PDFIUM_VERSION = 'embedpdf-3.0.0-next.15';
type Check = () => void;
type Wait = (pending: Promise<void>) => Promise<void>;
interface Heap extends Partial<Native> {
  readonly HEAPU8: Uint8Array;
}
const heapLimit = 256 * 1024 * 1024;
/** A closed document can lend these to the next one. */
export interface WarmRuntime {
  readonly runtime: PdfRuntimeModule;
  readonly heap: Heap;
}
interface ParsedPage {
  page: Ptr;
  text: Ptr;
  scans?: Scan[];
}

function add(pointer: Ptr, bytes: number): Ptr {
  return (pointer + BigInt(bytes)) as Ptr;
}

// A task yield allows worker control messages to run between PDFium chunks.
export function yieldPdf(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

export class PdfiumDocument {
  private source: PdfiumSource | undefined;
  private document = NULL_PTR;
  private buffer = NULL_PTR;
  private release: (() => void) | undefined;
  private constructor(
    readonly runtime: PdfRuntimeModule,
    readonly heap: Heap,
  ) {}

  static async open(
    input:
      | { bytes: Uint8Array }
      | { length: number }
      | { openFile: (runtime: PdfRuntimeModule) => CustomFile },
    request: (rangeId: number, begin: number, end: number) => void,
    attach: (source: PdfiumSource) => void,
    check: Check,
    wasmUrl?: string,
    warm?: WarmRuntime,
    wasmBinary?: Uint8Array,
  ): Promise<PdfiumDocument> {
    let heap = warm?.heap;
    const runtime =
      warm?.runtime ??
      (await createPdfRuntime({
        prefer: 'wasm',
        // Emscripten replaces this module's view whenever the heap grows.
        wasm: {
          preRun: (module: Heap) => {
            heap = module;
          },
        },
        ...(wasmUrl ? { wasmUrl } : {}),
        ...(wasmBinary ? { wasmBinary } : {}),
      }));
    const module = runtime.fn;
    if (!warm) module.EPDF_InitThread();
    check();
    if (!heap) throw new Error('PDFium memory is not available');
    const result = new PdfiumDocument(runtime, heap);
    if ('openFile' in input) {
      const file = input.openFile(runtime);
      result.document = file.document;
      result.release = file.release;
    } else if ('bytes' in input) {
      const pointer = result.allocate(input.bytes.length);
      runtime.mem.writeBytes(pointer, input.bytes);
      // LoadMemDocument reads from this buffer until the document closes.
      result.buffer = pointer;
      result.document = module.FPDF_LoadMemDocument64(
        pointer,
        input.bytes.length,
        '',
      );
    } else {
      result.source = new PdfiumSource(runtime, input.length, request);
      attach(result.source);
      try {
        result.document = await result.source.document(check);
      } catch (error) {
        if (!(error instanceof PdfAvailabilityError)) throw error;
        await result.fallbackToMemory(check);
      }
    }
    check();
    if (!result.document) {
      const code = module.FPDF_GetLastError();
      throw new Error(
        code === 4
          ? 'Password-protected PDFs are not supported'
          : code === 3
            ? 'Invalid PDF file'
            : `Unable to open PDF (PDFium error ${String(code)})`,
      );
    }
    return result;
  }

  /** False when PDFium had to rebuild a damaged file's object index. */
  get intact(): boolean {
    return this.runtime.fn.FPDF_DocumentHasValidCrossReferenceTable(
      this.document,
    );
  }

  /** Frees the document and returns its runtime, ready to open another. */
  close(): WarmRuntime {
    this.clearPages();
    this.runtime.fn.FPDF_CloseDocument(this.document);
    this.source?.dispose();
    this.release?.();
    if (this.buffer) this.runtime.mem.free(this.buffer);
    this.document = this.buffer = NULL_PTR;
    this.source = this.release = undefined;
    return { runtime: this.runtime, heap: this.heap };
  }

  get numPages(): number {
    return this.runtime.fn.FPDF_GetPageCount(this.document);
  }

  private allocate(size: number): Ptr {
    const pointer = this.runtime.mem.alloc(size);
    if (!pointer) throw new Error('Not enough memory to render the PDF');
    return pointer;
  }

  private async fallbackToMemory(check: Check): Promise<void> {
    const source = this.source;
    if (!source) return;
    const buffer = this.allocate(source.length);
    try {
      await source.copyAll(buffer, check);
      check();
      if (this.source !== source) {
        this.runtime.mem.free(buffer);
        return;
      }
      const document = this.runtime.fn.FPDF_LoadMemDocument64(
        buffer,
        source.length,
        '',
      );
      if (!document) throw new Error('Unable to open PDF');
      this.clearPages();
      const previous = this.document;
      // A progressive draw or parse may still own pages on the old document.
      // Let those operations unwind before releasing their backing storage.
      void Promise.all(this.running).then(() => {
        if (previous) this.runtime.fn.FPDF_CloseDocument(previous);
        source.dispose();
      });
      this.document = document;
      this.buffer = buffer;
      this.source = undefined;
    } catch (error) {
      this.runtime.mem.free(buffer);
      throw error;
    }
  }

  private async read<T>(run: () => T, check: Check): Promise<T> {
    check();
    return this.source ? this.source.read(run, check) : run();
  }

  async import(assetId: string, name: string, check: Check): Promise<Sheet[]> {
    const sheets: Sheet[] = [];
    const memory = this.allocate(48);
    const module = this.runtime.fn;
    const mem = this.runtime.mem;
    const metadataNotReady = new Error('Unable to read PDF page dimensions');
    try {
      for (let index = 0; index < this.numPages; index++) {
        const readSheet = () => {
          const box = (
            type: number,
          ): [number, number, number, number] | undefined => {
            if (
              !module.EPDF_GetPageBoxByIndex(this.document, index, type, memory)
            )
              return;
            return [0, 4, 8, 12].map((offset) =>
              Number(mem.peek(memory, 'f32', offset)),
            ) as [number, number, number, number];
          };
          const media = box(0) ?? [0, 792, 612, 0];
          const crop = box(1) ?? media;
          let left = Math.max(media[0], crop[0]);
          let top = Math.min(media[1], crop[1]);
          let right = Math.min(media[2], crop[2]);
          let bottom = Math.max(media[3], crop[3]);
          if (right <= left || top <= bottom)
            [left, top, right, bottom] = media;
          if (
            !module.EPDF_GetPageRotateByIndex(this.document, index, memory) ||
            !module.EPDF_GetPageUserUnitByIndex(
              this.document,
              index,
              add(memory, 4),
            )
          )
            throw metadataNotReady;
          const rawRotation = Number(mem.peek(memory, 'i32'));
          const rotation =
            rawRotation % 90 === 0 ? ((rawRotation % 360) + 360) % 360 : 0;
          const unit = Number(mem.peek(memory, 'f32', 4));
          const swaps = rotation === 90 || rotation === 270;
          const width = (swaps ? top - bottom : right - left) * unit;
          const height = (swaps ? right - left : top - bottom) * unit;
          const transforms: Record<0 | 90 | 180 | 270, number[]> = {
            0: [1, 0, 0, -1, -left, top],
            90: [0, 1, 1, 0, -bottom, -left],
            180: [-1, 0, 0, 1, right, -bottom],
            270: [0, -1, -1, 0, top, right],
          };
          const pdfToPage = transforms[rotation as 0 | 90 | 180 | 270].map(
            (value) => value * unit,
          ) as NonNullable<Sheet['pdfToPage']>;
          const labelSize = module.FPDF_GetPageLabel(
            this.document,
            index,
            NULL_PTR,
            0,
          );
          let label: string | undefined;
          if (labelSize) {
            const labelPointer = this.allocate(labelSize);
            try {
              module.FPDF_GetPageLabel(
                this.document,
                index,
                labelPointer,
                labelSize,
              );
              label = mem.readU16String(labelPointer);
            } finally {
              mem.free(labelPointer);
            }
          }
          return {
            id: crypto.randomUUID(),
            assetId,
            name: `${label || `Sheet ${String(index + 1)}`} · ${name.replace(/\.pdf$/i, '')}`,
            pageIndex: index,
            width,
            height,
            rotation,
            pdfToPage,
          } satisfies Sheet;
        };
        let sheet: Sheet;
        try {
          sheet = await this.read(readSheet, check);
        } catch (error) {
          if (error !== metadataNotReady || !this.source) throw error;
          // Linearized PDFs can have a page tree that PDFium has not loaded,
          // even when a metadata lookup requested no additional bytes.
          try {
            await this.source.page(
              index,
              () => {
                check();
                // Another page can finish fallback while metadata awaits a range.
                if (!this.source) throw new PdfAvailabilityError();
              },
              (pending) => pending,
            );
          } catch (availabilityError) {
            if (!(availabilityError instanceof PdfAvailabilityError))
              throw availabilityError;
            await this.fallbackToMemory(check);
          }
          sheet = await this.read(readSheet, check);
        }
        sheets.push(sheet);
        await yieldPdf();
      }
      return sheets;
    } finally {
      mem.free(memory);
    }
  }

  // An operation takes a kept page out of this map while using it. Another
  // one on the same sheet opens its own copy, so nothing waits for a page.
  private readonly idle = new Map<number, ParsedPage>();
  private readonly running = new Set<Promise<void>>();
  private fullDraws = 0;

  private closePage({ page, text }: ParsedPage) {
    if (text) this.runtime.fn.FPDFText_ClosePage(text);
    this.runtime.fn.FPDF_ClosePage(page);
  }

  private clearPages() {
    for (const entry of this.idle.values()) this.closePage(entry);
    this.idle.clear();
  }

  // The WASM heap grows but never shrinks. Past this size keep only the
  // current sheet, so later pages use no more memory than without this cache.
  private get crowded() {
    return this.heap.HEAPU8.length > heapLimit;
  }

  private retain(index: number, entry: ParsedPage) {
    if (this.crowded) this.clearPages();
    const other = this.idle.get(index);
    if (other) this.closePage(other);
    this.idle.delete(index);
    this.idle.set(index, entry);
    const [oldest] = this.idle;
    if (oldest && this.idle.size > 12) {
      this.idle.delete(oldest[0]);
      this.closePage(oldest[1]);
    }
  }

  private async withPage<T>(
    index: number,
    check: Check,
    run: (entry: ParsedPage) => T | Promise<T>,
    wait: Wait = (pending) => pending,
    draw?: 'crop' | 'full',
  ): Promise<T> {
    check();
    let release!: () => void;
    const finished = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.running.add(finished);
    const source = this.source;
    const attempt = async () => {
      const cached = this.idle.get(index);
      this.idle.delete(index);
      if (draw === 'full' || (!cached && this.crowded)) this.clearPages();
      const entry = cached ?? {
        page: await this.page(index, check, wait),
        text: NULL_PTR,
      };
      try {
        check();
        return { entry, value: await run(entry) };
      } catch (error) {
        this.closePage(entry);
        throw error;
      }
    };
    try {
      if (draw === 'full') this.fullDraws++;
      // Discard native state as well as output on a missing range.
      const { entry, value } = source
        ? await source.complete(
            attempt,
            ({ entry }) => {
              this.closePage(entry);
            },
            check,
            wait,
          )
        : await attempt();
      // Reusing decoded images from a different scale can change crop pixels.
      if (
        this.fullDraws ||
        source !== this.source ||
        (draw === 'crop' &&
          !this.runtime.fn.EPDFPage_ResetRenderCache(entry.page))
      )
        this.closePage(entry);
      else this.retain(index, entry);
      return value;
    } finally {
      if (draw === 'full') this.fullDraws--;
      this.running.delete(finished);
      release();
    }
  }

  private textPage(entry: ParsedPage) {
    entry.text ||= this.runtime.fn.FPDFText_LoadPage(entry.page);
    if (!entry.text) throw new Error('Could not load PDF text');
    return entry.text;
  }

  private page(index: number, check: Check, wait: Wait): Promise<Ptr> {
    const run = () => this.pageOnce(index, check, wait);
    return this.source
      ? this.source.complete(
          run,
          (page) => {
            this.runtime.fn.FPDF_ClosePage(page);
          },
          check,
          wait,
        )
      : run();
  }

  private async pageOnce(
    index: number,
    check: Check,
    wait: Wait,
  ): Promise<Ptr> {
    if (index < 0 || index >= this.numPages)
      throw new Error('PDF page is out of range');
    if (this.source) {
      try {
        await this.source.page(index, check, wait);
      } catch (error) {
        if (!(error instanceof PdfAvailabilityError)) throw error;
        await this.fallbackToMemory(check);
      }
    }
    check();
    const module = this.runtime.fn;
    const object = module.EPDFDoc_GetPageObjectNumberByIndex(
      this.document,
      index,
    );
    const page = module.EPDFDoc_StartLoadPageByObjectNumber(
      this.document,
      object,
      true,
    );
    if (!page) throw new Error('Unable to load PDF page');
    try {
      let status: number;
      while ((status = module.EPDFPage_ContinueLoad(page, 12)) === 0) {
        await wait(yieldPdf());
        check();
      }
      if (status < 0) throw new Error('Unable to parse PDF page');
      if (
        module.FPDF_GetPageWidth(page) <= 0 ||
        module.FPDF_GetPageHeight(page) <= 0
      ) {
        const box = this.allocate(16);
        try {
          const values = await this.read(() => {
            return module.EPDF_GetPageBoxByIndex(this.document, index, 0, box)
              ? [0, 4, 8, 12].map((offset) =>
                  Number(this.runtime.mem.peek(box, 'f32', offset)),
                )
              : [0, 792, 612, 0];
          }, check);
          module.FPDFPage_SetCropBox(
            page,
            values[0] ?? 0,
            values[3] ?? 0,
            values[2] ?? 612,
            values[1] ?? 792,
          );
        } finally {
          this.runtime.mem.free(box);
        }
      }
      check();
      return page;
    } catch (error) {
      module.FPDF_ClosePage(page);
      throw error;
    }
  }

  // Imported PDFs are immutable. Cache only completed page scans, never native
  // handles or the result of a range-miss retry. The transform is part of the key.
  private vectorIndex = new Map<string, LineIndex>();
  private vectorBytes = 0;
  async lines(sheet: Sheet, probe: Probe, check: Check): Promise<LineMatches> {
    const key = JSON.stringify([
      sheet.pageIndex,
      sheet.pdfToPage,
      sheet.height,
    ]);
    const prior = this.vectorIndex.get(key);
    const { index, labels } =
      prior && !probe.includeText
        ? { index: prior, labels: undefined }
        : await this.withPage(sheet.pageIndex, check, (entry) => {
            const index = prior ?? indexLines(this, entry.page, sheet, check);
            if (!probe.includeText) return { index };
            const { text, truncated } = this.readText(
              entry,
              sheet,
              check,
              probe.bounds,
              4000,
            );
            return { index, labels: { text, truncated } };
          });
    const previous = this.vectorIndex.get(key);
    if (previous) {
      this.vectorIndex.delete(key);
      this.vectorBytes -= previous.values.byteLength;
    }
    this.vectorIndex.set(key, index);
    this.vectorBytes += index.values.byteLength;
    while (this.vectorBytes > 12 * 1024 * 1024 || this.vectorIndex.size > 48) {
      const entry = this.vectorIndex.entries().next().value;
      if (!entry) break;
      this.vectorIndex.delete(entry[0]);
      this.vectorBytes -= entry[1].values.byteLength;
    }
    return {
      ...queryLines(index, probe, check),
      ...(labels ? { labels } : {}),
    };
  }
  find(sheet: Sheet, needle: string, check: Check) {
    if (
      !needle.trim() ||
      needle.length > 128 ||
      needle.includes(String.fromCharCode(0))
    )
      throw new Error('Invalid search string');
    return this.withPage(sheet.pageIndex, check, (entry) =>
      this.findOnce(entry, sheet, needle, check),
    );
  }
  private findOnce(
    entry: ParsedPage,
    sheet: Sheet,
    needle: string,
    check: Check,
  ): PageMatches {
    const fn = this.runtime.fn,
      mem = this.runtime.mem;
    const text = this.textPage(entry);
    let buffer = NULL_PTR,
      search = NULL_PTR;
    try {
      const matches: PageMatches['matches'] = [];
      if (fn.FPDFText_CountChars(text) === 0)
        return { hasText: false, more: false, matches };
      // Four doubles for the output rectangle, then a terminated UTF-16 query.
      buffer = this.allocate(32 + (needle.length + 1) * 2);
      const word = new Uint16Array(needle.length + 1);
      for (let i = 0; i < needle.length; i++) word[i] = needle.charCodeAt(i);
      mem.writeBytes(add(buffer, 32), new Uint8Array(word.buffer));
      search = fn.FPDFText_FindStart(text, add(buffer, 32), 0, 0);
      if (!search) throw new Error('Could not search this page');
      const read = (n: number) => Number(mem.peek(buffer, 'f64', n));
      let occurrences = 0;
      while (fn.FPDFText_FindNext(search)) {
        check();
        if (matches.length >= 40 || ++occurrences > 120)
          return { hasText: true, more: true, matches };
        const index = fn.FPDFText_GetSchResultIndex(search),
          length = fn.FPDFText_GetSchCount(search);
        const count = fn.FPDFText_CountRects(text, index, length);
        let left = Infinity,
          right = -Infinity,
          top = -Infinity,
          bottom = Infinity;
        for (let i = 0; i < Math.min(count, 128); i++) {
          if (
            !fn.FPDFText_GetRect(
              text,
              i,
              buffer,
              add(buffer, 8),
              add(buffer, 16),
              add(buffer, 24),
            )
          )
            continue;
          left = Math.min(left, read(0));
          top = Math.max(top, read(8));
          right = Math.max(right, read(16));
          bottom = Math.min(bottom, read(24));
        }
        if (!Number.isFinite(left)) continue;
        const box = toSheetBounds(sheet, left, top, right, bottom);
        if (box) matches.push(box);
      }
      return { hasText: true, more: false, matches };
    } finally {
      if (search) fn.FPDFText_FindClose(search);
      if (buffer) mem.free(buffer);
    }
  }

  text(
    sheet: Sheet,
    check: Check,
    region = titleBlockRegion(sheet),
    limit = TITLE_TEXT_LIMIT,
  ) {
    return this.withPage(sheet.pageIndex, check, (entry) =>
      this.readText(entry, sheet, check, region, limit),
    );
  }

  private readText(
    entry: ParsedPage,
    sheet: Sheet,
    check: Check,
    region: PdfRenderBounds,
    limit: number,
  ): PageText {
    const bounds = pdfTitleBlockBounds(sheet, region);
    const module = this.runtime.fn,
      memoryAccess = this.runtime.mem;
    const text = this.textPage(entry);
    let memory = NULL_PTR;
    try {
      check();
      // Native bounded extraction excludes drawing text BEFORE counting/capping.
      // Two calls replace thousands of JS/WASM per-character geometry calls.
      const count = module.FPDFText_GetBoundedText(
        text,
        bounds.left,
        bounds.top,
        bounds.right,
        bounds.bottom,
        NULL_PTR,
        0,
      );
      if (count < 0) throw new Error('Unable to read title-block text');
      const capacity = Math.min(count, limit) + 1;
      memory = this.allocate(capacity * 2);
      const copied = module.FPDFText_GetBoundedText(
        text,
        bounds.left,
        bounds.top,
        bounds.right,
        bounds.bottom,
        memory,
        capacity,
      );
      if (copied < 0 || copied > capacity)
        throw new Error('Invalid title-block text response');
      let value = (
        new TextDecoder('utf-16le')
          .decode(memoryAccess.readBytes(memory, copied * 2))
          .split(String.fromCharCode(0), 1)[0] ?? ''
      ).slice(0, limit);
      const last = value.charCodeAt(value.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) value = value.slice(0, -1);
      value = value.trim();
      check();
      return {
        status: value ? 'text' : 'no-title-block-text',
        text: value,
        region,
        characterCount: count,
        truncated: count > limit,
        ...(count <= limit &&
        region.x === 0 &&
        region.y === 0 &&
        region.width === sheet.width &&
        region.height === sheet.height &&
        searchLetters(value) === searchLetters(this.searchedText(text))
          ? { searchable: true as const }
          : {}),
      };
    } finally {
      if (memory) memoryAccess.free(memory);
    }
  }

  // Bounded text omits characters outside the page or with an empty box.
  // A search still reads them, so compare with the buffer it uses.
  private searchedText(text: Ptr) {
    const { fn, mem } = this.runtime;
    const count = fn.FPDFText_CountChars(text);
    const buffer = this.allocate((count + 1) * 4);
    try {
      const copied = fn.FPDFText_GetText(text, 0, count, buffer);
      return new TextDecoder('utf-16le').decode(
        mem.readBytes(buffer, copied * 2),
      );
    } finally {
      mem.free(buffer);
    }
  }

  async draw(
    sheet: Sheet,
    bounds: PdfRenderBounds,
    scale: number,
    check: Check,
    wait: Wait,
  ): Promise<OffscreenCanvas> {
    const { rgba, width, height } = await this.pixels(
      sheet,
      bounds,
      scale,
      check,
      wait,
    );
    const canvas = new OffscreenCanvas(width, height);
    // Keep CPU readback off the GPU shared with the interactive viewer.
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('PDF render context unavailable');
    context.putImageData(new ImageData(rgba, width, height), 0, 0);
    return canvas;
  }

  /** Draw just the requested rect. The Node renderer consumes the same RGBA
   * buffer directly, without a browser, full-page intermediate or resampling. */
  pixels(
    sheet: Sheet,
    bounds: PdfRenderBounds,
    scale: number,
    check: Check,
    wait: Wait,
  ) {
    const full = bounds.width >= sheet.width && bounds.height >= sheet.height;
    return this.withPage(
      sheet.pageIndex,
      check,
      (entry) => this.drawOnce(entry, sheet, bounds, scale, check, wait),
      wait,
      full ? 'full' : 'crop',
    );
  }

  private async drawOnce(
    entry: ParsedPage,
    sheet: Sheet,
    bounds: PdfRenderBounds,
    scale: number,
    check: Check,
    wait: Wait,
  ) {
    const { page } = entry;
    const module = this.runtime.fn;
    const mem = this.runtime.mem;
    const width = Math.ceil(bounds.width * scale),
      height = Math.ceil(bounds.height * scale);
    let bitmap = NULL_PTR,
      pixels = NULL_PTR,
      matrix = NULL_PTR,
      clip = NULL_PTR;
    try {
      matrix = this.allocate(24);
      clip = this.allocate(16);
      const rotation = sheet.rotation ?? 0;
      const rawWidth = module.FPDF_GetPageWidth(page),
        rawHeight = module.FPDF_GetPageHeight(page);
      const unit =
        sheet.width /
        (rotation === 90 || rotation === 270 ? rawHeight : rawWidth);
      const s = scale * unit,
        x = -bounds.x * scale,
        y = -bounds.y * scale;
      // PDFium supplies the normalized crop-origin/Y-flip transform. Add the
      // sheet's rotation, physical units, exact output scale and region offset.
      const transforms: Record<number, Matrix> = {
        0: [s, 0, 0, s, x, y],
        90: [0, s, -s, 0, rawHeight * s + x, y],
        180: [-s, 0, 0, -s, rawWidth * s + x, rawHeight * s + y],
        270: [0, -s, s, 0, x, rawWidth * s + y],
      };
      const transform = transforms[rotation];
      if (!transform) throw new Error('Invalid PDF page rotation');
      entry.scans ??= findScans(this.runtime, page);
      // The clip keeps drawing out of any extra rows, which are never read.
      const rows = detailRows(
        this.runtime,
        page,
        entry.scans,
        transform,
        width,
        height,
      );
      pixels = this.allocate(width * rows * 4);
      bitmap = module.FPDFBitmap_CreateEx(width, rows, 4, pixels, width * 4);
      if (!bitmap) throw new Error('Unable to allocate the PDF bitmap');
      module.FPDFBitmap_FillRect(bitmap, 0, 0, width, rows, 0xffffffff);
      transform.forEach((value, index) => {
        mem.poke(matrix, 'f32', value, index * 4);
      });
      [0, 0, width, height].forEach((value, index) => {
        mem.poke(clip, 'f32', value, index * 4);
      });
      // ANNOT + REVERSE_BYTE_ORDER + WIDGETS. Grayscale text antialiasing;
      // LCD_TEXT would bake colored fringes into the cached source image.
      let status = module.EPDF_RenderPageBitmapWithMatrix_Start(
        bitmap,
        page,
        matrix,
        clip,
        0x8011,
        12,
      );
      while (status === 1) {
        await wait(yieldPdf());
        check();
        status = module.EPDF_RenderPage_Continue(page, 12);
      }
      check();
      if (status !== 2)
        throw new Error('PDFium could not finish rendering this page');
      // readBytes owns a copy that survives freeing or growing the WASM heap.
      const rgba = new Uint8ClampedArray(
        mem.readBytes(pixels, width * height * 4).buffer as ArrayBuffer,
      );
      return { rgba, width, height };
    } finally {
      module.FPDF_RenderPage_Close(page);
      if (bitmap) module.FPDFBitmap_Destroy(bitmap);
      if (clip) mem.free(clip);
      if (matrix) mem.free(matrix);
      if (pixels) mem.free(pixels);
    }
  }
}
