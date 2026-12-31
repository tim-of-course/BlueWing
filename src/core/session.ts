import {
  commandRegistry,
  executeCommandOnDraft,
  finishGeometryDeletes,
  usesTakeoffView,
  validateCommand,
  validatePayload,
  validateProject,
} from './commands';
import { emptyConstructionContext } from './applied-assemblies';
import { rememberGeometry } from './accepted-geometry';
import {
  keepsOrder,
  narrowPatch,
  sliceProject,
  touchedByCalls,
  touchedByPatch,
  widenChanges,
  type Slice,
} from './affected';
import { constructionSchema, reviewSchema } from './detailed-commands';
import { emptyReview } from './review';
import {
  calculateSnapshot,
  freeze,
  changesCalculation,
  sameCalculationInput,
  type CalculationSnapshot,
} from './calculation-state';
import {
  changedPaths,
  mergeProjects,
  sameValue,
  setPath,
  type MergeConflict,
} from './merge';
import { quantityChanges } from './quantity-changes';
import { unpackRevision, type JournalChange } from './membership-delta';
import {
  canDeferMerge,
  mainId,
  mergeTakeoff,
  ownedCollections,
  takeoffDraft,
  takeoffProject,
  untouchedTakeoffs,
} from './takeoffs';
import type {
  BranchInfo,
  BranchWrite,
  CommandCall,
  CommandRequest,
  CommandResult,
  PersistencePort,
  Project,
  Takeoff,
} from './types';

const collections = [
  'takeoffs',
  'sheets',
  'annotations',
  'geometries',
  'groups',
  'recipes',
  'assignments',
] as const;
type Collection = (typeof collections)[number];
type Entity = Project[Collection][string];
interface RecordChange {
  collection: Collection;
  id: string;
  before: Entity | undefined;
  after: Entity | undefined;
  /** Existing takeoffs carry their construction and review changes separately. */
  nested?: NestedExtensions;
}
interface ExtensionChange<T> {
  before: T;
  after: T;
}
interface NestedChange extends ExtensionChange<boolean> {
  records: (ExtensionChange<{ id: string } | undefined> & {
    collection: string;
    id: string;
  })[];
}
interface NestedExtensions {
  construction?: NestedChange;
  review?: NestedChange;
}
/** Record-level before/after values that can be applied in either direction. */
export interface Changes extends NestedExtensions {
  beforeName: string;
  afterName: string;
  records: RecordChange[];
  allowSpecialOrderStuds: ExtensionChange<boolean> | undefined;
  standardSizes: ExtensionChange<Project['standardSizes']> | undefined;
  categoryColors: ExtensionChange<Project['categoryColors']> | undefined;
  notes: ExtensionChange<Project['notes']> | undefined;
}
interface HistoryEntry extends Changes {
  label: string;
  origin: string;
  calculationChanged: boolean;
}
/** Finished results for the project on the other side of one history entry. */
interface KeptCalculations {
  entry: Changes;
  project: Project;
  main: CalculationSnapshot | undefined;
  takeoffs: Map<string, CalculationSnapshot>;
}
/** The state at `revision` came from applying `changes` toward `direction`. */
export interface RevisionChange {
  revision: number;
  changes: HistoryEntry;
  direction: 'before' | 'after';
  action: 'edit' | 'undo' | 'redo';
}
export interface HistoryItem {
  label: string;
  origin: string;
}
/** The undo and redo stacks left by a run of journal entries. */
export function historyStacks<T>(
  entries: { action: RevisionChange['action']; changes: T }[],
) {
  const undo: T[] = [];
  let redo: T[] = [];
  for (const { action, changes } of entries) {
    if (action === 'edit') {
      undo.push(changes);
      redo = [];
    } else {
      (action === 'undo' ? undo : redo).pop();
      (action === 'undo' ? redo : undo).push(changes);
    }
  }
  return { undo, redo };
}

function previewStatus(after: CalculationSnapshot) {
  return {
    calculationComplete: after.complete,
    constructionComplete: after.model.complete,
    diagnostics: [
      ...structuredClone(after.model.diagnostics),
      ...after.outputs
        .filter((output) => output.modeling === 'estimate' && !output.complete)
        .flatMap((output) =>
          output.diagnostics.map((message) => ({
            assignmentId: output.assignmentId,
            outputId: output.outputId,
            message,
          })),
        ),
    ],
  };
}

export class ProjectConflictError extends Error {
  readonly code = 'PROJECT_CONFLICT';
  constructor(
    readonly projectId: string | null,
    readonly revision: number | null,
    message: string,
    readonly conflicts?: MergeConflict[],
  ) {
    super(message);
    this.name = 'ProjectConflictError';
  }
}
export class MergeConflictError extends Error {
  readonly code = 'MERGE_CONFLICT';
  constructor(
    message: string,
    readonly conflicts: MergeConflict[],
    /** The branch as it was when the merge failed. */
    readonly branch: BranchInfo,
  ) {
    super(message);
    this.name = 'MergeConflictError';
  }
}

type Observation = Pick<CommandRequest, 'projectId' | 'expectedRevision'>;

export class BatchChildError extends Error {
  constructor(
    readonly index: number,
    readonly command: string,
    reason: string,
  ) {
    super(`commands[${String(index)}] (${command}): ${reason}`);
  }
}

/**
 * `allowStale` accepts an older expectedRevision so the session can merge the
 * request with later edits. A newer revision is always a conflict.
 */
export function checkObservation(
  current: Observation | undefined,
  request: Partial<Observation>,
  required = true,
  allowStale = false,
) {
  if (!current) {
    if (
      request.projectId !== undefined ||
      request.expectedRevision !== undefined
    )
      throw new ProjectConflictError(
        null,
        null,
        'No project is open. Stop and reconnect to the intended project.',
      );
    if (required) throw new Error('Open or create a project first');
    return;
  }
  const { projectId, expectedRevision } = current;
  let message: string;
  if (request.projectId !== undefined && request.projectId !== projectId)
    message = `The requested projectId ${request.projectId} differs from the open project ${projectId}. Stop and reconnect to the intended project.`;
  else if (
    required &&
    (request.projectId === undefined || request.expectedRevision === undefined)
  ) {
    const missing = [
      ...(request.projectId === undefined ? ['projectId'] : []),
      ...(request.expectedRevision === undefined ? ['expectedRevision'] : []),
    ];
    message = `Missing ${missing.join(' and ')}. Supply the missing request fields from your observation of the intended project.`;
  } else if (
    request.expectedRevision !== undefined &&
    request.expectedRevision !== expectedRevision &&
    !(allowStale && request.expectedRevision < expectedRevision)
  )
    message = `Stale expectedRevision ${String(request.expectedRevision)}. Reread the records you are editing at revision ${String(expectedRevision)}, merge your changes, and submit the updated request.`;
  else return;
  throw new ProjectConflictError(projectId, expectedRevision, message);
}

export function changesBetween(before: Project, after: Project): Changes {
  const records: RecordChange[] = [];
  for (const collection of collections) {
    const previous = before[collection];
    const next = after[collection];
    if (previous === next) continue;
    // Revisions share most records, so do not list every ID.
    const ids: string[] = [];
    for (const id in previous) if (previous[id] !== next[id]) ids.push(id);
    for (const id in next) if (!Object.hasOwn(previous, id)) ids.push(id);
    for (const id of ids) {
      const oldValue = Object.hasOwn(previous, id) ? previous[id] : undefined;
      const newValue = Object.hasOwn(next, id) ? next[id] : undefined;
      const change =
        collection === 'takeoffs' && oldValue && newValue
          ? takeoffChange(oldValue as Takeoff, newValue as Takeoff)
          : extensionChange(oldValue, newValue);
      if (change) records.push({ collection, id, ...change });
    }
  }
  return {
    beforeName: before.name,
    afterName: after.name,
    records,
    ...nestedExtensions(before, after),
    allowSpecialOrderStuds: extensionChange(
      before.allowSpecialOrderStuds,
      after.allowSpecialOrderStuds,
    ),
    standardSizes: extensionChange(before.standardSizes, after.standardSizes),
    categoryColors: extensionChange(
      before.categoryColors,
      after.categoryColors,
    ),
    notes: extensionChange(before.notes, after.notes),
  };
}
function takeoffChange(before: Takeoff, after: Takeoff) {
  if (
    !before.construction &&
    !after.construction &&
    !before.review &&
    !after.review
  )
    return extensionChange(before, after);
  const fields = (takeoff: Takeoff) => {
    const rest = { ...takeoff };
    delete rest.construction;
    delete rest.review;
    return rest;
  };
  const oldFields = fields(before);
  const newFields = fields(after);
  const nested = nestedExtensions(before, after);
  if (!nested.construction && !nested.review && sameValue(oldFields, newFields))
    return undefined;
  return {
    before: structuredClone(oldFields),
    after: structuredClone(newFields),
    nested,
  };
}
function nestedExtensions(
  before: Project | Takeoff,
  after: Project | Takeoff,
): NestedExtensions {
  const construction = nestedChange(before.construction, after.construction);
  const review = nestedChange(before.review, after.review);
  return { ...(construction && { construction }), ...(review && { review }) };
}

// All persisted fields of ConstructionContext and ReviewData are required record maps.
// Walls, ceilings and materials are resolved from assemblies and never persisted here.
function nestedChange<
  T extends { [K in keyof T]: Record<string, { id: string }> },
>(before: T | undefined, after: T | undefined): NestedChange | undefined {
  if (before === after) return undefined;
  const records: NestedChange['records'] = [];
  for (const collection of Object.keys(before ?? after ?? {}) as (keyof T &
    string)[]) {
    const previous = before?.[collection];
    const next = after?.[collection];
    if (previous === next) continue;
    for (const id of new Set([
      ...Object.keys(previous ?? {}),
      ...Object.keys(next ?? {}),
    ])) {
      const change = extensionChange(
        previous && Object.hasOwn(previous, id) ? previous[id] : undefined,
        next && Object.hasOwn(next, id) ? next[id] : undefined,
      );
      if (change) records.push({ collection, id, ...change });
    }
  }
  if (!records.length && before && after) return undefined;
  return { before: !!before, after: !!after, records };
}
function difference(
  before: Project,
  after: Project,
  label: string,
  origin: string | undefined,
  calculationChanged: boolean,
): HistoryEntry {
  return {
    label,
    origin: origin ?? 'ui',
    calculationChanged,
    ...changesBetween(before, after),
  };
}

function extensionChange<T>(
  before: T,
  after: T,
): ExtensionChange<T> | undefined {
  if (before === after || JSON.stringify(before) === JSON.stringify(after))
    return undefined;
  return { before: structuredClone(before), after: structuredClone(after) };
}

export function applyChanges(
  next: Project,
  changes: Changes,
  direction: 'before' | 'after',
): void {
  // A checkpoint applies to a newer project, so keep a name it did not change.
  if (changes.beforeName !== changes.afterName)
    next.name = direction === 'before' ? changes.beforeName : changes.afterName;
  if (changes.allowSpecialOrderStuds)
    next.allowSpecialOrderStuds = changes.allowSpecialOrderStuds[direction];
  if (changes.standardSizes)
    next.standardSizes = structuredClone(changes.standardSizes[direction]);
  if (changes.categoryColors) {
    const colors = changes.categoryColors[direction];
    if (colors) next.categoryColors = structuredClone(colors);
    else delete next.categoryColors;
  }
  applyNested(next, changes, direction);
  if (changes.notes) {
    const notes = changes.notes[direction];
    if (notes === undefined) delete next.notes;
    else next.notes = notes;
  }
  for (const change of changes.records) {
    const records: Record<string, Entity> = next[change.collection];
    const entity = change[direction];
    if (entity === undefined) Reflect.deleteProperty(records, change.id);
    else if (change.nested) {
      const takeoff = structuredClone(entity as Takeoff);
      const live = next.takeoffs[change.id];
      if (live?.construction) takeoff.construction = live.construction;
      if (live?.review) takeoff.review = live.review;
      applyNested(takeoff, change.nested, direction);
      next.takeoffs[change.id] = takeoff;
    } else records[change.id] = structuredClone(entity);
  }
}

function applyNested(
  target: Project | Takeoff,
  changes: NestedExtensions,
  direction: 'before' | 'after',
) {
  for (const key of ['construction', 'review'] as const) {
    const change = changes[key];
    if (!change) continue;
    if (!change.before || !change.after) Reflect.deleteProperty(target, key);
    if (!change[direction]) continue;
    const maps =
      key === 'construction'
        ? (target.construction ??= emptyConstructionContext())
        : (target.review ??= emptyReview());
    const collections: Record<string, Record<string, { id: string }>> = {
      ...maps,
    };
    for (const record of change.records) {
      const collection = collections[record.collection];
      if (!collection) throw new Error('Unknown nested collection');
      setPath(collection, [record.id], record[direction]);
    }
  }
}
// MCP always sends a batch, including for a single move. These commands
// replace or remove geometry records. Keep child validation in execution
// order so invalid input still reports the right index.
function geometryDraft(
  project: Project,
  request: CommandCall,
): Project | undefined {
  const calls =
    request.name === 'batch'
      ? (request.payload as { commands: CommandCall[] }).commands
      : [request];
  // A new or replaced group leaves every other record as it is.
  if (
    calls.some(({ name }) => name === 'group.put') &&
    calls.every(({ name }) => wholeRecords.has(name))
  )
    return undefined;
  let memberships = false;
  for (const call of calls) {
    switch (call.name) {
      case 'geometry.put':
      case 'geometry.move':
        break;
      case 'geometry.delete':
      case 'geometry.copy':
      case 'group.put':
      case 'group.members':
      case 'group.updateMembers':
        memberships = true;
        break;
      default:
        return undefined;
    }
  }
  const id = request.takeoffId ?? mainId(project);
  const takeoff = Object.hasOwn(project.takeoffs, id) && project.takeoffs[id];
  if (!takeoff) return undefined;
  // Membership changes can prune openings, review evidence and per-object
  // overrides. Give those operations the takeoff's records as private data.
  if (memberships) return takeoffDraft(project, id, ['geometries']);
  // mergeTakeoff replaces ownership lists (or removes Main's) and writes
  // non-Main extensions back to the takeoff. It never edits lists in place.
  const takeoffs = {
    ...project.takeoffs,
    [id]: { ...takeoff, owned: { ...takeoff.owned } },
  };
  return { ...project, geometries: { ...project.geometries }, takeoffs };
}

/** These replace or remove whole records. None writes into an existing one. */
const wholeRecords = new Set([
  'geometry.put',
  'geometry.move',
  'group.put',
  'recipe.put',
  'recipe.delete',
  'assembly.put',
  'assembly.delete',
  'assignment.put',
  'assignment.delete',
]);
/** A private draft for a command, or for every command of a batch. */
function commandDraft(project: Project, request: CommandRequest): Project {
  const calls =
    request.name === 'batch' || request.name === 'preview'
      ? (request.payload as { commands: CommandCall[] }).commands
      : [request];
  const id = request.takeoffId ?? mainId(project);
  return calls.every(usesTakeoffView) && Object.hasOwn(project.takeoffs, id)
    ? takeoffDraft(
        project,
        id,
        calls.every(({ name }) => wholeRecords.has(name))
          ? ownedCollections
          : [],
      )
    : structuredClone(project);
}

/** Faster than a spread for the maps of a large project. */
function copyRecords<T>(records: Record<string, T>): Record<string, T> {
  const copy: Record<string, T> = {};
  for (const id in records) copy[id] = records[id] as T;
  return copy;
}
/** The project one edit away. It shares every untouched record, so freeze
 * both sides or keep the result private. */
export function stepProject(
  project: Project,
  changes: Changes,
  direction: 'before' | 'after',
  /** Copies made by earlier steps whose results nobody else can see. */
  owned = new Set<object>(),
): Project {
  const own = <T extends object>(value: T, copy: (value: T) => T): T => {
    if (owned.has(value)) return value;
    const result = copy(value);
    owned.add(result);
    return result;
  };
  const next = { ...project };
  for (const key of new Set(changes.records.map((row) => row.collection)))
    Object.assign(next, {
      [key]: own<Record<string, Entity>>(project[key], copyRecords),
    });
  // Nested changes write through the extension maps.
  const detach = (target: Project | Takeoff, nested: NestedExtensions) => {
    if (nested.construction && target.construction)
      target.construction = own(target.construction, (value) =>
        structuredClone(value),
      );
    if (nested.review && target.review)
      target.review = own(target.review, (value) => structuredClone(value));
  };
  detach(next, changes);
  for (const { id, nested } of changes.records) {
    const takeoff = nested && next.takeoffs[id];
    if (takeoff) detach((next.takeoffs[id] = { ...takeoff }), nested);
  }
  applyChanges(next, changes, direction);
  return next;
}

/** The project after an edit that was checked on a slice of it. The order of
 * fields is saved and hashed, so take it from the edited slice. */
function stepSlice(
  project: Project,
  slice: Project,
  result: Project,
  changes: Changes,
): Project {
  const next = stepProject(project, changes, 'after');
  const inOrder = <T extends object>(value: T, like: object) =>
    Object.fromEntries(
      Object.keys(like)
        .filter((key) => Object.hasOwn(value, key))
        .map((key) => [key, Reflect.get(value, key) as unknown]),
    ) as T;
  for (const [id, takeoff] of Object.entries(result.takeoffs)) {
    const [live, changed] = [project.takeoffs[id], next.takeoffs[id]];
    if (takeoff === slice.takeoffs[id] || !live || !changed) continue;
    if (next.takeoffs === project.takeoffs)
      next.takeoffs = { ...project.takeoffs };
    next.takeoffs[id] = {
      ...inOrder(changed, takeoff),
      owned: inOrder(changed.owned, takeoff.owned),
    };
  }
  return inOrder(next, result);
}

/**
 * Many commands copy the whole project. Point the records a branch did not
 * change back at the frozen originals, so it keeps only its own edits.
 */
function shareRecords(
  next: Project,
  original: Project,
  changes: Changes = changesBetween(original, next),
) {
  for (const collection of collections) {
    const records: Record<string, Entity> = next[collection];
    const originals: Record<string, Entity> = original[collection];
    // Takeoffs list their construction and review changes separately.
    if (collection === 'takeoffs' || records === originals) continue;
    const changed = new Set(
      changes.records
        .filter((change) => change.collection === collection)
        .map((change) => change.id),
    );
    for (const id of Object.keys(records)) {
      const record = Object.hasOwn(originals, id) && originals[id];
      if (record && !changed.has(id)) records[id] = record;
    }
  }
}

const branchNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Branches beyond this many are unloaded. */
const loadedBranchLimit = 16;
/** Only this many recently used branches can hold edits not yet checkpointed. */
const unsavedBranchLimit = 8;
const branchHead = Symbol('branch head');
/** The caller hands over its only reference, so the session needs no copy. */
export const ownedProject = Symbol('owned project');
/** An owned project that a session already validated and saved. */
export const trustedProject = Symbol('trusted project');
/** A private draft of a trusted project. Its edits are checked on the records
 * they can affect. Its merge is checked against the whole live project. */
export const draftProject = Symbol('draft project');
/** Records of a valid project, for checking one edit. */
const validSlice = Symbol('valid slice');
const branchLimit = 50;
const checkpointEdits = 10;
const checkpointMs = 60_000;
const branchLogLimit = 200;
// Execution retains its project internally until the public caller requests a snapshot.
type SessionResult = [project: Project, result: Omit<CommandResult, 'project'>];

const memory: PersistencePort = { save: () => Promise.resolve() };
// Only the save implementation that received the validated copy can consume it.
const validatedSaves = new WeakMap<Project, PersistencePort>();
interface StorageChange {
  collection: string;
  id: string;
  value: unknown;
}
const storageSaves = new WeakMap<
  Project,
  {
    previous: Project;
    persistence: PersistencePort;
    records: StorageChange[];
  }
>();

export function consumeStorageChanges(
  previous: Project | undefined,
  next: Project,
  persistence: PersistencePort,
) {
  const save = storageSaves.get(next);
  if (!save || save.previous !== previous || save.persistence !== persistence)
    return undefined;
  storageSaves.delete(next);
  return save.records;
}

function storageRecords(changes: Changes, next: Project) {
  const records: StorageChange[] = changes.records.map(
    ({ collection, id }) => ({
      collection,
      id,
      value: Object.hasOwn(next[collection], id)
        ? next[collection][id]
        : undefined,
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
    if (changes[id])
      records.push({ collection: 'extensions', id, value: next[id] });
  return records;
}
export function consumeValidatedProject(
  project: Project,
  persistence: PersistencePort,
): boolean {
  return (
    validatedSaves.get(project) === persistence &&
    validatedSaves.delete(project)
  );
}

export interface BranchLogEntry {
  revision: number;
  command: string;
  takeoffId?: string;
  commands?: string[];
  at: string;
}
/**
 * A branch saved without its starting copy. Restoring applies its changes to
 * the current project, so untouched records come from live.
 */
type LegacyChanges = Omit<Changes, keyof NestedExtensions> & {
  [K in keyof NestedExtensions]?: ExtensionChange<Project[K]>;
};
type BranchCheckpoint = {
  name: string;
  revision: number;
  baseRevision: number;
  takeoffId?: string;
  edits: number;
  log: BranchLogEntry[];
} & ({ version: 1; changes: LegacyChanges } | { version: 2; changes: Changes });

function restoreCheckpoint(
  project: Project,
  checkpoint: BranchCheckpoint,
  side: 'before' | 'after',
) {
  if (checkpoint.version === 2)
    return stepProject(project, checkpoint.changes, side);
  const { construction, review, ...changes } = checkpoint.changes;
  const next = stepProject(project, changes, side);
  if (construction) {
    const value = construction[side];
    if (value) next.construction = structuredClone(value);
    else delete next.construction;
  }
  if (review) {
    const value = review[side];
    if (value) next.review = structuredClone(value);
    else delete next.review;
  }
  return next;
}
interface LoadedBranch {
  base: Project;
  /** Reload can keep older conflict values in a base tagged with the live revision. */
  baseMatchesLive: boolean;
  head: ProjectSession;
  diff?: {
    branchRevision: number;
    liveRevision: number;
    takeoffId: string;
    payload: {
      changes: ReturnType<typeof changedPaths>;
      conflicts: MergeConflict[];
      mergeable: boolean;
      invalid?: string;
      quantityChanges?: ReturnType<typeof quantityChanges>;
    };
  };
  /** Restored work can reference records that live has since removed. */
  problem?: string;
}
interface Branch {
  name: string;
  baseRevision: number;
  takeoffId: string | undefined;
  edits: number;
  log: BranchLogEntry[];
  unsaved: number;
  /** Saves edits that wait without a checkpoint for checkpointMs. */
  timer: ReturnType<typeof setTimeout> | undefined;
  usedAt: number;
  loaded: LoadedBranch | undefined;
  /** Present only while this checkpoint represents the exact branch state. */
  stored: BranchCheckpoint | undefined;
}
export interface BranchView {
  session: Pick<
    ProjectSession,
    | 'project'
    | 'projectInfo'
    | 'sheets'
    | 'observation'
    | 'calculationFor'
    | 'mainTakeoffId'
    | 'hasTakeoff'
    | 'takeoffInfo'
    | 'takeoffName'
  >;
  takeoffId: string | undefined;
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const safeKey = (key: string) =>
  !['__proto__', 'constructor', 'prototype'].includes(key);
function safeCheckpointTree(
  value: unknown,
  ancestors = new Set<object>(),
): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (ancestors.has(value)) return false;
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    return false;
  ancestors.add(value);
  const safe = Object.entries(value).every(
    ([key, child]) => safeKey(key) && safeCheckpointTree(child, ancestors),
  );
  ancestors.delete(value);
  return safe;
}
const nestedSchemas = {
  construction: constructionSchema,
  review: reviewSchema,
};
function validNested(key: keyof NestedExtensions, change: unknown): boolean {
  if (
    !objectRecord(change) ||
    Object.keys(change).some(
      (k) => !['before', 'after', 'records'].includes(k),
    ) ||
    typeof change.before !== 'boolean' ||
    typeof change.after !== 'boolean' ||
    (!change.before && !change.after) ||
    !Array.isArray(change.records) ||
    (change.before === change.after && !change.records.length)
  )
    return false;
  const seen = new Set<string>();
  return change.records.every((row: unknown) => {
    if (
      !objectRecord(row) ||
      typeof row.collection !== 'string' ||
      !safeKey(row.collection) ||
      typeof row.id !== 'string' ||
      !safeKey(row.id) ||
      Object.keys(row).some(
        (k) => !['collection', 'id', 'before', 'after'].includes(k),
      ) ||
      (row.before === undefined && row.after === undefined)
    )
      return false;
    const schema =
      nestedSchemas[key].properties?.[row.collection]?.additionalProperties;
    if (!schema || typeof schema !== 'object') return false;
    const identity = JSON.stringify([row.collection, row.id]);
    if (seen.has(identity)) return false;
    seen.add(identity);
    for (const side of ['before', 'after'] as const) {
      const value = row[side];
      if (value === undefined) continue;
      if (!change[side] || !objectRecord(value) || value.id !== row.id)
        return false;
      validatePayload(schema, value);
    }
    return true;
  });
}

function readCheckpoint(value: unknown): BranchCheckpoint | undefined {
  if (!objectRecord(value)) return undefined;
  const integer = (item: unknown) =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  if (
    (value.version !== 1 && value.version !== 2) ||
    typeof value.name !== 'string' ||
    !branchNamePattern.test(value.name) ||
    !integer(value.revision) ||
    !integer(value.baseRevision) ||
    !integer(value.edits) ||
    !Array.isArray(value.log) ||
    (value.takeoffId !== undefined && typeof value.takeoffId !== 'string') ||
    !objectRecord(value.changes) ||
    typeof value.changes.beforeName !== 'string' ||
    typeof value.changes.afterName !== 'string' ||
    !Array.isArray(value.changes.records)
  )
    return undefined;
  try {
    if (!safeCheckpointTree(value)) return undefined;
    for (const key of ['construction', 'review'] as const) {
      const change = value.changes[key];
      if (change === undefined) continue;
      if (value.version === 2) {
        if (!validNested(key, change)) return undefined;
      } else {
        if (
          !objectRecord(change) ||
          Object.keys(change).some((k) => k !== 'before' && k !== 'after') ||
          (!change.before && !change.after)
        )
          return undefined;
        for (const side of ['before', 'after'] as const)
          if (change[side] !== undefined)
            validatePayload(nestedSchemas[key], change[side]);
      }
    }
    if (
      !value.changes.records.every((row: unknown) =>
        validCheckpointRecord(row, value.version === 2),
      )
    )
      return undefined;
    return structuredClone(value) as BranchCheckpoint;
  } catch {
    return undefined;
  }
}

function validCheckpointRecord(row: unknown, nestedAllowed: boolean): boolean {
  if (
    !objectRecord(row) ||
    !(collections as readonly unknown[]).includes(row.collection) ||
    typeof row.id !== 'string' ||
    !safeKey(row.id)
  )
    return false;
  if (row.nested === undefined) return true;
  if (
    !nestedAllowed ||
    row.collection !== 'takeoffs' ||
    !objectRecord(row.nested) ||
    Object.keys(row.nested).some((k) => k !== 'construction' && k !== 'review')
  )
    return false;
  for (const side of [row.before, row.after]) {
    if (
      !objectRecord(side) ||
      side.id !== row.id ||
      'construction' in side ||
      'review' in side
    )
      return false;
  }
  for (const key of ['construction', 'review'] as const)
    if (row.nested[key] !== undefined && !validNested(key, row.nested[key]))
      return false;
  return true;
}

/** Owns accepted state; drafts and source asset bytes belong outside this session. */
export class ProjectSession {
  #project: Project;
  #calculation: CalculationSnapshot | undefined;
  #takeoffCalculations = new Map<string, CalculationSnapshot>();
  /** Results are large, so only the latest calculation change keeps its other side. */
  #kept: KeptCalculations | undefined;
  #queue: Promise<void> = Promise.resolve();
  #undo: HistoryEntry[] = [];
  #redo: HistoryEntry[] = [];
  /** Recent saved revisions, newest last, for merging stale requests. */
  #changes: RevisionChange[] = [];
  #branches = new Map<string, Branch>();
  /** Last revision of each closed branch, so a reused name never repeats one. */
  #closedBranches = new Map<string, number>();
  #branchUse = 0;
  #branchCalculationLimit = 8;
  #listeners = new Set<(project: Project) => void>();
  #changeListeners = new Set<() => void>();
  readonly #persistence: PersistencePort;
  readonly #historyLimit: number;
  readonly #sharesRecords: boolean;
  readonly #draft: boolean;
  /** A branch can hold a project that does not pass until it is edited. */
  #checked: boolean;

  constructor(
    project: Project,
    persistence: PersistencePort = memory,
    historyLimit = 50,
    validation:
      | boolean
      | typeof branchHead
      | typeof ownedProject
      | typeof trustedProject
      | typeof draftProject
      | typeof validSlice = true,
  ) {
    const validate = validation === true || validation === ownedProject;
    try {
      // Branch heads are private drafts over deeply frozen session records.
      this.#project =
        typeof validation === 'symbol' ? project : structuredClone(project);
      freeze(this.#project);
    } catch (error) {
      // Preserve schema errors for malformed inputs we cannot clone or freeze.
      if (validate) validateProject(project);
      throw error;
    }
    if (validate) validateProject(this.#project);
    if (!Number.isInteger(historyLimit) || historyLimit < 0)
      throw new Error('History limit must be a nonnegative integer');
    if (validate || validation === trustedProject)
      rememberGeometry(this.#project);
    this.#persistence = persistence;
    this.#historyLimit = historyLimit;
    this.#sharesRecords = typeof validation === 'symbol';
    this.#draft = validation === draftProject;
    this.#checked =
      validate ||
      this.#draft ||
      validation === trustedProject ||
      validation === validSlice;
  }
  /** The accepted project, if edits can rely on its earlier checks. */
  get #valid(): Project | undefined {
    return this.#checked && this.#project.takeoffId === undefined
      ? this.#project
      : undefined;
  }

  /** Internal UI snapshot. Public readers receive detached projects. */
  workspaceView(id = this.mainTakeoffId): Readonly<Project> {
    const project = this.#project;
    if (!this.hasTakeoff(id)) id = this.mainTakeoffId;
    const view = takeoffProject(project, id, true);
    freeze(view);
    return view;
  }

  get project(): Project {
    return structuredClone(this.#project);
  }
  /** The deeply frozen accepted state, for readers in the same process. */
  get accepted(): Readonly<Project> {
    return this.#project;
  }
  /** Serialize the accepted state without allocating a second project graph. */
  serializeProject(): string {
    return JSON.stringify(this.#project);
  }
  /** The host journals this together with the command receipt before replying. */
  get lastChange(): RevisionChange | undefined {
    return structuredClone(this.#changes.at(-1));
  }
  /** Already expanded for undo and stale edits, including after a cold start. */
  changesSince(revision: number): RevisionChange[] {
    const offset = this.#changes.length - (this.#project.revision - revision);
    if (
      offset < 0 ||
      offset > this.#changes.length ||
      !Number.isSafeInteger(offset)
    )
      throw new Error('Requested changes are outside the retained history');
    return structuredClone(this.#changes.slice(offset));
  }

  /** Restore a contiguous suffix of the journal after eviction. */
  restoreHistory(changes: RevisionChange[]): void {
    for (const [index, change] of changes.entries()) {
      if (
        change.revision !==
        this.#project.revision - changes.length + index + 1
      )
        throw new Error('Revision history does not end at this project');
    }
    this.#changes = this.#historyLimit
      ? structuredClone(changes.slice(-this.#historyLimit))
      : [];
    this.retainHistory(this.#changes.length);
  }
  /** A hosted session may have a byte budget in addition to its entry count.
   * Derive visible undo and redo from the same suffix used on the next wake. */
  retainHistory(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0)
      throw new Error('Invalid history size');
    this.#changes = count ? this.#changes.slice(-count) : [];
    const { undo, redo } = historyStacks(this.#changes);
    this.#undo = undo;
    this.#redo = redo;
  }

  /** Apply authoritative commits in order. An older tab can catch up with a snapshot. */
  protected synchronize(update: Project | JournalChange[]): void {
    let next = this.#project;
    let invalidate = !Array.isArray(update);
    if (Array.isArray(update)) {
      const owned = new Set<object>();
      for (const record of update) {
        if (record.revision <= next.revision) continue;
        if (record.revision !== next.revision + 1)
          throw new Error('Missing project revision');
        const change = unpackRevision(record, next.groups);
        // Older journals may omit the flag. Only explicit false permits reuse.
        invalidate ||= !Object.is(change.changes.calculationChanged, false);
        // Untouched records stay shared with the frozen project. The steps in
        // between are private, so each touched map is copied only once.
        next = stepProject(next, change.changes, change.direction, owned);
        next.revision = change.revision;
      }
    } else {
      if (update.id !== this.#project.id) throw new Error('Wrong project');
      if (update.revision <= next.revision) return;
      next = structuredClone(update);
    }
    if (next === this.#project) return;
    // Hosted commits bypass #save. Keep their accepted UI views immutable too.
    freeze(next);
    this.#project = next;
    if (invalidate) {
      this.#calculation = undefined;
      this.#takeoffCalculations.clear();
      this.#kept = undefined;
    }
    this.#publish();
  }

  /** A record-only proposal whose touched rows still match its base needs
   * neither a reconstructed pair of projects nor a three-way traversal.
   * The candidate is private because unchanged records share live references. */
  #candidate(patch: Changes, merge = false): Project | null {
    const live = this.#project;
    if (
      !merge &&
      patch.beforeName === patch.afterName &&
      !patch.allowSpecialOrderStuds &&
      !patch.standardSizes &&
      !patch.categoryColors &&
      !patch.notes &&
      !patch.construction &&
      !patch.review &&
      patch.records.every(
        (r) =>
          !r.nested &&
          sameValue(
            r.before,
            Object.hasOwn(live[r.collection], r.id)
              ? live[r.collection][r.id]
              : undefined,
          ),
      )
    ) {
      if (!patch.records.some((r) => !sameValue(r.before, r.after)))
        return null;
      const next = { ...live };
      for (const key of new Set(patch.records.map((r) => r.collection)))
        Object.assign(next, { [key]: { ...live[key] } });
      applyChanges(next, patch, 'after');
      validateProject(next, false, this.#valid);
      return next;
    }
    const base = stepProject(live, patch, 'before');
    const head = stepProject(live, patch, 'after');
    const { project, conflicts } = mergeProjects(base, head, live, false, true);
    if (conflicts.length)
      throw new ProjectConflictError(
        live.id,
        live.revision,
        `Work conflicts with later edits to ${describeConflicts(conflicts)}`,
        conflicts,
      );
    validateProject(project, false, this.#valid);
    return sameValue(project, live) ? null : project;
  }
  /** Whether a proposal changes the records it can affect. Undefined asks for
   * the whole project, which also words every refusal. */
  #previewSlice(patch: Changes): boolean | undefined {
    const live = this.#valid;
    const touched = live && touchedByPatch(live, patch);
    const slice =
      touched &&
      sliceProject(
        live,
        touched,
        patch.records.flatMap(({ collection, id }) =>
          collection === 'takeoffs' ? [id] : [],
        ),
      );
    if (!slice) return;
    const narrow = narrowPatch(live, slice, patch);
    const session = new ProjectSession(slice.project, memory, 1, validSlice);
    try {
      const result = session.#candidate(narrow.patch, narrow.later);
      if (!result) return false;
      const changes = changesBetween(slice.project, result);
      return widenChanges(live, slice, result, changes) && true;
    } catch {
      return;
    }
  }
  /** Run a request on the records it can affect, in the same way.
   * Only in a draft. The live project always gets the whole check. */
  async #executeSlice(request: CommandRequest) {
    const live = this.#valid;
    if (!this.#draft || !live) return;
    const calls =
      request.name === 'batch'
        ? (request.payload as { commands: CommandCall[] }).commands
        : [request];
    const takeoffId = request.takeoffId ?? mainId(live);
    if (!Object.hasOwn(live.takeoffs, takeoffId)) return;
    const touched = touchedByCalls(live, takeoffId, calls);
    const slice = touched && sliceProject(live, touched, [takeoffId]);
    if (!slice) return;
    const session = new ProjectSession(slice.project, memory, 1, validSlice);
    try {
      const [, reply] = await session.#execute(request);
      const change = session.#changes[0];
      if (!change) return;
      const result = session.#project;
      const entry = widenChanges(live, slice, result, change.changes);
      return entry && { slice, result, entry, reply };
    } catch {
      return;
    }
  }
  async #saveSlice(
    { project: slice }: Slice,
    result: Project,
    entry: HistoryEntry,
  ): Promise<void> {
    const next = stepSlice(this.#project, slice, result, entry);
    keepsOrder(next, entry);
    await this.#save(
      next,
      entry,
      entry.calculationChanged,
      undefined,
      undefined,
      true,
    );
    this.#accepted(entry);
  }
  /** Validate a server-produced diff without changing the accepted project. */
  previewChanges(
    patch: Changes,
    /** Look only at the records it can affect. The merge checks them all. */
    narrow = false,
  ): boolean {
    return (
      (narrow ? this.#previewSlice(patch) : undefined) ??
      !!this.#candidate(patch)
    );
  }
  /** Read-only calculation on a compute device or renderer. The candidate
   * shares the exact merge rules used by the authoritative project. */
  previewImpact(patch: Changes, takeoffId: string) {
    const candidate = this.#candidate(patch);
    const before = this.calculationFor(takeoffId);
    const after = candidate
      ? calculateSnapshot(takeoffProject(candidate, takeoffId))
      : before;
    return {
      changed: !!candidate,
      quantityChanges: quantityChanges(before, after),
      beforeComplete: before.complete,
      beforeConstructionComplete: before.model.complete,
      previewStatus: previewStatus(after),
    };
  }
  /** Save an isolated workspace as one undoable edit. */
  mergeChanges(patch: Changes, actor: string): Promise<boolean> {
    return this.#enqueue(async () => {
      const live = this.#project;
      const project = this.#candidate(patch);
      if (!project) return false;
      const entry = difference(live, project, 'branch.merge', actor, true);
      await this.#save(project, entry, true);
      this.#accepted(entry);
      return true;
    });
  }
  get projectInfo(): Pick<Project, 'id' | 'name' | 'revision'> {
    const { id, name, revision } = this.#project;
    return { id, name, revision };
  }
  get sheets(): Project['sheets'] {
    return structuredClone(this.#project.sheets);
  }
  get sheetCount(): number {
    return Object.keys(this.#project.sheets).length;
  }
  /** One immutable result for the current calculation inputs, shared by all readers. */
  get calculation(): CalculationSnapshot {
    return (this.#calculation ??= calculateSnapshot(this.#project));
  }
  calculationFor(id: string): CalculationSnapshot {
    if (id === mainId(this.#project)) return this.calculation;
    let result = this.#takeoffCalculations.get(id);
    if (!result) {
      result = calculateSnapshot(takeoffProject(this.#project, id));
      this.#takeoffCalculations.set(id, result);
    }
    return result;
  }
  /** Results finished so far. A later state can share them. */
  get finishedCalculations(): CalculationSnapshot[] {
    return [
      ...(this.#calculation ? [this.#calculation] : []),
      ...this.#takeoffCalculations.values(),
    ];
  }
  /** Keep results of takeoffs that no edit since an earlier state touched. */
  keepCalculations(
    earlier: ProjectSession,
    fits: (result: CalculationSnapshot) => boolean,
  ): void {
    const main = mainId(this.#project);
    for (const id of untouchedTakeoffs(this.#project, earlier.#project)) {
      const result =
        id === main
          ? earlier.#calculation
          : earlier.#takeoffCalculations.get(id);
      if (!result || !fits(result)) continue;
      if (id === main) this.#calculation = result;
      else this.#takeoffCalculations.set(id, result);
    }
  }
  takeoffName(id: string): string | undefined {
    return this.#project.takeoffs[id]?.name;
  }
  get projectName(): string {
    return this.#project.name;
  }
  /** Searching sheets needs their order, independent of all takeoff records. */
  sheetIndex() {
    return Object.values(this.#project.sheets).map(
      ({ id, order, pageIndex }) => ({ id, order: order ?? pageIndex }),
    );
  }
  /** A plan-only crop does not need a copy of every drawing and assembly. */
  sheetInfo(id: string) {
    return Object.hasOwn(this.#project.sheets, id)
      ? structuredClone(this.#project.sheets[id])
      : undefined;
  }
  get mainTakeoffId(): string {
    return mainId(this.#project);
  }
  hasTakeoff(id: string): boolean {
    return Object.hasOwn(this.#project.takeoffs, id);
  }
  takeoffInfo(id: string): Pick<Takeoff, 'id' | 'name' | 'kind'> | undefined {
    const takeoff = this.hasTakeoff(id) && this.#project.takeoffs[id];
    if (!takeoff) return undefined;
    return { id: takeoff.id, name: takeoff.name, kind: takeoff.kind };
  }
  /** Command metadata does not need a copy of the project's drawing and recipes. */
  get observation(): Pick<CommandRequest, 'projectId' | 'expectedRevision'> {
    return {
      projectId: this.#project.id,
      expectedRevision: this.#project.revision,
    };
  }
  get canUndo(): boolean {
    return this.#undo.length > 0;
  }
  get canRedo(): boolean {
    return this.#redo.length > 0;
  }
  get history(): { undo: HistoryItem[]; redo: HistoryItem[] } {
    const metadata = ({ label, origin }: HistoryEntry): HistoryItem => ({
      label,
      origin,
    });
    return { undo: this.#undo.map(metadata), redo: this.#redo.map(metadata) };
  }
  get branches(): BranchInfo[] {
    return [...this.#branches.values()].map((branch) => this.#info(branch));
  }
  subscribe(listener: (project: Project) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  onChange(listener: () => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }
  dispatch(request: CommandRequest): Promise<CommandResult> {
    return this.#dispatch(request).then(([project, result]) => ({
      ...result,
      // A preview is already a detached draft.
      project: result.preview ? project : structuredClone(project),
    }));
  }
  dispatchWithoutProject(
    request: CommandRequest,
  ): Promise<Omit<CommandResult, 'project'>> {
    return this.#dispatch(request).then(([, result]) => result);
  }
  #dispatch(request: CommandRequest): Promise<SessionResult> {
    const captured = structuredClone(request);
    if (captured.name === 'takeoff.copyItems' && !captured.takeoffId)
      return Promise.reject(
        new Error('copyItems requires a destination takeoffId'),
      );
    return this.#enqueue(() => this.#execute(captured));
  }
  /** Reads and takeoff selection for a branch request; loads it when needed. */
  branchView(name: string): Promise<BranchView> {
    return this.#enqueue(async () => {
      const branch = this.#requireBranch(name);
      const loaded = await this.#load(branch);
      return { session: loaded.head, takeoffId: this.#selected(branch) };
    });
  }
  /** Saved right away so reopening the project keeps the selection. */
  selectBranchTakeoff(name: string, takeoffId: string): Promise<void> {
    return this.#enqueue(async () => {
      const branch = this.#requireBranch(name);
      await this.#load(branch);
      const previous = branch.takeoffId;
      branch.takeoffId = takeoffId;
      try {
        await this.#checkpoint(branch);
      } catch (error) {
        branch.takeoffId = previous;
        throw error;
      }
    });
  }
  /** Adds saved branches as checkpoints; each loads on first use. */
  restoreBranches(checkpoints: readonly unknown[]): void {
    for (const input of checkpoints) {
      const checkpoint = readCheckpoint(input);
      if (!checkpoint || this.#branches.has(checkpoint.name)) continue;
      this.#branches.set(checkpoint.name, {
        name: checkpoint.name,
        baseRevision: checkpoint.baseRevision,
        takeoffId: checkpoint.takeoffId,
        edits: checkpoint.edits,
        log: checkpoint.log,
        unsaved: 0,
        timer: undefined,
        usedAt: 0,
        loaded: undefined,
        stored: checkpoint,
      });
    }
  }
  /** Saves every branch with edits since its last checkpoint. */
  flushBranches(): Promise<void> {
    return this.#enqueue(async () => {
      const dirty = [...this.#branches.values()].filter(
        (branch) => branch.unsaved > 0,
      );
      if (!dirty.length) return;
      try {
        await this.#saveCheckpoints(dirty);
      } catch (reason) {
        const failed = dirty.map((branch) => branch.name);
        throw new Error(
          `Branch edits were not saved for ${failed.join(', ')}: ${reason instanceof Error ? reason.message : String(reason)}`,
        );
      }
    });
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The project at an earlier revision, or undefined when it is too old. */
  #reconstruct(revision: number): Project | undefined {
    const oldest = this.#changes[0];
    if (!oldest || oldest.revision > revision + 1) return undefined;
    let project: Project = { ...this.#project };
    for (let index = this.#changes.length - 1; index >= 0; index--) {
      const change = this.#changes[index];
      if (!change || change.revision <= revision) break;
      project = stepProject(
        project,
        change.changes,
        change.direction === 'after' ? 'before' : 'after',
      );
    }
    project.revision = revision;
    freeze(project);
    return project;
  }
  /** A stale mutation runs against the revision it observed, then merges. */
  #staleBase(request: CommandRequest): Project | undefined {
    const { expectedRevision, projectId } = request;
    if (
      projectId !== this.#project.id ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      expectedRevision >= this.#project.revision ||
      request.name === 'history.undo' ||
      request.name === 'history.redo' ||
      !commandRegistry.find((entry) => entry.name === request.name)?.mutates
    )
      return undefined;
    return this.#reconstruct(expectedRevision);
  }

  async #execute(request: CommandRequest): Promise<SessionResult> {
    if (request.branch !== undefined || request.name.startsWith('branch.'))
      return this.#executeBranch(request);
    const base = this.#staleBase(request);
    if (!base) checkObservation(this.observation, request);
    const definition = validateCommand(request);
    if (request.name === 'history.undo' || request.name === 'history.redo')
      return this.#travel(request.name === 'history.undo');
    const small = base ? undefined : await this.#executeSlice(request);
    if (small) {
      await this.#saveSlice(small.slice, small.result, small.entry);
      return [this.#project, small.reply];
    }

    let next = base ?? this.#project;
    const preview = request.name === 'preview';
    const scoped =
      request.takeoffId !== undefined &&
      request.takeoffId !== mainId(this.#project);
    const beforePreview = preview
      ? scoped && request.takeoffId !== undefined
        ? this.calculationFor(request.takeoffId)
        : this.calculation
      : undefined;
    let calculation = base
      ? undefined
      : scoped
        ? this.#takeoffCalculations.get(request.takeoffId ?? '')
        : this.#calculation;
    let calculationChanged = false;
    let view: Project | undefined;
    let dirty = false;
    const deleted = new Set<string>();
    const flush = () => {
      if (view && deleted.size) {
        finishGeometryDeletes(view, deleted);
        deleted.clear();
      }
      if (dirty && view) mergeTakeoff(next, view);
      dirty = false;
      view = undefined;
    };
    const readCalculation = () =>
      (calculation ??= calculateSnapshot(
        view ?? takeoffProject(next, request.takeoffId),
      ));
    const accepted = this.#valid && (base ?? this.#valid);
    const draft = geometryDraft(next, request);
    const execute = (
      call: CommandCall,
      validateResult: boolean,
      deferDelete = false,
    ) => {
      const { mutates } = validateCommand(call);
      if (!validateResult) {
        // These reports include ownership lists from the merged project.
        if (
          !usesTakeoffView(call) ||
          [
            'takeoff.inspect',
            'construction.inspect',
            'construction.export',
          ].includes(call.name)
        )
          flush();
        else view ??= takeoffProject(next, call.takeoffId, true);
      }
      const defer =
        deferDelete || (view && mutates && canDeferMerge(next, view, call));
      if (
        (!calculationChanged || calculation) &&
        mutates &&
        changesCalculation(view ?? next, call, calculationChanged)
      ) {
        calculationChanged = true;
        calculation = undefined;
      }
      const result = executeCommandOnDraft(
        view ?? next,
        call,
        validateResult,
        readCalculation,
        {
          origin: request.origin ?? 'ui',
          ...(deferDelete && { deletedGeometryIds: deleted }),
          shareMainMaps: true,
          accepted,
        },
      );
      if (result.changed && view) {
        dirty = true;
        if (!defer) flush();
      }
      return result;
    };
    const run = (): { changed: boolean; data: unknown } => {
      // Rename writes only the root. Other commands need a private draft.
      if (draft) next = draft;
      else if (request.name === 'project.rename') next = { ...next };
      else if (definition.mutates || preview)
        next = commandDraft(next, request);
      if (request.name === 'batch' || preview) {
        const payload = request.payload as { commands: CommandCall[] };
        let changed = false;
        const results: unknown[] = [];
        for (const [index, call] of payload.commands.entries()) {
          try {
            if (
              ['batch', 'preview', 'history.undo', 'history.redo'].includes(
                call.name,
              ) ||
              call.name.startsWith('branch.')
            )
              throw new Error(
                'Batches and previews cannot contain session control commands',
              );
            if (call.takeoffId && call.takeoffId !== request.takeoffId)
              throw new Error(
                'Batch commands must share the envelope takeoffId',
              );
            // After a different edit the draft may be temporarily invalid.
            // Prune the first delete eagerly so resolution errors keep their index.
            const deferDelete =
              call.name === 'geometry.delete' &&
              (index === 0 ||
                payload.commands[index - 1]?.name === 'geometry.delete');
            const result = execute(
              {
                ...call,
                ...(request.takeoffId ? { takeoffId: request.takeoffId } : {}),
              },
              false,
              deferDelete,
            );
            if (
              deferDelete &&
              payload.commands[index + 1]?.name !== 'geometry.delete'
            )
              flush();
            changed ||= result.changed;
            results.push(result.data);
          } catch (error) {
            if (deleted.size) flush();
            throw new BatchChildError(
              index,
              call.name,
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        flush();
        validateProject(next, false, accepted);
        return { changed, data: results };
      }
      const result = execute(request, true);
      return { changed: result.changed, data: result.data };
    };
    let changed: boolean;
    let data: unknown;
    if (!base) ({ changed, data } = run());
    else {
      try {
        ({ changed, data } = run());
      } catch (error) {
        throw new ProjectConflictError(
          this.#project.id,
          this.#project.revision,
          `Stale expectedRevision ${String(base.revision)}. The request failed against revision ${String(base.revision)}: ${error instanceof Error ? error.message : String(error)} Reread the records you are editing at revision ${String(this.#project.revision)}, merge your changes, and submit the updated request.`,
        );
      }
    }
    if (preview) {
      const after = readCalculation();
      return [
        next,
        {
          data,
          changed,
          preview,
          previewStatus: previewStatus(after),
          quantityChanges: structuredClone(
            quantityChanges(beforePreview ?? this.calculation, after),
          ),
        },
      ];
    }
    if (base && changed) {
      const { project: merged, conflicts } = mergeProjects(
        base,
        next,
        this.#project,
        false,
        true,
      );
      if (conflicts.length)
        throw new ProjectConflictError(
          this.#project.id,
          this.#project.revision,
          `Stale expectedRevision ${String(base.revision)}. Later edits changed the same fields: ${describeConflicts(conflicts)}. Reread the records you are editing at revision ${String(this.#project.revision)}, merge your changes, and submit the updated request.`,
          conflicts,
        );
      try {
        validateProject(merged, false, this.#valid);
      } catch (error) {
        throw new ProjectConflictError(
          this.#project.id,
          this.#project.revision,
          `Stale expectedRevision ${String(base.revision)}. Combined with later edits, the request leaves an invalid project: ${error instanceof Error ? error.message : String(error)} Reread the records you are editing at revision ${String(this.#project.revision)}, merge your changes, and submit the updated request.`,
        );
      }
      next = merged;
      changed = !sameValue(merged, this.#project);
      calculationChanged = true;
      calculation = undefined;
    }
    if (!changed) {
      if (base) return [this.#project, { data, changed, preview: false }];
      if (!scoped) this.#calculation = calculation;
      else if (calculation && request.takeoffId)
        this.#takeoffCalculations.set(request.takeoffId, calculation);
      return [next, { data, changed, preview: false }];
    }

    // Merging a path refreshes ownership even when no membership changed.
    if (draft && sameValue(next.takeoffs, this.#project.takeoffs))
      next.takeoffs = this.#project.takeoffs;
    const entry =
      this.#historyLimit > 0
        ? difference(
            this.#project,
            next,
            request.name,
            request.historyActor ?? request.origin,
            calculationChanged,
          )
        : undefined;
    await this.#save(
      next,
      entry,
      calculationChanged,
      scoped ? undefined : calculation,
    );
    if (scoped && calculation && request.takeoffId)
      this.#takeoffCalculations.set(request.takeoffId, calculation);
    this.#accepted(entry);
    return [
      this.#project,
      {
        data,
        changed: true,
        preview: false,
        ...(base ? { mergedFromRevision: base.revision } : {}),
      },
    ];
  }

  /** Records a saved edit for undo and stale-request merges. */
  #accepted(entry: HistoryEntry | undefined): void {
    if (entry) {
      this.#undo.push(entry);
      this.#log(entry, 'edit');
    }
    if (this.#undo.length > this.#historyLimit) this.#undo.shift();
    this.#redo = [];
    this.#publish();
  }
  #log(changes: HistoryEntry, action: RevisionChange['action']): void {
    this.#changes.push({
      revision: this.#project.revision,
      changes,
      action,
      direction: action === 'undo' ? 'before' : 'after',
    });
    if (this.#changes.length > this.#historyLimit) this.#changes.shift();
  }

  async #travel(undo: boolean): Promise<SessionResult> {
    const source = undo ? this.#undo : this.#redo;
    const destination = undo ? this.#redo : this.#undo;
    const entry = source.at(-1);
    if (!entry) throw new Error(undo ? 'Nothing to undo' : 'Nothing to redo');
    const next = stepProject(this.#project, entry, undo ? 'before' : 'after');
    validateProject(next, false, this.#valid);
    const kept = this.#kept;
    const reused =
      entry.calculationChanged &&
      kept?.entry === entry &&
      sameCalculationInput(kept.project, next)
        ? kept
        : undefined;
    await this.#save(next, entry, entry.calculationChanged, reused?.main);
    if (reused) this.#takeoffCalculations = reused.takeoffs;
    source.pop();
    destination.push(entry);
    this.#log(entry, undo ? 'undo' : 'redo');
    this.#publish();
    return [
      this.#project,
      {
        data: { label: entry.label, origin: entry.origin },
        changed: true,
        preview: false,
      },
    ];
  }

  async #save(
    next: Project,
    changes: Changes | undefined,
    calculationChanged: boolean,
    calculation?: CalculationSnapshot,
    branches?: BranchWrite[],
    /** It came from the accepted project and these changes alone. */
    stepped = false,
  ): Promise<void> {
    next.revision = this.#project.revision + 1;
    if (this.#sharesRecords && changes && !stepped)
      shareRecords(next, this.#project, changes);
    // Only these can be new. Do not look at every record to find them.
    if (stepped)
      for (const { collection, id } of changes?.records ?? []) {
        const records: Record<string, Entity> = next[collection];
        if (Object.hasOwn(records, id)) freeze(records[id]);
        Object.freeze(records);
      }
    freeze(next);
    if (this.#persistence !== memory) {
      // Keep accepted state and history isolated from the adapter.
      const shared = this.#persistence.acceptsFrozenProjects;
      const previous = shared ? this.#project : this.project;
      const copy = shared ? next : structuredClone(next);
      if (next.takeoffId === undefined)
        validatedSaves.set(copy, this.#persistence);
      storageSaves.set(copy, {
        previous,
        persistence: this.#persistence,
        records: storageRecords(
          changes ?? changesBetween(this.#project, next),
          copy,
        ),
      });
      try {
        await (branches
          ? this.#persistence.save(previous, copy, branches)
          : this.#persistence.save(previous, copy));
      } finally {
        validatedSaves.delete(copy);
        storageSaves.delete(copy);
      }
    }
    if (next.geometries !== this.#project.geometries)
      rememberGeometry(
        next,
        stepped
          ? changes?.records.flatMap(({ collection, id }) =>
              collection === 'geometries' ? [id] : [],
            )
          : undefined,
      );
    // A reader may have warmed the accepted cache while persistence was pending.
    if (calculationChanged) {
      const main = this.#calculation;
      const takeoffs = this.#takeoffCalculations;
      this.#kept =
        changes && (main || takeoffs.size)
          ? { entry: changes, project: this.#project, main, takeoffs }
          : undefined;
      this.#takeoffCalculations = new Map();
    }
    this.#project = next;
    this.#checked = true;
    this.#calculation = calculationChanged
      ? calculation
      : (this.#calculation ?? calculation);
  }
  /** Replaces a branch head after a rebase; its earlier undo steps no longer apply. */
  async #adopt(next: Project): Promise<void> {
    await this.#save(next, undefined, true);
    this.#undo = [];
    this.#redo = [];
    this.#changes = [];
  }
  #publish(): void {
    for (const listener of this.#listeners) {
      try {
        listener(this.project);
      } catch {
        /* A subscriber cannot turn an already committed save into a failed command. */
      }
    }
    for (const listener of this.#changeListeners) {
      try {
        listener();
      } catch {
        /* The revision is already committed. */
      }
    }
  }

  #requireBranch(name: string): Branch {
    const branch = this.#branches.get(name);
    if (!branch)
      throw new Error(
        `Unknown branch ${name}. Use branch.list to see open branches, or branch.start to create one.`,
      );
    return branch;
  }
  #info(branch: Branch): BranchInfo {
    const revision = branch.loaded
      ? branch.loaded.head.#project.revision
      : branch.stored
        ? this.#reloadRevision(branch.stored)
        : 0;
    const problem = branch.loaded?.problem;
    const takeoffId = this.#selected(branch);
    return {
      name: branch.name,
      revision,
      baseRevision: branch.baseRevision,
      liveRevision: this.#project.revision,
      edits: branch.edits,
      unsavedEdits: branch.unsaved,
      ...(takeoffId === undefined ? {} : { takeoffId }),
      ...(problem === undefined ? {} : { problem }),
    };
  }
  #checkpointOf(branch: Branch): BranchCheckpoint {
    const { loaded, stored } = branch;
    if (!loaded) {
      if (!stored) throw new Error(`Branch ${branch.name} has no saved state`);
      return stored;
    }
    const head = loaded.head.#project;
    const takeoffId = this.#selected(branch);
    return {
      version: 2,
      name: branch.name,
      revision: head.revision,
      baseRevision: branch.baseRevision,
      ...(takeoffId === undefined ? {} : { takeoffId }),
      edits: branch.edits,
      log: [...branch.log],
      changes: changesBetween(loaded.base, head),
    };
  }
  #checkpoint(branch: Branch): Promise<void> {
    return this.#saveCheckpoints([branch]);
  }
  async #saveCheckpoints(branches: Branch[]): Promise<void> {
    const pending = branches.map((branch) => ({
      branch,
      checkpoint: this.#checkpointOf(branch),
    }));
    await this.#persistence.saveBranches?.(
      pending.map(({ branch, checkpoint }) => ({
        name: branch.name,
        checkpoint: structuredClone(checkpoint),
      })),
    );
    for (const { branch, checkpoint } of pending) {
      branch.stored = checkpoint;
      branch.unsaved = 0;
    }
  }
  /** Reloading shows later live edits, so earlier reads of the branch are stale. */
  #reloadRevision(stored: BranchCheckpoint): number {
    return (
      stored.revision + (stored.baseRevision === this.#project.revision ? 0 : 1)
    );
  }
  /** The selected takeoff, cleared when an edit or undo removed it. */
  #selected(branch: Branch): string | undefined {
    const id = branch.takeoffId;
    if (id !== undefined && branch.loaded)
      if (!Object.hasOwn(branch.loaded.head.#project.takeoffs, id)) {
        branch.takeoffId = undefined;
        branch.stored = undefined;
      }
    return branch.takeoffId;
  }
  /** Keeps memory bounded by unloading the least recently used branches. */
  async #makeRoom(except: Branch): Promise<void> {
    if (!except.loaded) {
      // A full quantity snapshot can cost about 10 KiB per drawing. Size the
      // cache when loading a branch, keeping repeated reads independent of size.
      const drawings = Object.keys(this.#project.geometries).length;
      this.#branchCalculationLimit = Math.max(
        1,
        Math.min(8, Math.floor(20_000 / drawings)),
      );
    }
    const loaded = [...this.#branches.values()]
      .filter((branch) => branch.loaded && branch !== except)
      .sort((a, b) => b.usedAt - a.usedAt);
    for (const other of loaded.slice(this.#branchCalculationLimit - 1)) {
      const head = other.loaded?.head;
      if (head) {
        head.#calculation = undefined;
        head.#takeoffCalculations.clear();
      }
    }
    for (const [index, other] of loaded.entries()) {
      if (index < unsavedBranchLimit - 1) continue;
      try {
        if (!other.stored || other.unsaved) await this.#checkpoint(other);
        if (!except.loaded && index >= loadedBranchLimit - 1)
          other.loaded = undefined;
      } catch {
        /* Keep it in memory; its edits are not saved anywhere else. */
      }
    }
  }
  async #load(branch: Branch): Promise<LoadedBranch> {
    branch.usedAt = ++this.#branchUse;
    await this.#makeRoom(branch);
    if (branch.loaded) return branch.loaded;
    const stored = branch.stored;
    if (!stored) throw new Error(`Branch ${branch.name} has no saved state`);
    // The checkpoint keeps only the records the branch changed. Merge them into
    // the current project as a rebase that keeps the branch's values, and keep
    // the old base value at each conflict so branch.merge still reports it.
    const live = this.#project;
    const { project: head, conflicts } = mergeProjects(
      restoreCheckpoint(live, stored, 'before'),
      restoreCheckpoint(live, stored, 'after'),
      live,
      true,
    );
    const base = conflicts.length ? structuredClone(live) : live;
    for (const conflict of conflicts)
      setPath(base, conflict.path, conflict.base);
    head.revision = this.#reloadRevision(stored);
    let problem: string | undefined;
    try {
      validateProject(head);
    } catch (error) {
      problem = `This branch does not fit the current project: ${error instanceof Error ? error.message : String(error)} Edit the branch to fix it, or discard it.`;
    }
    shareRecords(head, live);
    branch.baseRevision = this.#project.revision;
    branch.loaded = {
      base,
      baseMatchesLive: conflicts.length === 0,
      head: new ProjectSession(head, memory, this.#historyLimit, branchHead),
      ...(problem === undefined ? {} : { problem }),
    };
    if (stored.baseRevision !== live.revision || conflicts.length)
      branch.stored = undefined;
    return branch.loaded;
  }
  async #removeBranch(branch: Branch): Promise<void> {
    await this.#persistence.saveBranches?.([
      { name: branch.name, checkpoint: null },
    ]);
    this.#closeBranch(branch);
  }
  #closeBranch(branch: Branch): void {
    if (branch.timer !== undefined) clearTimeout(branch.timer);
    this.#closedBranches.set(branch.name, this.#info(branch).revision);
    this.#branches.delete(branch.name);
  }
  #record(branch: Branch, request: CommandRequest, revision: number): void {
    const payload = request.payload as { commands?: CommandCall[] } | undefined;
    branch.log.push({
      revision,
      command: request.name,
      ...(request.takeoffId === undefined
        ? {}
        : { takeoffId: request.takeoffId }),
      ...(request.name === 'batch' && Array.isArray(payload?.commands)
        ? { commands: payload.commands.map((call) => call.name) }
        : {}),
      at: new Date().toISOString(),
    });
    if (branch.log.length > branchLogLimit) branch.log.shift();
    branch.edits++;
    branch.unsaved++;
    branch.stored = undefined;
    if (branch.loaded) delete branch.loaded.diff;
    if (branch.timer !== undefined) return;
    branch.timer = setTimeout(() => {
      branch.timer = undefined;
      this.#enqueue(async () => {
        if (this.#branches.get(branch.name) === branch && branch.unsaved > 0)
          await this.#checkpoint(branch);
      }).catch(() => undefined);
    }, checkpointMs);
    // A pending save must not keep a command-line process running.
    (branch.timer as unknown as { unref?: () => void }).unref?.();
  }

  async #executeBranch(request: CommandRequest): Promise<SessionResult> {
    const definition = validateCommand(request);
    if (request.branch === undefined) {
      checkObservation(this.observation, request);
      if (request.name === 'branch.start') return this.#startBranch(request);
      if (request.name === 'branch.list')
        return [
          this.#project,
          {
            data: this.branches,
            changed: false,
            preview: false,
          },
        ];
      throw new Error(
        `${request.name} needs the branch request field. Use branch.list to see open branches.`,
      );
    }
    if (request.name === 'branch.start' || request.name === 'branch.list')
      throw new Error(`Send ${request.name} without the branch request field.`);
    const branch = this.#requireBranch(request.branch);
    const loaded = await this.#load(branch);
    const head = loaded.head;
    if (!request.name.startsWith('branch.')) {
      const call: CommandRequest = { ...request };
      delete call.branch;
      const [project, result] = await head
        .#enqueue(() => head.#execute(call))
        .catch((error: unknown) => {
          if (loaded.problem && error instanceof Error)
            error.message += ` ${loaded.problem}`;
          throw error;
        });
      if (result.changed && !result.preview) {
        this.#record(branch, request, head.#project.revision);
        delete loaded.problem;
        if (branch.unsaved >= checkpointEdits)
          await this.#checkpoint(branch).catch(() => undefined);
      }
      return [project, { ...result, branch: this.#info(branch) }];
    }
    checkObservation(head.observation, request);
    const live = this.#project;
    const current = head.#project;
    const unchanged = (data: unknown): SessionResult => [
      current,
      { data, changed: false, preview: false, branch: this.#info(branch) },
    ];
    switch (request.name) {
      case 'branch.log':
        return unchanged({
          ...this.#info(branch),
          entries: structuredClone(branch.log),
          omitted: branch.edits - branch.log.length,
        });
      case 'branch.diff':
        return unchanged({
          ...this.#info(branch),
          ...structuredClone(
            this.#diff(branch, loaded, request.takeoffId ?? mainId(live)),
          ),
        });
      case 'branch.discard':
        await this.#removeBranch(branch);
        return [
          this.#project,
          {
            data: { discarded: branch.name, edits: branch.edits },
            changed: false,
            preview: false,
          },
        ];
      case 'branch.rebase': {
        const { project: rebased, conflicts } = mergeProjects(
          loaded.base,
          current,
          live,
          true,
        );
        // Where one side deleted what the other changed, live wins. Deleting a
        // phase that live drew into would otherwise move that drawing to Main.
        for (const conflict of conflicts)
          if (conflict.incoming === undefined || conflict.live === undefined)
            setPath(rebased, conflict.path, conflict.live);
        try {
          validateProject(rebased);
        } catch (error) {
          throw new Error(
            `Rebasing branch ${branch.name} onto revision ${String(live.revision)} would leave an invalid project: ${error instanceof Error ? error.message : String(error)} Edit the branch to fix it, or discard it.`,
          );
        }
        shareRecords(rebased, live);
        await head.#adopt(rebased);
        loaded.base = live;
        loaded.baseMatchesLive = true;
        delete loaded.problem;
        branch.baseRevision = live.revision;
        this.#record(branch, request, head.#project.revision);
        await this.#checkpoint(branch).catch(() => undefined);
        return [
          head.#project,
          {
            data: { ...this.#info(branch), conflicts },
            changed: true,
            preview: false,
            branch: this.#info(branch),
          },
        ];
      }
      case 'branch.merge':
        return this.#merge(branch, loaded, request);
      default:
        throw new Error(`Unknown branch command ${definition.name}`);
    }
  }

  #diff(branch: Branch, loaded: LoadedBranch, takeoffId: string) {
    const live = this.#project;
    const head = loaded.head;
    const current = head.#project;
    const cached = loaded.diff;
    if (
      cached &&
      cached.branchRevision === current.revision &&
      cached.liveRevision === live.revision &&
      cached.takeoffId === takeoffId
    )
      return cached.payload;
    const useHead =
      branch.baseRevision === live.revision &&
      loaded.baseMatchesLive &&
      loaded.problem === undefined;
    const { project: merged, conflicts } = useHead
      ? { project: current, conflicts: [] }
      : mergeProjects(loaded.base, current, live);
    let invalid: string | undefined;
    if (!useHead && !conflicts.length)
      try {
        validateProject(merged);
      } catch (error) {
        invalid = error instanceof Error ? error.message : String(error);
      }
    const quantities =
      !conflicts.length &&
      invalid === undefined &&
      live.takeoffs[takeoffId] &&
      merged.takeoffs[takeoffId]
        ? quantityChanges(
            this.calculationFor(takeoffId),
            useHead
              ? head.calculationFor(takeoffId)
              : calculateSnapshot(takeoffProject(merged, takeoffId)),
          )
        : undefined;
    const payload = {
      changes: changedPaths(loaded.base, current),
      conflicts,
      mergeable: !conflicts.length && invalid === undefined,
      ...(invalid === undefined ? {} : { invalid }),
      ...(quantities ? { quantityChanges: quantities } : {}),
    };
    loaded.diff = {
      branchRevision: current.revision,
      liveRevision: live.revision,
      takeoffId,
      payload,
    };
    return payload;
  }

  async #startBranch(request: CommandRequest): Promise<SessionResult> {
    const { name } = request.payload as { name: string };
    if (!branchNamePattern.test(name))
      throw new Error(
        'Branch names have 1 to 64 letters, digits, dots, hyphens or underscores and start with a letter or digit.',
      );
    if (this.#branches.has(name))
      throw new Error(
        `Branch ${name} already exists. Choose another name, or send requests to it with the branch request field.`,
      );
    if (this.#branches.size >= branchLimit)
      throw new Error(
        `${String(branchLimit)} branches are open. Merge or discard finished branches first; branch.list shows them.`,
      );
    const branch: Branch = {
      name,
      baseRevision: this.#project.revision,
      takeoffId: request.takeoffId,
      edits: 0,
      log: [],
      unsaved: 0,
      timer: undefined,
      usedAt: ++this.#branchUse,
      loaded: undefined,
      stored: undefined,
    };
    await this.#makeRoom(branch);
    // A late request for an earlier branch with this name must not match.
    const closed = this.#closedBranches.get(name);
    branch.loaded = {
      base: this.#project,
      baseMatchesLive: true,
      head: new ProjectSession(
        { ...this.#project, revision: closed === undefined ? 0 : closed + 1 },
        memory,
        this.#historyLimit,
        branchHead,
      ),
    };
    this.#branches.set(name, branch);
    try {
      await this.#checkpoint(branch);
    } catch (error) {
      this.#branches.delete(name);
      throw error;
    }
    return [
      branch.loaded.head.#project,
      {
        data: this.#info(branch),
        changed: false,
        preview: false,
        branch: this.#info(branch),
      },
    ];
  }

  /** Applies a branch to live as one revision and one undo step, then closes it. */
  async #merge(
    branch: Branch,
    loaded: LoadedBranch,
    request: CommandRequest,
  ): Promise<SessionResult> {
    const live = this.#project;
    const head = loaded.head.#project;
    const changes = changedPaths(loaded.base, head);
    const { project: merged, conflicts } = mergeProjects(
      loaded.base,
      head,
      live,
    );
    if (conflicts.length)
      throw new MergeConflictError(
        `Branch ${branch.name} conflicts with live edits in ${String(conflicts.length)} field(s): ${describeConflicts(conflicts)}. Run branch.diff to compare the values. Then edit the branch and merge again, or run branch.rebase to keep the branch's values.`,
        conflicts,
        this.#info(branch),
      );
    try {
      validateProject(merged);
    } catch (error) {
      throw new MergeConflictError(
        `Merging branch ${branch.name} would leave an invalid project: ${error instanceof Error ? error.message : String(error)} Edit the branch to fix it, or discard it.`,
        [],
        this.#info(branch),
      );
    }
    const data = {
      merged: branch.name,
      edits: branch.edits,
      changes,
    };
    if (sameValue(merged, live)) {
      await this.#removeBranch(branch);
      return [
        this.#project,
        {
          data,
          changed: false,
          preview: false,
        },
      ];
    }
    const entry =
      this.#historyLimit > 0
        ? difference(live, merged, 'branch.merge', request.origin, true)
        : undefined;
    await this.#save(merged, entry, true, undefined, [
      { name: branch.name, checkpoint: null },
    ]);
    this.#closeBranch(branch);
    this.#accepted(entry);
    return [this.#project, { data, changed: true, preview: false }];
  }
}

function describeConflicts(conflicts: MergeConflict[]): string {
  const paths = conflicts
    .slice(0, 5)
    .map((conflict) => conflict.path.join('.'));
  return (
    paths.join(', ') +
    (conflicts.length > 5 ? ` and ${String(conflicts.length - 5)} more` : '')
  );
}
