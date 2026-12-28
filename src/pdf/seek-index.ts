// Immutable 4 KiB ranges observed during page discovery. The uploader proposes
// only offsets. The server copies bytes from the actual multipart upload.
export const indexBlock = 4096;
export const indexEntry = indexBlock + 4;
export const indexLimit = 384;
export const indexPerPart = 32;
// Readers fetch the head before opening a file, and other pages on demand.
export const indexHead = 128;
export const pageLimit = 2048;
export const pagesPerPart = 224;
// Blocks in one 8 MiB upload part.
const partLength = 2048;
export const smallFile = 4 * 1024 * 1024;

export function observeDirectory(
  read: (offset: number, length: number) => Uint8Array,
) {
  let observed: Set<number> | undefined = new Set();
  return {
    // The head holds opening blocks, then the first pages. Long xref reads
    // are sequential, which range lookahead already handles well.
    pages() {
      const used: number[] = [];
      const opening = Array.from(observed ?? []).filter((block) => {
        const part = Math.floor(block / partLength);
        used[part] = (used[part] ?? 0) + 1;
        return used[part] <= indexPerPart;
      });
      observed = new Set(opening.slice(0, indexHead - 32));
    },
    read: (offset: number, length: number) => {
      if (observed && length <= 128 * 1024) {
        for (
          let i = Math.floor(offset / indexBlock);
          i * indexBlock < offset + length && observed.size < pageLimit;
          i++
        )
          observed.add(i);
      }
      return read(offset, length);
    },
    finish() {
      const blocks = Array.from(observed ?? []);
      observed = undefined;
      return blocks;
    },
  };
}

/** Split one upload part's blocks between the head and the later pages. */
export function partBlocks(blocks: number[], start: number, length: number) {
  const inside = (b: number) =>
    b * indexBlock >= start && b * indexBlock < start + length;
  const head = blocks.slice(0, indexHead).filter(inside).slice(0, indexPerPart);
  const pages = blocks
    .filter((b) => inside(b) && !head.includes(b))
    .slice(0, pagesPerPart);
  return { head, pages };
}

export function packIndex(part: Uint8Array, start: number, blocks: number[]) {
  const index = new Uint8Array(blocks.length * indexEntry);
  const header = new DataView(index.buffer);
  for (const [i, block] of blocks.entries()) {
    const offset = block * indexBlock - start;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= part.length)
      throw new Error('Invalid PDF block');
    header.setUint32(i * indexEntry, block, true);
    index.set(part.subarray(offset, offset + indexBlock), i * indexEntry + 4);
  }
  return index;
}

export function unpackIndex(index?: Uint8Array) {
  const blocks = new Map<number, Uint8Array>();
  if (
    !index ||
    index.length % indexEntry ||
    index.length > indexEntry * indexLimit
  )
    return blocks;
  const header = new DataView(index.buffer, index.byteOffset, index.byteLength);
  for (let i = 0; i < index.length; i += indexEntry)
    blocks.set(
      header.getUint32(i, true),
      index.subarray(i + 4, i + indexEntry),
    );
  return blocks;
}

// The head also lists the blocks stored apart, in order, at two addresses
// beyond any accepted PDF. Older readers never look there.
const listAt = 0xfffffffe;
export function listPages(blocks: number[]) {
  const list = new Uint32Array(pageLimit);
  list.set(blocks);
  const bytes = new Uint8Array(list.buffer);
  return packIndex(bytes, listAt * indexBlock, [listAt, listAt + 1]);
}
export function listedPages(head: Map<number, Uint8Array>) {
  return [listAt, listAt + 1]
    .flatMap((key) =>
      Array.from(new Uint32Array(head.get(key)?.slice().buffer ?? [])),
    )
    .filter(Boolean);
}
