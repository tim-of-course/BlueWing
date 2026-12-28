import type { Sheet } from '../core/types';
import { PAGE_RENDERER_VERSION } from '../pdf/image-resolution';
import type { SharedPreviews } from '../pdf/page-images';
import { api, request, retry } from './api';

/** Small page images stored beside a hosted PDF. Editors add the ones they
 * render anyway. The server checks access exactly as it does for the PDF. */
export function sharedPreviews(
  projectPath: () => string,
  canWrite: () => boolean,
): SharedPreviews {
  const stored = new Map<string, Promise<Set<number>>>();
  const open = async (sheet: Sheet) => {
    const base = `${projectPath()}/assets/${encodeURIComponent(sheet.assetId)}/preview`;
    const query = '?renderer=' + encodeURIComponent(PAGE_RENDERER_VERSION);
    let listing = stored.get(base);
    if (!listing) {
      listing = api<{ pages: number[] }>(base + query).then(
        ({ pages }) => new Set(pages),
      );
      stored.set(base, listing);
      void listing.catch(() => stored.delete(base));
    }
    const page = sheet.pageIndex;
    return {
      pages: await listing,
      page,
      path: `${base}-${String(page)}${query}`,
    };
  };
  return {
    async read(sheet) {
      const { pages, page, path } = await open(sheet);
      if (!pages.has(page)) return null;
      return new Uint8Array(await (await request(path)).arrayBuffer());
    },
    discard(sheet) {
      void open(sheet)
        .then(({ pages, page }) => pages.delete(page))
        .catch(() => undefined);
    },
    async write(sheet, bytes) {
      if (!canWrite()) return;
      const { pages, page, path } = await open(sheet);
      if (pages.has(page)) return;
      await retry(() => request(path, 'PUT', bytes));
      pages.add(page);
    },
  };
}
