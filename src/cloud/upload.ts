import { api, CloudError } from './api';
import { partSize } from './protocol';
import { partBlocks } from '../pdf/seek-index';

export interface Source {
  id: string;
  name: string;
  length: number;
  blocks?: number[];
  read: (offset: number, length: number) => Uint8Array;
}

/** Compare every byte before skipping the upload. Web Crypto works on one
 * 8 MiB part at a time, including for imported desktop SQLite files. */
async function lookup(
  file: Source,
  progress: (status: string) => void,
  signal: AbortSignal,
) {
  let hashes = '';
  try {
    for (let offset = 0; offset < file.length; offset += partSize) {
      signal.throwIfAborted();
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

// Keep completed parts through a brief outage. Wait up to a minute for the
// server to answer. A cheap probe goes first, so a part is only sent again once
// the server responds, and at most three more times.
async function retryUpload<T>(
  signal: AbortSignal,
  action: () => Promise<T>,
  probe?: () => Promise<unknown>,
) {
  let until = 0;
  let sent = 0;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      if (attempt && probe) {
        await probe();
        until = 0;
        signal.throwIfAborted();
      }
      sent++;
      return await action();
    } catch (error) {
      // Rate limits last a minute. Surface the server's retry guidance to
      // the editor instead of replaying a large upload twice within a second.
      if (error instanceof CloudError && error.status < 500) throw error;
      signal.throwIfAborted();
      until ||= Date.now() + 60_000;
      const remaining = until - Date.now();
      if (remaining <= 0 || (probe && sent > 3)) throw error;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(
          finish,
          Math.min(remaining, 10_000, 350 * 3 ** attempt),
        );
        signal.addEventListener('abort', finish);
      });
    }
  }
}

/** A bounded number of in-flight parts works for both a File import and a
 * SQLite blob reader. Neither needs to duplicate the full PDF to upload. */
export async function uploadSource(
  projectPath: string,
  file: Source,
  progress: (status: string) => void,
  stop = new AbortController(),
) {
  const { signal } = stop;
  const base = projectPath + '/assets/' + file.id;
  const partHashes = await lookup(file, progress, signal);
  // Repeating this returns the same upload, so it also probes the server.
  const begin = () =>
    api<{ ready: boolean; partSize: number }>(base + '/start', 'POST', {
      name: file.name,
      bytes: file.length,
      partHashes,
    });
  const info = await retryUpload(signal, begin);
  const retry = <T>(action: () => Promise<T>) =>
    retryUpload(signal, action, begin);
  if (info.ready) return;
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
        const { head, pages } = partBlocks(
          file.blocks ?? [],
          start,
          data.length,
        );
        parts[index] = await retry(() =>
          api(base + '/' + String(index + 1), 'PUT', data, {
            // Earlier servers accept 32 blocks here and ignore the other header.
            ...(head.length ? { 'x-bluewing-blocks': head.join(',') } : {}),
            ...(pages.length ? { 'x-bluewing-pages': pages.join(',') } : {}),
          }),
        );
        done++;
        progress(
          'Uploading ' + String(Math.round((done / pieces) * 100)) + '%',
        );
      }
    } catch (error) {
      stop.abort(error);
      throw error;
    }
  };
  await Promise.allSettled([next(), next(), next()]);
  try {
    signal.throwIfAborted();
    await retryUpload(signal, () => api(base + '/complete', 'POST', { parts }));
  } catch (error) {
    await api(base, 'DELETE').catch(() => {});
    throw error;
  } finally {
    progress('');
  }
}
