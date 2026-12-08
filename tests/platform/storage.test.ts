import { companySizes } from '../../src/core/standard-sizes';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { NativeStorage } from '../../src/platform/storage';
import type { NativeInvoke } from '../../src/platform/storage';
import type { Statement } from '../../src/platform/storage-model';
import type { Project } from '../../src/core/types';
import { ProjectSession } from '../../src/core/session';
import { takeoffProject } from '../../src/core/takeoffs';

function fixture() {
  const database = new DatabaseSync(':memory:');
  const transactions: Statement[][] = [];
  const reads: { rowId: number; offset: number; length: number }[] = [];
  const snapshots = new Map<string, Uint8Array>();
  let fail = false;
  let failBackup = false;
  const backups: string[] = [];
  const call: NativeInvoke = <T>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    try {
      let result: unknown;
      if (command === 'database_backup') {
        if (failBackup) throw new Error('backup disk full');
        backups.push((args?.path as string | null) ?? 'test.backup.bluewing');
        result = backups.at(-1);
      }
      if (command === 'database_query') {
        const { sql, params } = args as { sql: string; params: string[] };
        result = database
          .prepare(sql)
          .all(...params)
          .map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([key, value]) => [
                key,
                value instanceof Uint8Array
                  ? { blob: Buffer.from(value).toString('base64') }
                  : value,
              ]),
            ),
          );
      }
      if (command === 'database_snapshot_blob') {
        const rowId = args?.rowId as number;
        const row = database
          .prepare('SELECT data FROM assets WHERE rowid=?')
          .get(rowId);
        if (!(row?.data instanceof Uint8Array)) throw new Error('Missing blob');
        const token = `stored-${String(rowId)}`;
        snapshots.set(token, row.data.slice());
        result = { token, length: row.data.length };
      }
      if (command === 'file_snapshot_read') {
        const { token, offset, length } = args as {
          token: string;
          offset: number;
          length: number;
        };
        reads.push({ rowId: Number(token.slice(7)), offset, length });
        const bytes = snapshots.get(token);
        if (!bytes) throw new Error('Missing snapshot');
        result = bytes.slice(offset, offset + length);
      }
      if (command === 'file_snapshot_release')
        snapshots.delete(args?.token as string);
      if (command === 'database_transaction') {
        const { statements } = args as { statements: Statement[] };
        transactions.push(statements);
        database.exec('BEGIN');
        try {
          for (const statement of statements) {
            const inserted = database
              .prepare(statement.sql)
              .run(
                ...statement.params.map((value) =>
                  typeof value === 'object' && value !== null
                    ? Buffer.from(value.blob, 'base64')
                    : typeof value === 'boolean'
                      ? Number(value)
                      : value,
                ),
              );
            if (statement.blob) {
              const bytes = snapshots.get(statement.blob.token);
              if (!bytes) throw new Error('Missing snapshot');
              database
                .prepare('UPDATE assets SET data=? WHERE rowid=?')
                .run(bytes, inserted.lastInsertRowid);
            }
          }
          if (fail) throw new Error('disk full');
          database.exec('COMMIT');
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      }
      return Promise.resolve(result as T);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  };
  return {
    storage: new NativeStorage(call),
    transactions,
    reads,
    snapshots,
    setFailure: (value: boolean) => {
      fail = value;
    },
    database,
    backups,
    setBackupFailure: (value: boolean) => {
      failBackup = value;
    },
  };
}
void test('SQLite stores independent takeoff ownership, shared page calibration and copy provenance through session saves', async () => {
  const { storage, database, setFailure } = fixture();
  await storage.open('takeoffs', true);
  const initial = project();
  initial.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'pdf',
    pageIndex: 0,
    width: 100,
    height: 100,
    calibration: { feetPerUnit: 1 },
  };
  initial.geometries.g = {
    id: 'g',
    name: 'Count',
    sheetId: 's',
    kind: 'count',
    points: [{ x: 1, y: 1 }],
  };
  await storage.initialize(initial);
  const session = new ProjectSession(initial, storage);
  await session.dispatch({
    ...session.observation,
    name: 'takeoff.create',
    payload: { id: 'co', name: 'CO 1', kind: 'change-order' },
  });
  const before = session.project;
  setFailure(true);
  await assert.rejects(
    session.dispatch({
      ...session.observation,
      name: 'takeoff.copyItems',
      takeoffId: 'co',
      payload: {
        sourceTakeoffId: 'main',
        geometryIds: ['g'],
        direction: 'deduct',
      },
    }),
  );
  assert.deepEqual(await storage.load(), before);
  setFailure(false);
  await session.dispatch({
    ...session.observation,
    name: 'takeoff.copyItems',
    takeoffId: 'co',
    payload: {
      sourceTakeoffId: 'main',
      geometryIds: ['g'],
      direction: 'deduct',
    },
  });
  const loaded = await storage.load();
  assert.deepEqual(loaded, session.project);
  assert.equal(Object.keys(takeoffProject(loaded, 'co').geometries).length, 1);
  assert.equal(loaded.takeoffs.co?.copies?.[0]?.sourceRevision, 1);
  assert.ok(loaded.takeoffs.co);
  assert.equal(loaded.sheets.s?.calibration?.feetPerUnit, 1);
  assert.equal(
    takeoffProject(loaded, 'co').sheets.s?.calibration?.feetPerUnit,
    1,
  );
  await session.dispatch({
    ...session.observation,
    name: 'takeoff.delete',
    payload: { id: 'co' },
  });
  await session.dispatch({ ...session.observation, name: 'history.undo' });
  assert.equal(
    Object.keys(takeoffProject(await storage.load(), 'co').geometries).length,
    1,
  );
  database.close();
});
const project = (): Project => ({
  takeoffs: {
    main: {
      id: 'main',
      name: 'Main',
      kind: 'main',
      owned: {},
    },
  },
  annotations: {},
  formatVersion: 10,
  allowSpecialOrderStuds: true,
  standardSizes: companySizes(),
  id: 'p',
  name: 'Test',
  revision: 0,
  sheets: {},
  geometries: {},
  groups: {},
  recipes: {},
  assignments: {},
});

void test('SQLite persists changed records only and rejects stale revisions atomically', async () => {
  const { storage, transactions, database } = fixture();
  await storage.open('test', true);
  const initial = project();
  await storage.initialize(initial);
  const next = structuredClone(initial);
  next.revision = 1;
  next.groups.g = { id: 'g', name: 'First', geometryIds: [] };
  await storage.save(initial, next);
  assert.deepEqual(await storage.load(), next);
  assert.equal(transactions.at(-1)?.length, 2);
  await assert.rejects(
    storage.save(initial, { ...next, name: 'Stale' }),
    /CHECK/,
  );
  assert.deepEqual(await storage.load(), next);
  await assert.rejects(storage.initialize(initial));
  database.close();
});

void test('SQLite branch checkpoints save beside the project and close with a merge', async () => {
  const { storage, database } = fixture();
  await storage.open('branches', true);
  const initial = project();
  await storage.initialize(initial);
  await storage.saveBranches([
    { name: 'framing', checkpoint: { name: 'framing' } },
    { name: 'other', checkpoint: { name: 'other' } },
  ]);
  assert.deepEqual(await storage.load(), initial);
  const next = { ...initial, revision: 1, name: 'Merged' };
  await storage.save(initial, next, [{ name: 'framing', checkpoint: null }]);
  // A rejected save keeps the checkpoint it would have deleted.
  await assert.rejects(
    storage.save(initial, { ...next, name: 'Stale' }, [
      { name: 'other', checkpoint: null },
    ]),
    /CHECK/,
  );
  database
    .prepare(
      "INSERT INTO records(collection,id,data) VALUES('branches','bad','{')",
    )
    .run();
  assert.deepEqual(await storage.loadBranches(), [{ name: 'other' }]);
  assert.deepEqual(await storage.load(), next);

  // A session restores saved branch work onto the reopened project.
  await storage.saveBranches([{ name: 'other', checkpoint: null }]);
  const session = new ProjectSession(next, storage);
  await session.dispatch({
    ...session.observation,
    name: 'branch.start',
    payload: { name: 'agent' },
  });
  await session.dispatch({
    projectId: next.id,
    expectedRevision: 0,
    name: 'project.rename',
    payload: { name: 'From branch' },
    branch: 'agent',
  });
  await session.flushBranches();
  const reopened = new ProjectSession(await storage.load(), storage);
  reopened.restoreBranches(await storage.loadBranches());
  await reopened.dispatch({
    projectId: next.id,
    expectedRevision: 1,
    name: 'branch.merge',
    branch: 'agent',
  });
  assert.equal((await storage.load()).name, 'From branch');
  assert.deepEqual(await storage.loadBranches(), []);
  database.close();
});

void test('project-only category colors survive SQLite reopen and extension removal', async () => {
  const { storage, database } = fixture();
  await storage.open('categories', true);
  const initial = project();
  await storage.initialize(initial);
  const next = {
    ...initial,
    revision: 1,
    categoryColors: { Special: '#8236DC' },
  };
  await storage.save(initial, next);
  assert.deepEqual(await storage.load(), next);
  const removed = { ...initial, revision: 2 };
  await storage.save(next, removed);
  assert.deepEqual(await storage.load(), removed);
  database.close();
});

void test('combined 3D sheet alignment persists and clears without format migration', async () => {
  const { storage, database } = fixture();
  await storage.open('alignment', true);
  const initial = project();
  await storage.initialize(initial);
  const next: Project = {
    ...initial,
    revision: 1,
    sheets: {
      s: {
        id: 's',
        name: 'Sheet',
        assetId: 'pdf',
        pageIndex: 0,
        width: 100,
        height: 100,
        combined3dAlignment: {
          offset: { x: 3.25, y: -4.5 },
          rotation: Math.PI / 3,
        },
      },
    },
  };
  await storage.save(initial, next);
  assert.deepEqual(await storage.load(), next);
  const cleared = structuredClone(next);
  cleared.revision++;
  delete cleared.sheets.s?.combined3dAlignment;
  await storage.save(next, cleared);
  assert.deepEqual(await storage.load(), cleared);
  database.close();
});

void test('PDF bytes and sheet annotations roll back together and survive retry', async () => {
  const { storage, transactions, setFailure, database } = fixture();
  await storage.open('test', true);
  const initial = project();
  await storage.initialize(initial);
  const bytes = new Uint8Array([0, 255, 128]);
  storage.stageAsset({ id: 'pdf', name: 'plan.pdf', data: bytes });
  bytes[0] = 99;
  const next: Project = {
    ...initial,
    revision: 1,
    annotations: {
      a: {
        id: 'a',
        kind: 'freehand',
        sheetId: 's',
        points: [
          { x: 2, y: 3 },
          { x: 5, y: 9 },
        ],
        author: 'user',
        createdAt: '2026-11-18T00:00:00.000Z',
      },
    },
    sheets: {
      s: {
        id: 's',
        name: 'Sheet',
        assetId: 'pdf',
        pageIndex: 0,
        width: 100,
        height: 100,
      },
    },
  };
  setFailure(true);
  await assert.rejects(storage.save(initial, next), /disk full/);
  assert.deepEqual(await storage.load(), initial);
  await assert.rejects(storage.readAsset('pdf'), /Missing/);
  setFailure(false);
  await storage.save(initial, next);
  assert.deepEqual((await storage.load()).annotations, next.annotations);
  assert.deepEqual(
    await storage.readAsset('pdf'),
    new Uint8Array([0, 255, 128]),
  );
  await storage.save(next, { ...next, revision: 2, name: 'Renamed' });
  assert.equal(transactions.at(-1)?.length, 1);
  database.close();
});

void test('assembly fields save atomically and survive reopen', async () => {
  const { storage, database, setFailure } = fixture();
  await storage.open('assemblies', true);
  const initial = project();
  await storage.initialize(initial);
  assert.equal((await storage.load()).formatVersion, 10);
  const next: Project = {
    ...initial,
    revision: 1,
    recipes: {
      header: {
        id: 'header',
        name: 'Project header',
        reference: '5/A6.2',
        category: 'Framing',
        librarySource: { id: 'global', name: 'Source' },
        geometryKinds: ['count'],
        inputs: [{ name: 'width', type: 'number', unit: 'ft' }],
        outputs: [
          {
            id: 'p',
            name: 'Header',
            materialId: 'specified-track',
            unit: 'ea',
            formula: 'count * 2',
            allowance: { wastePercent: 0 },
            piece: {
              role: 'Header',
              cutLength: { formula: 'width', unit: 'ft' },
            },
          },
        ],
      },
    },
  };
  setFailure(true);
  await assert.rejects(storage.save(initial, next), /disk full/);
  assert.deepEqual(await storage.load(), initial);
  setFailure(false);
  await storage.save(initial, next);
  assert.deepEqual(await storage.load(), next);
  assert.equal(
    database.prepare('SELECT format_version FROM project').get()
      ?.format_version,
    10,
  );
  database.close();
});

void test('old project formats are rejected without changing the saved file', async () => {
  const { storage, database, backups } = fixture();
  await storage.open('unsupported', true);
  await storage.initialize(project());
  for (const version of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    database.prepare('UPDATE project SET format_version=?').run(version);
    await assert.rejects(storage.load(), /format|version/i);
    assert.equal(
      database.prepare('SELECT format_version FROM project').get()
        ?.format_version,
      version,
    );
  }
  assert.deepEqual(backups, []);
  database.close();
});

void test('extensions survive reopen and backups run only when requested', async () => {
  const { storage, database, backups, setBackupFailure } = fixture();
  await storage.open('detailed', true);
  const initial = project();
  await storage.initialize(initial);
  const next: Project = {
    ...initial,
    revision: 1,
    review: { snippets: {}, marks: {} },
  };
  setBackupFailure(true);
  await storage.save(initial, next);
  assert.deepEqual(backups, []);
  assert.deepEqual(await storage.load(), next);
  await assert.rejects(storage.backup('recovery.bluewing'), /backup disk full/);
  assert.deepEqual(await storage.load(), next);
  setBackupFailure(false);
  assert.equal(await storage.backup('recovery.bluewing'), 'recovery.bluewing');
  assert.equal(await storage.backup(), 'test.backup.bluewing');
  assert.deepEqual(backups, ['recovery.bluewing', 'test.backup.bluewing']);
  database.close();
});

void test('native snapshots insert with project metadata atomically without base64 payloads', async () => {
  const { storage, database, snapshots, transactions, setFailure } = fixture();
  await storage.open('snapshot', true);
  const initial = project();
  await storage.initialize(initial);
  const source = new Uint8Array([1, 2, 3, 255]);
  snapshots.set('source-token', source.slice());
  storage.stageAsset({
    id: 'snapshot-asset',
    name: 'plan.pdf',
    data: new Uint8Array(),
    nativeSource: { token: 'source-token', length: 4 },
  });
  source.fill(0);
  const next = { ...initial, revision: 1, name: 'Imported' };
  setFailure(true);
  await assert.rejects(storage.save(initial, next), /disk full/);
  assert.deepEqual(await storage.load(), initial);
  await assert.rejects(storage.readAsset('snapshot-asset'), /Missing/);
  setFailure(false);
  await storage.save(initial, next);
  assert.deepEqual(
    await storage.readAsset('snapshot-asset'),
    new Uint8Array([1, 2, 3, 255]),
  );
  const write = transactions.at(-1)?.find((statement) => statement.blob);
  assert.equal(write?.blob?.token, 'source-token');
  assert.deepEqual(write.params, ['snapshot-asset', 'plan.pdf', 4]);
  assert.deepEqual(await storage.load(), next);
  database.close();
});

void test('native asset readers stream from immutable snapshots and release them', async () => {
  const { storage, database, reads, snapshots } = fixture();
  await storage.open('ranges', true);
  const initial = project();
  await storage.initialize(initial);
  storage.stageAsset({
    id: 'pdf',
    name: 'plan.pdf',
    data: new Uint8Array([10, 20, 30, 40, 50, 60]),
  });
  await storage.save(initial, { ...initial, revision: 1 });
  const range = await storage.openAsset('pdf');
  assert.equal(range.length, 6);
  assert.deepEqual(reads, []);
  assert.equal(snapshots.size, 1);
  database
    .prepare('UPDATE assets SET data=? WHERE id=?')
    .run(new Uint8Array([0]), 'pdf');
  assert.deepEqual(await range.read(4, 2), new Uint8Array([50, 60]));
  assert.deepEqual(await range.read(1, 3), new Uint8Array([20, 30, 40]));
  assert.deepEqual(await range.read(4, 2), new Uint8Array([50, 60]));
  assert.deepEqual(
    reads.map(({ offset, length }) => [offset, length]),
    [
      [4, 2],
      [1, 3],
      [4, 2],
    ],
  );
  await assert.rejects(range.read(6, 1), /outside/);
  assert.equal(reads.length, 3);
  await range.close?.();
  assert.equal(snapshots.size, 0);
  await assert.rejects(range.read(0, 1), /Missing snapshot/);
  database.close();
});

void test('SQLite notes saves and clearing are atomic and survive reopen', async () => {
  const { storage, database, setFailure } = fixture();
  await storage.open('notes', true);
  const initial = project();
  await storage.initialize(initial);
  const next: Project = {
    ...initial,
    notes: '# 😀\nA101 detail.*',
    revision: 1,
  };
  setFailure(true);
  await assert.rejects(storage.save(initial, next), /disk full/);
  assert.deepEqual(await storage.load(), initial);
  setFailure(false);
  await storage.save(initial, next);
  await storage.close();
  await storage.open('notes', false);
  assert.deepEqual(await storage.load(), next);
  await assert.rejects(
    storage.save(initial, { ...next, notes: 'Stale' }),
    /CHECK/,
  );
  assert.deepEqual(await storage.load(), next);
  const cleared = { ...next, revision: 2 };
  delete cleared.notes;
  await storage.save(next, cleared);
  await storage.close();
  await storage.open('notes', false);
  assert.deepEqual(await storage.load(), cleared);
  database.close();
});
