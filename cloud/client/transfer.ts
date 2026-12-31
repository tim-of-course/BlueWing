import init, {
  type Database,
  type SAHPoolUtil,
  type Sqlite3Static,
} from '@sqlite.org/sqlite-wasm';
import { bindMember, request } from '../../src/cloud/api';
import { openProject } from '../../src/cloud/open-project';
import { createPdfRuntime } from '@embedpdf/engine-runtime';
import wasmUrl from '@embedpdf/engine-runtime-wasm32/embedpdf.wasm?url';
import { validateProject } from '../../src/core/commands';
import {
  projectSchemaSql,
  recordChanges,
} from '../../src/platform/storage-model';
import { importDesktopFile } from './desktop-file';

const filename = '/transfer.bluewing';
const progress = (status: string) => {
  postMessage({ status });
};

let runtime: ReturnType<typeof createPdfRuntime> | undefined;
const openRuntime = () =>
  (runtime ??= createPdfRuntime({ prefer: 'wasm', wasmUrl }).then((module) => {
    module.fn.EPDF_InitThread();
    return module;
  }));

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
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const imported = await importDesktopFile(
      {
        rows: (sql, ...values) =>
          db.selectObjects(sql, values.length ? values : undefined),
        // Hold one row while R2 accepts its parts. Re-running substr() can read
        // the complete blob again on every part in SQLite.
        source(id, length) {
          const query = db.prepare('SELECT data FROM assets WHERE id=?');
          try {
            if (!query.bind([id]).step() || !query.pointer)
              throw new Error('Missing source PDF');
            const pointer = sqlite.capi.sqlite3_column_blob(query.pointer, 0);
            if (
              !pointer ||
              sqlite.capi.sqlite3_column_bytes(query.pointer, 0) !== length
            )
              throw new Error('Cannot read a source PDF');
            return {
              view: (offset, count) =>
                sqlite.wasm
                  .heap8u()
                  .subarray(pointer + offset, pointer + offset + count),
              close: () => {
                query.finalize();
              },
            };
          } catch (error) {
            query.finalize();
            throw error;
          }
        },
      },
      openRuntime,
      progress,
    );
    return { imported };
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
  const { snapshot } = await openProject(
    revision === undefined ? path : path + '/versions/' + String(revision),
  );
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
