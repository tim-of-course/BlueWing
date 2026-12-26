import { validateProject } from '../core/commands';
import type { BranchWrite, PersistencePort, Project } from '../core/types';
import {
  StagedStorage,
  branchCollection,
  checkSave,
  collections,
  metadata,
  recordChanges,
} from './storage-model';
import type { Asset, ProjectStorage } from './storage-model';

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => {
      resolve(operation.result);
    };
    operation.onerror = () => {
      reject(operation.error ?? new Error('IndexedDB request failed'));
    };
  });
}
function completion(transaction: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };
    transaction.onabort = () => {
      reject(transaction.error ?? new Error('Storage transaction aborted'));
    };
    transaction.onerror = () => {
      /* onabort reports transaction failure. */
    };
  });
  // A request can fail before the caller reaches its await of this promise.
  void done.catch(() => undefined);
  return done;
}

async function abort(transaction: IDBTransaction, done: Promise<void>) {
  if (transaction.error === null) {
    try {
      transaction.abort();
    } catch {
      /* The transaction has already finished. */
    }
  }
  await done.catch(() => undefined);
}

interface StoredMetadata {
  project?: ReturnType<typeof metadata>;
}

export class BrowserStorage extends StagedStorage implements ProjectStorage {
  get acceptsFrozenProjects() {
    return this.save === BrowserStorage.prototype.save;
  }
  private database: IDBDatabase | undefined;
  private path = '';
  async open(path: string, create: boolean): Promise<void> {
    if (this.database) throw new Error('Close the current project first');
    const opening = indexedDB.open('bluewing-development', 1);
    opening.onupgradeneeded = () => {
      for (const store of ['projects', 'records', 'assets'])
        opening.result.createObjectStore(store);
    };
    const database = await request(opening);
    try {
      const transaction = database.transaction('projects', 'readwrite');
      const done = completion(transaction);
      try {
        const store = transaction.objectStore('projects');
        const existing: unknown = await request(store.get(path));
        if (create) {
          if (existing !== undefined) throw new Error('Project already exists');
          await request(store.add({}, path));
        } else if (existing === undefined)
          throw new Error('Project does not exist');
        await done;
      } catch (error) {
        await abort(transaction, done);
        throw error;
      }
    } catch (error) {
      database.close();
      throw error;
    }
    this.database = database;
    this.path = path;
  }
  private transaction(
    mode: IDBTransactionMode,
    stores: string[] = ['projects', 'records'],
  ): IDBTransaction {
    if (!this.database) throw new Error('No open project');
    return this.database.transaction(stores, mode);
  }
  async load(): Promise<Project> {
    const transaction = this.transaction('readonly');
    const done = completion(transaction);
    const stored = (await request(
      transaction.objectStore('projects').get(this.path),
    )) as StoredMetadata;
    const project: Record<string, unknown> = { ...stored.project };
    for (const collection of collections) {
      const range = IDBKeyRange.bound(
        [this.path, collection, ''],
        [this.path, collection, []],
      );
      const records = (await request(
        transaction.objectStore('records').getAll(range),
      )) as { id: string }[];
      project[collection] = Object.fromEntries(
        records.map((record) => [record.id, record]),
      );
    }
    for (const key of [
      'construction',
      'review',
      'categoryColors',
      'notes',
      'standardSizes',
      'allowSpecialOrderStuds',
    ]) {
      const value: unknown = await request(
        transaction.objectStore('records').get([this.path, 'extensions', key]),
      );
      if (value !== undefined) project[key] = value;
    }
    await done;
    validateProject(project);
    return project;
  }
  async loadBranches(): Promise<unknown[]> {
    const transaction = this.transaction('readonly', ['records']);
    const done = completion(transaction);
    const rows = (await request(
      transaction
        .objectStore('records')
        .getAll(
          IDBKeyRange.bound(
            [this.path, branchCollection, ''],
            [this.path, branchCollection, []],
          ),
        ),
    )) as unknown[];
    await done;
    return rows;
  }
  private writeBranches(records: IDBObjectStore, writes: BranchWrite[]) {
    return writes.map(({ name, checkpoint }) => {
      const key = [this.path, branchCollection, name];
      return checkpoint === null
        ? request(records.delete(key))
        : request(records.put(checkpoint, key));
    });
  }
  async saveBranches(writes: BranchWrite[]): Promise<void> {
    if (!writes.length) return;
    const transaction = this.transaction('readwrite', ['records']);
    const done = completion(transaction);
    try {
      await Promise.all(
        this.writeBranches(transaction.objectStore('records'), writes),
      );
      await done;
    } catch (error) {
      await abort(transaction, done);
      throw error;
    }
  }
  private async persist(
    previous: Project | undefined,
    next: Project,
    branches: BranchWrite[] = [],
    persistence?: PersistencePort,
  ): Promise<void> {
    const transaction = this.transaction(
      'readwrite',
      this.staged.size ? ['projects', 'records', 'assets'] : undefined,
    );
    const done = completion(transaction);
    try {
      const projects = transaction.objectStore('projects');
      const stored = (await request(projects.get(this.path))) as StoredMetadata;
      if (
        previous
          ? stored.project?.id !== previous.id ||
            stored.project.revision !== previous.revision
          : stored.project !== undefined
      )
        throw new Error(
          previous
            ? 'Project revision conflict; reload the project'
            : 'Project already initialized',
        );
      const pending: Promise<unknown>[] = [
        request(projects.put({ project: metadata(next) }, this.path)),
      ];
      const records = transaction.objectStore('records');
      for (const change of recordChanges(previous, next, persistence)) {
        const key = [this.path, change.collection, change.id];
        pending.push(
          change.value === undefined
            ? request(records.delete(key))
            : request(records.put(change.value, key)),
        );
      }
      pending.push(...this.writeBranches(records, branches));
      for (const asset of this.staged.values())
        pending.push(
          request(
            transaction.objectStore('assets').add(asset, [this.path, asset.id]),
          ),
        );
      await Promise.all(pending);
      await done;
      this.discardStagedAssets();
    } catch (error) {
      await abort(transaction, done);
      throw error;
    }
  }
  initialize(project: Project): Promise<void> {
    validateProject(project);
    return this.persist(undefined, project);
  }
  save(
    previous: Project,
    next: Project,
    branches?: BranchWrite[],
  ): Promise<void> {
    const persistence =
      this.save === BrowserStorage.prototype.save ? this : undefined;
    checkSave(previous, next, persistence);
    return this.persist(previous, next, branches, persistence);
  }
  async readAsset(id: string): Promise<Uint8Array> {
    const transaction = this.transaction('readonly', ['assets']);
    const done = completion(transaction);
    const asset = (await request(
      transaction.objectStore('assets').get([this.path, id]),
    )) as Asset | undefined;
    await done;
    if (!asset) throw new Error(`Missing asset: ${id}`);
    return asset.data;
  }
  close(): Promise<void> {
    this.database?.close();
    this.database = undefined;
    this.discardStagedAssets();
    return Promise.resolve();
  }
}
