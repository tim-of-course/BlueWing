// Immutable 4 KiB ranges observed during page discovery. The uploader proposes
// only offsets. The server copies bytes from the actual multipart upload.
export const indexBlock = 4096;
export const indexEntry = indexBlock + 4;
export const indexLimit = 2048;
export const indexPerPart = 256;
export const smallFile = 4 * 1024 * 1024;

export function observeDirectory(
  read: (offset: number, length: number) => Uint8Array,
) {
  let observed: Set<number> | undefined = new Set();
  let opening: Set<number> | undefined;
  return {
    // Page dictionaries can be scattered across the whole file. Prefer
    // them to sequential xref reads, which range lookahead handles well.
    pages() {
      opening = observed;
      observed = new Set();
    },
    read: (offset: number, length: number) => {
      if (observed && length <= 128 * 1024) {
        for (
          let i = Math.floor(offset / indexBlock);
          i * indexBlock < offset + length && observed.size < indexLimit;
          i++
        )
          observed.add(i);
      }
      return read(offset, length);
    },
    finish(partSize: number) {
      const blocks = observed ?? new Set<number>();
      // Keep the original per-part allowance for opening the document.
      const counts = new Map<number, number>();
      for (const block of opening ?? []) {
        if (blocks.size === indexLimit) break;
        const part = Math.floor((block * indexBlock) / partSize);
        const count = counts.get(part) ?? 0;
        if (count < 32 && !blocks.has(block)) {
          blocks.add(block);
          counts.set(part, count + 1);
        }
      }
      opening = undefined;
      observed = undefined;
      return Array.from(blocks);
    },
  };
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
