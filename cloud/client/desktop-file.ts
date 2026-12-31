import type { PdfRuntimeModule } from '@embedpdf/engine-runtime';
import { api, retry } from '../../src/cloud/api';
import { projectLimit, projectLines } from '../../src/cloud/project-stream';
import { uploadSource } from '../../src/cloud/upload';
import { validateProject } from '../../src/core/commands';
import { customFile } from '../../src/pdf/file-access';
import { observeDirectory, smallFile } from '../../src/pdf/seek-index';
import { collections } from '../../src/platform/storage-model';

type Progress = (status: string) => void;
/** A .bluewing file, opened read only by the browser's SQLite or by Node's. */
export interface DesktopFile {
  rows(sql: string, ...values: string[]): Record<string, unknown>[];
  /** Holds one PDF until it is closed. A view may move when memory grows. */
  source(
    id: string,
    length: number,
  ): {
    view: (offset: number, length: number) => Uint8Array;
    close: () => void;
  };
}

// The SQLite row stays pinned through the upload. Discover useful ranges
// without allocating another copy of a large plan.
async function directory(
  length: number,
  read: (offset: number, n: number) => Uint8Array,
  pages: number[],
  open: () => Promise<PdfRuntimeModule>,
) {
  if (length <= smallFile) return [];
  try {
    const runtime = await open();
    const map = observeDirectory(read);
    const { document: doc, release } = customFile(runtime, length, map.read);
    if (!doc) {
      release();
      return [];
    }
    map.pages();
    const box = runtime.mem.alloc(48);
    try {
      if (box)
        for (const index of pages)
          runtime.fn.EPDF_GetPageBoxByIndex(doc, index, 0, box);
      return map.finish();
    } finally {
      if (box) runtime.mem.free(box);
      runtime.fn.FPDF_CloseDocument(doc);
      release();
    }
  } catch {
    return [];
  }
}

function readProject(file: DesktopFile) {
  if (file.rows('PRAGMA user_version')[0]?.user_version !== 1)
    throw new Error('Select a current Bluewing project file.');
  for (const table of ['project', 'records', 'assets']) {
    const [found] = file.rows(
      'SELECT type FROM sqlite_schema WHERE name=?',
      table,
    );
    if (found?.type !== 'table') throw new Error('Invalid Bluewing database');
  }
  const [row] = file.rows(
    'SELECT name,format_version FROM project WHERE slot=1',
  );
  if (!row || typeof row.name !== 'string')
    throw new Error('The project is empty');
  const result: Record<string, unknown> = {
    id: crypto.randomUUID(),
    name: row.name,
    revision: 0,
    formatVersion: row.format_version,
  };
  for (const kind of [...collections, 'extensions']) {
    const records = file.rows(
      'SELECT id,data FROM records WHERE collection=? ORDER BY rowid',
      kind,
    );
    const entries = records.map((r) => {
      if (typeof r.id !== 'string' || typeof r.data !== 'string')
        throw new Error('Invalid Bluewing record');
      return [r.id, JSON.parse(r.data) as unknown] as const;
    });
    if (kind !== 'extensions') result[kind] = Object.fromEntries(entries);
    else
      for (const [id, value] of entries) {
        if (
          ![
            'construction',
            'review',
            'standardSizes',
            'allowSpecialOrderStuds',
            'notes',
            'categoryColors',
          ].includes(id)
        )
          throw new Error('This project contains unsupported fields.');
        result[id] = value;
      }
  }
  validateProject(result);
  return result;
}

/** Create an online project from a desktop file and its PDFs. */
export async function importDesktopFile(
  file: DesktopFile,
  runtime: () => Promise<PdfRuntimeModule>,
  progress: Progress,
) {
  const project = readProject(file);
  // Check before uploading what may be hundreds of megabytes of PDFs.
  let size = 0;
  for (const line of projectLines(project)) size += line.length;
  if (size > projectLimit)
    throw new Error(
      `This takeoff is ${(size / 1e6).toFixed(1)} MB without its PDFs. The online limit is ${String(projectLimit / 1e6)} MB. Split the project and import each part.`,
    );
  const path = 'imports/' + project.id;
  const assets = new Map<
    string,
    { key: string; name: string; length: number }
  >();
  for (const sheet of Object.values(project.sheets)) {
    const original = sheet.assetId;
    let entry = assets.get(original);
    if (!entry) {
      const [row] = file.rows(
        'SELECT name,length(data) AS bytes FROM assets WHERE id=?',
        original,
      );
      if (
        !row ||
        typeof row.name !== 'string' ||
        typeof row.bytes !== 'number' ||
        row.bytes <= 0
      )
        throw new Error('Missing source PDF for ' + sheet.name);
      entry = { key: crypto.randomUUID(), name: row.name, length: row.bytes };
      assets.set(original, entry);
    }
    sheet.assetId = entry.key;
  }
  await retry(() => api(path, 'POST', { name: project.name, begin: true }));
  try {
    for (const [original, { key, name, length }] of assets) {
      const { view, close } = file.source(original, length);
      try {
        const pages = Object.values(project.sheets)
          .filter((s) => s.assetId === key)
          .map((s) => s.pageIndex);
        await uploadSource(
          'projects/' + project.id,
          {
            id: key,
            name,
            length,
            blocks: await directory(length, view, pages, runtime),
            read: (offset, count) => view(offset, count).slice(),
          },
          (status) => {
            if (status) progress(name + ' · ' + status);
          },
        );
      } finally {
        close();
      }
    }
    progress('Saving project…');
    const takeoff = new Blob(
      Array.from(projectLines(project), (line) => line + '\n'),
      { type: 'application/x-ndjson' },
    );
    return await retry(() =>
      api<{ id: string; name: string }>(path, 'POST', takeoff),
    );
  } catch (error) {
    await retry(() => api(path, 'DELETE')).catch(() => {});
    throw error;
  }
}
