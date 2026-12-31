import type { DeltaVersion } from '../../src/cloud/ownership-delta';
import { DurableObject } from 'cloudflare:workers';
import {
  addLine,
  projectLimit,
  projectLines,
  readLines,
  textStream,
} from '../../src/cloud/project-stream';
import type {
  DeviceRequest,
  ModelBase,
  ModelUpdate,
  ReuseRequest,
} from '../../src/cloud/jobs';
import {
  emptyUsage,
  type Edit,
  type EditResult,
  type DraftReview,
  type LiveNotice,
  type Usage,
  type JobSource,
  type SharedPlan,
} from '../../src/cloud/protocol';
import type { Project } from '../../src/core/types';
import { checkReader, checkWriter } from './access';
import {
  checkTree,
  fields,
  integer,
  now,
  Problem,
  requireThat,
  requireWrite,
  diagnostic,
  type Actor,
  type Fields,
} from './common';
import { room, workspace, type Env } from './env';
import { Devices, type DeviceRoute, type LiveEdit } from './devices';
import type { ExtractedPage, PageLookup } from './compute';
import { append, conversation, paused, unread, chatOnly } from './chat';
import {
  attempt,
  command,
  Ledger,
  operation,
  ownHistory,
  unwrap,
  type Operation,
} from './ledger';
import { estimateReference, initialPlan, prepare } from './queries';
import { operations, outline, type OperationName } from './project-server';
import { Remote, type Arguments, type Result } from './remote';
import {
  pull,
  queuePage,
  queueProgress,
  Standbys,
  type QueueView,
  workPage,
  type Next,
  type Finished,
  type NextReceipt,
} from './queue';
import {
  active,
  commitWork,
  mergeWork,
  newSources,
  workCursor,
  checkWorkArea,
  requireWork,
  type Address,
  type Quantities,
  type Reviewed,
  type Submission,
  type Submitted,
  type Work,
} from './work';

/** Run one read or check. A large project runs it on the project server. */
async function call<N extends Exclude<OperationName, 'edit' | 'merge'>>(
  ledger: Ledger,
  remote: Remote,
  name: N,
  ...args: Arguments<N>
): Promise<Result<N>> {
  if (ledger.remote) return (await remote.run(name, ...args)).value;
  const action = operations[name] as (
    ledger: Ledger,
    ...args: Arguments<N>
  ) => Result<N> | Promise<Result<N>>;
  return action(ledger, ...args);
}

// A hot project can answer identical live queries without cloning its model or
// keeping a renderer running. This is a lossy cache, never persistent state.
function estimateKey(args: Fields, revision: number | undefined) {
  if (
    args.kind !== 'calculate' ||
    args.workId ||
    args.name === 'preview' ||
    args.name === 'construction.render' ||
    args.compute === 'device' ||
    args.compute === 'team' ||
    revision === undefined ||
    (args.revision !== undefined && args.revision !== revision)
  )
    return;
  return JSON.stringify([
    revision,
    args.takeoffId,
    args.name,
    args.filter,
    args.detail,
    args.offset,
    args.limit,
    args.revision !== undefined,
  ]);
}

/** Larger edits are fetched, when each tab is ready for them. */
const maxLiveEdit = 32_000;

export class ProjectRoom extends DurableObject<Env> {
  private estimates = new Map<string, string>();
  private estimateChars = 0;
  rememberEstimate(args: Fields, revision: number, text: string) {
    if (this.ledger.revision !== revision || text.length > 100_000) return;
    const key = estimateKey(args, revision);
    if (!key || this.estimates.has(key)) return;
    const data = JSON.parse(text) as Fields;
    if (data.source !== 'cloud' || data.revision !== revision) return;
    const cached = JSON.stringify({ ...data, source: 'cache' });
    while (
      this.estimateChars + cached.length > 750_000 ||
      this.estimates.size >= 64
    ) {
      const entry = this.estimates.entries().next().value;
      if (!entry) break;
      this.estimateChars -= entry[1].length;
      this.estimates.delete(entry[0]);
    }
    this.estimates.set(key, cached);
    this.estimateChars += cached.length;
  }
  private ledger = new Ledger(
    this.ctx.storage,
    this.env.MEMBERSHIP_JOURNAL === 'compact',
  );
  private remote = new Remote(this.env, this.ledger, this.ctx.id.name);
  /** Rooms are named by organization and project. */
  private get projectId() {
    const project = this.ctx.id.name?.split(':')[1];
    // The session also rejects a room where nothing has been saved.
    return project && this.ledger.revision !== undefined
      ? project
      : this.ledger.session.observation.projectId;
  }
  private devices = new Devices(this.ctx, this.env);
  private lastContact = new Map<string, number>();
  private watchers = new Set<{
    member: string;
    messages: boolean;
    messagesOnly?: boolean;
    batch?: string | undefined;
    listening?: boolean;
    finish: (reason: string) => void;
  }>();
  private wake(reason: string, member?: string, queue?: string) {
    for (const watcher of this.watchers)
      if (
        (!member || watcher.member === member) &&
        (!watcher.listening || reason === 'message' || reason === 'control') &&
        (reason !== 'message' || watcher.messages) &&
        !(watcher.messagesOnly && ['revision', 'work'].includes(reason)) &&
        // Only an approval from its own queue matters to a batch wait.
        !(
          watcher.batch !== undefined &&
          reason === 'revision' &&
          watcher.batch !== queue
        )
      )
        watcher.finish(reason);
    if (reason === 'work') this.standbys.check();
    else if (reason !== 'revision' && member)
      this.standbys.end(member, reason === 'message');
  }
  private standbys = new Standbys(this.ledger);
  /** Sleep after an empty pull until it is worth pulling again. */
  standby(actor: Actor, queue: string, worker: string, waitSeconds: number) {
    return attempt(async () => {
      const ended =
        paused(this.ledger, actor) || unread(this.ledger, actor)
          ? undefined
          : await this.standbys.wait(actor, queue, worker, waitSeconds);
      await checkWriter(this.env, actor, this.projectId, 'draft');
      this.checkPause(actor);
      // An error, so two agents with one name cannot keep waking each other.
      requireThat(
        ended !== 'replaced',
        409,
        'A newer call is waiting as this worker. Use a unique worker name.',
      );
      return {
        assignment: null,
        ...queueProgress(this.ledger, actor, queue),
        workCursor: workCursor(this.ledger),
        // With no place left, answer as an ordinary empty pull does.
        ...(ended === 'full' ? {} : { waiting: true }),
      };
    });
  }

  private privateNotice(
    actor: Actor,
    kind: 'message' | 'control' | 'agent',
    label: string,
    visual?: SharedPlan,
  ) {
    if (kind !== 'agent' && label !== 'listener') this.wake(kind, actor.id);
    this.ctx.waitUntil(
      this.devices.broadcast(
        {
          kind,
          command: label,
          by: actor.name,
          revision: this.ledger.revision ?? 0,
          at: now(),
          ...(visual ? { visual } : {}),
        },
        actor.id,
      ),
    );
  }
  contact(
    actor: Actor,
    label: string,
    calculation?: { workId: string; team: boolean },
  ) {
    const stopped = paused(this.ledger, actor);
    if (
      !stopped &&
      now() - (this.lastContact.get(actor.id) ?? 0) >= 2 &&
      this.ctx.getWebSockets('member:' + actor.id).length
    ) {
      this.lastContact.set(actor.id, now());
      this.privateNotice(actor, 'agent', label);
    }
    return {
      stopped,
      unread: unread(this.ledger, actor),
      personal: this.devices.ready(actor),
      offer:
        calculation &&
        this.devices.offer(actor, calculation.workId, calculation.team),
    };
  }
  private listening(actor: Actor) {
    return Array.from(this.watchers).some(
      (w) => w.member === actor.id && w.listening,
    );
  }
  setChatOnly(actor: Actor, external: boolean) {
    return this.ledger.run(() => {
      requireThat(
        actor.kind === 'session',
        403,
        'Only the signed-in user can switch chats.',
      );
      if (chatOnly(this.ledger, actor) !== external) {
        this.ledger.kv.put('chat:' + actor.id + ':external', external);
        this.privateNotice(actor, 'control', 'channel');
      }
      return { chatOnly: external };
    });
  }
  messages(actor: Actor, after: number, limit: number, waitSeconds = 0) {
    return attempt(async () => {
      let pending: Promise<void> | undefined;
      const read = () => ({
        ...conversation(this.ledger, actor, after, limit),
        listening: this.listening(actor),
      });
      const initial = unwrap(
        await this.ledger.run(() => {
          const current = read();
          if (
            !waitSeconds ||
            current.chatOnly ||
            current.paused ||
            current.messages.length
          )
            return current;
          requireThat(
            !actor.parentId &&
              actor.kind !== 'session' &&
              after >= 0 &&
              waitSeconds <= 25,
            400,
            'Wait with the last processed message ID.',
          );
          requireThat(this.watchers.size < 128, 429, 'Too many watchers.');
          // Register before releasing the ledger, then wait outside its write queue.
          pending = new Promise<void>((resolve) => {
            const watcher = {
              member: actor.id,
              messages: true,
              listening: true,
              finish: () => {
                clearTimeout(timer);
                this.watchers.delete(watcher);
                if (!this.listening(actor))
                  this.privateNotice(actor, 'control', 'listener');
                resolve();
              },
            };
            const timer = setTimeout(watcher.finish, waitSeconds * 1000);
            this.watchers.add(watcher);
            if (!current.listening)
              this.privateNotice(actor, 'control', 'listener');
          });
          return current;
        }),
      );
      if (!pending) return initial;
      await pending;
      await checkReader(this.env, actor, this.projectId);
      return unwrap(await this.ledger.run(read));
    });
  }
  pause(actor: Actor, state: boolean) {
    return this.ledger.run(() => {
      requireThat(
        actor.kind === 'session',
        403,
        'Only the editor can pause agents',
      );
      this.ledger.kv.put('paused:' + actor.id, state);
      this.privateNotice(actor, 'control', state ? 'pause' : 'resume');
      return { paused: state };
    });
  }
  send(actor: Actor, operationId: string, input: Fields) {
    return this.ledger.run(async () => {
      const projectId = this.projectId;
      if (actor.kind !== 'session')
        await checkWriter(this.env, actor, projectId, 'draft');
      const message = await append(
        this.ledger,
        actor,
        projectId,
        operationId,
        input,
        (view) => call(this.ledger, this.remote, 'plan', view),
      );
      this.privateNotice(actor, 'message', 'messages.send');
      return message;
    });
  }

  private checkPause(actor: Actor) {
    requireThat(
      actor.kind === 'session' || !paused(this.ledger, actor),
      409,
      'Agents are paused by this member. Read Wingman messages for updates.',
    );
  }

  initialize(project: Project) {
    return this.ledger.run(() => {
      this.ledger.initialize(project);
      return this.ledger.session.project;
    });
  }
  /** Build a new project from lines, without a second copy as text. */
  receive(
    input: ReadableStream<Uint8Array>,
    identity: Pick<Project, 'id' | 'name'>,
    assets: string[],
    large: boolean,
  ) {
    return this.ledger.run(async () => {
      if (this.ledger.revision !== undefined) {
        await input.cancel();
        return;
      }
      const ready = new Set<unknown>(assets);
      const check = (used: unknown[]) => {
        requireThat(
          used.every((asset) => ready.has(asset)),
          409,
          'Upload every referenced source PDF before publishing',
        );
      };
      if (large) {
        check((await this.remote.create(input, identity)).assets);
        // Keep the server's validated copy, not the lines as uploaded.
        await this.remote.checkpoint(0);
        this.ledger.kv.put('revision', 0);
        return;
      }
      await command(async () => {
        const project: Record<string, unknown> = {};
        let length = 0;
        for await (const line of readLines(input)) {
          length += line.length;
          requireThat(length <= projectLimit, 413, 'Project is too large');
          const row: unknown = JSON.parse(line);
          checkTree(row);
          addLine(project, fields(row));
        }
        check(
          Object.values(fields(project.sheets)).map(
            (sheet) => fields(sheet).assetId,
          ),
        );
        Object.assign(project, identity, { revision: 0 });
        this.ledger.initialize(project as unknown as Project);
      });
    });
  }
  /** Lines for a new copy of the head, or of an earlier revision. */
  lines(actor: Actor, revision: number, historical: boolean) {
    return this.ledger.run(async () => {
      if (historical) this.checkVersion(actor, revision);
      else
        requireThat(
          this.ledger.head === revision,
          409,
          'The saved project changed. Refresh before copying it.',
        );
      if (this.ledger.remote)
        return {
          ...(await this.remote.outline(revision)),
          lines: await this.remote.read(revision),
          large: true,
        };
      const project = historical
        ? this.ledger.snapshot(revision)
        : this.ledger.session.accepted;
      return {
        ...outline(project),
        lines: textStream(projectLines(project), '\n'),
        large: false,
      };
    });
  }
  /** A large project leaves as its last saved copy and the edits since. */
  private stored(revision: number) {
    return textStream(this.ledger.catchUpText(revision));
  }
  sync(actor: Actor, after: number, compact: DeltaVersion = false) {
    const read = () => {
      const { snapshot, ...rest } = this.ledger.sync(actor, after, compact);
      if (snapshot) return { ...rest, snapshot };
      return rest.changes
        ? rest
        : { ...rest, stream: this.stored(rest.revision) };
    };
    // Saved rows answer this. Opening never waits for a merge to finish.
    return this.ledger.revision !== undefined && this.ledger.remote
      ? attempt(read)
      : this.ledger.run(read);
  }
  /** Everything a device needs to hold this exact revision itself. */
  model() {
    return attempt(() =>
      textStream(this.ledger.modelLines(this.ledger.head, 0), '\n'),
    );
  }
  /** Give the project server the revision that a draft started from. */
  serveBase(revision: number) {
    return attempt(() => {
      integer(revision, 'revision', 0, this.ledger.head);
      return this.remote.serveBase(revision);
    });
  }
  private checkVersion(actor: Actor, revision: number) {
    requireThat(
      actor.kind === 'session' && actor.role === 'owner',
      403,
      'Only owners can recover earlier revisions.',
    );
    integer(revision, 'revision', 0, this.ledger.head);
  }
  version(actor: Actor, revision: number) {
    return this.ledger.run(() => {
      this.checkVersion(actor, revision);
      return this.ledger.isLarge(revision)
        ? { stream: this.stored(revision) }
        : { snapshot: this.ledger.snapshot(revision) };
    });
  }
  query(args: Fields) {
    return this.ledger.run(() => call(this.ledger, this.remote, 'query', args));
  }
  prepare(
    actor: Actor,
    args: Fields,
    from?: ModelBase,
    local = false,
    reuse = false,
  ) {
    return this.ledger.run(async () => {
      const key = !local && estimateKey(args, this.ledger.revision);
      const cached = key && this.estimates.get(key);
      if (cached) return { cached };
      const { remote } = this.ledger;
      const reference =
        reuse && !remote && estimateReference(this.ledger, args);
      if (reference) return { reference };
      const jobs = remote
        ? (await this.remote.run('prepare', args, from ?? null, null)).value
        : prepare(this.ledger, args, from);
      if (args.showInWingman && Array.isArray(args.regions)) {
        const visual = await call(this.ledger, this.remote, 'plan', {
          ...args,
          ...fields(args.regions[0]),
        });
        this.privateNotice(actor, 'agent', 'sheet_render', visual);
      }
      return jobs;
    });
  }
  activity(
    actor: Actor,
    after: number,
    waitSeconds = 0,
    filter: {
      queue?: string | undefined;
      afterWork?: number | undefined;
      workOffset?: number | undefined;
      queueView?: QueueView | undefined;
      waitForBatch?: boolean | undefined;
      messagesOnly?: boolean | undefined;
    } = {},
  ) {
    return attempt(async () => {
      let reason = 'current';
      const { queue, queueView, waitForBatch, messagesOnly = false } = filter;
      requireThat(
        (!queueView && !waitForBatch) || queue,
        400,
        'Select a queue for a compact view or batch wait.',
      );
      requireThat(
        !waitForBatch || waitSeconds > 0,
        400,
        'Pass waitSeconds for a batch wait.',
      );
      requireThat(
        !waitForBatch || !messagesOnly,
        400,
        'Wait for a batch or for messages, not both.',
      );
      const deadline = Date.now() + waitSeconds * 1000;
      let waited = false;
      // Do not hold the edit queue or run an interval while a caller waits.
      while (
        waitSeconds &&
        (messagesOnly ||
          waitForBatch ||
          (this.ledger.revision === after &&
            (filter.afterWork === undefined ||
              workCursor(this.ledger) === filter.afterWork))) &&
        !paused(this.ledger, actor) &&
        !unread(this.ledger, actor)
      ) {
        let until = deadline;
        if (waitForBatch && queue) {
          const { counts, nextExpiry } = queueProgress(
            this.ledger,
            actor,
            queue,
          );
          if (counts.blocked || (!counts.pending && !counts.claimed)) {
            reason = counts.blocked ? 'blocked' : 'settled';
            break;
          }
          if (nextExpiry) until = Math.min(deadline, nextExpiry * 1000);
        }
        const release = until < deadline ? 'lease' : 'timeout';
        const remaining = until - Date.now();
        if (remaining <= 0) {
          reason = release;
          break;
        }
        requireThat(
          this.watchers.size < 128,
          429,
          'Too many watchers. Read activity without waiting.',
        );
        waited = true;
        reason = await new Promise<string>((resolve) => {
          const watch = {
            member: actor.id,
            messages: !actor.parentId,
            messagesOnly,
            batch: waitForBatch ? queue : undefined,
            finish: (event: string) => {
              clearTimeout(timeout);
              this.watchers.delete(watch);
              resolve(event);
            },
          };
          const timeout = setTimeout(() => {
            watch.finish(release);
          }, remaining);
          this.watchers.add(watch);
        });
        if (!waitForBatch || reason !== 'work') break;
      }
      if (waited) {
        await checkReader(this.env, actor, this.projectId);
      }
      return unwrap(
        await this.ledger.run(() => ({
          revision: this.ledger.head,
          ...(queueView && queue
            ? queuePage(this.ledger, actor, queue, queueView, filter.workOffset)
            : {
                edits: this.ledger.recent(after),
                ...workPage(this.ledger, actor, queue, filter.workOffset),
                devices: this.devices.status(actor),
                compute: this.usage(),
              }),
          reason,
          paused: paused(this.ledger, actor),
          unreadUserMessage: unread(this.ledger, actor),
        })),
      );
    });
  }
  changedRecords(after: number, offset: number, limit: number) {
    return this.ledger.run(() =>
      this.ledger.changedRecords(after, offset, limit),
    );
  }
  /** One small row per project, no request data, no API keys, no sampling.
   * These are routing counts. Coalesced replies can share one actual draw. */
  usage() {
    const current = emptyUsage();
    const stored = this.ledger.kv.get<Usage>('usage');
    return stored?.day === current.day ? stored : current;
  }
  async computeReport(actor: Actor) {
    const available = await this.devices.available(actor);
    // SQLite also contains history and private messages. Only show aggregate
    // allocation in the owner's web session. No extra writes, scans or poll.
    return {
      ...this.usage(),
      available,
      ...(actor.role === 'owner' && actor.kind === 'session'
        ? { databaseBytes: this.ctx.storage.sql.databaseSize }
        : {}),
    };
  }
  readPageText(keys: PageLookup[], actor: Actor, team: boolean) {
    const rows = keys.map((key) => {
      const saved = this.ledger.kv.get<ExtractedPage>('page-text:' + key.id);
      return saved?.version === key.version ? saved.bytes : null;
    });
    return { rows, batches: this.devices.batches(actor, team) };
  }
  accountJobs(sources: JobSource[], pages?: ExtractedPage[]) {
    // Only cloud-rendered full pages are eligible. There is at most one
    // bounded value per sheet ID. A miss can always reread the original.
    for (const page of pages ?? [])
      if (page.bytes.byteLength <= 100000)
        this.ledger.kv.put('page-text:' + page.id, page);
    const usage = this.usage();
    for (const source of sources) usage[source]++;
    this.ledger.kv.put('usage', usage);
  }
  private async assetCheck(projectId: string, sources: string[]) {
    const ids = new Set(sources);
    if (!ids.size) return;
    // +ready keeps SQLite on the project key, not the index of all ready files.
    const rows = await this.env.DIRECTORY.prepare(
      'SELECT id FROM assets WHERE project_id=? AND +ready=1',
    )
      .bind(projectId)
      .all<{ id: string }>();
    const available = new Set(rows.results.map((r) => r.id));
    requireThat(
      [...ids].every((key) => available.has(key)),
      409,
      'Upload the PDF to this project before attaching its sheets',
    );
  }
  private notify(
    actor: Actor,
    type: 'revision' | 'work',
    label: string,
    queue?: string,
  ) {
    this.wake(type, undefined, queue);
    const revision = this.ledger.head;
    if (type === 'revision') {
      this.estimates.clear();
      this.estimateChars = 0;
      this.ctx.waitUntil(
        this.env.DIRECTORY.prepare(
          'UPDATE projects SET revision=?,updated=unixepoch(),name=? WHERE id=? AND revision<?',
        )
          .bind(revision, this.ledger.projectName, this.projectId, revision)
          .run(),
      );
    }
    const notice = {
      kind: type,
      revision,
      command: label,
      by: actor.name,
      at: now(),
    };
    this.ctx.waitUntil(
      this.devices.broadcast(
        notice,
        undefined,
        type === 'revision' ? this.withEdit(notice) : undefined,
      ),
    );
  }
  /** Put the edit just saved in its notice, so open tabs need not ask for it.
   * This runs before the next edit can move the head. */
  private withEdit(notice: LiveNotice): LiveEdit | undefined {
    if (!this.devices.viewers().length) return;
    try {
      const { changes, history } = this.ledger.syncAll(notice.revision - 1, 2);
      if (!changes || JSON.stringify({ changes, history }).length > maxLiveEdit)
        return;
      // Members differ only in whether they can undo or redo.
      const texts = new Map<string, string>();
      const text = (member: string) => {
        const own = ownHistory(history, member);
        const key = `${String(own.undo.length)}:${String(own.redo.length)}`;
        let value = texts.get(key);
        if (value === undefined) {
          value = JSON.stringify({
            ...notice,
            sync: { changes, history: own },
          });
          texts.set(key, value);
        }
        return value;
      };
      return { projectId: this.projectId, text };
    } catch (error) {
      // The edit is saved. Tabs can still ask for it.
      console.warn('Notice sent without its edit', diagnostic(error));
      return;
    }
  }
  edit(actor: Actor, edit: Edit) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const projectId = this.projectId;
      await checkWriter(this.env, actor, projectId);
      const reply = this.ledger.remote
        ? await this.editRemote(actor, projectId, edit)
        : await this.ledger.edit(actor, edit, (entry) =>
            this.assetCheck(projectId, newSources(entry)),
          );
      if (reply.result.changed && !reply.replayed)
        this.notify(actor, 'revision', edit.name);
      return reply;
    });
  }
  private async editRemote(
    actor: Actor,
    projectId: string,
    edit: Edit,
  ): Promise<EditResult> {
    const op = await operation(actor, edit.operationId, edit);
    const prior = this.ledger.replay(op) as EditResult | undefined;
    if (prior) return { ...prior, replayed: true };
    const { value, ...accepted } = await this.remote.run(
      'edit',
      actor,
      edit,
      null,
    );
    await this.assetCheck(projectId, value.sources);
    this.ledger.commit(actor, op, value.reply, undefined, accepted);
    this.checkpoint(accepted.checkpoint);
    return value.reply;
  }
  private checkpoint(revision: number | undefined) {
    if (revision === undefined) return;
    this.ctx.waitUntil(
      this.remote.checkpoint(revision).catch((error: unknown) => {
        console.warn('Saved copy is missing', diagnostic(error));
      }),
    );
  }
  start(
    actor: Actor,
    operationId: string,
    plan: Fields[] | Fields,
    queue?: string,
    expectedRevision?: number,
  ) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const projectId = this.projectId;
      await checkWriter(this.env, actor, projectId, 'draft');
      const op = await operation(actor, operationId, {
        start: plan,
        queue,
        expectedRevision,
      });
      const existing = this.ledger.replay(op) as Work[] | undefined;
      if (existing) return existing;
      const revision = this.ledger.head;
      requireThat(
        expectedRevision === undefined || expectedRevision === revision,
        409,
        'The live project changed before work started. Review the current plan.',
        { revision },
      );
      const assigned = await call(
        this.ledger,
        this.remote,
        'allocate',
        actor,
        plan,
        active(this.ledger),
      );
      // The project is open and checked now. The room may sleep before a draft
      // asks for it.
      if (!this.ledger.isLarge(revision))
        this.ledger.checkedBase(
          revision,
          this.ledger.exportBase(revision),
          this.env.RELEASE?.id,
        );
      const order = workCursor(this.ledger) * 32;
      if (queue)
        for (const [index, work] of assigned.entries())
          work.ticket = {
            queue,
            order: order + index,
            state: 'pending',
            attempt: 0,
            handoffRevision: 0,
            updated: now(),
          };
      commitWork(this.ledger, actor, op, assigned, assigned);
      this.notify(actor, 'work', 'work.start');
      return assigned;
    });
  }
  inbox(actor: Actor) {
    return this.ledger.run(() => {
      requireThat(
        actor.kind === 'session',
        403,
        'Open the editor to review agent drafts.',
      );
      return active(this.ledger).filter((item) => item.owner === actor.id);
    });
  }
  private claims?: {
    key: string;
    turn: number;
    size: number;
    started: boolean;
    check?: Promise<void> | undefined;
  };
  /** Claims queued back to back with one credential share a write check. As for
   * any other write, it starts when the first of them reaches the front of the
   * queue. The rest then commit without waiting on the network, and nothing
   * else in the queue comes between. A claim that arrives later needs another check.
   * After a failed check, the next claim makes its own. */
  private claimCheck(actor: Actor) {
    const key = JSON.stringify([
      actor.orgId,
      actor.id,
      actor.key,
      actor.role,
      actor.writable,
      actor.draftOnly,
    ]);
    const turn = this.ledger.turns;
    let claims = this.claims;
    if (
      !claims ||
      claims.started ||
      claims.key !== key ||
      claims.turn !== turn ||
      claims.size >= 32
    )
      claims = this.claims = { key, turn, size: 0, started: false };
    const shared = claims;
    shared.size++;
    shared.turn = turn + 1;
    return async () => {
      shared.started = true;
      shared.check ??= checkWriter(this.env, actor, this.projectId, 'draft');
      try {
        await shared.check;
      } catch (error) {
        shared.check = undefined;
        throw error;
      }
    };
  }
  next(
    actor: Actor,
    operationId: string,
    input: Next,
    draftRevision?: number,
    handoff?: string,
    finish?: { op: Operation; saved: Finished },
  ) {
    const check = this.claimCheck(actor);
    return this.ledger.run(async () => {
      this.checkPause(actor);
      await check();
      const op =
        finish?.op ?? (await operation(actor, operationId, { next: input }));
      const { value, changed } = pull(
        this.ledger,
        actor,
        op,
        input,
        draftRevision,
        handoff,
        finish?.saved,
      );
      if (changed) this.wake('work', actor.id);
      return value;
    });
  }
  // Seed from the exact immutable checkpoint, even if other agents have merged since start.
  base(
    actor: Actor,
    workId: string,
    includeProject: boolean,
    submit?: Operation,
    finish?: Operation,
    asText = false,
    plan?: Fields,
  ) {
    return this.ledger.run(() => {
      this.checkPause(actor);
      // The project's receipt was written atomically with the merge. It
      // survives lost replies, workspace eviction and cleanup of closed drafts.
      const submitted = submit
        ? (this.ledger.replay(submit) as Submitted | undefined)
        : undefined;
      if (submitted) return { submitted };
      const completed = finish
        ? (this.ledger.replay(finish) as NextReceipt | undefined)
        : undefined;
      if (completed) return { completed };
      const work = requireWork(this.ledger, actor, workId);
      // The project server gives a draft its first revision.
      if (includeProject && this.ledger.isLarge(work.baseRevision))
        return { work, large: true };
      if (includeProject && plan) {
        const jobs = initialPlan(this.ledger, work, plan);
        if (jobs) return { work, jobs };
      }
      const base = includeProject
        ? asText
          ? this.ledger.exportBase(work.baseRevision)
          : this.ledger.snapshot(work.baseRevision)
        : undefined;
      const release = this.env.RELEASE?.id;
      const checked =
        typeof base === 'string' &&
        this.ledger.checkedBase(work.baseRevision, base, release);
      return {
        work,
        base,
        live: this.ledger.modelName(work.baseRevision),
        checkedBy: checked ? release : undefined,
      };
    });
  }
  review(
    actor: Actor,
    proposal: Submission,
    quantities?: Quantities,
    recordPage?: { limit: number; offset: number },
  ) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const work = requireWork(this.ledger, actor, proposal.address.workId);
      return call(
        this.ledger,
        this.remote,
        'review',
        work,
        proposal,
        quantities ?? null,
        recordPage ?? null,
      );
    });
  }
  merge(actor: Actor, proposal: Submission, assignment?: number) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const { projectId, workId } = proposal.address;
      await checkWriter(this.env, actor, projectId);
      const op = await operation(actor, proposal.operationId, {
        submit: workId,
        revision: proposal.revision,
        expectedLiveRevision: proposal.expectedLiveRevision,
        rejectDuplicates: proposal.rejectDuplicates,
        assignment,
      });
      const prior = this.ledger.replay(op) as Submitted | undefined;
      if (prior) return prior;
      const work = requireWork(this.ledger, actor, workId);
      requireThat(
        !work.proposal || proposal.expectedLiveRevision !== undefined,
        409,
        'Review this proposal against a specific live revision before accepting.',
      );
      requireThat(
        !work.ticket ||
          (work.ticket.state === 'ready' && work.ticket.attempt === assignment),
        409,
        'Report ready with work_next and submit the current attempt.',
      );
      const { value, ...accepted } = this.ledger.remote
        ? await this.remote.run('merge', actor, work, proposal)
        : { value: await mergeWork(this.ledger, actor, work, proposal) };
      commitWork(
        this.ledger,
        actor,
        op,
        value,
        workId,
        'projectName' in accepted ? accepted : undefined,
      );
      if ('checkpoint' in accepted) this.checkpoint(accepted.checkpoint);
      this.notify(
        actor,
        value.merged ? 'revision' : 'work',
        'branch.merge',
        work.ticket?.queue,
      );
      return value;
    });
  }
  discard(
    actor: Actor,
    operationId: string,
    workId: string,
    currentRevision: number,
    expectedRevision?: number,
    assignment?: number,
  ) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const projectId = this.projectId;
      await checkWriter(this.env, actor, projectId);
      const op = await operation(actor, operationId, {
        discard: workId,
        expectedRevision,
        assignment,
      });
      const prior = this.ledger.replay(op) as { discarded: string } | undefined;
      if (prior) return prior;
      const work = requireWork(this.ledger, actor, workId, true);
      if (work.owner !== actor.id) {
        const removed = await this.env.DIRECTORY.prepare(
          'SELECT 1 FROM members WHERE id=? AND org_id=? AND disabled=1',
        )
          .bind(work.owner, actor.orgId)
          .first();
        requireThat(
          removed,
          403,
          'Only the active member who owns this workspace can discard it.',
        );
      }
      requireThat(
        !work.ticket ||
          work.owner !== actor.id ||
          (assignment === work.ticket.attempt &&
            expectedRevision === currentRevision),
        409,
        'Pass the current attempt and exact draft revision before discarding a queued task.',
      );
      requireThat(
        expectedRevision === undefined || currentRevision === expectedRevision,
        409,
        'Read the draft again before discarding.',
      );
      const value = commitWork(
        this.ledger,
        actor,
        op,
        { discarded: workId },
        workId,
      );
      this.notify(actor, 'work', 'work.discard');
      return value;
    });
  }

  // WebSocket handling and slow device calls do not enter the edit queue.
  override fetch(request: Request) {
    const device = request.headers.get('x-device');
    const member = request.headers.get('x-member');
    const key = request.headers.get('x-key');
    if (
      !member ||
      !key ||
      (device !== 'watch' &&
        device !== 'helper' &&
        device !== 'web' &&
        device !== 'team')
    )
      return Promise.resolve(new Response(null, { status: 400 }));
    return Promise.resolve(this.devices.connect({ id: member, key }, device));
  }
  device(
    actor: Actor,
    job: DeviceRequest['job'] | ModelUpdate | ReuseRequest['job'],
    fingerprint: string,
    options: DeviceRoute,
  ) {
    return this.devices.run(actor, job, fingerprint, options);
  }
  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    this.devices.message(ws, data);
  }
  /** Close open tabs and helpers. They find out why when they reconnect. */
  disconnect() {
    for (const socket of this.ctx.getWebSockets()) this.devices.close(socket);
  }
  /** Permanently remove this project and its drafts. */
  async erase() {
    const [orgId = '', projectId = ''] = this.ctx.id.name?.split(':') ?? [];
    for (const { id } of active(this.ledger))
      await workspace(this.env, { orgId }, projectId, id).erase();
    this.disconnect();
    await this.ctx.storage.deleteAll();
  }
  override webSocketClose(ws: WebSocket) {
    this.devices.close(ws);
  }
  override webSocketError(ws: WebSocket) {
    this.devices.close(ws);
  }
}

/** Independent SQLite-backed head, addressed by an opaque server-issued handle. */
export class WorkRoom extends DurableObject<Env> {
  private ledger = new Ledger(
    this.ctx.storage,
    this.env.MEMBERSHIP_JOURNAL === 'compact',
  );
  private remote = new Remote(this.env, this.ledger, this.ctx.id.name);
  private async open(
    actor: Actor,
    address: Address,
    submit?: Operation,
    finish?: Operation,
    plan?: Fields,
  ) {
    const state = unwrap(
      await room(this.env, actor, address.projectId).base(
        actor,
        address.workId,
        this.ledger.needsBase,
        submit,
        finish,
        true,
        plan,
      ),
    );
    if (state.large) this.ledger.linkBase(state.work.baseRevision);
    if (state.base)
      this.ledger.seedWorkspace(
        state.base,
        state.work.baseRevision,
        this.env.WORKSPACE_STORAGE === 'pinned',
        // During a deploy the project room can still run another release.
        !!state.checkedBy && state.checkedBy === this.env.RELEASE?.id,
      );
    return state;
  }
  private async ensure(actor: Actor, address: Address): Promise<Work> {
    const { work } = await this.open(actor, address);
    requireThat(work, 404, 'Unknown or closed workspace');
    return work;
  }
  query(actor: Actor, address: Address, args: Fields) {
    return this.ledger.run(async () => {
      const work = await this.ensure(actor, address);
      return call(this.ledger, this.remote, 'query', {
        ...args,
        takeoffId: work.takeoffId,
      });
    });
  }
  /** This draft's exact head, for a device to hold. */
  model(actor: Actor, address: Address) {
    return this.ledger.run(async () => {
      await this.ensure(actor, address);
      return this.ledger.remote
        ? this.remote.read(this.ledger.head)
        : textStream(projectLines(this.ledger.session.accepted), '\n');
    });
  }
  changedRecords(
    actor: Actor,
    address: Address,
    after: number,
    offset: number,
    limit: number,
  ) {
    return this.ledger.run(async () => {
      // A saved draft lists its own journal. Only an untouched one has no
      // revision until its base is loaded.
      if (this.ledger.revision === undefined) await this.ensure(actor, address);
      else
        unwrap(
          await room(this.env, actor, address.projectId).base(
            actor,
            address.workId,
            false,
          ),
        );
      return this.ledger.changedRecords(after, offset, limit);
    });
  }
  prepare(
    actor: Actor,
    address: Address,
    args: Fields,
    from?: ModelBase,
    reuse = false,
  ) {
    return this.ledger.run(async () => {
      // Only an empty head can borrow the live view. A cold head with any
      // saved rows must reload its private journal, including after eviction.
      const first =
        args.kind !== 'calculate' && this.ledger.revision === undefined;
      const { work, jobs, live } = await this.open(
        actor,
        address,
        undefined,
        undefined,
        first ? args : undefined,
      );
      requireThat(work, 404, 'Unknown or closed workspace');
      if (jobs) return jobs;
      const scoped = { ...args, takeoffId: work.takeoffId };
      if (this.ledger.remote)
        return (await this.remote.run('prepare', scoped, from ?? null, work))
          .value;
      const reference = reuse && estimateReference(this.ledger, scoped, live);
      if (reference) return { reference };
      return prepare(this.ledger, scoped, from, work);
    });
  }
  next(
    actor: Actor,
    projectId: string,
    operationId: string,
    input: Next,
    handoff?: string,
  ) {
    return this.ledger.run(async () => {
      if (input.report?.commands || input.report?.status === 'finish')
        return this.finish(actor, projectId, operationId, input);
      return unwrap(
        await room(this.env, actor, projectId).next(
          actor,
          operationId,
          input,
          this.ledger.revision ?? 0,
          handoff,
        ),
      );
    });
  }
  // Keep the draft queue locked through the final edit and ticket change.
  // Two durable receipts use the same digest. If only the first commits, a
  // retry can finish the handoff without editing twice. The project receipt
  // takes precedence even after the old workspace has been cleaned up.
  private async finish(
    actor: Actor,
    projectId: string,
    operationId: string,
    input: Next,
  ) {
    const report = input.report;
    requireThat(
      report?.commands && report.status === 'finish',
      400,
      'Use report.commands and status finish together.',
    );
    requireThat(
      input.takeNext || !input.leaseSeconds,
      400,
      'Only set leaseSeconds for a new assignment.',
    );
    const { workId, expectedRevision, attempt: ticket, commands } = report;
    const address = { projectId, workId };
    const op = await operation(actor, operationId, { finish: input });
    const { work, completed } = await this.open(actor, address, undefined, op);
    if (completed) return completed;
    requireThat(
      work?.ticket &&
        work.ticket.queue === input.queue &&
        work.ticket.worker === input.worker,
      409,
      'Only the assigned worker can finish this task.',
    );
    const edit = await this.save(
      actor,
      address,
      work,
      {
        name: 'batch',
        payload: { commands },
        expectedRevision,
        operationId,
      },
      ticket,
      op,
    );
    requireThat(
      this.ledger.revision === edit.revision,
      409,
      'The draft advanced after the save. Read its latest revision before reporting it.',
    );
    const saved: Finished = {
      workId,
      attempt: ticket,
      revision: edit.revision,
      changed: edit.result.changed,
      status: 'blocked',
    };
    const checked = await attempt(async () => {
      const proposal = await this.propose(address, work);
      return unwrap(
        await room(this.env, actor, projectId).review(actor, proposal),
      ).summary;
    });
    if (checked.ok) {
      const { liveRevision, changedRecords, warnings } = checked.value;
      saved.review = {
        liveRevision,
        changedRecords,
        warnings: warnings.slice(0, 8).map((w) => w.slice(0, 512)),
      };
      if (!warnings.length) saved.status = 'ready';
    } else {
      if (checked.status === 401 || checked.status === 403) unwrap(checked);
      saved.reviewError = {
        status: checked.status,
        message: checked.message.slice(0, 512),
      };
    }
    const next: Next = {
      ...input,
      report: {
        workId,
        attempt: ticket,
        expectedRevision: saved.revision,
        status: saved.status,
        ...(saved.status === 'blocked'
          ? {
              note: 'Final changes saved. Review conflicts or possible duplicate traces.',
            }
          : report.note
            ? { note: report.note }
            : {}),
      },
    };
    return unwrap(
      await room(this.env, actor, projectId).next(
        actor,
        operationId,
        next,
        edit.revision,
        undefined,
        { op, saved },
      ),
    );
  }
  edit(actor: Actor, address: Address, edit: Edit, attempt?: number) {
    return this.ledger.run(async () => {
      const work = await this.ensure(actor, address);
      return this.save(actor, address, work, edit, attempt);
    });
  }
  private async save(
    actor: Actor,
    address: Address,
    work: Work,
    request: Edit,
    attempt?: number,
    op?: Operation,
  ): Promise<EditResult> {
    const edit = { ...request, takeoffId: work.takeoffId };
    await checkWriter(this.env, actor, address.projectId, 'draft');
    requireThat(
      !actor.draftOnly || work.proposal,
      403,
      'This connection can edit proposed workspaces only.',
    );
    requireThat(
      !work.ticket ||
        (work.ticket.state === 'claimed' && attempt === work.ticket.attempt),
      409,
      'Only the current queue assignment can edit. Pass the attempt from work_next.',
    );
    requireThat(
      this.ledger.head === edit.expectedRevision ||
        !!this.ledger.kv.get('op:' + actor.id + ':' + edit.operationId),
      409,
      'Workspace revision changed. Read the workspace before editing.',
    );
    if (this.ledger.remote) {
      requireWrite(actor, 'draft');
      const key = op ?? (await operation(actor, edit.operationId, edit));
      const prior = this.ledger.replay(key) as EditResult | undefined;
      if (prior) return { ...prior, replayed: true };
      const { value, ...accepted } = await this.remote.run(
        'edit',
        actor,
        edit,
        work,
      );
      return this.ledger.commit(actor, key, value.reply, undefined, accepted);
    }
    const sheet =
      work.bounds && work.sheetId
        ? this.ledger.session.sheetInfo(work.sheetId)
        : undefined;
    return this.ledger.edit(
      actor,
      edit,
      work.bounds
        ? (change) => {
            checkWorkArea(work, sheet, change.changes);
          }
        : undefined,
      'draft',
      op,
    );
  }
  private propose(address: Address, work: Work, operationId = 'review') {
    return call(
      this.ledger,
      this.remote,
      'propose',
      address,
      work,
      operationId,
    );
  }
  review(
    actor: Actor,
    address: Address,
    expectedRevision: number,
    expectedLiveRevision?: number,
    quantities?: Quantities,
    recordPage?: { limit: number; offset: number },
  ) {
    return this.ledger.run(async () => {
      const work = await this.ensure(actor, address);
      requireThat(
        expectedRevision === this.ledger.head,
        409,
        'Read the latest workspace before reviewing',
      );
      const proposal = await this.propose(address, work);
      if (expectedLiveRevision !== undefined)
        proposal.expectedLiveRevision = expectedLiveRevision;
      return unwrap(
        await room(this.env, actor, address.projectId).review(
          actor,
          proposal,
          quantities,
          recordPage,
        ),
      );
    });
  }
  inspectDraft(actor: Actor, address: Address) {
    return this.ledger.run(async (): Promise<DraftReview> => {
      requireThat(
        actor.kind === 'session',
        403,
        'Open the editor to review agent drafts.',
      );
      const work = await this.ensure(actor, address);
      const common = { work, revision: this.ledger.revision ?? 0 };
      // Authorization and draft ownership are already checked. A comparison
      // failure must not strand the assignment. Discard still checks the
      // exact draft revision and queue attempt in the write transaction.
      const comparison = await attempt(async () => {
        const proposal = await this.propose(address, work);
        const { summary } = unwrap(
          await room(this.env, actor, address.projectId).review(
            actor,
            proposal,
          ),
        );
        return {
          liveRevision: summary.liveRevision,
          warnings: summary.warnings,
          changed: summary.changed,
          patch: proposal.patch,
        };
      });
      if (comparison.ok) return { ...common, ...comparison.value };
      if (
        comparison.status === 401 ||
        comparison.status === 403 ||
        comparison.status === 404
      )
        throw new Problem(comparison.status, comparison.message);
      return {
        ...common,
        conflict:
          comparison.status === 409
            ? comparison.message
            : 'This draft could not be compared. Review again before applying it.',
      };
    });
  }
  submit(
    actor: Actor,
    address: Address,
    operationId: string,
    expectedRevision: number,
    expectedLiveRevision?: Reviewed,
    rejectDuplicates?: boolean,
    assignment?: number,
  ) {
    return this.ledger.run(async () => {
      integer(expectedRevision, 'expectedRevision');
      const op = await operation(actor, operationId, {
        submit: address.workId,
        revision: expectedRevision,
        expectedLiveRevision,
        rejectDuplicates,
        assignment,
      });
      const prior = this.ledger.replay(op) as Submitted | undefined;
      if (prior) return prior;
      const { work, submitted } = await this.open(actor, address, op);
      if (submitted) {
        if (this.ledger.revision !== undefined)
          await this.ctx.storage.setAlarm(Date.now() + 60_000);
        return submitted;
      }
      requireThat(work, 404, 'Unknown or closed workspace');
      requireThat(
        expectedRevision === this.ledger.head,
        409,
        'Read the latest workspace before submitting',
      );
      const proposal = await this.propose(address, work, operationId);
      if (expectedLiveRevision !== undefined)
        proposal.expectedLiveRevision = expectedLiveRevision;
      if (rejectDuplicates !== undefined)
        proposal.rejectDuplicates = rejectDuplicates;
      const reply = await room(this.env, actor, address.projectId).merge(
        actor,
        proposal,
        assignment,
      );
      const value = unwrap(reply);
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      return value;
    });
  }
  discard(
    actor: Actor,
    address: Address,
    operationId: string,
    expectedRevision?: number,
    assignment?: number,
  ) {
    // A discard waits behind any in-flight save, report or submission.
    return this.ledger.run(async () => {
      const value = unwrap(
        await room(this.env, actor, address.projectId).discard(
          actor,
          operationId,
          address.workId,
          this.ledger.revision ?? 0,
          expectedRevision,
          assignment,
        ),
      );
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      return value;
    });
  }
  override alarm() {
    return this.erase();
  }
  async erase() {
    await this.ctx.storage.deleteAll();
  }
}
