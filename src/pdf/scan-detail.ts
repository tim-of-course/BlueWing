import type { PdfRuntimeModule, Ptr } from '@embedpdf/engine-runtime';
import { compose, type Matrix } from './vector-lines';

/** A JPEG or JPEG 2000 image, placed on the page by `matrix`. */
export interface Scan {
  width: number;
  height: number;
  jpeg: boolean;
  matrix: Matrix;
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
  function visit(parent: Ptr, basis: Matrix, depth: number) {
    const count = depth
      ? fn.FPDFFormObj_CountObjects(parent)
      : fn.FPDFPage_CountObjects(parent);
    for (let i = 0; i < count; i++) {
      const object = depth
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
        if (depth < 10) visit(object, matrix, depth + 1);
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

// PDFium needs about 16 bytes a pixel to decode JPEG 2000. This covers 24 × 36
// inches at 200 dpi. Zoomed crops of a larger one are drawn at half size.
const maxJpxPixels = 40_000_000;
const levels = (ratio: number) => Math.floor(Math.log2(Math.max(1, ratio)));

/** PDFium halves a scan until it only just covers the bitmap, as if the bitmap
 * held the whole scan. A crop is smaller than that, so its scan would be drawn
 * from too few pixels. PDFium goes by the axis that needs more detail, so a
 * taller bitmap is enough. Returns `height` when no scan in view needs it. */
export function detailRows(
  { fn, mem }: PdfRuntimeModule,
  page: Ptr,
  scans: Scan[],
  transform: Matrix,
  width: number,
  height: number,
): number {
  if (!scans.length) return height;
  let rows = height;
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
      let wanted = levels(
        1.001 *
          Math.min(
            scan.width / Math.hypot(a, b),
            scan.height / Math.hypot(c, d),
          ),
      );
      if (!scan.jpeg)
        while ((scan.width * scan.height) / 4 ** wanted > maxJpxPixels)
          wanted++;
      if (wanted < skipped)
        rows = Math.max(rows, Math.floor(scan.height / 2 ** (wanted + 1)) + 1);
    }
  } finally {
    mem.free(buffer);
  }
  return rows;
}
