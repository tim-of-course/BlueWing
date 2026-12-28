import type { Sheet } from '../core/types';
import type { Range } from './random-file';
import type { LineMatches, Probe } from './vector-lines';
import type { PageText, PageMatches } from './page-text';

export interface PdfRenderBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfOpenMetadata {
  numPages: number;
  version: string;
}

export interface PdfWorkerError {
  name: string;
  message: string;
}

export interface RasterTimings {
  drawMs?: number;
  resizeMs?: number;
  encodeMs?: number;
  totalMs?: number;
}

export interface PdfWorkerTimings extends Required<RasterTimings> {
  thread: 'worker';
}

export interface EncodedRaster {
  bytes: Uint8Array;
  previewBytes?: Uint8Array;
}

export interface RasterPixels {
  bitmap: ImageBitmap;
  previewBitmap?: ImageBitmap;
}

/** Pixels become available before the worker finishes encoding cache bytes. */
export interface RasterImage extends RasterPixels {
  encoded: Promise<EncodedRaster>;
}

export type PdfWorkerRequest =
  | {
      type: 'open';
      id: number;
      source:
        { bytes: Uint8Array } | { length: number; directory?: Uint8Array };
    }
  | { type: 'import'; id: number; assetId: string; name: string }
  | { type: 'text'; id: number; sheet: Sheet; region?: PdfRenderBounds }
  | { type: 'find'; id: number; sheet: Sheet; needle: string }
  | { type: 'lines'; id: number; sheet: Sheet; probe: Probe }
  | {
      type: 'render';
      id: number;
      sheet: Sheet;
      bounds: PdfRenderBounds;
      dimension: number;
      encode: boolean;
      paused: boolean;
      priority: number;
    }
  | { type: 'cancel'; id: number }
  | { type: 'pause'; id: number; paused: boolean }
  | { type: 'priority'; id: number; priority: number }
  | {
      type: 'range-result';
      rangeId: number;
      bytes?: Uint8Array;
      error?: string;
    };

export type PdfWorkerResponse =
  | { type: 'ready'; id: number; value: PdfOpenMetadata }
  | {
      type: 'result';
      id: number;
      value:
        | Sheet[]
        | { sheets: Sheet[]; blocks: number[] }
        | PageText
        | PageMatches
        | LineMatches;
    }
  | { type: 'range'; rangeId: number; begin: number; end: number }
  | { type: 'block'; range: Range }
  /** Sent before the affected result: never open another PDF here. */
  | { type: 'retire' }
  | { type: 'fatal'; error: PdfWorkerError }
  | { type: 'error'; id: number; error: PdfWorkerError }
  | { type: 'render-settled'; id: number }
  | {
      type: 'raster';
      id: number;
      bitmap: ImageBitmap;
      previewBitmap?: ImageBitmap;
      timings: PdfWorkerTimings;
    }
  | {
      type: 'encoded';
      id: number;
      bytes: Uint8Array;
      previewBytes?: Uint8Array;
      timings: PdfWorkerTimings;
    };
