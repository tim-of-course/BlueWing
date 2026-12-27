import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Read } from './pool';
import { partSize as size } from '../../../src/cloud/protocol';

type Manifest = { partSize: number; sha256: string[] };
type RangeReader = (
  begin: number,
  end: number,
) => Promise<Uint8Array | undefined>;

async function load(file: string, begin: number, length: number, sum: string) {
  const source = await open(file, 'r');
  try {
    const chunk = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await source.read(
        chunk,
        offset,
        length - offset,
        begin + offset,
      );
      if (!bytesRead) return;
      offset += bytesRead;
    }
    if (createHash('sha256').update(chunk).digest('hex') === sum) return chunk;
  } finally {
    await source.close();
  }
}

/** Only explicitly selected files are eligible. The service supplies part
 * numbers and checksums, never a filename. Verify immutable bytes on every
 * cache fill, including after an in-place change or file replacement. */
export class Originals {
  private readonly files = new Map<number, string[]>();
  private readonly readers = new Map<
    string,
    Promise<RangeReader | undefined>
  >();
  private readonly parts = new Map<string, Promise<Uint8Array | undefined>>();
  constructor(args: string[]) {
    for (const input of args) {
      if (!input.startsWith('--pdf=')) continue;
      const file = input.slice(6);
      const info = statSync(file, { throwIfNoEntry: false });
      if (
        !info?.isFile() ||
        extname(file).toLowerCase() !== '.pdf' ||
        info.size < 5
      )
        throw new Error('Pass --pdf=PATH with the original PDF file.');
      const values = this.files.get(info.size) ?? [];
      if (!values.includes(file)) values.push(file);
      this.files.set(info.size, values);
    }
  }
  private part(files: string[], begin: number, length: number, sum: string) {
    const prior = this.parts.get(sum);
    if (prior) {
      this.parts.delete(sum);
      this.parts.set(sum, prior);
      return prior;
    }
    // At most four 8 MiB buffers across all attached PDFs.
    const read = async () => {
      for (const file of files) {
        const bytes = await load(file, begin, length, sum).catch(
          () => undefined,
        );
        if (bytes) return bytes;
      }
    };
    const action = read();
    if (this.parts.size >= 4) {
      const oldest = this.parts.keys().next().value;
      if (oldest) this.parts.delete(oldest);
    }
    this.parts.set(sum, action);
    return action;
  }
  private async bind(
    files: string[],
    length: number,
    request: () => Promise<Manifest>,
  ) {
    const { partSize, sha256 } = await request();
    if (
      partSize !== size ||
      !Array.isArray(sha256) ||
      sha256.length !== Math.ceil(length / size) ||
      !sha256.every((s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s))
    )
      return;
    let reported = false,
      fallback = false;
    return async (begin: number, end: number) => {
      const range = new Uint8Array(end - begin);
      for (let cursor = begin; cursor < end;) {
        const index = Math.floor(cursor / size),
          start = index * size;
        const digest = sha256[index];
        if (!digest) return;
        const part = await this.part(
          files,
          start,
          Math.min(size, length - start),
          digest,
        );
        if (!part || cursor - start >= part.length) {
          if (!fallback)
            console.log(
              'Local PDF part unavailable or different. Reading that range from Bluewing.',
            );
          fallback = true;
          return;
        }
        const count = Math.min(end - cursor, part.length - (cursor - start));
        range.set(
          part.subarray(cursor - start, cursor - start + count),
          cursor - begin,
        );
        cursor += count;
      }
      if (!reported) console.log('Using verified local PDF bytes.');
      reported = true;
      return range;
    };
  }
  reader(
    asset: string | undefined,
    length: number,
    manifest: () => Promise<Manifest>,
    remote: Read,
  ): Read {
    const files = this.files.get(length);
    if (!asset || !files) return remote;
    return async (begin, end) => {
      const lookup =
        this.readers.get(asset) ??
        this.bind(files, length, manifest).catch(() => undefined);
      this.readers.set(asset, lookup);
      const read = await lookup;
      return (await read?.(begin, end)) ?? remote(begin, end);
    };
  }
}
