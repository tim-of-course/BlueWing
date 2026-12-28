import type { Sheet } from '../core/types';
import { PAGE_RENDERER_VERSION } from '../pdf/image-resolution';
import type { SharedPreviews } from '../pdf/page-images';
import { api, request, retry } from './api';
import { maxPreview } from './protocol';

/** Small page images stored beside a hosted PDF. Editors add the ones they
 * render anyway. The server checks access exactly as it does for the PDF. */
export function sharedPreviews(
  projectPath: () => string,
  canWrite: () => boolean,
): SharedPreviews {
  // `limit` is how many pages the server stores for this project's PDF.
  type Listing = { pages: Set<number>; limit: number };
  const stored = new Map<string, Promise<Listing>>();
  const open = async (sheet: Sheet) => {
    const base = `${projectPath()}/assets/${encodeURIComponent(sheet.assetId)}/preview`;
    const query = '?renderer=' + encodeURIComponent(PAGE_RENDERER_VERSION);
    let listing = stored.get(base);
    if (!listing) {
      listing = api<{ pages: number[]; limit: number }>(base + query).then(
        ({ pages, limit }) => ({ pages: new Set(pages), limit }),
      );
      stored.set(base, listing);
      void listing.catch(() => stored.delete(base));
    }
    const page = sheet.pageIndex;
    return {
      ...(await listing),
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
      if (!canWrite() || bytes.length > maxPreview) return;
      const { pages, limit, page, path } = await open(sheet);
      if (page >= limit || pages.has(page)) return;
      await retry(() => request(path, 'PUT', bytes));
      pages.add(page);
    },
  };
}
