import type { Sheet } from '../core/types';

export const TITLE_TEXT_LIMIT = 1500;
export interface PageMatches {
  hasText: boolean;
  more: boolean;
  matches: { x: number; y: number; width: number; height: number }[];
}

/** Map the bounds PDFium reports in unrotated PDF space back to the drawing. */
export function toSheetBounds(
  sheet: Sheet,
  left: number,
  top: number,
  right: number,
  bottom: number,
) {
  const [a, b, c, d, e, f] = sheet.pdfToPage ?? [1, 0, 0, -1, 0, sheet.height];
  const xs = [left, right].flatMap((x) =>
    [top, bottom].map((y) => a * x + c * y + e),
  );
  const ys = [left, right].flatMap((x) =>
    [top, bottom].map((y) => b * x + d * y + f),
  );
  const x = Math.max(0, Math.min(...xs));
  const y = Math.max(0, Math.min(...ys));
  const width = Math.min(sheet.width, Math.max(...xs)) - x;
  const height = Math.min(sheet.height, Math.max(...ys)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}
export interface PageText {
  status: 'text' | 'no-title-block-text';
  text: string;
  region: { x: number; y: number; width: number; height: number };
  characterCount: number;
  truncated: boolean;
  /** This whole-page text holds every character a search would read. */
  searchable?: true;
}

/** PDFium matches words exactly, ignoring case and the whitespace between
 * them. Letters and digits survive its line-break hyphens and joined lines. */
export function searchLetters(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}
/** True only if a PDFium search for this phrase cannot match the page. */
export function rulesOut(page: PageText, needle: string) {
  // PDFium lets a phrase with a leading space match words that are far apart.
  if (!page.searchable || !page.text || /^\s/.test(needle)) return false;
  const letters = searchLetters(needle);
  return !!letters && !searchLetters(page.text).includes(letters);
}

/** Same visually bottom-right quarter used by the previous page-naming tool. */
export function titleBlockRegion(sheet: Pick<Sheet, 'width' | 'height'>) {
  return {
    x: sheet.width / 2,
    y: sheet.height / 2,
    width: sheet.width / 2,
    height: sheet.height / 2,
  };
}

/** Convert a displayed page region to the PDF's unrotated coordinates. */
export function pdfTitleBlockBounds(
  sheet: Sheet,
  region = titleBlockRegion(sheet),
) {
  const [a, b, c, d, e, f] = sheet.pdfToPage ?? [1, 0, 0, -1, 0, sheet.height];
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12)
    throw new Error('Invalid PDF page transform');
  const right = region.x + region.width;
  const bottom = region.y + region.height;
  const points = [
    [region.x, region.y],
    [right, region.y],
    [region.x, bottom],
    [right, bottom],
  ].map(([x = 0, y = 0]) => ({
    x: (d * (x - e) - c * (y - f)) / determinant,
    y: (-b * (x - e) + a * (y - f)) / determinant,
  }));
  return {
    left: Math.min(...points.map((point) => point.x)),
    right: Math.max(...points.map((point) => point.x)),
    bottom: Math.min(...points.map((point) => point.y)),
    top: Math.max(...points.map((point) => point.y)),
  };
}
