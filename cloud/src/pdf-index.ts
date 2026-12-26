import {
  indexLimit,
  indexPerPart,
  indexBlock,
  indexEntry,
  packIndex,
} from '../../src/pdf/seek-index';
import { hash, requireThat, type Env } from './common';
import { partSize } from '../../src/cloud/protocol';

export const directoryKey = (key: string) => key + '.directory';
export function selectBlocks(
  header: string | null,
  start: number,
  length: number,
) {
  if (!header) return [];
  const blocks = Array.from(new Set(header.split(',').map(Number)));
  requireThat(
    blocks.length <= indexPerPart &&
      blocks.every(
        (i) =>
          Number.isSafeInteger(i) &&
          i * indexBlock >= start &&
          i * indexBlock < start + length,
      ),
    400,
    'Invalid PDF directory ranges.',
  );
  return blocks;
}

// Treat hints as untrusted byte addresses, never as a copy of any source data.
// Tie temporary ranges to the exact upload and ETag R2 acknowledged. The
// existing derived-object rule removes unfinished uploads' hints automatically.
async function staged(upload: string, part: R2UploadedPart) {
  return (
    'derived/pdf-index/' +
    (await hash(JSON.stringify([upload, part.partNumber, part.etag])))
  );
}
export async function indexedPart(
  env: Env,
  upload: R2MultipartUpload,
  part: number,
  buffer: ArrayBuffer,
  blocks: number[],
) {
  const subset = blocks.length
    ? packIndex(new Uint8Array(buffer), (part - 1) * partSize, blocks)
    : undefined;
  const ack = await upload.uploadPart(part, buffer);
  if (!subset) return ack;
  try {
    await env.FILES.put(await staged(upload.uploadId, ack), subset);
    return { ...ack, indexed: true };
  } catch {
    // The original is sufficient to render. Never lose a valid upload over a cache miss.
    return ack;
  }
}

export async function finishIndex(
  env: Env,
  key: string,
  upload: string,
  hints: R2UploadedPart[],
) {
  if (!hints.length) return;
  const data = new Uint8Array(indexEntry * indexLimit);
  let offset = 0;
  for (
    let start = 0;
    start < hints.length && offset < data.length;
    start += 5
  ) {
    const chunks = await Promise.all(
      hints.slice(start, start + 5).map(async (part) => {
        const object = await env.FILES.get(await staged(upload, part));
        if (!object) return;
        return new Uint8Array(await object.arrayBuffer());
      }),
    );
    for (const bytes of chunks) {
      if (!bytes || bytes.length % indexEntry) continue;
      const n = Math.min(bytes.length, data.length - offset);
      data.set(bytes.subarray(0, n), offset);
      offset += n;
    }
  }
  if (offset) await env.FILES.put(directoryKey(key), data.subarray(0, offset));
}
