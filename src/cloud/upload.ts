import { api, retry } from './api';
import { partSize } from './protocol';
import { indexBlock, indexHead, indexPerPart } from '../pdf/seek-index';

export interface Source {
  id: string;
  name: string;
  length: number;
  blocks?: number[];
  read: (offset: number, length: number) => Uint8Array;
}

/** Compare every byte before skipping the upload. Web Crypto works on one
 * 8 MiB part at a time, including for imported desktop SQLite files. */
async function lookup(file: Source, progress: (status: string) => void) {
  let hashes = '';
  try {
    for (let offset = 0; offset < file.length; offset += partSize) {
      if (file.length > partSize)
        progress(
          'Checking organization storage ' +
            String(Math.round((offset / file.length) * 100)) +
            '%',
        );
      const n = Math.min(partSize, file.length - offset);
      const bytes = file.read(offset, n);
      if (bytes.length !== n) throw new Error('Incomplete PDF part');
      const view =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, n)
          : bytes.slice();
      const sum = await crypto.subtle.digest('SHA-256', view);
      hashes += Array.from(new Uint8Array(sum), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
    }
    return hashes;
  } finally {
    if (file.length > partSize) progress('');
  }
}

/** A bounded number of in-flight parts works for both a File import and a
 * SQLite blob reader. Neither needs to duplicate the full PDF to upload. */
export async function uploadSource(
  projectPath: string,
  file: Source,
  progress: (status: string) => void,
) {
  const base = projectPath + '/assets/' + file.id;
  const partHashes = await lookup(file, progress);
  const info = await retry(() =>
    api<{ ready: boolean; partSize: number }>(base + '/start', 'POST', {
      name: file.name,
      bytes: file.length,
      partHashes,
    }),
  );
  if (info.ready) return;
  const head = new Set(file.blocks?.slice(0, indexHead));
  const pieces = Math.ceil(file.length / info.partSize);
  const parts: { partNumber: number; etag: string }[] = [];
  let cursor = 0,
    done = 0;
  const next = async () => {
    try {
      while (cursor < pieces) {
        const index = cursor++;
        const start = index * info.partSize;
        const data = file.read(
          start,
          Math.min(info.partSize, file.length - start),
        );
        const blocks = file.blocks
          ?.filter(
            (b) =>
              b * indexBlock >= start && b * indexBlock < start + data.length,
          )
          .slice(0, indexPerPart);
        parts[index] = await retry(() =>
          api(
            base + '/' + String(index + 1),
            'PUT',
            data,
            blocks?.length
              ? {
                  'x-bluewing-blocks': blocks.join(','),
                  'x-bluewing-head': String(
                    blocks.filter((b) => head.has(b)).length,
                  ),
                }
              : undefined,
          ),
        );
        done++;
        progress(
          'Uploading ' + String(Math.round((done / pieces) * 100)) + '%',
        );
      }
    } catch (error) {
      cursor = pieces;
      throw error;
    }
  };
  const tasks = await Promise.allSettled([next(), next(), next()]);
  try {
    const failed = tasks.find((task) => task.status === 'rejected');
    if (failed)
      throw failed.reason instanceof Error
        ? failed.reason
        : new Error('Upload failed');
    await retry(() => api(base + '/complete', 'POST', { parts }));
  } catch (error) {
    await api(base, 'DELETE').catch(() => {});
    throw error;
  } finally {
    progress('');
  }
}
