import init, {
  type Database,
  type SAHPoolUtil,
  type Sqlite3Static,
} from '@sqlite.org/sqlite-wasm';
import { api, bindMember, request, retry } from '../../src/cloud/api';
import { uploadSource } from '../../src/cloud/upload';
import { createPdfRuntime } from '@embedpdf/engine-runtime';
import wasmUrl from '@embedpdf/engine-runtime-wasm32/embedpdf.wasm?url';
import { customFile } from '../../src/pdf/file-access';
import { observeDirectory, smallFile } from '../../src/pdf/seek-index';
import type { ProjectSync } from '../../src/cloud/protocol';
import { projectLimit, projectLines } from '../../src/cloud/project-stream';
import { validateProject } from '../../src/core/commands';
import {
  collections,
  projectSchemaSql,
  recordChanges,
} from '../../src/platform/storage-model';

const filename = '/transfer.bluewing';
const progress = (status: string) => {
  postMessage({ status });
};

// The SQLite row stays pinned through the upload. Discover useful ranges
// without allocating another copy of a large plan in the transfer worker.
let reader: ReturnType<typeof createPdfRuntime> | undefined;
async function directory(
  length: number,
  read: (offset: number, n: number) => Uint8Array,
  pages: number[],
) {
  if (length <= smallFile) return [];
  try {
    reader ??= createPdfRuntime({ prefer: 'wasm', wasmUrl }).then((runtime) => {
      runtime.fn.EPDF_InitThread();
      return runtime;
    });
    const runtime = await reader;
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

function readProject(db: Database) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  if (db.selectValue('PRAGMA user_version') !== 1)
    throw new Error('Select a current Bluewing project file.');
  for (const table of ['project', 'records', 'assets']) {
    if (
      db.selectValue('SELECT type FROM sqlite_schema WHERE name=?', [table]) !==
      'table'
    )
      throw new Error('Invalid Bluewing database');
  }
  const row = db.selectObject(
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
    const records = db.selectObjects(
      'SELECT id,data FROM records WHERE collection=? ORDER BY rowid',
      [kind],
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

async function importFile(
  pool: SAHPoolUtil,
  sqlite: Sqlite3Static,
  file: File,
) {
  progress('Reading project…');
  const reader = file.stream().getReader();
  await pool.importDb(filename, async () => {
    const chunk = await reader.read();
    return chunk.done ? undefined : chunk.value;
  });
  const db = new pool.OpfsSAHPoolDb(filename);
  try {
    const project = readProject(db);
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
        const row = db.selectObject(
          'SELECT name,length(data) AS bytes FROM assets WHERE id=?',
          [original],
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
        // Hold one row while R2 accepts its parts. Re-running substr() can read
        // the complete blob again on every part in SQLite.
        const query = db.prepare('SELECT data FROM assets WHERE id=?');
        try {
          if (!query.bind([original]).step() || !query.pointer)
            throw new Error('Missing ' + name);
          const pointer = sqlite.capi.sqlite3_column_blob(query.pointer, 0);
          if (
            !pointer ||
            sqlite.capi.sqlite3_column_bytes(query.pointer, 0) !== length
          )
            throw new Error('Cannot read ' + name);
          const read = (offset: number, count: number) =>
            sqlite.wasm
              .heap8u()
              .subarray(pointer + offset, pointer + offset + count);
          const pages = Object.values(project.sheets)
            .filter((s) => s.assetId === key)
            .map((s) => s.pageIndex);
          const blocks = await directory(length, read, pages);
          await uploadSource(
            'projects/' + project.id,
            {
              id: key,
              name,
              length,
              blocks,
              read(offset, count) {
                return sqlite.wasm
                  .heap8u()
                  .slice(pointer + offset, pointer + offset + count);
              },
            },
            (status) => {
              if (status) progress(name + ' · ' + status);
            },
          );
        } finally {
          query.finalize();
        }
      }
      progress('Saving project…');
      const takeoff = new Blob(
        Array.from(projectLines(project), (line) => line + '\n'),
        { type: 'application/x-ndjson' },
      );
      const receipt = await retry(() =>
        api<{ id: string; name: string }>(path, 'POST', takeoff),
      );
      return { imported: receipt };
    } catch (error) {
      await retry(() => api(path, 'DELETE')).catch(() => {});
      throw error;
    }
  } finally {
    db.close();
  }
}

async function insertSource(
  db: Database,
  sqlite: Sqlite3Static,
  key: string,
  response: Response,
) {
  const name = response.headers
    .get('content-disposition')
    ?.split("filename*=UTF-8''")[1];
  const size = Number(response.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size <= 0 || !response.body)
    throw new Error('Cannot download this source PDF');
  const insert = db.prepare('INSERT INTO assets(id,name,data) VALUES(?,?,?)');
  const { wasm, capi } = sqlite;
  try {
    const address = wasm.alloc(size);
    try {
      const input = response.body.getReader();
      let cursor = 0;
      for (;;) {
        const chunk = await input.read();
        if (chunk.done) break;
        if (cursor + chunk.value.length > size)
          throw new Error('Unexpected source length');
        wasm.heap8u().set(chunk.value, address + cursor);
        cursor += chunk.value.length;
      }
      if (cursor !== size) throw new Error('Incomplete source PDF');
      insert
        .bind(1, key)
        .bind(2, name ? decodeURIComponent(name) : key + '.pdf');
      if (
        !insert.pointer ||
        capi.sqlite3_bind_blob(
          insert.pointer,
          3,
          address,
          size,
          capi.SQLITE_STATIC,
        ) !== 0
      )
        throw new Error('Could not store the PDF');
      insert.step();
    } finally {
      // SQLITE_STATIC keeps the pointer until the statement is finalized.
      insert.finalize();
      wasm.dealloc(address);
    }
  } finally {
    if (insert.pointer) insert.finalize();
  }
}

function download(db: Database, name: string) {
  // This pinned SQLite build includes the read-only view of the database
  // pages. Build bounded Blob parts instead of allocating another DB-sized array.
  const pages = db.prepare('SELECT pgno,data FROM sqlite_dbpage ORDER BY pgno');
  const count = db.selectValue('PRAGMA page_count');
  let next = 1;
  const blobs: Blob[] = [];
  const part: BlobPart[] = [];
  try {
    while (pages.step()) {
      if (pages.get(0) !== next++) throw new Error('Missing database page');
      const page = pages.getBlob(1);
      if (!page) throw new Error('Could not read database page');
      part.push(page as Uint8Array<ArrayBuffer>);
      if (part.length === 128) {
        blobs.push(new Blob(part));
        part.length = 0;
      }
    }
    if (next - 1 !== count) throw new Error('Incomplete project database');
    if (part.length) blobs.push(new Blob(part));
    return new File(blobs, name.replace(/[\\/:*?"<>|]/g, '-') + '.bluewing', {
      type: 'application/octet-stream',
    });
  } finally {
    pages.finalize();
  }
}
async function exportFile(
  pool: SAHPoolUtil,
  sqlite: Sqlite3Static,
  id: string,
  revision?: number,
) {
  progress('Reading saved estimate…');
  const path = 'projects/' + encodeURIComponent(id);
  const { snapshot } = await api<ProjectSync>(
    revision === undefined ? path : path + '/versions/' + String(revision),
  );
  if (!snapshot) throw new Error('Could not open this project');
  if (revision !== undefined && snapshot.revision !== revision)
    throw new Error('Wrong revision returned');
  validateProject(snapshot);
  const db = new pool.OpfsSAHPoolDb(filename);
  try {
    db.exec('PRAGMA page_size=65536');
    for (const statement of projectSchemaSql) db.exec(statement);
    db.exec('BEGIN');
    db.exec(
      'INSERT INTO project(slot,id,name,revision,format_version) VALUES(1,?,?,?,?)',
      {
        bind: [
          snapshot.id,
          snapshot.name,
          snapshot.revision,
          snapshot.formatVersion,
        ],
      },
    );
    for (const { collection, id: key, value } of recordChanges(
      undefined,
      snapshot,
    )) {
      if (value !== undefined)
        db.exec('INSERT INTO records(collection,id,data) VALUES(?,?,?)', {
          bind: [collection, key, JSON.stringify(value)],
        });
    }
    const ids = new Set(Object.values(snapshot.sheets).map((s) => s.assetId));
    let index = 0;
    for (const key of ids) {
      progress(`Downloading PDF ${String(++index)} of ${String(ids.size)}…`);
      const response = await request(
        path + '/assets/' + encodeURIComponent(key),
      );
      await insertSource(db, sqlite, key, response);
    }
    db.exec('COMMIT');
    progress('Preparing download…');
    return {
      file: download(
        db,
        snapshot.name +
          (revision === undefined ? '' : ' · r' + String(revision)),
      ),
    };
  } finally {
    db.close();
  }
}

globalThis.onmessage = (
  event: MessageEvent<
    ({ file: File } | { id: string; revision?: number }) & { memberId: string }
  >,
) => {
  const operation = async () => {
    bindMember(event.data.memberId);
    const sqlite = await init();
    const pool = await sqlite.installOpfsSAHPoolVfs({
      directory: 'bluewing-transfer-' + crypto.randomUUID(),
      initialCapacity: 3,
    });
    try {
      return 'file' in event.data
        ? await importFile(pool, sqlite, event.data.file)
        : await exportFile(pool, sqlite, event.data.id, event.data.revision);
    } finally {
      await pool.removeVfs();
    }
  };
  void operation().then(
    (value) => {
      postMessage(value);
    },
    (error: unknown) => {
      postMessage({
        error:
          error instanceof Error ? error.message : 'Project transfer failed',
      });
    },
  );
};
