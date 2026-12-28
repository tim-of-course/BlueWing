export const PAGE_RENDERER_VERSION =
  'pdfium-embedpdf-3.0.0-next.15-worker-v1-200dpi';
export const PAGE_IMAGE_DPI = 200;
export const PAGE_PREVIEW_DIMENSION = 640;

// A 36 x 48-inch sheet uses 69 MP at 200 DPI. Bound oversized roll drawings
// while keeping ordinary architectural sheets at their requested resolution.
const MAX_IMAGE_PIXELS = 100_000_000;
const MAX_IMAGE_DIMENSION = 16_384;

export function imageDimension(
  bounds: { width: number; height: number },
  requested: number,
): number {
  const longest = Math.max(bounds.width, bounds.height);
  return Math.max(
    64,
    Math.min(
      Math.ceil(requested),
      MAX_IMAGE_DIMENSION,
      Math.floor(
        longest * Math.sqrt(MAX_IMAGE_PIXELS / (bounds.width * bounds.height)),
      ),
    ),
  );
}

export function pageImageDimension(sheet: { width: number; height: number }) {
  return imageDimension(
    sheet,
    (Math.max(sheet.width, sheet.height) * PAGE_IMAGE_DPI) / 72,
  );
}

// The phone keeps a complete overview texture shared by plan and 3D. The
// visible PDF region is rendered independently when the user looks closer.
export const REVIEW_DIMENSION = 2048;
export function displayDimension(
  sheet: { width: number; height: number },
  reviewing?: boolean,
) {
  const full = pageImageDimension(sheet);
  return reviewing ? Math.min(full, REVIEW_DIMENSION) : full;
}

export interface ReviewFrame {
  sheet: { width: number; height: number };
  size: { width: number; height: number; dpr: number };
  camera: { x: number; y: number; zoom: number };
}

// Clip in page coordinates so the returned pixels line up with paths and
// markup even when part of the viewport is outside the paper.
export function detailRequest({ sheet, size, camera }: ReviewFrame) {
  const { zoom } = camera;
  const x = Math.max(0, -camera.x / zoom),
    y = Math.max(0, -camera.y / zoom);
  const width = Math.min(sheet.width, (size.width - camera.x) / zoom) - x;
  const height = Math.min(sheet.height, (size.height - camera.y) / zoom) - y;
  if (width * zoom < 2 || height * zoom < 2) return;
  const span = Math.max(width, height);
  const dimension = Math.min(
    REVIEW_DIMENSION,
    Math.ceil(span * zoom * size.dpr),
  );
  const base =
    displayDimension(sheet, true) / Math.max(sheet.width, sheet.height);
  if (dimension <= span * base * 1.1) return;
  return { bounds: { x, y, width, height }, dimension };
}
