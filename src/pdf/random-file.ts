import type { PdfRuntimeModule } from '@embedpdf/engine-runtime';
import { customFile, type CustomFile } from './file-access';
import { indexBlock, smallFile, unpackIndex } from './seek-index';

export type Range = { begin: number; end: number; buffer: SharedArrayBuffer };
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

/** With `failed`, an unavailable range fails this and every later read, so the
 * owner can discard the document. Without it, the read throws. */
export function openFile(
  module: PdfRuntimeModule,
  request: (range: Range) => void,
  length: number,
  directory?: Uint8Array,
  failed?: () => void,
): CustomFile {
  let broken = false;
  const blocks: Range[] = [];
  const fast = unpackIndex(directory);
  let used = 0;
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
    const buffer = new SharedArrayBuffer(4 + end - begin);
    const ready = new Int32Array(buffer, 0, 1);
    const range: Range = { begin, end, buffer };
    request(range);
    Atomics.wait(ready, 0, 0, 25000);
    if (Atomics.load(ready, 0) !== 1)
      throw new Error('PDF source range was not available');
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
    const hit = fast.get(Math.floor(offset / indexBlock));
    if (hit) return hit.subarray(offset % indexBlock);
    if (broken) return;
    try {
      const block = read(offset, remaining);
      return new Uint8Array(
        block.buffer,
        4 + offset - block.begin,
        block.end - offset,
      );
    } catch (error) {
      if (!failed) throw error;
      broken = true;
      failed();
      return;
    }
  });
}
