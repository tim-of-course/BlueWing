import type { PdfRuntimeModule, Ptr } from '@embedpdf/engine-runtime';
import { customFile } from './file-access';
import {
  indexBlock,
  indexEntry,
  indexLimit,
  listedPages,
  smallFile,
  unpackIndex,
} from './seek-index';

export type Range = {
  begin: number;
  end: number;
  buffer: SharedArrayBuffer;
  /** Offsets address the stored page entries instead of the PDF. */
  pages?: true;
};
const unit = 256 * 1024;
const maxBlock = smallFile;
const cacheLimit = 32 * 1024 * 1024;

// Only the dedicated PDF thread waits. The host stays free to handle MCP,
// other workers, and the authorized range read. The first word signals that
// the rest of this shared block is ready for an immutable zero-copy view.
export function provide(range: Range, bytes?: Uint8Array) {
  const ready = new Int32Array(range.buffer, 0, 1);
  const complete = bytes && bytes.length === range.end - range.begin;
  if (complete) new Uint8Array(range.buffer, 4).set(bytes);
  Atomics.store(ready, 0, complete ? 1 : -1);
  Atomics.notify(ready, 0);
}

export function openFile(
  module: PdfRuntimeModule,
  request: (range: Range) => void,
  length: number,
  directory?: Uint8Array,
): Ptr {
  const blocks: Range[] = [];
  const fast = unpackIndex(directory);
  const pages = listedPages(fast);
  const missing = new Map(pages.map((block, i) => [block, i]));
  let used = 0;
  const load = (begin: number, end: number, pages?: true) => {
    const buffer = new SharedArrayBuffer(4 + end - begin);
    const ready = new Int32Array(buffer, 0, 1);
    const range: Range = { begin, end, buffer, ...(pages ? { pages } : {}) };
    request(range);
    Atomics.wait(ready, 0, 0, 25000);
    return Atomics.load(ready, 0) === 1 ? range : undefined;
  };
  // Later pages need most page entries, so fetch them in large chunks. Try each
  // chunk once: the PDF itself still holds every byte if one is unavailable.
  const indexed = (offset: number) => {
    const block = Math.floor(offset / indexBlock);
    const entry = missing.get(block);
    if (
      entry !== undefined &&
      !blocks.some((b) => b.begin <= offset && b.end > offset)
    ) {
      const first = entry - (entry % indexLimit);
      const chunk = pages.slice(first, first + indexLimit);
      for (const block of chunk) missing.delete(block);
      const begin = first * indexEntry;
      const range = load(begin, begin + chunk.length * indexEntry, true);
      if (range)
        for (const [key, bytes] of unpackIndex(new Uint8Array(range.buffer, 4)))
          fast.set(key, bytes);
    }
    return fast.get(block);
  };
  const read = (offset: number, wanted: number) => {
    const hit = blocks.findIndex((b) => b.begin <= offset && b.end > offset);
    if (hit >= 0) {
      const [block] = blocks.splice(hit, 1);
      if (block) {
        blocks.push(block);
        return block;
      }
    }
    const begin = length <= smallFile ? 0 : Math.floor(offset / unit) * unit;
    const previous = blocks.at(-1);
    const lookahead =
      length <= smallFile
        ? length
        : previous?.end === begin
          ? 2 * (previous.end - previous.begin)
          : unit;
    const needed = Math.ceil((offset - begin + wanted) / unit) * unit;
    let end = Math.min(
      length,
      begin + Math.min(maxBlock, Math.max(lookahead, needed)),
    );
    for (const b of blocks) if (b.begin > begin && b.begin < end) end = b.begin;
    const range = load(begin, end);
    if (!range) throw new Error('PDF source range was not available');
    blocks.push(range);
    used += end - begin;
    while (used > cacheLimit) {
      const evicted = blocks.shift();
      if (!evicted) break;
      used -= evicted.end - evicted.begin;
    }
    return range;
  };

  return customFile(module, length, (offset, remaining) => {
    const hit = indexed(offset);
    if (hit) return hit.subarray(offset % indexBlock);
    const block = read(offset, remaining);
    return new Uint8Array(
      block.buffer,
      4 + offset - block.begin,
      block.end - offset,
    );
  });
}
