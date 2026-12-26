import { api, retry } from './api';
import { indexBlock, indexPerPart } from '../pdf/seek-index';

export interface Source {
  id: string;
  name: string;
  length: number;
  blocks?: number[];
  read: (offset: number, length: number) => Uint8Array;
}

/** A bounded number of in-flight parts works for both a File import and a
 * SQLite blob reader. Neither needs to duplicate the full PDF to upload. */
export async function uploadSource(
  projectPath: string,
  file: Source,
  progress: (status: string) => void,
) {
  const base = projectPath + '/assets/' + file.id;
  const info = await retry(() =>
    api<{ ready: boolean; partSize: number }>(base + '/start', 'POST', {
      name: file.name,
      bytes: file.length,
    }),
  );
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
              ? { 'x-bluewing-blocks': blocks.join(',') }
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
