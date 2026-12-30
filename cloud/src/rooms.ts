import type { DeltaVersion } from '../../src/cloud/ownership-delta';
import { DurableObject } from 'cloudflare:workers';
import { indexChanges } from '../../src/cloud/change-index';
import {
  addLine,
  projectJson,
  projectLimit,
  projectLines,
  readLines,
  textStream,
} from '../../src/cloud/project-stream';
import type {
  DeviceRequest,
  Job,
  ModelBase,
  ModelUpdate,
} from '../../src/cloud/jobs';
import {
  emptyUsage,
  type Edit,
  type DraftReview,
  type Usage,
  type JobSource,
  type SharedPlan,
} from '../../src/cloud/protocol';
import type { Project, Sheet } from '../../src/core/types';
import type { RevisionChange } from '../../src/core/session';
import { checkReader, checkWriter } from './access';
import {
  checkTree,
  fields,
  id,
  integer,
  now,
  Problem,
  requireThat,
  room,
  type Actor,
  type Env,
  type Fields,
} from './common';
import { Devices, type DeviceRoute } from './devices';
import type { ExtractedPage, PageLookup } from './compute';
import { append, conversation, paused, unread, chatOnly } from './chat';
import {
  attempt,
  command,
  Ledger,
  operation,
  unwrap,
  type Operation,
} from './ledger';
import {
  estimateReference,
  initialPlan,
  planView,
  prepare,
  query,
} from './queries';
import {
  pull,
  queuePage,
  queueProgress,
  type QueueView,
  workPage,
  type Next,
  type Finished,
  type NextReceipt,
} from './queue';
import {
  active,
  allocate,
  commitWork,
  workCursor,
  checkWorkArea,
  requireWork,
  reviewPatch,
  splitGrid,
  submission,
  type Address,
  type Submission,
  type Submitted,
  type Work,
} from './work';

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
    listening?: boolean;
    finish: (reason: string) => void;
  }>();
  private wake(reason: string, member?: string) {
    for (const watcher of this.watchers)
      if (
        (!member || watcher.member === member) &&
        (!watcher.listening || reason === 'message' || reason === 'control') &&
        (reason !== 'message' || watcher.messages) &&
        !(watcher.messagesOnly && ['revision', 'work'].includes(reason))
      )
        watcher.finish(reason);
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
      await checkReader(
        this.env,
        actor,
        this.ledger.session.observation.projectId,
      );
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
  ) {
    return this.ledger.run(async () => {
      if (this.ledger.revision !== undefined) {
        await input.cancel();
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
        const ready = new Set<unknown>(assets);
        requireThat(
          Object.values(fields(project.sheets)).every((sheet) =>
            ready.has(fields(sheet).assetId),
          ),
          409,
          'Upload every referenced source PDF before publishing',
        );
        Object.assign(project, identity, { revision: 0 });
        this.ledger.initialize(project as unknown as Project);
      });
    });
  }
  /** Lines for a new copy of the head, or of an earlier revision. */
  lines(actor: Actor, revision: number, historical: boolean) {
    return this.ledger.run(() => {
      if (historical) this.checkVersion(actor, revision);
      else
        requireThat(
          this.ledger.head === revision,
          409,
          'The saved project changed. Refresh before copying it.',
        );
      const project = historical
        ? this.ledger.snapshot(revision)
        : this.ledger.session.accepted;
      return {
        name: project.name,
        assets: [
          ...new Set(Object.values(project.sheets).map((s) => s.assetId)),
        ],
        lines: textStream(projectLines(project), '\n'),
      };
    });
  }
  /** A large project leaves as a stream. Smaller ones stay in the reply. */
  private reply<T extends { snapshot?: Project }>({ snapshot, ...rest }: T) {
    if (!snapshot) return rest;
    return this.ledger.isLarge(snapshot.revision)
      ? { ...rest, stream: textStream(projectJson(snapshot)) }
      : { ...rest, snapshot };
  }
  sync(actor: Actor, after: number, compact: DeltaVersion = false) {
    return this.ledger.run(() =>
      this.reply(this.ledger.sync(actor, after, compact)),
    );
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
      return this.reply({ snapshot: this.ledger.snapshot(revision) });
    });
  }
  query(args: Fields) {
    return this.ledger.run(() => query(this.ledger, args));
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
      const reference = reuse && (await estimateReference(this.ledger, args));
      if (reference) return { reference };
      const jobs = prepare(this.ledger, args, from);
      if (args.showInWingman && Array.isArray(args.regions)) {
        const visual = planView(this.ledger.session, {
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
          (this.ledger.revision === after &&
            (waitForBatch ||
              filter.afterWork === undefined ||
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
  private async assetCheck(projectId: string, change: RevisionChange) {
    const ids = new Set<string>();
    for (const record of change.changes.records) {
      if (record.collection !== 'sheets') continue;
      const value = record[change.direction] as Sheet | undefined;
      const previous = record[
        change.direction === 'after' ? 'before' : 'after'
      ] as Sheet | undefined;
      if (value && value.assetId !== previous?.assetId)
        ids.add(id(value.assetId, 'source ID'));
    }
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
  private notify(actor: Actor, type: 'revision' | 'work', label: string) {
    this.wake(type);
    const revision = this.ledger.head;
    if (type === 'revision') {
      this.estimates.clear();
      this.estimateChars = 0;
      this.ctx.waitUntil(
        this.env.DIRECTORY.prepare(
          'UPDATE projects SET revision=?,updated=unixepoch(),name=? WHERE id=? AND revision<?',
        )
          .bind(
            revision,
            this.ledger.session.projectName,
            this.projectId,
            revision,
          )
          .run(),
      );
    }
    this.ctx.waitUntil(
      this.devices.broadcast({
        kind: type,
        revision,
        command: label,
        by: actor.name,
        at: now(),
      }),
    );
  }
  edit(actor: Actor, edit: Edit) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const projectId = this.projectId;
      await checkWriter(this.env, actor, projectId);
      const reply = await this.ledger.edit(actor, edit, (entry) =>
        this.assetCheck(projectId, entry),
      );
      if (reply.result.changed && !reply.replayed)
        this.notify(actor, 'revision', edit.name);
      return reply;
    });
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
        !this.ledger.isLarge(),
        413,
        'This project is too large for agent edits online. Edit it in the editor, or use the desktop app for agent work.',
      );
      requireThat(
        expectedRevision === undefined || expectedRevision === revision,
        409,
        'The live project changed before work started. Review the current plan.',
        { revision },
      );
      const requests = Array.isArray(plan)
        ? plan
        : splitGrid(this.ledger, plan);
      const open = active(this.ledger);
      requireThat(
        requests.length > 0 &&
          requests.length <= 32 &&
          open.length + requests.length <= 100,
        400,
        'Start 1 to 32 workspaces at once, up to 100 active in a project',
      );
      // Proposal grants cannot close their own workspaces. Keep one full
      // batch available for editors across all members and connections.
      if (actor.draftOnly)
        requireThat(
          open.filter((w) => w.proposal).length + requests.length <= 100 - 32,
          409,
          'Up to 68 proposals can be open in this project. Ask members to review drafts in Cloud → Agents before starting more.',
        );
      const order = workCursor(this.ledger) * 32;
      const assigned = requests.map((input, index) => {
        const info = allocate(this.ledger, actor, fields(input), open);
        if (queue)
          info.ticket = {
            queue,
            order: order + index,
            state: 'pending',
            attempt: 0,
            handoffRevision: 0,
            updated: now(),
          };
        open.push(info);
        return info;
      });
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
  next(
    actor: Actor,
    operationId: string,
    input: Next,
    draftRevision?: number,
    handoff?: string,
    finish?: { op: Operation; saved: Finished },
  ) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      await checkWriter(this.env, actor, this.projectId, 'draft');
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
      if (includeProject && plan) {
        const jobs = initialPlan(this.ledger, work, plan);
        if (jobs) return { work, jobs };
      }
      const base = includeProject
        ? asText
          ? this.ledger.exportBase(work.baseRevision)
          : this.ledger.snapshot(work.baseRevision)
        : undefined;
      return { work, base };
    });
  }
  review(
    actor: Actor,
    proposal: Submission,
    quantities?: { limit: number; offset: number },
    recordPage?: { limit: number; offset: number },
  ) {
    return this.ledger.run(async () => {
      this.checkPause(actor);
      const work = requireWork(this.ledger, actor, proposal.address.workId);
      const session = this.ledger.session;
      const warnings = await reviewPatch(session.project, work, proposal);
      const changed = await command(() =>
        session.previewChanges(proposal.patch),
      );
      const offset = recordPage?.offset ?? 0;
      const { total, records } = indexChanges(
        proposal.patch,
        'after',
        offset,
        recordPage?.limit ?? 40,
      );
      requireThat(
        offset <= total,
        400,
        'Offset is past the last changed record.',
      );
      const summary = {
        workId: work.id,
        agent: work.agent,
        scope: work.scope,
        ...(work.bounds ? { bounds: work.bounds } : {}),
        baseRevision: work.baseRevision,
        revision: proposal.revision,
        liveRevision: session.observation.expectedRevision,
        changed,
        changedRecords: total,
        warnings,
        records,
        next: offset + records.length < total ? offset + records.length : null,
      };
      const jobs: Job[] = [];
      if (quantities) {
        requireThat(
          !proposal.patch.records.some(
            (r) =>
              r.collection === 'takeoffs' &&
              r.id === work.takeoffId &&
              !r.after,
          ),
          409,
          'Quantity impact requires the reviewed takeoff to still exist.',
        );
        jobs.push({
          projectId: proposal.address.projectId,
          revision: summary.liveRevision,
          takeoffId: work.takeoffId,
          task: {
            kind: 'calculate',
            project: session.project,
            takeoffId: work.takeoffId,
            command: { name: 'impact' },
            impact: proposal.patch,
            ...quantities,
          },
        });
      }
      return { summary, jobs };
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
      const session = this.ledger.session;
      const warnings = await reviewPatch(session.project, work, proposal);
      const merged = await command(() =>
        session.mergeChanges(proposal.patch, actor.id),
      );
      const value: Submitted = {
        workId,
        merged,
        revision: session.observation.expectedRevision,
        changedRecords: indexChanges(proposal.patch, 'after', 0, 0).total,
        warnings,
      };
      commitWork(this.ledger, actor, op, value, workId);
      this.notify(actor, merged ? 'revision' : 'work', 'branch.merge');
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
    job: DeviceRequest['job'] | ModelUpdate,
    fingerprint: string,
    options: DeviceRoute,
  ) {
    return this.devices.run(actor, job, fingerprint, options);
  }
  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    this.devices.message(ws, data);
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
    if (state.base)
      this.ledger.seedWorkspace(
        state.base,
        state.work.baseRevision,
        this.env.WORKSPACE_STORAGE === 'pinned',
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
      return query(this.ledger, { ...args, takeoffId: work.takeoffId });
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
      const { work, jobs } = await this.open(
        actor,
        address,
        undefined,
        undefined,
        first ? args : undefined,
      );
      requireThat(work, 404, 'Unknown or closed workspace');
      if (jobs) return jobs;
      const scoped = { ...args, takeoffId: work.takeoffId };
      const reference = reuse && (await estimateReference(this.ledger, scoped));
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
      const proposal = await submission(
        address,
        work,
        'review',
        this.ledger.snapshot(0),
        this.ledger.session.project,
      );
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
    edit: Edit,
    attempt?: number,
    op?: Operation,
  ) {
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
    const sheet =
      work.bounds && work.sheetId
        ? this.ledger.session.sheetInfo(work.sheetId)
        : undefined;
    return this.ledger.edit(
      actor,
      { ...edit, takeoffId: work.takeoffId },
      work.bounds
        ? (change) => {
            checkWorkArea(work, sheet, change.changes);
          }
        : undefined,
      'draft',
      op,
    );
  }
  review(
    actor: Actor,
    address: Address,
    expectedRevision: number,
    expectedLiveRevision?: number,
    quantities?: { limit: number; offset: number },
    recordPage?: { limit: number; offset: number },
  ) {
    return this.ledger.run(async () => {
      const work = await this.ensure(actor, address);
      const session = this.ledger.session;
      requireThat(
        expectedRevision === session.observation.expectedRevision,
        409,
        'Read the latest workspace before reviewing',
      );
      const proposal = await submission(
        address,
        work,
        'review',
        this.ledger.snapshot(0),
        session.project,
      );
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
        const proposal = await submission(
          address,
          work,
          'review',
          this.ledger.snapshot(0),
          this.ledger.session.project,
        );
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
    expectedLiveRevision?: number,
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
      const session = this.ledger.session;
      requireThat(
        expectedRevision === session.observation.expectedRevision,
        409,
        'Read the latest workspace before submitting',
      );
      const proposal = await submission(
        address,
        work,
        operationId,
        this.ledger.snapshot(0),
        session.project,
      );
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
  override async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
