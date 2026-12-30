import {
  indexLimit,
  indexPerPart,
  indexBlock,
  indexEntry,
  listPages,
  packIndex,
  pageLimit,
} from '../../src/pdf/seek-index';
import { hash, hex, requireThat } from './common';
import type { Env } from './env';
import { partSize } from '../../src/cloud/protocol';

export const directoryKey = (key: string) => key + '.directory';
export const pagesKey = (key: string) => key + '.directory-pages';
export function selectBlocks(
  header: string | null,
  start: number,
  length: number,
  limit = indexPerPart,
) {
  if (!header) return [];
  const blocks = Array.from(new Set(header.split(',').map(Number)));
  requireThat(
    blocks.length <= limit &&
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
  input: ArrayBuffer | ReadableStream<Uint8Array>,
  blocks: number[],
  pages: number[],
) {
  // Only the server computes the digests. A helper may use bytes already
  // on disk only after verifying them against an acknowledged upload part.
  let digest: Promise<ArrayBuffer>;
  let subset = new Uint8Array();
  let body: ReadableStream<Uint8Array> | ArrayBuffer;
  if (input instanceof ArrayBuffer) {
    if (blocks.length || pages.length)
      subset = packIndex(new Uint8Array(input), (part - 1) * partSize, [
        ...blocks,
        ...pages,
      ]);
    digest = crypto.subtle.digest('SHA-256', input);
    body = input;
  } else {
    const [file, copy] = input.tee();
    const sink = new crypto.DigestStream('SHA-256');
    digest = copy.pipeTo(sink).then(() => sink.digest);
    body = file;
  }
  const [ack, sum] = await Promise.all([upload.uploadPart(part, body), digest]);
  try {
    await env.FILES.put(await staged(upload.uploadId, ack), subset, {
      customMetadata: { sha256: hex(sum), pages: String(pages.length) },
    });
    return subset.length ? { ...ack, indexed: true } : ack;
  } catch {
    // The original is sufficient to render. Never lose a valid upload over a cache miss.
    return ack;
  }
}

export async function finishIndex(
  env: Env,
  key: string,
  upload: string,
  parts: R2UploadedPart[],
) {
  const sums: string[] = [];
  const data = new Uint8Array(indexEntry * indexLimit);
  const pages = new Uint8Array(indexEntry * pageLimit);
  let offset = 0;
  let paged = 0;
  for (let start = 0; start < parts.length; start += 5) {
    const chunks = await Promise.all(
      parts.slice(start, start + 5).map(async (part) => {
        const object = await env.FILES.get(await staged(upload, part));
        if (!object) return;
        const bytes = new Uint8Array(await object.arrayBuffer());
        // A part stored by an earlier server has only head blocks.
        const pages = Number(object.customMetadata?.pages ?? 0) * indexEntry;
        return {
          sum: object.customMetadata?.sha256,
          head: bytes.length - pages,
          bytes,
        };
      }),
    );
    for (const chunk of chunks) {
      if (!chunk) continue;
      const { sum, head, bytes } = chunk;
      if (sum?.length === 64) sums.push(sum);
      if (!bytes.length || bytes.length % indexEntry) continue;
      const first = bytes.subarray(0, Math.min(head, data.length - offset));
      data.set(first, offset);
      offset += first.length;
      const rest = bytes.subarray(head, head + pages.length - paged);
      pages.set(rest, paged);
      paged += rest.length;
    }
  }
  if (paged) {
    await env.FILES.put(pagesKey(key), pages.subarray(0, paged));
    const view = new DataView(pages.buffer);
    const list = listPages(
      Array.from({ length: paged / indexEntry }, (_, i) =>
        view.getUint32(i * indexEntry, true),
      ),
    );
    offset = Math.min(offset, data.length - list.length);
    data.set(list, offset);
    offset += list.length;
  }
  // At most 96 parts (768 MiB) times 64 ASCII characters fits R2 metadata.
  const complete = sums.length === parts.length;
  if (offset || complete)
    await env.FILES.put(directoryKey(key), data.subarray(0, offset), {
      customMetadata: complete
        ? { sha256: sums.join(''), partSize: String(partSize) }
        : {},
    });
  if (complete) return sums.join('');
}
