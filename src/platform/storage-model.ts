import { validateProject } from '../core/commands';
import {
  consumeStorageChanges,
  consumeValidatedProject,
} from '../core/session';
import type { BranchWrite, PersistencePort, Project } from '../core/types';

/** Random access to a source asset without transferring its complete contents. */
export interface AssetRange {
  length: number;
  directory?: Uint8Array;
  /** Page entries stored apart from the directory. */
  pages?(offset: number, length: number): Promise<Uint8Array>;
  read(offset: number, length: number): Promise<Uint8Array>;
  close?(): Promise<void>;
}

export interface Asset {
  id: string;
  name: string;
  data: Uint8Array;
  /** Immutable native tempfile; data is empty. Released after import or failure. */
  nativeSource?: { token: string; length: number };
}
export interface ProjectStorage extends PersistencePort {
  open(path: string, create: boolean): Promise<void>;
  load(): Promise<Project>;
  /** Saved agent branch checkpoints; unreadable rows are skipped. */
  loadBranches(): Promise<unknown[]>;
  saveBranches(writes: BranchWrite[]): Promise<void>;
  initialize(project: Project): Promise<void>;
  stageAsset(asset: Asset): void;
  discardStagedAssets(): void;
  readAsset(id: string): Promise<Uint8Array>;
  close(): Promise<void>;
}
/** Branch checkpoints share the records table but are not project records. */
export const branchCollection = 'branches';
/** Shared by the native adapter and the hosted editor's portable download. */
export const projectSchemaSql = [
  'CREATE TABLE project (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0), format_version INTEGER NOT NULL)',
  'CREATE TABLE records (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(collection,id))',
  'CREATE TABLE assets (id TEXT PRIMARY KEY, name TEXT NOT NULL, data BLOB NOT NULL)',
  'PRAGMA user_version=1',
] as const;
export const collections = [
  'takeoffs',
  'sheets',
  'annotations',
  'geometries',
  'groups',
  'recipes',
  'assignments',
] as const;
export type SqlValue = string | number | boolean | null | { blob: string };
export interface Statement {
  sql: string;
  params: SqlValue[];
  /** Stream into the BLOB of the row just inserted, inside the same transaction. */
  blob?: { token: string; table: string; column: string };
}
export function metadata(project: Project) {
  return {
    formatVersion: project.formatVersion,
    id: project.id,
    name: project.name,
    revision: project.revision,
  };
}
export function recordChanges(
  previous: Project | undefined,
  next: Project,
  persistence?: PersistencePort,
) {
  const prepared =
    persistence && consumeStorageChanges(previous, next, persistence);
  if (prepared) return prepared;
  const records: { collection: string; id: string; value: unknown }[] =
    collections.flatMap((collection) =>
      [
        ...new Set([
          ...Object.keys(previous?.[collection] ?? {}),
          ...Object.keys(next[collection]),
        ]),
      ].flatMap((id) => {
        const old = previous?.[collection];
        const value = Object.hasOwn(next[collection], id)
          ? next[collection][id]
          : undefined;
        return JSON.stringify(
          old && Object.hasOwn(old, id) ? old[id] : undefined,
        ) === JSON.stringify(value)
          ? []
          : [{ collection, id, value }];
      }),
    );
  for (const id of [
    'construction',
    'review',
    'categoryColors',
    'standardSizes',
    'allowSpecialOrderStuds',
    'notes',
  ] as const)
    if (JSON.stringify(previous?.[id]) !== JSON.stringify(next[id]))
      records.push({ collection: 'extensions', id, value: next[id] });
  return records;
}
/** Only the receiving adapter's original save method can reuse session validation. */
export function checkSave(
  previous: Project,
  next: Project,
  persistence?: PersistencePort,
): void {
  if (!persistence || !consumeValidatedProject(next, persistence))
    validateProject(next);
  if (previous.id !== next.id || next.revision !== previous.revision + 1)
    throw new Error(
      'Save must retain project identity and advance revision by one',
    );
}
export abstract class StagedStorage {
  protected staged = new Map<string, Asset>();
  stageAsset(asset: Asset): void {
    if (!asset.id) throw new Error('Asset ID is required');
    this.staged.set(asset.id, { ...asset, data: asset.data.slice() });
  }
  discardStagedAssets(): void {
    this.staged.clear();
  }
}
