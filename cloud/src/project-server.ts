import { catchUp, expandOwnership } from '../../src/cloud/ownership-delta';
import {
  addLine,
  projectLength,
  projectLimit,
  projectLines,
} from '../../src/cloud/project-stream';
import type {
  ModelBase,
  ModelReference,
  ModelTask,
  ModelUpdate,
} from '../../src/cloud/jobs';
import type { WireChange } from '../../src/cloud/ownership-delta';
import type { Edit } from '../../src/cloud/protocol';
import { validateProject } from '../../src/core/commands';
import { unpackRevision } from '../../src/core/membership-delta';
import {
  draftProject,
  ownedProject,
  ProjectSession,
  stepProject,
  trustedProject,
  type RevisionChange,
} from '../../src/core/session';
import { soloTakeoff } from '../../src/core/takeoffs';
import type { Project } from '../../src/core/types';
import {
  checkTree,
  fields,
  requireThat,
  type Actor,
  type Fields,
} from './common';
import {
  attempt,
  command,
  Ledger,
  type Accepted,
  type KeyValues,
  type Outcome,
  type Rows,
} from './ledger';
import { planView, prepare, query } from './queries';
import {
  allocateAll,
  checkWorkArea,
  mergeWork,
  newSources,
  reviewWork,
  submission,
  type Address,
  type Submission,
  type Work,
} from './work';

/** The exact saved state a request was made against. The token names the last
 * accepted edit, so an edit that was never saved cannot pass for a later one. */
export interface Head {
  projectId: string;
  workId: string;
  revision: number;
  token: string;
  /** The live revision a draft started from. */
  base?: number;
}
export interface ServerRequest {
  head: Head;
  name: OperationName;
  args: unknown[];
}
export type Missing = 'project' | 'base' | 'draft';
export type ServerReply<T> =
  { missing: Missing } | (Accepted & { outcome: Outcome<T> });
export interface Outline {
  name: string;
  assets: string[];
}
/** The first line of a load. Project lines and `[edit]` lines follow. */
export type LoadHeader =
  | { kind: 'project' | 'draft'; head: Head }
  | { kind: 'base'; projectId: string; revision: number }
  | { kind: 'new'; identity: Pick<Project, 'id' | 'name'> };

/** Rows stay here only until the project's own object saves them. */
class Outbox {
  private state = new Map<string, unknown>();
  private rows: Rows = [];
  readonly kv: KeyValues = {
    get: (key) => this.state.get(key) as never,
    put: (key, value) => {
      if (key === 'revision' || key === 'baseRevision')
        this.state.set(key, value);
      if (!key.startsWith('op:')) this.rows.push([key, value]);
    },
    delete: () => false,
    list: () => [],
  };
  transactionSync(action: () => void) {
    action();
  }
  take() {
    const { rows } = this;
    this.rows = [];
    return rows;
  }
}
interface Open {
  ledger: Ledger;
  outbox: Outbox;
  token: string;
  size: number;
}
export const operations = {
  query: (ledger: Ledger, args: Fields) => query(ledger, args),
  prepare: (
    ledger: Ledger,
    args: Fields,
    from: ModelBase | null,
    work: Work | null,
  ) => prepare(ledger, args, from ?? undefined, work ?? undefined),
  plan: (ledger: Ledger, args: Fields) => planView(ledger.session, args),
  allocate: allocateAll,
  review: reviewWork,
  async merge(ledger: Ledger, actor: Actor, work: Work, proposal: Submission) {
    const value = await mergeWork(ledger, actor, work, proposal);
    return ledger.commit(actor, { key: 'op:', digest: '' }, value);
  },
  async edit(ledger: Ledger, actor: Actor, edit: Edit, work: Work | null) {
    let sources: string[] = [];
    const sheet =
      work?.bounds && work.sheetId
        ? ledger.session.sheetInfo(work.sheetId)
        : undefined;
    const reply = await ledger.edit(
      actor,
      edit,
      (change) => {
        sources = newSources(change);
        if (work?.bounds) checkWorkArea(work, sheet, change.changes);
      },
      work ? 'draft' : 'live',
    );
    return { reply, sources };
  },
  propose: (
    ledger: Ledger,
    address: Address,
    work: Work,
    operationId: string,
  ) =>
    submission(
      address,
      work,
      operationId,
      ledger.snapshot(0),
      ledger.session.accepted,
    ),
};
export type Operations = typeof operations;
export type OperationName = keyof Operations;

const keyOf = (projectId: string, workId: string) => projectId + '/' + workId;
const baseKey = (projectId: string, revision: number) =>
  projectId + '@' + String(revision);
/** Serialized characters of separately loaded projects to keep open. */
const budget = 200_000_000;
const historyLimit = 50;

/** Holds large projects that do not fit in a Durable Object. Nothing here is
 * the only copy of saved work. Every request names the saved revision it
 * expects, and a mismatch asks the caller to load that revision again. */
export class ProjectServer {
  private readonly open = new Map<string, Open>();
  /** Frozen revisions that drafts started from, or that are due a saved copy. */
  private readonly bases = new Map<string, Project>();
  /** Many drafts start from one revision. Measure it once. */
  private readonly lengths = new WeakMap<Project, number>();
  /** The first revision of each project that passed the whole check. */
  private readonly checked = new Map<string, number>();
  /** Estimates in flight keep their exact revision through later edits. */
  private readonly models = new Map<string, Project>();

  private live(projectId: string) {
    return this.open.get(keyOf(projectId, ''));
  }
  private remember<T>(
    map: Map<string, T>,
    key: string,
    value: T,
    limit: number,
  ) {
    map.delete(key);
    map.set(key, value);
    for (const oldest of map.keys()) {
      if (map.size <= limit) break;
      map.delete(oldest);
    }
  }
  private hold(key: string, entry: Open) {
    this.remember(this.open, key, entry, 200);
    // Drafts share their base's records, so only whole projects count.
    let total = 0;
    for (const [other, { size }] of [...this.open].reverse()) {
      total += size;
      if (total > budget && other !== key) this.open.delete(other);
    }
  }
  /** An exact saved revision, from memory only. */
  private revision(projectId: string, revision: number) {
    const key = baseKey(projectId, revision);
    const kept = this.bases.get(key);
    if (kept) return kept;
    const session = this.live(projectId)?.ledger.session;
    const head = session?.accepted.revision ?? -1;
    if (!session || revision > head) return;
    if (revision === head) return session.accepted as Project;
    // Step back from the live project, so a draft that starts late still
    // shares almost every record with it.
    let changes: RevisionChange[];
    try {
      changes = session.changesSince(revision);
    } catch {
      return;
    }
    let project = session.accepted as Project;
    for (const change of changes.reverse())
      project = stepProject(
        project,
        change.changes,
        change.direction === 'after' ? 'before' : 'after',
      );
    project.revision = revision;
    this.keep(projectId, project);
    return project;
  }
  private keep(projectId: string, project: Project) {
    this.remember(this.bases, baseKey(projectId, project.revision), project, 8);
  }
  /** Whether today's rules accept the whole project. A saved one can predate a
   * rule. Later revisions only add edits that passed. */
  private sound(projectId: string, project: Project) {
    if ((this.checked.get(projectId) ?? Infinity) <= project.revision)
      return true;
    try {
      validateProject(project);
    } catch {
      return false;
    }
    this.remember(this.checked, projectId, project.revision, 200);
    return true;
  }
  private find(head: Head): Open | Missing {
    const { projectId, workId, revision, token, base } = head;
    const key = keyOf(projectId, workId);
    const entry = this.open.get(key);
    if (entry?.ledger.head === revision && entry.token === token) {
      this.open.delete(key);
      this.open.set(key, entry);
      return entry;
    }
    this.open.delete(key);
    // A workspace that keeps its own first copy loads like a project.
    if (!workId || base === undefined) return 'project';
    if (!this.revision(projectId, base)) return 'base';
    return revision === 0 ? this.draft(head, []) : 'draft';
  }
  private entry(
    head: Pick<Head, 'projectId' | 'workId'>,
    session: ProjectSession,
    sizes: number[],
    token: string,
    size: number,
    base?: { project: Project; revision: number },
    length?: number,
  ): Open {
    const outbox = new Outbox();
    const ledger = new Ledger(outbox, true, {
      pin: (job) => this.pin(head, entry, job),
      sound: () => this.sound(head.projectId, session.accepted),
    });
    ledger.adopt(session, sizes, base, length);
    outbox.take();
    const entry: Open = { ledger, outbox, token, size };
    return entry;
  }
  private draft(head: Head, edits: WireChange[]) {
    const { projectId, workId, revision, token, base = 0 } = head;
    const from = this.revision(projectId, base);
    requireThat(from, 409, 'Draft base is not loaded');
    const start = { ...from, revision: 0 };
    const { project, history, sizes } = replay(start, edits);
    requireThat(project.revision === revision, 409, 'Incomplete draft');
    const session = new ProjectSession(
      project,
      undefined,
      undefined,
      this.sound(projectId, from) ? draftProject : trustedProject,
    );
    session.restoreHistory(history);
    let length = this.lengths.get(from);
    if (length === undefined) {
      length = projectLength(from);
      this.lengths.set(from, length);
    }
    // The ledger counts later edits in the same way.
    for (const edit of edits) length += JSON.stringify(edit).length * 2 + 128;
    const entry = this.entry(
      head,
      session,
      sizes,
      token,
      0,
      { project: start, revision: base },
      length,
    );
    this.hold(keyOf(projectId, workId), entry);
    return entry;
  }
  async load(lines: AsyncIterable<string>): Promise<Outcome<Fields>> {
    return attempt(async () => {
      let header: LoadHeader | undefined;
      const project: Record<string, unknown> = {};
      const edits: WireChange[] = [];
      let size = 0;
      for await (const line of lines) {
        if (!header) {
          header = JSON.parse(line) as LoadHeader;
          continue;
        }
        size += line.length;
        const value = JSON.parse(line) as object;
        if (Array.isArray(value)) edits.push(...(value as WireChange[]));
        else {
          if (header.kind === 'new') {
            requireThat(size <= projectLimit, 413, 'Project is too large');
            checkTree(value);
          }
          addLine(project, fields(value));
        }
      }
      requireThat(header, 400, 'Nothing to load');
      if (header.kind === 'draft') {
        this.draft(header.head, edits);
        return {};
      }
      if (header.kind === 'new') {
        const { id, name } = header.identity;
        Object.assign(project, { id, name, revision: 0 });
        const session = await command(
          () =>
            new ProjectSession(
              project as unknown as Project,
              undefined,
              undefined,
              ownedProject,
            ),
        );
        const length = projectLength(session.accepted);
        const key = { projectId: id, workId: '' };
        this.hold(keyOf(id, ''), this.entry(key, session, [], '', length));
        return { assets: outline(session.accepted).assets };
      }
      const saved = project as unknown as Project;
      if (header.kind === 'base') {
        catchUp(saved, edits);
        requireThat(saved.revision === header.revision, 409, 'Wrong revision');
        this.keep(
          header.projectId,
          new ProjectSession(saved, undefined, 0, trustedProject).accepted,
        );
        return {};
      }
      const { projectId, workId, revision, token } = header.head;
      const { project: head, history, sizes } = replay(saved, edits);
      requireThat(head.revision === revision, 409, 'Incomplete project');
      const session = new ProjectSession(
        head,
        undefined,
        undefined,
        trustedProject,
      );
      session.restoreHistory(history);
      this.hold(
        keyOf(projectId, workId),
        this.entry(header.head, session, sizes, token, size),
      );
      return {};
    });
  }
  async run({
    head,
    name,
    args,
  }: ServerRequest): Promise<ServerReply<unknown>> {
    const entry = this.find(head);
    if (typeof entry === 'string') return { missing: entry };
    const { ledger, outbox } = entry;
    const actions = operations as Record<
      OperationName,
      (ledger: Ledger, ...args: never[]) => unknown
    >;
    const outcome = await attempt(() =>
      actions[name](ledger, ...(args as never[])),
    );
    const rows = outbox.take();
    const { accepted } = ledger.session;
    const reply = { outcome, projectName: accepted.name };
    if (accepted.revision === head.revision) return reply;
    if (!outcome.ok) {
      // The edit was made but not accepted. Load the saved revision again.
      this.open.delete(keyOf(head.projectId, head.workId));
      return reply;
    }
    entry.token = crypto.randomUUID();
    rows.push(['model-token', entry.token]);
    if (!head.workId && accepted.revision % 64 === 0) {
      this.keep(head.projectId, accepted);
      return { ...reply, rows, checkpoint: accepted.revision };
    }
    return { ...reply, rows };
  }
  /** Hold this revision for an estimate, and name it for the renderer. */
  private pin(
    { projectId, workId }: Pick<Head, 'projectId' | 'workId'>,
    { ledger, token }: Open,
    job: Omit<ModelUpdate, 'from' | 'changes'>,
  ): ModelReference {
    const project = ledger.session.accepted as Project;
    const scope = whole(job.task) ? '*' : job.takeoffId;
    const key = [projectId, workId, project.revision, token, scope];
    // This name is also sent as a header.
    const model = encodeURIComponent(JSON.stringify(key));
    this.remember(this.models, model, project, 32);
    return { ...job, ...(workId ? { workId } : {}), large: true, model };
  }
  /** The project text an estimate needs. Usually one takeoff is enough. */
  modelText(model: string, task: ModelReference['task']) {
    const project = this.models.get(model);
    if (!project) return;
    return () =>
      JSON.stringify(
        whole(task) ? project : soloTakeoff(project, task.takeoffId),
      );
  }
  /** An exact live revision, or a draft's head. */
  private at({ projectId, revision, draft }: At) {
    if (!draft) return this.revision(projectId, revision);
    const entry = this.find(draft);
    return typeof entry === 'string'
      ? undefined
      : entry.ledger.session.accepted;
  }
  read(at: At) {
    const project = this.at(at);
    return project && projectLines(project);
  }
  outline(at: At) {
    const project = this.at(at);
    return project && outline(project);
  }
}
export interface At {
  projectId: string;
  revision: number;
  draft?: Head;
}
export const outline = ({ name, sheets }: Readonly<Project>): Outline => ({
  name,
  assets: [...new Set(Object.values(sheets).map((sheet) => sheet.assetId))],
});
/** A preview or review can move work between takeoffs. */
function whole({ command, impact, takeoffId }: Omit<ModelTask, 'project'>) {
  const { commands = [] } = (command.payload ?? {}) as {
    commands?: { name: string }[];
  };
  return (
    commands.some(
      ({ name }) => name.startsWith('takeoff.') || name === 'sheet.delete',
    ) ||
    !!impact?.records.some(
      (r) =>
        (r.collection === 'takeoffs' && r.id !== takeoffId) ||
        (r.collection === 'sheets' && !r.after),
    )
  );
}
function replay(project: Project, edits: WireChange[]) {
  const history: RevisionChange[] = [];
  const sizes: number[] = [];
  let next = project;
  for (const edit of edits) {
    const [packed] = expandOwnership([edit], () => next);
    if (!packed || packed.revision !== next.revision + 1)
      throw new Error('Missing project revision');
    const change = unpackRevision(packed, next.groups);
    next = stepProject(next, change.changes, change.direction);
    next.revision = change.revision;
    history.push(change);
    sizes.push(JSON.stringify(edit).length);
  }
  return {
    project: next,
    history: history.slice(-historyLimit),
    sizes: sizes.slice(-historyLimit),
  };
}
