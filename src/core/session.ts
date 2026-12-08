import {
  commandRegistry,
  executeCommandOnDraft,
  validateCommand,
  validateProject,
} from './commands';
import {
  calculateSnapshot,
  changesCalculation,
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
import { mainId, takeoffProject } from './takeoffs';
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
}
interface ExtensionChange<T> {
  before: T;
  after: T;
}
/** Record-level before/after values that can be applied in either direction. */
interface Changes {
  beforeName: string;
  afterName: string;
  records: RecordChange[];
  construction: ExtensionChange<Project['construction']> | undefined;
  review: ExtensionChange<Project['review']> | undefined;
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
/** The state at `revision` came from applying `changes` toward `direction`. */
interface RevisionChange {
  revision: number;
  changes: Changes;
  direction: 'before' | 'after';
}
export interface HistoryItem {
  label: string;
  origin: string;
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

function changesBetween(before: Project, after: Project): Changes {
  const records: RecordChange[] = [];
  for (const collection of collections) {
    const previous = before[collection];
    const next = after[collection];
    if (previous === next) continue;
    for (const id of new Set([
      ...Object.keys(previous),
      ...Object.keys(next),
    ])) {
      if (JSON.stringify(previous[id]) !== JSON.stringify(next[id])) {
        records.push({
          collection,
          id,
          before: structuredClone(previous[id]),
          after: structuredClone(next[id]),
        });
      }
    }
  }
  return {
    beforeName: before.name,
    afterName: after.name,
    records,
    construction: extensionChange(before.construction, after.construction),
    review: extensionChange(before.review, after.review),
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

function applyChanges(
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
  if (changes.construction) {
    const construction = changes.construction[direction];
    if (construction) next.construction = structuredClone(construction);
    else delete next.construction;
  }
  if (changes.review) {
    const review = changes.review[direction];
    if (review) next.review = structuredClone(review);
    else delete next.review;
  }
  if (changes.notes) {
    const notes = changes.notes[direction];
    if (notes === undefined) delete next.notes;
    else next.notes = notes;
  }
  for (const change of changes.records) {
    const records: Record<string, Entity> = next[change.collection];
    const entity = change[direction];
    if (entity === undefined) Reflect.deleteProperty(records, change.id);
    else records[change.id] = structuredClone(entity);
  }
}
function restore(
  project: Project,
  changes: Changes,
  direction: 'before' | 'after',
): Project {
  const next = structuredClone(project);
  applyChanges(next, changes, direction);
  return next;
}

const branchNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Branches beyond this many are written to their checkpoints and unloaded. */
const loadedBranchLimit = 8;
const branchLimit = 50;
const checkpointEdits = 10;
const checkpointMs = 60_000;
const branchLogLimit = 200;
// Execution retains its project internally until the public caller requests a snapshot.
type SessionResult = [project: Project, result: Omit<CommandResult, 'project'>];

const memory: PersistencePort = { save: () => Promise.resolve() };
// Only the save implementation that received the validated copy can consume it.
const validatedSaves = new WeakMap<Project, PersistencePort>();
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
interface BranchCheckpoint {
  version: 1;
  name: string;
  revision: number;
  baseRevision: number;
  takeoffId?: string;
  edits: number;
  log: BranchLogEntry[];
  changes: Changes;
}
interface LoadedBranch {
  base: Project;
  head: ProjectSession;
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
  stored: BranchCheckpoint | undefined;
}
export interface BranchView {
  session: Pick<
    ProjectSession,
    | 'project'
    | 'observation'
    | 'calculationFor'
    | 'mainTakeoffId'
    | 'hasTakeoff'
    | 'takeoffInfo'
    | 'takeoffName'
  >;
  takeoffId: string | undefined;
}

function readCheckpoint(input: unknown): BranchCheckpoint | undefined {
  const value = input as Partial<BranchCheckpoint> | null;
  const integer = (item: unknown) =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  if (
    !value ||
    value.version !== 1 ||
    typeof value.name !== 'string' ||
    !branchNamePattern.test(value.name) ||
    !integer(value.revision) ||
    !integer(value.baseRevision) ||
    !integer(value.edits) ||
    !Array.isArray(value.log) ||
    (value.takeoffId !== undefined && typeof value.takeoffId !== 'string') ||
    typeof value.changes?.beforeName !== 'string' ||
    typeof value.changes.afterName !== 'string' ||
    !Array.isArray(value.changes.records) ||
    !value.changes.records.every(
      (change: RecordChange | null) =>
        typeof change === 'object' &&
        change !== null &&
        (collections as readonly string[]).includes(change.collection) &&
        typeof change.id === 'string' &&
        !['__proto__', 'constructor', 'prototype'].includes(change.id),
    )
  )
    return undefined;
  return value as BranchCheckpoint;
}

/** Owns accepted state; drafts and source asset bytes belong outside this session. */
export class ProjectSession {
  #project: Project;
  #calculation: CalculationSnapshot | undefined;
  #takeoffCalculations = new Map<string, CalculationSnapshot>();
  #queue: Promise<void> = Promise.resolve();
  #undo: HistoryEntry[] = [];
  #redo: HistoryEntry[] = [];
  /** Recent saved revisions, newest last, for merging stale requests. */
  #changes: RevisionChange[] = [];
  #branches = new Map<string, Branch>();
  /** Last revision of each closed branch, so a reused name never repeats one. */
  #closedBranches = new Map<string, number>();
  #branchUse = 0;
  #listeners = new Set<(project: Project) => void>();
  #changeListeners = new Set<() => void>();
  readonly #persistence: PersistencePort;
  readonly #historyLimit: number;

  constructor(
    project: Project,
    persistence: PersistencePort,
    historyLimit = 50,
    validate = true,
  ) {
    if (validate) validateProject(project);
    if (!Number.isInteger(historyLimit) || historyLimit < 0)
      throw new Error('History limit must be a nonnegative integer');
    this.#project = structuredClone(project);
    this.#persistence = persistence;
    this.#historyLimit = historyLimit;
  }

  get project(): Project {
    return structuredClone(this.#project);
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
  takeoffName(id: string): string | undefined {
    return this.#project.takeoffs[id]?.name;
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
      const failed: string[] = [];
      let reason: unknown;
      for (const branch of this.#branches.values()) {
        if (branch.unsaved === 0) continue;
        try {
          await this.#checkpoint(branch);
        } catch (error) {
          failed.push(branch.name);
          reason ??= error;
        }
      }
      if (failed.length)
        throw new Error(
          `Branch edits were not saved for ${failed.join(', ')}: ${reason instanceof Error ? reason.message : String(reason)}`,
        );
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
    const project = structuredClone(this.#project);
    for (let index = this.#changes.length - 1; index >= 0; index--) {
      const change = this.#changes[index];
      if (!change || change.revision <= revision) break;
      applyChanges(
        project,
        change.changes,
        change.direction === 'after' ? 'before' : 'after',
      );
    }
    project.revision = revision;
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

    let next = base ?? this.#project;
    const preview = request.name === 'preview';
    const scoped =
      request.takeoffId !== undefined &&
      request.takeoffId !== mainId(this.#project);
    const beforePreview = preview
      ? scoped
        ? calculateSnapshot(takeoffProject(this.#project, request.takeoffId))
        : this.calculation
      : undefined;
    let calculation = base
      ? undefined
      : scoped
        ? this.#takeoffCalculations.get(request.takeoffId ?? '')
        : this.#calculation;
    let calculationChanged = false;
    const readCalculation = () =>
      (calculation ??= calculateSnapshot(
        takeoffProject(next, request.takeoffId),
      ));
    const execute = (call: CommandCall, validateResult: boolean) => {
      if (
        validateCommand(call).mutates &&
        changesCalculation(takeoffProject(next, call.takeoffId), call)
      ) {
        calculationChanged = true;
        calculation = undefined;
      }
      return executeCommandOnDraft(
        next,
        call,
        validateResult,
        readCalculation,
        request.origin,
      );
    };
    const run = (): { changed: boolean; data: unknown } => {
      if (request.name === 'batch' || preview) {
        next = structuredClone(next);
        let changed = false;
        const payload = request.payload as { commands: CommandCall[] };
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
            const result = execute(
              {
                ...call,
                ...(request.takeoffId ? { takeoffId: request.takeoffId } : {}),
              },
              false,
            );
            changed ||= result.changed;
            results.push(result.data);
          } catch (error) {
            throw new BatchChildError(
              index,
              call.name,
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        validateProject(next);
        return { changed, data: results };
      }
      if (definition.mutates) {
        // Rename changes only top-level metadata; the other records stay private.
        next =
          request.name === 'project.rename'
            ? { ...next }
            : structuredClone(next);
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
          previewStatus: {
            calculationComplete: after.complete,
            constructionComplete: after.model.complete,
            diagnostics: [
              ...structuredClone(after.model.diagnostics),
              ...after.outputs
                .filter(
                  (output) =>
                    output.modeling === 'estimate' && !output.complete,
                )
                .flatMap((output) =>
                  output.diagnostics.map((message) => ({
                    assignmentId: output.assignmentId,
                    outputId: output.outputId,
                    message,
                  })),
                ),
            ],
          },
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
      );
      if (conflicts.length)
        throw new ProjectConflictError(
          this.#project.id,
          this.#project.revision,
          `Stale expectedRevision ${String(base.revision)}. Later edits changed the same fields: ${describeConflicts(conflicts)}. Reread the records you are editing at revision ${String(this.#project.revision)}, merge your changes, and submit the updated request.`,
          conflicts,
        );
      try {
        validateProject(merged);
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

    const entry =
      this.#historyLimit > 0
        ? difference(
            this.#project,
            next,
            request.name,
            request.origin,
            calculationChanged,
          )
        : undefined;
    await this.#save(
      next,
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
      this.#log(entry, 'after');
    }
    if (this.#undo.length > this.#historyLimit) this.#undo.shift();
    this.#redo = [];
    this.#publish();
  }
  #log(changes: Changes, direction: 'before' | 'after'): void {
    this.#changes.push({
      revision: this.#project.revision,
      changes,
      direction,
    });
    if (this.#changes.length > this.#historyLimit) this.#changes.shift();
  }

  async #travel(undo: boolean): Promise<SessionResult> {
    const source = undo ? this.#undo : this.#redo;
    const destination = undo ? this.#redo : this.#undo;
    const entry = source.at(-1);
    if (!entry) throw new Error(undo ? 'Nothing to undo' : 'Nothing to redo');
    const next = restore(this.#project, entry, undo ? 'before' : 'after');
    validateProject(next);
    await this.#save(next, entry.calculationChanged);
    source.pop();
    destination.push(entry);
    this.#log(entry, undo ? 'before' : 'after');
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
    calculationChanged: boolean,
    calculation?: CalculationSnapshot,
    branches?: BranchWrite[],
  ): Promise<void> {
    next.revision = this.#project.revision + 1;
    if (this.#persistence !== memory) {
      // Keep accepted state and history isolated from the adapter.
      const previous = this.project;
      const copy = structuredClone(next);
      if (next.takeoffId === undefined)
        validatedSaves.set(copy, this.#persistence);
      try {
        await (branches
          ? this.#persistence.save(previous, copy, branches)
          : this.#persistence.save(previous, copy));
      } finally {
        validatedSaves.delete(copy);
      }
    }
    this.#project = next;
    // A reader may have warmed the accepted cache while persistence was pending.
    if (calculationChanged) this.#takeoffCalculations.clear();
    this.#calculation = calculationChanged
      ? calculation
      : (this.#calculation ?? calculation);
  }
  /** Replaces a branch head after a rebase; its earlier undo steps no longer apply. */
  async #adopt(next: Project): Promise<void> {
    await this.#save(next, true);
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
    return {
      version: 1,
      name: branch.name,
      revision: head.revision,
      baseRevision: branch.baseRevision,
      ...(branch.takeoffId === undefined
        ? {}
        : { takeoffId: branch.takeoffId }),
      edits: branch.edits,
      log: branch.log,
      changes: changesBetween(loaded.base, head),
    };
  }
  async #checkpoint(branch: Branch): Promise<BranchCheckpoint> {
    const checkpoint = this.#checkpointOf(branch);
    await this.#persistence.saveBranches?.([
      { name: branch.name, checkpoint: structuredClone(checkpoint) },
    ]);
    branch.unsaved = 0;
    return checkpoint;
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
      if (!Object.hasOwn(branch.loaded.head.#project.takeoffs, id))
        branch.takeoffId = undefined;
    return branch.takeoffId;
  }
  /** Keeps memory bounded by unloading the least recently used branches. */
  async #makeRoom(except: Branch): Promise<void> {
    const loaded = [...this.#branches.values()]
      .filter((branch) => branch.loaded && branch !== except)
      .sort((a, b) => a.usedAt - b.usedAt);
    while (loaded.length >= loadedBranchLimit) {
      const victim = loaded.shift();
      if (!victim) break;
      try {
        victim.stored = await this.#checkpoint(victim);
        victim.loaded = undefined;
      } catch {
        /* Keep it in memory; its edits are not saved anywhere else. */
      }
    }
  }
  async #load(branch: Branch): Promise<LoadedBranch> {
    branch.usedAt = ++this.#branchUse;
    if (branch.loaded) return branch.loaded;
    const stored = branch.stored;
    if (!stored) throw new Error(`Branch ${branch.name} has no saved state`);
    await this.#makeRoom(branch);
    // The checkpoint keeps only the records the branch changed. Merge them into
    // the current project as a rebase that keeps the branch's values, and keep
    // the old base value at each conflict so branch.merge still reports it.
    const live = this.#project;
    const { project: head, conflicts } = mergeProjects(
      restore(live, stored.changes, 'before'),
      restore(live, stored.changes, 'after'),
      live,
      true,
    );
    const base = structuredClone(live);
    for (const conflict of conflicts)
      setPath(base, conflict.path, conflict.base);
    head.revision = this.#reloadRevision(stored);
    let problem: string | undefined;
    try {
      validateProject(head);
    } catch (error) {
      problem = `This branch does not fit the current project: ${error instanceof Error ? error.message : String(error)} Edit the branch to fix it, or discard it.`;
    }
    branch.baseRevision = this.#project.revision;
    branch.loaded = {
      base,
      head: new ProjectSession(head, memory, this.#historyLimit, false),
      ...(problem === undefined ? {} : { problem }),
    };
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
    clearTimeout(branch.timer);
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
      case 'branch.diff': {
        const { project: merged, conflicts } = mergeProjects(
          loaded.base,
          current,
          live,
        );
        let invalid: string | undefined;
        if (!conflicts.length)
          try {
            validateProject(merged);
          } catch (error) {
            invalid = error instanceof Error ? error.message : String(error);
          }
        const takeoffId = request.takeoffId ?? mainId(live);
        const quantities =
          !conflicts.length &&
          invalid === undefined &&
          live.takeoffs[takeoffId] &&
          merged.takeoffs[takeoffId]
            ? quantityChanges(
                this.calculationFor(takeoffId),
                calculateSnapshot(takeoffProject(merged, takeoffId)),
              )
            : undefined;
        return unchanged({
          ...this.#info(branch),
          changes: changedPaths(loaded.base, current),
          conflicts,
          mergeable: !conflicts.length && invalid === undefined,
          ...(invalid === undefined ? {} : { invalid }),
          ...(quantities
            ? { quantityChanges: structuredClone(quantities) }
            : {}),
        });
      }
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
        await head.#adopt(rebased);
        loaded.base = structuredClone(live);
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
      base: this.project,
      head: new ProjectSession(
        { ...this.#project, revision: closed === undefined ? 0 : closed + 1 },
        memory,
        this.#historyLimit,
        false,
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
    await this.#save(merged, true, undefined, [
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
