import {
  indexLimit,
  indexPerPart,
  indexBlock,
  indexEntry,
  packIndex,
} from '../../src/pdf/seek-index';
import { hash, hex, requireThat, type Env } from './common';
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
  input: ArrayBuffer | ReadableStream<Uint8Array>,
  blocks: number[],
) {
  // Only the server computes the digests. A helper may use bytes already
  // on disk only after verifying them against an acknowledged upload part.
  let digest: Promise<ArrayBuffer>;
  let subset = new Uint8Array();
  let body: ReadableStream<Uint8Array> | ArrayBuffer;
  if (input instanceof ArrayBuffer) {
    if (blocks.length)
      subset = packIndex(new Uint8Array(input), (part - 1) * partSize, blocks);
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
      customMetadata: { sha256: hex(sum) },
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
  let offset = 0;
  for (let start = 0; start < parts.length; start += 5) {
    const chunks = await Promise.all(
      parts.slice(start, start + 5).map(async (part) => {
        const object = await env.FILES.get(await staged(upload, part));
        if (!object) return;
        return {
          sum: object.customMetadata?.sha256,
          bytes: new Uint8Array(await object.arrayBuffer()),
        };
      }),
    );
    for (const chunk of chunks) {
      if (!chunk) continue;
      const { sum, bytes } = chunk;
      if (sum?.length === 64) sums.push(sum);
      if (!bytes.length || bytes.length % indexEntry) continue;
      const n = Math.min(bytes.length, data.length - offset);
      data.set(bytes.subarray(0, n), offset);
      offset += n;
    }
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
