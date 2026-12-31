import {
  NULL_PTR,
  type PdfRuntimeModule,
  type Ptr,
} from '@embedpdf/engine-runtime';
import { compose, type Matrix } from './vector-lines';

/** A JPEG or JPEG 2000 image, placed on the page by `matrix`. */
export interface Scan {
  width: number;
  height: number;
  jpeg: boolean;
  /** Bytes in a decoded pixel. Only read for JPEG 2000. */
  depth: number;
  matrix: Matrix;
}

/** Color components in a JPEG 2000 file, or 3 if its header is not readable. */
export function components(head: Uint8Array): number {
  // The SIZ segment always comes first. Its sizes precede the count.
  for (let i = 0; i + 41 < head.length; i++)
    if (
      head[i] === 0xff &&
      head[i + 1] === 0x4f &&
      head[i + 2] === 0xff &&
      head[i + 3] === 0x51
    )
      return (head[i + 40] ?? 0) * 256 + (head[i + 41] ?? 0);
  return 3;
}

export function findScans({ fn, mem }: PdfRuntimeModule, page: Ptr): Scan[] {
  const scans: Scan[] = [];
  const buffer = mem.alloc(24);
  if (!buffer) throw new Error('Not enough memory to read the PDF page');
  const height = (buffer + 4n) as Ptr;
  const read = (index: number) => Number(mem.peek(buffer, 'f32', index * 4));
  function filter(image: Ptr) {
    // The last filter gives the image format. Longer names are not scans.
    const last = fn.FPDFImageObj_GetImageFilterCount(image) - 1;
    const size = fn.FPDFImageObj_GetImageFilter(image, last, buffer, 24);
    if (size < 2 || size > 24) return '';
    return String.fromCharCode(...mem.readBytes(buffer, size - 1));
  }
  function depth(image: Ptr) {
    const size = fn.FPDFImageObj_GetImageDataRaw(image, NULL_PTR, 0);
    const data = size ? mem.alloc(size) : NULL_PTR;
    if (!data) return 3;
    try {
      fn.FPDFImageObj_GetImageDataRaw(image, data, size);
      return components(mem.readBytes(data, Math.min(size, 4096)));
    } finally {
      mem.free(data);
    }
  }
  function visit(parent: Ptr, basis: Matrix, level: number) {
    const count = level
      ? fn.FPDFFormObj_CountObjects(parent)
      : fn.FPDFPage_CountObjects(parent);
    for (let i = 0; i < count; i++) {
      const object = level
        ? fn.FPDFFormObj_GetObject(parent, i)
        : fn.FPDFPage_GetObject(parent, i);
      if (!object) continue;
      const type = fn.FPDFPageObj_GetType(object);
      if (type !== 3 && type !== 5) continue;
      if (!fn.FPDFPageObj_GetMatrix(object, buffer)) continue;
      const matrix = compose(basis, [
        read(0),
        read(1),
        read(2),
        read(3),
        read(4),
        read(5),
      ]);
      if (type === 5) {
        if (level < 10) visit(object, matrix, level + 1);
        continue;
      }
      const name = filter(object);
      const jpeg = name === 'DCTDecode' || name === 'DCT';
      if (!jpeg && name !== 'JPXDecode') continue;
      if (!fn.FPDFImageObj_GetImagePixelSize(object, buffer, height)) continue;
      scans.push({
        width: Number(mem.peek(buffer, 'i32', 0)),
        height: Number(mem.peek(buffer, 'i32', 4)),
        jpeg,
        depth: jpeg ? 0 : depth(object),
        matrix,
      });
    }
  }
  try {
    visit(page, [1, 0, 0, 1, 0, 0], 0);
  } finally {
    mem.free(buffer);
  }
  return scans;
}

// The most a crop may add, in bytes: as extra rows, or as a JPEG 2000 decode at
// 4 bytes a pixel, which PDFium needs four times over while it works. That is
// 24 × 36 inches at 200 dpi. PDFium reads a large JPEG a row at a time.
const maxBytes = 160_000_000;
// A large JPEG 2000 takes seconds to decode, so it must fit the renderer's store
// of decoded images. Otherwise every crop decodes it again, and a busy renderer
// runs out of time. Color fits up to 150 dpi at 24 × 36 inches, gray at 200 dpi.
const maxDecoded = 64 * 1024 * 1024;
const levels = (ratio: number) => Math.floor(Math.log2(Math.max(1, ratio)));

/** PDFium halves a scan until it only just covers the bitmap, as if the bitmap
 * held the whole scan. A crop is smaller than that, so its scan would be drawn
 * from too few pixels. PDFium goes by the axis that needs more detail, so a
 * taller bitmap is enough. `across` and `down` are a scan's drawn size in
 * pixels. Returns `height` when no scan needs more, or none may have it. */
export function scanRows(
  scans: (Omit<Scan, 'matrix'> & { across: number; down: number })[],
  width: number,
  height: number,
): number {
  let rows = height,
    limit = height + Math.floor(maxBytes / (width * 4));
  for (const scan of scans) {
    const most = scan.jpeg ? 3 : 32;
    const skipped = Math.min(
      most,
      levels(
        Math.min(
          Math.floor(scan.width / width),
          Math.floor(scan.height / height),
        ),
      ),
    );
    // The margin keeps whole pages, whose size is rounded up, as they were.
    const wanted = levels(
      1.001 * Math.min(scan.width / scan.across, scan.height / scan.down),
    );
    if (wanted < skipped)
      rows = Math.max(rows, Math.floor(scan.height / 2 ** (wanted + 1)) + 1);
    if (scan.jpeg) continue;
    // Rows added for one scan must not take another past its limit.
    let half = 1;
    const pixels = scan.width * scan.height;
    while (
      pixels * 4 > maxBytes * half ** 2 ||
      pixels * scan.depth > maxDecoded * half ** 2
    )
      half *= 2;
    if (half > 1) limit = Math.min(limit, Math.floor(scan.height / half));
  }
  return Math.max(height, Math.min(rows, limit));
}

/** The rows to give a crop's bitmap so its scans are drawn in full detail. */
export function detailRows(
  { fn, mem }: PdfRuntimeModule,
  page: Ptr,
  scans: Scan[],
  transform: Matrix,
  width: number,
  height: number,
): number {
  if (!scans.length) return height;
  const seen: Parameters<typeof scanRows>[0] = [];
  const buffer = mem.alloc(8);
  if (!buffer) throw new Error('Not enough memory to read the PDF page');
  const y = (buffer + 4n) as Ptr;
  try {
    // PDFium applies the page's own rotation and crop box before `transform`.
    const unit = 256;
    const w = Math.round(fn.FPDF_GetPageWidth(page) * unit),
      h = Math.round(fn.FPDF_GetPageHeight(page) * unit);
    const place = (px: number, py: number): [number, number] => {
      fn.FPDF_PageToDevice(page, 0, 0, w, h, 0, px, py, buffer, y);
      return [
        Number(mem.peek(buffer, 'i32', 0)) / unit,
        Number(mem.peek(buffer, 'i32', 4)) / unit,
      ];
    };
    const [ox, oy] = place(0, 0),
      [ax, ay] = place(1000, 0),
      [bx, by] = place(0, 1000);
    const display = compose(transform, [
      (ax - ox) / 1000,
      (ay - oy) / 1000,
      (bx - ox) / 1000,
      (by - oy) / 1000,
      ox,
      oy,
    ]);
    for (const scan of scans) {
      const [a, b, c, d, e, f] = compose(display, scan.matrix);
      const left = e + Math.min(0, a) + Math.min(0, c),
        right = e + Math.max(0, a) + Math.max(0, c),
        top = f + Math.min(0, b) + Math.min(0, d),
        bottom = f + Math.max(0, b) + Math.max(0, d);
      if (right < -2 || bottom < -2 || left > width + 2 || top > height + 2)
        continue;
      seen.push({ ...scan, across: Math.hypot(a, b), down: Math.hypot(c, d) });
    }
    return scanRows(seen, width, height);
  } finally {
    mem.free(buffer);
  }
}
