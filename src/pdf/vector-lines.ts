import type { PdfRuntimeModule, Ptr } from '@embedpdf/engine-runtime';
import type { Point, Sheet } from '../core/types';

export type Matrix = NonNullable<Sheet['pdfToPage']>;
export interface Probe {
  bounds: { x: number; y: number; width: number; height: number };
  near?: Point;
  includeText?: boolean;
  axis: 'any' | 'horizontal' | 'vertical';
  minLength: number;
  limit: number;
}
type Segment = [number, number, number, number];
export interface LineMatches {
  segments: Segment[];
  labels?: { text: string; truncated: boolean };
  matched: number;
  more: boolean;
  scanLimited: boolean;
}
export function compose(
  [a, b, c, d, e, f]: Matrix,
  [g, h, i, j, k, l]: Matrix,
): Matrix {
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ];
}
function transform([a, b, c, d, e, f]: Matrix, x: number, y: number): Point {
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

// Intersect by parameter so a long diagonal crossing a crop is kept even
// when both of its endpoints are outside. Keep its original endpoints.
// Most strokes are far away, so this uses plain numbers and leaves early.
function intersects(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  { x, y, width, height }: Probe['bounds'],
) {
  let low = 0,
    high = 1;
  const dx = bx - ax,
    dy = by - ay;
  if (dx === 0) {
    if (ax < x || ax > x + width) return false;
  } else {
    const start = (x - ax) / dx,
      end = (x + width - ax) / dx;
    low = Math.max(low, Math.min(start, end));
    high = Math.min(high, Math.max(start, end));
    if (high < low) return false;
  }
  if (dy === 0) return ay >= y && ay <= y + height;
  const start = (y - ay) / dy,
    end = (y + height - ay) / dy;
  low = Math.max(low, Math.min(start, end));
  high = Math.min(high, Math.max(start, end));
  return !(high < low);
}
const round = (v: number) => Math.round(v * 1000) / 1000;

const names = [
  'FPDFPage_CountObjects',
  'FPDFPage_GetObject',
  'FPDFFormObj_CountObjects',
  'FPDFFormObj_GetObject',
  'FPDFPageObj_GetType',
  'FPDFPageObj_GetMatrix',
  'FPDFPath_GetDrawMode',
  'FPDFPath_CountSegments',
  'FPDFPath_GetPathSegment',
  'FPDFPathSegment_GetPoint',
  'FPDFPathSegment_GetType',
  'FPDFPathSegment_GetClose',
] as const;
type Calls = Record<(typeof names)[number], (...args: number[]) => number>;
/** What a line scan needs from Emscripten's module object. */
export interface Native {
  readonly wasmExports: Calls;
  readonly HEAP32: Int32Array;
  readonly HEAPF32: Float32Array;
}
function isNative(module: Partial<Native>): module is Native {
  return (
    module.HEAP32 instanceof Int32Array &&
    module.HEAPF32 instanceof Float32Array &&
    names.every((name) => typeof module.wasmExports?.[name] === 'function')
  );
}

/** The runtime turns every pointer into a BigInt and back, which costs far more
 * than the calls of a scan. Call PDFium's exports with plain numbers instead,
 * or go through the runtime if the module lacks anything a scan needs. */
function pathAccess(
  { fn, mem }: PdfRuntimeModule,
  module: Partial<Native>,
  buffer: Ptr,
) {
  if (isNative(module)) {
    const at = Number(buffer) / 4;
    // Emscripten replaces these views when its memory grows, so look up the
    // current one for every read.
    return {
      fn: module.wasmExports,
      float: (index: number) => module.HEAPF32[at + index] ?? 0,
      int: (index: number) => module.HEAP32[at + index] ?? 0,
    };
  }
  return {
    fn: Object.fromEntries(
      names.map((name) => {
        const call = fn[name] as (...args: unknown[]) => unknown;
        return [name, (...args: number[]) => Number(call(...args))];
      }),
    ) as Calls,
    float: (index: number) => Number(mem.peek(buffer, 'f32', index * 4)),
    int: (index: number) => Number(mem.peek(buffer, 'i32', index * 4)),
  };
}

/** PDFium paths are expressed in object coordinates. Compose nested form
 * matrices with the same PDF-to-page transform used to render this sheet.
 * Raw strokes are clues only, since clip paths and later paint can hide them. */
export function indexLines(
  { runtime, heap }: { runtime: PdfRuntimeModule; heap: Partial<Native> },
  page: Ptr,
  sheet: Sheet,
  check: () => void,
): LineIndex {
  const memory = runtime.mem.alloc(24);
  if (!memory) throw new Error('Could not allocate path coordinates');
  const buffer = Number(memory);
  const { fn, float, int } = pathAccess(runtime, heap, memory);
  let scanned = 0,
    objects = 0,
    scanLimited = false;
  let values = new Float64Array(4096);
  let used = 0;
  function consider(a: Point, b: Point) {
    if (a.x === b.x && a.y === b.y) return;
    if (used === values.length) {
      const next = new Float64Array(used * 2);
      next.set(values);
      values = next;
    }
    values[used++] = a.x;
    values[used++] = a.y;
    values[used++] = b.x;
    values[used++] = b.y;
  }
  function visit(parent: number, basis: Matrix, depth: number) {
    if (depth > 10) {
      scanLimited = true;
      return;
    }
    const count = depth
      ? fn.FPDFFormObj_CountObjects(parent)
      : fn.FPDFPage_CountObjects(parent);
    for (let i = 0; i < count; i++) {
      if (++objects > 75000 || scanned > 200000) {
        scanLimited = true;
        return;
      }
      if (objects % 256 === 0) check();
      const object = depth
        ? fn.FPDFFormObj_GetObject(parent, i)
        : fn.FPDFPage_GetObject(parent, i);
      if (!object) continue;
      const type = fn.FPDFPageObj_GetType(object);
      if (type !== 2 && type !== 5) continue;
      if (!fn.FPDFPageObj_GetMatrix(object, buffer)) continue;
      const matrix = compose(basis, [
        float(0),
        float(1),
        float(2),
        float(3),
        float(4),
        float(5),
      ]);
      if (type === 5) {
        visit(object, matrix, depth + 1);
        continue;
      }
      if (!fn.FPDFPath_GetDrawMode(object, buffer, buffer + 4) || !int(1))
        continue;
      const n = fn.FPDFPath_CountSegments(object);
      let first: Point | undefined, previous: Point | undefined;
      for (let j = 0; j < n; j++) {
        if (++scanned > 200000) {
          scanLimited = true;
          return;
        }
        if (scanned % 512 === 0) check();
        const part = fn.FPDFPath_GetPathSegment(object, j);
        if (!part || !fn.FPDFPathSegment_GetPoint(part, buffer, buffer + 4)) {
          first = previous = undefined;
          continue;
        }
        const point = transform(matrix, float(0), float(1));
        const kind = fn.FPDFPathSegment_GetType(part);
        if (kind === 2) first = point;
        if (kind === 0 && previous) consider(previous, point);
        previous = point;
        if (fn.FPDFPathSegment_GetClose(part) && first) {
          consider(point, first);
          previous = first;
        }
      }
    }
  }
  try {
    check();
    visit(Number(page), sheet.pdfToPage ?? [1, 0, 0, -1, 0, sheet.height], 0);
    check();
    return { values: values.slice(0, used), scanLimited };
  } finally {
    runtime.mem.free(memory);
  }
}

export interface LineIndex {
  values: Float64Array;
  scanLimited: boolean;
}
export function queryLines(
  { values, scanLimited }: LineIndex,
  probe: Probe,
  check: () => void,
): LineMatches {
  const best: { rank: number; segment: Segment }[] = [];
  let matched = 0;
  function consider(a: Point, b: Point) {
    const x = b.x - a.x,
      y = b.y - a.y;
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length < Math.max(0.001, probe.minLength))
      return;
    if (probe.axis === 'horizontal' && Math.abs(y) > length * 0.002) return;
    if (probe.axis === 'vertical' && Math.abs(x) > length * 0.002) return;
    matched++;
    let rank = -length;
    if (probe.near) {
      const dx = probe.near.x - a.x,
        dy = probe.near.y - a.y;
      const t = Math.max(0, Math.min(1, (dx * x + dy * y) / (length * length)));
      rank = Math.hypot(dx - t * x, dy - t * y);
    }
    if (best.length >= probe.limit && rank >= (best.at(-1)?.rank ?? Infinity))
      return;
    const segment: Segment = [round(a.x), round(a.y), round(b.x), round(b.y)];
    let i = best.length;
    while (i > 0 && rank < (best[i - 1]?.rank ?? -Infinity)) i--;
    best.splice(i, 0, { rank, segment });
    if (best.length > probe.limit) best.pop();
  }
  check();
  for (let i = 0; i < values.length; i += 4) {
    if (i % 8192 === 0) check();
    const ax = values[i] ?? 0,
      ay = values[i + 1] ?? 0,
      bx = values[i + 2] ?? 0,
      by = values[i + 3] ?? 0;
    if (intersects(ax, ay, bx, by, probe.bounds))
      consider({ x: ax, y: ay }, { x: bx, y: by });
  }
  return {
    segments: best.map((v) => v.segment),
    matched,
    more: matched > best.length,
    scanLimited,
  };
}
