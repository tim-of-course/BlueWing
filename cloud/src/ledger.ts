import { indexChanges } from '../../src/cloud/change-index';
import {
  joinLines,
  projectLength,
  projectLimit,
  projectLines,
  textLimit,
} from '../../src/cloud/project-stream';
import {
  journalEntry,
  packOwnership,
  type DeltaVersion,
  type WireChange,
} from '../../src/cloud/ownership-delta';
import { freeze } from '../../src/core/calculation-state';
import { commandRegistry, validateProject } from '../../src/core/commands';
import {
  packRevision,
  unpackRevision,
  previousRevision,
  type JournalChange,
} from '../../src/core/membership-delta';
import {
  applyChanges,
  historyStacks,
  ownedProject,
  ProjectConflictError,
  ProjectSession,
  stepProject,
  trustedProject,
  type RevisionChange,
} from '../../src/core/session';
import type { Project, CommandCall } from '../../src/core/types';
import type {
  ModelReference,
  ModelSteps,
  ModelUpdate,
  NamedModel,
} from '../../src/cloud/jobs';
import type { Edit, EditResult, ProjectSync } from '../../src/cloud/protocol';
import {
  fields,
  hash,
  id,
  integer,
  now,
  diagnostic,
  Problem,
  requireThat,
  requireWrite,
  str,
  uid,
  type Actor,
} from './common';

export type Outcome<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string; details?: unknown };
export function unwrap<T>(reply: Outcome<T>): T {
  if (!reply.ok) throw new Problem(reply.status, reply.message, reply.details);
  return reply.value;
}
export async function attempt<T>(
  action: () => T | Promise<T>,
): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    if (error instanceof Problem)
      return {
        ok: false,
        status: error.status,
        message: error.message,
        details: error.details,
      };
    if (error instanceof ProjectConflictError)
      return {
        ok: false,
        status: 409,
        message: error.message,
        details: {
          code: error.code,
          projectId: error.projectId,
          revision: error.revision,
          conflicts: error.conflicts?.slice(0, 8),
        },
      };
    console.error('Room operation failed', diagnostic(error));
    return {
      ok: false,
      status: 500,
      message:
        'Could not commit the request. Retry with the same operation ID.',
    };
  }
}
export async function command<T>(action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ProjectConflictError || error instanceof Problem)
      throw error;
    throw new Problem(
      400,
      error instanceof Error ? error.message : 'Invalid command',
    );
  }
}

// SQLite KV values have a per-row limit. Split large snapshots and patches,
// leaving small, common edits as a single synchronous write.
const chunk = 400_000;
const checkpointInterval = 64;
const historyLength = 50;
const historyBudget = 4_000_000;
/** Saved edits an estimate can step over, and their characters. It can always
 * step over the latest one. */
const namedStates = 16;
const stepLength = 64_000;
/** The project server has room for one far larger edit, such as a merge. */
const largeOperation = 24_000_000;
/** The parts of Durable Object storage a ledger uses. The project server gives
 * it an outbox instead, so this module loads without the Worker's types. */
export interface KeyValues {
  // Cloudflare's own signature: the caller names what it saved.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  get<T = unknown>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): boolean;
  list<T = unknown>(options: { prefix: string }): Iterable<[string, T]>;
}
interface Storage {
  readonly kv: KeyValues;
  transactionSync(action: () => void): void;
}
function write(kv: KeyValues, key: string, text: string, limit = textLimit) {
  requireThat(
    text.length <= limit,
    413,
    'Project or operation exceeds the pilot size limit',
  );
  if (text.length <= chunk) {
    kv.put(key, text);
    return;
  }
  const count = Math.ceil(text.length / chunk);
  kv.put(key, count);
  for (let i = 0; i < count; i++)
    kv.put(key + ':' + String(i), text.slice(i * chunk, (i + 1) * chunk));
}
function save(kv: KeyValues, key: string, value: unknown, limit = textLimit) {
  write(kv, key, JSON.stringify(value), limit);
}
function raw(kv: KeyValues, key: string) {
  const value = kv.get<number | string>(key);
  requireThat(value !== undefined, 500, 'Project journal is incomplete');
  let text = '';
  if (typeof value === 'string') text = value;
  else
    for (let i = 0; i < value; i++) {
      const part = kv.get<string>(key + ':' + String(i));
      requireThat(part !== undefined, 500, 'Project snapshot is incomplete');
      text += part;
    }
  return text;
}
interface Lines {
  lines: number;
  length: number;
}
function storedLength(kv: KeyValues, key: string) {
  const value = kv.get<number | string | Lines>(key);
  if (typeof value === 'object') return value.length;
  if (typeof value !== 'number') return value?.length ?? 0;
  const last = kv.get<string>(key + ':' + String(value - 1));
  return (value - 1) * chunk + (last?.length ?? 0);
}
function read(kv: KeyValues, key: string): unknown {
  return JSON.parse(raw(kv, key)) as unknown;
}
const lineKey = (key: string, index: number) => `${key}:line:${String(index)}`;
const snapshotKey = (revision: number) => 'snapshot:' + String(revision);
/** Notices damaged rows. This is not protection against a chosen text. */
function checksum(text: string) {
  let sum = 0x811c9dc5;
  for (let i = 0; i < text.length; i++)
    sum = Math.imul(sum ^ text.charCodeAt(i), 0x01000193);
  return `${String(text.length)}:${String(sum)}`;
}

interface Receipt {
  digest: string;
  value: unknown;
}
interface Audit {
  revision: number;
  by: string;
  actorId: string;
  command: string;
  at: number;
  source: Actor['kind'];
}
export type Operation = { key: string; digest: string };
export async function operation(
  actor: Actor,
  operationId: string,
  payload: unknown,
): Promise<Operation> {
  const token = id(operationId, 'operationId');
  return {
    key: 'op:' + actor.id + ':' + token,
    digest: await hash(JSON.stringify(payload)),
  };
}

export function verifyEdit(edit: Edit, agent: boolean) {
  integer(edit.expectedRevision, 'expectedRevision');
  id(edit.operationId, 'operationId');
  if (edit.takeoffId !== undefined) str(edit.takeoffId, 'takeoffId');
  const check = (call: CommandCall, child: boolean) => {
    const name = str(call.name, 'command name');
    const definition = commandRegistry.find((c) => c.name === name);
    requireThat(
      definition?.mutates &&
        !name.startsWith('branch.') &&
        !(child && name === 'batch'),
      400,
      'Send only project edits here',
    );
    if (edit.addSheets)
      requireThat(
        name === (child ? 'sheet.put' : 'batch'),
        400,
        'Send only new sheets here',
      );
    else if (agent)
      requireThat(
        !name.startsWith('history.') && name !== 'sheet.put',
        403,
        'Use the editor for PDF source changes and undo',
      );
  };
  check(edit, false);
  if (edit.name === 'batch') {
    const { commands } = fields(edit.payload);
    const maximum =
      (!agent || edit.addSheets) &&
      Array.isArray(commands) &&
      commands.every((call: unknown) => fields(call).name === 'sheet.put')
        ? 2000
        : 300;
    requireThat(
      Array.isArray(commands) &&
        commands.length >= 1 &&
        commands.length <= maximum,
      400,
      `Pass 1 to ${String(maximum)} edits in a batch`,
    );
    for (const call of commands)
      check(fields(call) as unknown as CommandCall, true);
  }
}

/** Undo and redo belong to whoever made the change on top of each stack. */
export const ownHistory = (
  { undo, redo }: ProjectSync['history'],
  member: string,
): ProjectSync['history'] => ({
  undo: undo.at(-1)?.origin === member ? undo : [],
  redo: redo.at(-1)?.origin === member ? redo : [],
});

/** Keep only pages the project lacks and place them after its sheets. An agent
 * can therefore never replace a sheet or clear its scale. */
function newSheets(edit: Edit, sheets: Project['sheets'], revision: number) {
  const { commands } = edit.payload as {
    commands: CommandCall[];
  };
  let order = Math.max(
    -1,
    ...Object.values(sheets).map((sheet) => sheet.order ?? sheet.pageIndex),
  );
  const known = new Set(Object.keys(sheets));
  const added: CommandCall[] = [];
  for (const { name, payload } of commands) {
    const sheet = fields(payload);
    // Save the checked ID, not the one sent, which may have spaces around it.
    const sheetId = id(sheet.id);
    if (known.has(sheetId)) continue;
    known.add(sheetId);
    added.push({ name, payload: { ...sheet, id: sheetId, order: ++order } });
  }
  return added.length
    ? { ...edit, expectedRevision: revision, payload: { commands: added } }
    : undefined;
}

const own = (project: Project) =>
  new ProjectSession(project, undefined, undefined, ownedProject);
/** The base was checked, so check only what the draft's saved edits changed. */
function checkedDraft(project: Project, base: Project) {
  validateProject(project, false, base);
  return new ProjectSession(project, undefined, undefined, trustedProject);
}

/** Rows the project server produced for one accepted edit. */
export type Rows = [key: string, value: unknown][];
export interface Accepted {
  /** Absent when nothing changed. */
  rows?: Rows;
  projectName: string;
  /** This revision is due a saved copy. */
  checkpoint?: number;
}
/** Keeps an exact project open for an estimate, in place of sending it. */
export interface ModelPins {
  pin(job: Omit<ModelUpdate, 'from' | 'changes'>): ModelReference;
  /** Whether the open project passes every check, not only an edit of it. */
  sound(): boolean;
}

export class Ledger {
  readonly kv: KeyValues;
  private active: ProjectSession | undefined;
  // Only a draft may borrow revision zero. Its parent journal is immutable.
  // Its text is dropped once draftBase holds the parsed copy.
  private pinned?: {
    revision: number;
    length: number;
    checked: boolean;
    text?: string;
  };
  private exported:
    | { revision: number; text: string }
    | { revision: number; project: Project }
    | undefined;
  private draftBase: { project: Project; revision: number } | undefined;
  private linked: number | undefined;
  private viewed: Readonly<Project> | undefined;
  private sizes: number[] = [];
  private sizeBound = 0;
  /** The name at the latest commit, without loading the project to read it. */
  projectName = '';
  private tail = Promise.resolve();
  /** Actions queued so far, to tell whether two were queued back to back. */
  turns = 0;
  constructor(
    readonly storage: Storage,
    private readonly compact: boolean,
    /** Runs on the project server, which returns its rows to be saved. */
    readonly server?: ModelPins,
  ) {
    this.kv = storage.kv;
  }
  // Serialize only this head's decisions. No render or client lease may run here.
  run<T>(action: () => Promise<T> | T): Promise<Outcome<T>> {
    this.turns++;
    const pending = this.tail.then(() => attempt(action));
    this.tail = pending.then((outcome) => {
      if (
        !outcome.ok &&
        this.active?.observation.expectedRevision !== this.revision
      )
        this.active = undefined;
    });
    return pending;
  }
  get revision() {
    return (
      this.kv.get<number>('revision') ??
      (this.pinned || this.linked !== undefined ? 0 : undefined)
    );
  }
  /** The accepted revision, without loading the project to read it. */
  get head() {
    const revision = this.active?.observation.expectedRevision ?? this.revision;
    requireThat(revision !== undefined, 404, 'Project not initialized');
    return revision;
  }
  get needsBase() {
    return (
      !this.active &&
      !this.pinned &&
      this.linked === undefined &&
      (this.revision === undefined || this.kv.get('baseRevision') !== undefined)
    );
  }
  /** A coordinator often launches every worker at one revision. Send the same
   * immutable string to each, without cloning or replaying the journal again. */
  exportBase(revision: number) {
    if (this.exported?.revision === revision)
      return 'text' in this.exported
        ? this.exported.text
        : JSON.stringify(this.exported.project);
    const project =
      revision === this.active?.observation.expectedRevision
        ? undefined
        : this.snapshot(revision);
    const text = project
      ? JSON.stringify(project)
      : this.session.serializeProject();
    if (text.length <= 2_000_000) this.exported = { revision, text };
    // Too large to keep as text. Until a session is loaded, keep the parsed
    // project so the next worker does not replay the journal again.
    else
      this.exported =
        project && !this.active ? { revision, project } : undefined;
    return text;
  }
  /** Whether this release has fully checked exactly this exported text. The
   * saved mark survives sleep. Another release or any damage misses it, and
   * the draft then checks the whole project itself. */
  checkedBase(revision: number, text: string, release?: string) {
    if (!release) return false;
    const key = 'checked:' + String(revision);
    const saved = this.kv.get<string>(key);
    const open =
      revision === this.active?.observation.expectedRevision
        ? this.active
        : undefined;
    if (!open && !saved?.startsWith(release + ':')) return false;
    const mark = release + ':' + checksum(text);
    if (saved === mark) return true;
    if (text !== open?.serializeProject()) return false;
    this.kv.put(key, mark);
    return true;
  }
  /** Names of the latest accepted edits, saved with each one. A name is random,
   * so an edit that was never saved cannot pass for a later one. */
  private get names() {
    return this.kv.get<NamedModel[]>('model-names') ?? [];
  }
  // Names of older revisions, and of a first one. Losing these is only a miss.
  private issued = new Map<number, string>();
  /** The renderer's name for one saved revision, without loading it. */
  modelName(revision: number) {
    const saved = this.names.find((state) => state.revision === revision);
    if (saved) return saved.model;
    const model = this.issued.get(revision) ?? uid();
    if (this.issued.size >= 64) this.issued.clear();
    this.issued.set(revision, model);
    return model;
  }
  /** Name the head for the renderer, with the edits that lead to it. A draft
   * can also start from the live revision it began with. */
  modelSteps(live?: string): { model: string; from: ModelSteps } {
    const revision = this.session.observation.expectedRevision;
    const model = this.modelName(revision);
    let after = 0;
    let changes = live === undefined ? undefined : this.modelChanges(0, 2);
    const base = changes && live;
    if (!changes) {
      let count = 0;
      let length = 0;
      for (const size of this.sizes.slice(-namedStates).reverse()) {
        length += size;
        if (count && length > stepLength) break;
        count++;
      }
      after = revision - count;
      changes = this.modelChanges(after, 2) ?? [];
    }
    const held = [
      ...this.names,
      ...Array.from(this.issued, ([revision, model]) => ({ model, revision })),
    ]
      .filter((state) => state.revision >= after && state.revision < revision)
      .sort((a, b) => b.revision - a.revision);
    if (base) held.push({ model: base, revision: 0 });
    return { model, from: { revision, held, changes } };
  }
  seedWorkspace(
    base: Project | string,
    revision: number,
    link: boolean,
    checked = false,
  ) {
    const fresh = this.revision === undefined;
    if (!link && fresh) {
      const project =
        typeof base === 'string' ? (JSON.parse(base) as Project) : base;
      this.initialize({ ...project, revision: 0 });
      return;
    }
    requireThat(
      fresh || this.kv.get<number>('baseRevision') === revision,
      409,
      'Workspace is pinned to another project revision',
    );
    // The parent already stored the immutable revision with the assignment.
    // A read-only draft needs no local rows, even across evictions.
    const text = typeof base === 'string' ? base : JSON.stringify(base);
    this.pinned = { revision, length: text.length, checked, text };
  }
  initialize(project: Project) {
    if (this.revision !== undefined) return;
    requireThat(
      project.revision === 0,
      409,
      'Project must start at revision zero',
    );
    const session = own(project);
    this.storage.transactionSync(() => {
      this.sizeBound = this.store(session, 0);
      this.kv.put('revision', 0);
    });
    this.sizes = [];
    this.active = session;
  }
  /** Check the exact size, and save it as a checkpoint if one is due. */
  private store(session: ProjectSession, checkpoint?: number) {
    const project = session.accepted;
    const length = projectLength(project);
    requireThat(
      length <= projectLimit,
      413,
      'Project exceeds the online size limit. Split this project before adding more content.',
    );
    if (this.server || checkpoint === undefined) return length;
    if (length <= textLimit)
      write(this.kv, snapshotKey(checkpoint), session.serializeProject());
    else {
      let index = 0;
      for (const line of projectLines(project))
        this.saveLine(checkpoint, index++, line);
      this.saveLines(checkpoint, index, length);
    }
    return length;
  }
  saveLine(revision: number, index: number, line: string) {
    write(this.kv, lineKey(snapshotKey(revision), index), line);
  }
  /** Written last, so an interrupted checkpoint is never read. */
  saveLines(revision: number, lines: number, length: number) {
    this.kv.put(snapshotKey(revision), { lines, length } satisfies Lines);
    this.kv.put('large', true);
  }
  /** The newest complete checkpoint at or before a revision. The project
   * server's checkpoints are saved after the edit, so one may be missing. */
  private checkpoint(revision: number) {
    let start = revision - (revision % checkpointInterval);
    while (start > 0 && this.kv.get(snapshotKey(start)) === undefined)
      start -= checkpointInterval;
    return start;
  }
  /** Too large for this isolate. Only the project server may parse it. */
  isLarge(revision = this.head) {
    // Most projects never were. Do not read their saved copy to find out.
    return (
      this.kv.get('large') === true &&
      typeof this.kv.get(snapshotKey(this.checkpoint(revision))) === 'object'
    );
  }
  *checkpointLines(revision: number): Generator<string> {
    const key = snapshotKey(revision);
    const value = this.kv.get<number | string | Lines>(key);
    if (typeof value !== 'object') yield raw(this.kv, key);
    else
      for (let i = 0; i < value.lines; i++) yield raw(this.kv, lineKey(key, i));
  }
  *editLines(after: number, revision: number) {
    for (let i = after + 1; i <= revision; i++)
      yield raw(this.kv, 'edit:' + String(i));
  }
  /** Everything the project server needs to hold a revision, with enough
   * earlier edits to undo. Each edit is its own array, to tell it from rows. */
  *modelLines(revision: number, history = historyLength): Generator<string> {
    const start = this.checkpoint(Math.max(0, revision - history));
    yield* this.checkpointLines(start);
    for (const text of this.editLines(start, revision)) yield `[${text}]`;
  }
  /** A draft has only edits. Its first revision belongs to the project. */
  *draftLines(revision: number): Generator<string> {
    for (const text of this.editLines(0, revision)) yield `[${text}]`;
  }
  /** Fields of a sync reply which opens a large project without parsing it. */
  *catchUpText(revision: number): Generator<string> {
    const start = this.checkpoint(revision);
    yield '"snapshot":';
    yield* joinLines(this.checkpointLines(start));
    let mark = ',"changes":[';
    for (const text of this.editLines(start, revision)) {
      yield mark + text;
      mark = ',';
    }
    yield start === revision ? '' : ']';
  }
  /** Hand over a session that was loaded elsewhere, with its history. */
  adopt(
    session: ProjectSession,
    sizes: number[],
    base?: { project: Project; revision: number },
    /** Its serialized length, or a little more. */
    length = projectLength(session.accepted),
  ) {
    this.active = session;
    this.sizes = sizes;
    session.retainHistory(sizes.length);
    this.sizeBound = length;
    if (base) this.draftBase = base;
    this.kv.put('revision', session.accepted.revision);
  }
  /** A draft whose project only the project server loads. */
  linkBase(revision: number) {
    this.linked = revision;
  }
  get baseRevision() {
    return this.linked ?? this.kv.get<number>('baseRevision');
  }
  /** Reads and edits go to the project server. */
  get remote() {
    return (
      this.linked !== undefined ||
      (this.revision !== undefined && this.isLarge())
    );
  }
  private changes(after: number, compact: DeltaVersion): WireChange[] {
    const updates = this.session.changesSince(after);
    return this.pack(updates, compact);
  }
  private pack(updates: WireChange[], compact: DeltaVersion): WireChange[] {
    if (!compact) return updates;
    return updates.map((entry) => {
      if ('format' in entry && entry.format === 'members/2') return entry;
      const packed = 'format' in entry ? entry : packRevision(entry);
      return compact === 2 ? packOwnership(packed) : packed;
    });
  }
  get canShareView() {
    if (this.server) return true;
    if (this.pinned) return false;
    if (!this.active) {
      // One load here replaces a load in every untouched draft. Check the
      // stored checkpoint first so a large project is not loaded for nothing.
      const start = this.head - (this.head % checkpointInterval);
      if (storedLength(this.kv, 'snapshot:' + String(start)) > 1_000_000)
        return false;
      this.load();
    }
    return this.sizeBound <= 1_000_000;
  }
  /** Immutable input for queries within this room. RPC copies only the
   * selected rows across the room boundary. */
  readTakeoff(id: string) {
    const session = this.session;
    const cached = this.viewed;
    if (
      cached?.takeoffId === id &&
      cached.revision === session.observation.expectedRevision
    )
      return cached;
    // workspaceView falls back to Main for a stale UI selection. An agent
    // must never silently read a different takeoff.
    requireThat(session.hasTakeoff(id), 404, 'Takeoff not found');
    const view = session.workspaceView(id);
    // Reuse overlay indexes for bursts of reads without keeping them in
    // every pinned draft or on large jobs.
    if (this.canShareView) this.viewed = view;
    return view;
  }
  // A helper which already has this head needs only the accepted suffix.
  // Never serve an unbounded history scan on behalf of a cache hint.
  modelChanges(after: number, compact: DeltaVersion = false) {
    const revision = this.session.observation.expectedRevision;
    const count = revision - after;
    if (count === 0) return [];
    if (count < 0 || count > this.sizes.length) return;
    const bytes = this.sizes.slice(-count).reduce((sum, n) => sum + n, 0);
    const max = Math.min(800_000, this.sizeBound);
    if (bytes > max && !compact) return;
    const updates = this.changes(after, compact);
    if (bytes > max && JSON.stringify(updates).length > max) return;
    return updates;
  }
  snapshot(revision: number) {
    if (revision === this.active?.observation.expectedRevision)
      return this.active.accepted as Project;
    if (revision === 0 && this.draftBase) return this.draftBase.project;
    const start = revision - (revision % checkpointInterval);
    const shared = start === 0 ? this.draftBase : undefined;
    const base = start === 0 && !shared ? this.pinned : undefined;
    let project =
      shared?.project ??
      ((base?.text === undefined
        ? read(this.kv, snapshotKey(start))
        : JSON.parse(base.text)) as Project);
    if (base) {
      requireThat(
        project.revision === base.revision,
        409,
        'Incorrect parent revision',
      );
      project.revision = 0;
    }
    for (let i = start + 1; i <= revision; i++) {
      const edit = unpackRevision(
        read(this.kv, 'edit:' + String(i)) as JournalChange,
        project.groups,
      );
      if (shared) project = stepProject(project, edit.changes, edit.direction);
      else applyChanges(project, edit.changes, edit.direction);
      project.revision = i;
    }
    return project;
  }
  /** Parse a draft's base once and freeze it. The head steps from it, so both
   * share every record that the draft did not change. */
  private shareBase() {
    const { pinned } = this;
    if (!pinned || this.draftBase) return;
    const project = this.snapshot(0);
    freeze(project);
    this.draftBase = { project, revision: pinned.revision };
    delete pinned.text;
  }
  get session() {
    return this.active ?? this.load();
  }
  private load(history = this.retained(this.head)) {
    const revision = this.head;
    requireThat(
      this.linked === undefined && !this.isLarge(revision),
      500,
      'This project needs the project server',
    );
    // A longer draft starts from its own saved copy instead.
    const shared = revision < checkpointInterval;
    if (shared) this.shareBase();
    const current =
      this.exported?.revision === revision && 'project' in this.exported
        ? this.exported.project
        : this.snapshot(revision);
    const session =
      shared && this.pinned?.checked && this.draftBase
        ? checkedDraft(current, this.draftBase.project)
        : own(current);
    const groups = { ...current.groups };
    this.sizeBound =
      !revision && this.pinned
        ? this.pinned.length
        : projectLength(session.accepted);
    this.sizes = history.sizes;
    session.restoreHistory(
      history.entries
        .reverse()
        .map((stored) => previousRevision(stored as JournalChange, groups))
        .reverse(),
    );
    if (this.exported && 'project' in this.exported) this.exported = undefined;
    this.active = session;
    return session;
  }
  /** The stored suffix of the journal which undo and stale edits can use. */
  private retained(revision: number) {
    const entries: WireChange[] = [];
    const sizes: number[] = [];
    let budget = historyBudget;
    for (let i = revision; i > 0 && entries.length < historyLength; i--) {
      const text = raw(this.kv, 'edit:' + String(i));
      if (text.length > budget) break;
      const stored = JSON.parse(text) as WireChange;
      const size =
        'format' in stored && stored.format === 'members/1'
          ? stored.expandedLength
          : text.length;
      if (size > budget) break;
      entries.unshift(stored);
      sizes.unshift(size);
      budget -= size;
    }
    return { entries, sizes };
  }
  sync(
    actor: Actor,
    after: number,
    compact: DeltaVersion = false,
  ): ProjectSync {
    const { history, ...sync } = this.syncAll(after, compact);
    return { ...sync, history: ownHistory(history, actor.id) };
  }
  /** One sync for several readers. Give each member only `ownHistory`. */
  syncAll(after: number, compact: DeltaVersion = false): ProjectSync {
    const revision = this.head;
    const count = revision - after;
    const stored =
      !this.active && after >= 0 && count >= 0 && count <= historyLength
        ? this.retained(revision)
        : undefined;
    if (stored && count <= stored.entries.length) {
      const recent = stored.entries.slice(stored.entries.length - count);
      // Only the project can expand a compact entry for an older client.
      const formats = recent.map((e) => ('format' in e ? e.format : undefined));
      if (
        compact === 2 ||
        !formats.some((f) => f === 'members/2' || (f && !compact))
      )
        return {
          revision,
          changes: this.pack(recent, compact),
          history: historyStacks(
            stored.entries.map((stored) => {
              const { action, changes } = journalEntry(stored);
              const { label, origin } = changes;
              return { action, changes: { label, origin } };
            }),
          ),
        };
    }
    if (this.isLarge())
      return {
        revision,
        history: historyStacks(
          this.retained(revision).entries.map((entry) => {
            const { action, changes } = journalEntry(entry);
            const { label, origin } = changes;
            return { action, changes: { label, origin } };
          }),
        ),
      };
    const session = this.active ?? this.load(stored);
    const { history } = session;
    return after < 0 || after > revision || revision - after > this.sizes.length
      ? { revision, snapshot: session.accepted, history }
      : { revision, changes: this.changes(after, compact), history };
  }
  recent(after: number) {
    const end = this.head;
    const result: Audit[] = [];
    for (let i = Math.max(1, after + 1, end - 99); i <= end; i++) {
      const event = this.kv.get<Audit>('audit:' + String(i));
      if (event) result.push(event);
    }
    return result;
  }
  changedRecords(after: number, offset: number, limit: number) {
    const revision = this.head;
    requireThat(after <= revision, 409, 'Start at an existing revision', {
      revision,
    });
    const changes = [];
    let next: { after: number; offset: number } | null = null;
    let remaining = limit,
      readBudget = 1_000_000,
      length = 0;
    for (let i = after + 1; i <= revision; i++) {
      const text = raw(this.kv, 'edit:' + String(i));
      readBudget -= text.length;
      // The index needs record IDs and presence, not the full ID lists.
      const entry = journalEntry(JSON.parse(text) as WireChange);
      const { changes: edit, direction, action } = entry;
      const start = i === after + 1 ? offset : 0;
      const { total, records } = indexChanges(
        edit,
        direction,
        start,
        remaining,
      );
      requireThat(start <= total, 400, 'Invalid offset');
      const change = { revision: i, command: edit.label, action, records };
      length += JSON.stringify(change).length;
      // Small edits share a page only while the reply stays short enough for
      // an agent. Record IDs have no length limit in an imported project.
      if (changes.length >= 12 && length > 40_000) {
        next = { after: i - 1, offset: 0 };
        break;
      }
      remaining -= records.length;
      changes.push(change);
      if (start + records.length < total) {
        next = { after: i - 1, offset: start + records.length };
        break;
      }
      if (!remaining || readBudget <= 0 || changes.length >= 150) {
        if (i < revision) next = { after: i, offset: 0 };
        break;
      }
    }
    return { revision, changes, next };
  }
  replay(op: Operation): unknown {
    if (!this.kv.get(op.key)) return;
    const receipt = read(this.kv, op.key) as Receipt;
    requireThat(
      receipt.digest === op.digest,
      409,
      'Operation ID was already used with different arguments',
    );
    return receipt.value;
  }
  commit<T>(
    actor: Actor,
    op: Operation,
    value: T,
    extra?: () => void,
    accepted?: Accepted,
  ): T {
    if (accepted) {
      this.projectName = accepted.projectName;
      this.storage.transactionSync(() => {
        for (const [key, row] of accepted.rows ?? []) this.kv.put(key, row);
        save(this.kv, op.key, { digest: op.digest, value }, 1_500_000);
        extra?.();
      });
      return value;
    }
    const revision = this.head;
    const saved = this.revision;
    this.storage.transactionSync(() => {
      if (saved !== revision) {
        const session = this.session;
        this.projectName = session.projectName;
        this.viewed = undefined;
        const entry = session.lastChange;
        requireThat(
          saved !== undefined &&
            revision === saved + 1 &&
            entry?.revision === revision,
          500,
          'Unexpected revision',
        );
        const change = JSON.stringify(entry);
        requireThat(
          entry.changes.afterName.length <= 250,
          400,
          'Use up to 250 characters for the project name.',
        );
        const budget = this.server ? largeOperation : historyBudget;
        requireThat(
          change.length <= budget,
          413,
          'This change is too large to save at once. Make it in smaller steps.',
        );
        const packed = this.compact
          ? packRevision(entry, change.length)
          : entry;
        const record = this.server ? packOwnership(packed) : packed;
        const persisted = record === entry ? change : JSON.stringify(record);
        write(this.kv, 'edit:' + String(revision), persisted, budget);
        this.sizes.push(this.server ? persisted.length : change.length);
        let length = this.sizes.reduce((a, b) => a + b, 0);
        while (this.sizes.length > historyLength || length > budget)
          length -= this.sizes.shift() ?? 0;
        session.retainHistory(this.sizes.length);
        // Only the live room has an activity feed. Draft changes already
        // record their command and actor in the reversible journal.
        if (!this.pinned && !this.draftBase)
          this.kv.put('audit:' + String(revision), {
            revision,
            actorId: actor.id,
            by: actor.name,
            at: now(),
            source: actor.kind,
            command:
              entry.action === 'edit'
                ? entry.changes.label
                : 'history.' + entry.action,
          } satisfies Audit);
        // A patch includes all new values. Reuse a conservative size estimate
        // on small edits and check the exact snapshot before crossing the cap.
        this.sizeBound += persisted.length * 2 + 128;
        if (
          revision % checkpointInterval === 0 ||
          this.sizeBound > projectLimit
        ) {
          this.sizeBound = this.store(
            session,
            revision % checkpointInterval === 0 ? revision : undefined,
          );
          // It just outgrew this isolate. The project server takes over.
          if (!this.server && this.isLarge(revision)) this.active = undefined;
        }
        const from = this.pinned ?? this.draftBase;
        if (saved === 0 && from) this.kv.put('baseRevision', from.revision);
        this.kv.put('revision', revision);
        if (!this.server)
          this.kv.put('model-names', [
            ...this.names.slice(1 - namedStates),
            { revision, model: uid() },
          ]);
      }
      save(this.kv, op.key, { digest: op.digest, value }, 1_500_000);
      extra?.();
    });
    return value;
  }
  async edit(
    actor: Actor,
    edit: Edit,
    beforeCommit?: (change: RevisionChange) => Promise<void> | void,
    scope: 'draft' | 'live' = 'live',
    boundOperation?: Operation,
  ): Promise<EditResult> {
    requireWrite(actor, scope);
    verifyEdit(edit, actor.kind !== 'session');
    const op =
      boundOperation ?? (await operation(actor, edit.operationId, edit));
    const prior = this.replay(op) as EditResult | undefined;
    if (prior) return { ...prior, replayed: true };
    const revision = this.head;
    if (edit.addSheets) {
      const added = newSheets(edit, this.session.accepted.sheets, revision);
      if (!added)
        return {
          revision,
          result: { data: null, changed: false, preview: false },
        };
      edit = added;
    }
    if (actor.kind !== 'session')
      requireThat(
        edit.expectedRevision === revision,
        409,
        'Stale revision. Read the latest state and check scale and dependencies before retrying.',
        { revision },
      );
    const session = this.session;
    if (
      edit.expectedRevision < revision &&
      revision - edit.expectedRevision <= this.sizes.length
    ) {
      const intervening = session.changesSince(edit.expectedRevision);
      requireThat(
        !intervening.some(
          ({ changes }) =>
            changes.standardSizes ||
            changes.records.some(
              (record) =>
                record.collection === 'sheets' ||
                record.collection === 'recipes',
            ),
        ),
        409,
        'Sheets, scale or assembly definitions changed while you were editing. Review the latest version and try again.',
        { revision },
      );
    }
    if (edit.name.startsWith('history.')) {
      const stack =
        edit.name === 'history.undo'
          ? session.history.undo
          : session.history.redo;
      requireThat(
        stack.at(-1)?.origin === actor.id,
        409,
        'Another editor made the latest change.',
      );
    }
    const result = await command(() =>
      session.dispatchWithoutProject({
        projectId: session.observation.projectId,
        expectedRevision: edit.expectedRevision,
        name: edit.name,
        payload: edit.payload,
        ...(edit.takeoffId ? { takeoffId: edit.takeoffId } : {}),
        historyActor: actor.id,
        origin: actor.kind === 'session' ? 'ui' : 'cli',
      }),
    );
    if (result.changed && beforeCommit) {
      const entry = session.lastChange;
      if (entry) await beforeCommit(entry);
    }
    if (
      actor.kind !== 'session' &&
      JSON.stringify(result.data ?? null).length > 80_000
    )
      result.data = 'Saved. Read the updated records with project_read.';
    return this.commit(actor, op, {
      revision: session.observation.expectedRevision,
      result,
    });
  }
}
