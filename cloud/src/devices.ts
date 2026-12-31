import type {
  DeviceRequest,
  ModelBase,
  PullRequest,
  ReuseRequest,
  ModelUpdate,
  UpdateRequest,
} from '../../src/cloud/jobs';
import type { LiveNotice, ComputeReport } from '../../src/cloud/protocol';
import { uid, type Actor } from './common';
import type { Env } from './env';

export type Device = 'watch' | 'web' | 'helper' | 'team';
interface Attachment {
  device: Device;
  member: string;
  key: string;
  ready: boolean;
  capacity: number;
  since?: number;
  /** When it was found not to be answering. The next message or ping ends it. */
  silent?: number;
  pages?: boolean;
  pull?: boolean;
  survey?: boolean;
  compact?: ModelBase['compact'];
  model?: ModelBase;
  bases?: ModelBase[];
  /** Edit text sent since the last answered ping. */
  unread?: { ping: number | null; length: number };
}
interface Lease {
  socket: WebSocket;
  resolve: (bytes: ArrayBuffer | null) => void;
  retry?: () => void;
  /** When the device was asked if it is there. Removed by any message. */
  asked?: number;
}
export interface DeviceReply {
  source: 'web' | 'helper' | 'team';
  bytes: ArrayBuffer;
  modelSync?: 'current' | 'snapshot' | 'base' | 'changes';
}
export interface DeviceRoute {
  deviceOnly: boolean;
  team: boolean;
  small: boolean;
  modelCharacters?: number;
}
/** A job without its project names a revision that a device must already have. */
type DeviceJob = DeviceRequest['job'] | ModelUpdate | ReuseRequest['job'];
/** An edit to include in a notice, and the project a reader must have. */
export interface LiveEdit {
  projectId: string;
  text(member: string): string;
}
/** A socket does not report its backlog. A phone that stops reading also stops
 * pinging, so its queue in this object cannot grow past this many characters. */
const maxUnread = 200_000;
/** An edit goes only where a fetch from the editor would be answered now. */
const canFetch = (project: string) => `(${project} IS NULL OR (c.kind='session'
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id=${project} AND p.org_id=m.org_id
  AND p.ready=1 AND (c.project_id IS NULL OR c.project_id=p.id))))`;
const attachment = (socket: WebSocket) =>
  socket.deserializeAttachment() as Attachment;
const online = (socket: WebSocket) => socket.readyState === WebSocket.OPEN;

const isReference = (
  job: Exclude<DeviceJob, ModelUpdate>,
): job is ReuseRequest['job'] =>
  job.task.kind === 'calculate' && !('project' in job.task);

export class Devices {
  private readonly pending = new Map<string, Lease>();
  private readonly work = new Map<string, Promise<DeviceReply | null>>();
  private queuedModelCharacters = 0;
  private readonly queues = new Map<string, Set<() => void>>();
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', 'pong'),
    );
  }
  // All fields are supplied by the authenticated Worker, never by a socket message.
  connect(actor: Pick<Actor, 'id' | 'key'>, device: Device) {
    const tag = device === 'team' ? 'team' : 'member:' + actor.id;
    if (this.ctx.getWebSockets(tag).length >= 20)
      return new Response('Too many connections', { status: 429 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], tag === device ? [tag] : [tag, device]);
    pair[1].serializeAttachment({
      device,
      member: actor.id,
      key: actor.key,
      ready: device === 'helper' || device === 'team',
      capacity: 1,
      since: Date.now(),
    } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private pinged(socket: WebSocket) {
    return this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
  }
  private silent(socket: WebSocket) {
    const { silent } = attachment(socket);
    return silent !== undefined && this.pinged(socket) <= silent;
  }
  private usable(socket: WebSocket) {
    return online(socket) && attachment(socket).ready && !this.silent(socket);
  }
  /** Tell a slow device from one that is gone. Every helper and tab that has
   * named a model answers at once if it lacks the one in a request, even while
   * it works on a job. No device has this one. */
  private ask(lease: Lease) {
    const { bases, model } = attachment(lease.socket);
    if (!bases && !model) return;
    lease.asked = Date.now();
    try {
      lease.socket.send(
        JSON.stringify({
          kind: 'model',
          jobId: uid(),
          job: { workId: 'none' },
        }),
      );
    } catch {
      delete lease.asked;
    }
  }
  private async valid(socket: WebSocket, projectId: string | null = null) {
    const { key, member } = attachment(socket);
    const valid = await this.env.DIRECTORY.prepare(
      `SELECT 1 FROM credentials c JOIN members m ON m.id=c.member_id
      WHERE c.id=?1 AND c.member_id=?2 AND c.expires>unixepoch() AND m.disabled=0 AND ${canFetch('?3')}`,
    )
      .bind(key, member, projectId)
      .first();
    if (!valid) this.close(socket);
    return !!valid;
  }
  // One current access check for a group of sockets, with no grace period
  // after revocation. A live edit can have many open browser subscribers.
  private async authorized(
    sockets: WebSocket[],
    projectId: string | null = null,
  ) {
    const open = sockets.filter(online);
    const one = open[0];
    if (!one) return [];
    if (open.length === 1)
      return (await this.valid(one, projectId)) && online(one) ? [one] : [];
    const keys = Array.from(new Set(open.map((s) => attachment(s).key)));
    const valid = new Map<string, string>();
    for (let i = 0; i < keys.length; i += 500) {
      const found = await this.env.DIRECTORY.prepare(
        `SELECT c.id,c.member_id AS member FROM credentials c JOIN members m ON m.id=c.member_id
         WHERE c.id IN (SELECT value FROM json_each(?1)) AND c.expires>unixepoch() AND m.disabled=0 AND ${canFetch('?2')}`,
      )
        .bind(JSON.stringify(keys.slice(i, i + 500)), projectId)
        .all<{ id: string; member: string }>();
      for (const row of found.results) valid.set(row.id, row.member);
    }
    return open.filter((socket) => {
      if (!online(socket)) return false;
      const { key, member } = attachment(socket);
      if (valid.get(key) === member) return true;
      this.close(socket);
      return false;
    });
  }
  /** Open editors, on any screen. Helpers have no project on view. */
  viewers(member?: string) {
    const sockets = member
      ? this.ctx.getWebSockets('member:' + member)
      : this.ctx.getWebSockets();
    return sockets.filter((s) =>
      ['web', 'watch'].includes(attachment(s).device),
    );
  }
  private hasRoom(socket: WebSocket, length: number) {
    const current = attachment(socket);
    const ping =
      this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? null;
    const { unread } = current;
    const total = (unread?.ping === ping ? unread.length : 0) + length;
    if (total > maxUnread) return false;
    socket.serializeAttachment({
      ...current,
      unread: { ping, length: total },
    } satisfies Attachment);
    return true;
  }
  /** Each editor receives the edit, or the message alone and fetches it. */
  async broadcast(message: LiveNotice, member?: string, edit?: LiveEdit) {
    const text = JSON.stringify(message);
    const viewers = this.viewers(member);
    const targets = await this.authorized(viewers, edit?.projectId).catch(
      () => {
        for (const socket of viewers) this.close(socket);
        return [];
      },
    );
    for (const socket of targets) {
      try {
        const full = edit?.text(attachment(socket).member);
        socket.send(full && this.hasRoom(socket, full.length) ? full : text);
      } catch {
        this.close(socket);
      }
    }
  }
  async available(actor: Actor) {
    const devices = [
      ...this.ctx.getWebSockets('member:' + actor.id),
      ...this.ctx.getWebSockets('team'),
    ].filter((s) => this.usable(s));
    const slots: ComputeReport['available'] = { web: 0, helper: 0, team: 0 };
    for (const socket of await this.authorized(devices)) {
      const { device, capacity } = attachment(socket);
      if (device !== 'watch' && this.usable(socket))
        slots[device] += Math.max(0, capacity - this.busy(socket));
    }
    return slots;
  }
  status(actor: Actor) {
    return [
      ...this.ctx.getWebSockets('member:' + actor.id),
      ...this.ctx.getWebSockets('team'),
    ].map((socket) => {
      const { device, capacity } = attachment(socket);
      const ready = this.usable(socket);
      return { device, ready, capacity, inFlight: this.busy(socket) };
    });
  }
  // Without a ready device, the caller goes straight to the cloud. A key that
  // may not use the cloud can still retry a device that missed its last job.
  ready(actor: Actor) {
    return this.ctx
      .getWebSockets('member:' + actor.id)
      .some(
        (s) =>
          online(s) &&
          attachment(s).ready &&
          (actor.noCloudJobs === 1 || !this.silent(s)),
      );
  }
  batches(actor: Actor, team: boolean) {
    return this.ctx
      .getWebSockets(team ? 'team' : 'member:' + actor.id)
      .some((s) => attachment(s).pages && this.usable(s));
  }
  // A base is a hint only. The ledger verifies the head and builds the
  // suffix, and dispatch checks that the same base is still available.
  offer(actor: Actor, workId: string, team: boolean): ModelBase | undefined {
    let best: ModelBase | undefined;
    for (const socket of this.ctx.getWebSockets(
      team ? 'team' : 'member:' + actor.id,
    )) {
      const { bases, compact } = attachment(socket);
      if (!bases || !this.usable(socket)) continue;
      for (const base of bases) {
        if (base.workId && base.workId !== workId) continue;
        if (
          !best ||
          (best.workId === base.workId && base.revision > best.revision) ||
          (base.workId && !best.workId)
        )
          best = compact ? { ...base, compact } : base;
      }
    }
    return best;
  }
  private busy(socket: WebSocket) {
    return Array.from(this.pending.values()).filter((p) => p.socket === socket)
      .length;
  }
  run(
    actor: Actor,
    job: DeviceJob,
    fingerprint: string,
    { deviceOnly, team, small, modelCharacters = 0 }: DeviceRoute,
  ): Promise<DeviceReply | null> {
    const key =
      actor.id +
      ':' +
      fingerprint +
      ':' +
      String(deviceOnly) +
      ':' +
      String(team);
    const pending = this.work.get(key);
    if (pending) return pending;
    if (this.work.size >= 64) return Promise.resolve(null);
    // A short queue is worthwhile when a background helper is already
    // processing a burst. Never let a throttled tab hold up a busy project.
    const hasHelper =
      !team &&
      (!deviceOnly || modelCharacters > 0) &&
      this.ctx.getWebSockets('member:' + actor.id).some((s) => {
        const { device, ready } = attachment(s);
        return (
          device === 'helper' &&
          ready &&
          online(s) &&
          (deviceOnly || !this.silent(s))
        );
      });
    const weight = !small && (hasHelper || team) ? modelCharacters : 0;
    const result = this.dispatch(
      actor,
      job,
      fingerprint,
      small || weight > 0
        ? Date.now() + (deviceOnly ? 3500 : hasHelper ? 1100 : 250)
        : 0,
      team,
      weight,
      deviceOnly || team,
    ).finally(() => {
      this.work.delete(key);
    });
    this.work.set(key, result);
    return result;
  }
  private wake(member: string) {
    const next = this.queues.get(member)?.values().next().value;
    next?.();
  }
  private async dispatch(
    actor: Actor,
    job: DeviceJob,
    fingerprint: string,
    until: number,
    team: boolean,
    weight: number,
    required: boolean,
  ): Promise<DeviceReply | null> {
    // Never lend a coworker's machine or trust their pixels. A helper can stay
    // awake independently of the browser and gets first refusal.
    const queue = team ? 'team' : actor.id;
    const sockets = this.ctx
      .getWebSockets(team ? 'team' : 'member:' + actor.id)
      .map((socket) => ({ socket, ...attachment(socket) }));
    // After a network change, a helper's old connection can stay open with
    // nobody behind it. If its pings stopped before a newer device of the same
    // kind connected, it goes last. A working one pings again within seconds.
    const last = ({ socket, device }: (typeof sockets)[number]) => {
      const ping = this.pinged(socket);
      const replaced =
        ping > 0 &&
        sockets.some((s) => s.device === device && (s.since ?? 0) > ping);
      return Number(device === 'web') * 2 + Number(replaced);
    };
    sockets.sort((a, b) => last(a) - last(b));
    let saturated = false;
    // A job that must stay on a device can still try a silent one, when no
    // other device can take it.
    for (const silent of required ? [false, true] : [false]) {
      if (silent && saturated) break;
      for (const { socket, device: source } of sockets) {
        const { ready, capacity, pages, survey } = attachment(socket);
        if (source === 'watch' || !ready || !online(socket)) continue;
        if (this.silent(socket) !== silent) continue;
        if ('additionalPages' in job && !pages) continue;
        if (job.task.kind === 'image' && job.task.survey && !survey) continue;
        if (
          source === 'web' &&
          job.task.kind === 'image' &&
          job.task.dimension > 3072
        )
          continue;
        if (this.busy(socket) >= capacity) {
          saturated = true;
          continue;
        }
        if (!(await this.valid(socket))) continue;
        const current = attachment(socket);
        if (!current.ready || !online(socket)) continue;
        if (this.silent(socket) !== silent) continue;
        if (this.busy(socket) >= current.capacity) {
          saturated = true;
          continue;
        }
        const matching = current.bases?.find(
          ({ workId }) =>
            workId === ('from' in job ? job.from.workId : (job.workId ?? '')),
        );
        if ('from' in job && matching?.revision !== job.from.revision) continue;
        if (
          'from' in job &&
          job.from.compact &&
          (!current.compact ||
            (job.from.compact === 2 && current.compact !== 2))
        )
          continue;
        const jobId = uid();
        const reusable = current.model ?? matching;
        let compact: string | undefined;
        if (!('from' in job) && isReference(job)) {
          const workId = job.workId ?? '';
          const { revision } = job;
          if (reusable?.workId !== workId || reusable.revision !== revision) {
            // Have it ready for the next request, and use the server now.
            if (current.pull && !(team && workId))
              socket.send(
                JSON.stringify({
                  kind: 'pull',
                  workId,
                  revision,
                } satisfies PullRequest),
              );
            continue;
          }
          compact = JSON.stringify({
            kind: 'model',
            jobId,
            fingerprint,
            job,
          } satisfies ReuseRequest);
        } else if (
          !('from' in job) &&
          job.task.kind === 'calculate' &&
          reusable?.workId === (job.workId ?? '') &&
          reusable.revision === job.revision
        ) {
          const { project, ...task } = job.task;
          if (project.revision === job.revision)
            compact = JSON.stringify({
              kind: 'model',
              jobId,
              fingerprint,
              job: { ...job, task },
            } satisfies ReuseRequest);
        }
        const large = 'large' in job;
        const full = () =>
          'from' in job
            ? JSON.stringify({
                kind: 'update',
                jobId,
                job,
                fingerprint,
              } satisfies UpdateRequest)
            : JSON.stringify({
                kind: 'compute',
                jobId,
                job: job as DeviceRequest['job'],
                fingerprint,
              } satisfies DeviceRequest);
        const bytes = await new Promise<ArrayBuffer | null>((resolve) => {
          const limit = large
            ? source === 'web'
              ? 10_000
              : 20_000
            : source === 'web'
              ? 2400
              : 6500;
          const question = setTimeout(() => {
            this.ask(lease);
          }, limit / 2);
          const timer = setTimeout(() => {
            const { asked } = lease;
            if (asked !== undefined && this.pinged(socket) < asked)
              socket.serializeAttachment({
                ...attachment(socket),
                silent: Date.now(),
              } satisfies Attachment);
            finish(null);
          }, limit);
          const finish = (data: ArrayBuffer | null) => {
            clearTimeout(question);
            clearTimeout(timer);
            this.pending.delete(jobId);
            resolve(data);
            this.wake(queue);
          };
          const lease: Lease = { socket, resolve: finish };
          const send = () => {
            try {
              const message = compact ?? full();
              if (message.length > 4_000_000) finish(null);
              else socket.send(message);
            } catch {
              finish(null);
            }
          };
          if (compact && !large)
            lease.retry = () => {
              delete lease.retry;
              compact = undefined;
              void this.valid(socket)
                .then((valid) => {
                  if (valid && this.pending.get(jobId) === lease) send();
                  else finish(null);
                })
                .catch(() => {
                  finish(null);
                });
            };
          this.pending.set(jobId, lease);
          send();
        });
        if (bytes)
          return {
            source,
            bytes,
            ...(job.task.kind === 'calculate'
              ? {
                  modelSync:
                    'from' in job
                      ? job.from.workId !== (job.workId ?? '')
                        ? 'base'
                        : job.changes.length
                          ? 'changes'
                          : 'current'
                      : compact
                        ? 'current'
                        : 'snapshot',
                }
              : {}),
          };
        return null;
      }
    }
    // Let short bursts drain on the user's machine. No polling and no delay
    // on a cold project with no device. Bound queue memory for large models.
    const wait = until - Date.now();
    if (saturated && wait > 0) {
      const line = this.queues.get(queue) ?? new Set<() => void>();
      // A quantity review can arrive behind twelve crops. Give it the
      // same short queue on a helper, but bound the retained model data
      // across all members and devices of this project.
      if (line.size >= 16 || this.queuedModelCharacters + weight > 1_000_000)
        return null;
      this.queuedModelCharacters += weight;
      this.queues.set(queue, line);
      const ready = await new Promise<boolean>((resolve) => {
        const remove = () => {
          this.queuedModelCharacters -= weight;
          line.delete(resume);
          if (!line.size) this.queues.delete(queue);
        };
        const resume = () => {
          clearTimeout(timer);
          remove();
          resolve(true);
        };
        const timer = setTimeout(() => {
          remove();
          resolve(false);
        }, wait);
        line.add(resume);
      });
      if (ready)
        return this.dispatch(
          actor,
          job,
          fingerprint,
          until,
          team,
          weight,
          required,
        );
    }
    return null;
  }
  message(socket: WebSocket, data: string | ArrayBuffer) {
    let current = attachment(socket);
    if (current.device === 'watch') return;
    // Anything it says proves it is there, even an answer that came too late.
    for (const lease of this.pending.values())
      if (lease.socket === socket) delete lease.asked;
    if (current.silent !== undefined) {
      current = { ...current };
      delete current.silent;
      socket.serializeAttachment(current);
    }
    if (data === 'members:2' && current.device !== 'web') {
      socket.serializeAttachment({ ...current, compact: 2 });
      return;
    }
    if (data === 'members:1' && current.device !== 'web') {
      socket.serializeAttachment({ ...current, compact: true });
      return;
    }
    if (data === 'survey:1') {
      socket.serializeAttachment({ ...current, survey: true });
      return;
    }
    if (data === 'pull:1' && current.device !== 'web') {
      socket.serializeAttachment({ ...current, pull: true });
      return;
    }
    if (data === 'batch:text' && current.device !== 'web') {
      socket.serializeAttachment({ ...current, pages: true });
      return;
    }
    if (typeof data === 'string' && data.startsWith('bases:')) {
      if (current.device === 'web' || data.length > 850) return;
      const bases: ModelBase[] = [];
      for (const entry of data.slice(6).split(',')) {
        if (!entry) continue;
        const match = /^([a-f0-9-]{36}|):(\d{1,12})$/.exec(entry);
        if (
          !match ||
          bases.length >= 16 ||
          (current.device === 'team' && match[1])
        )
          return;
        bases.push({ workId: match[1] ?? '', revision: Number(match[2]) });
      }
      socket.serializeAttachment({ ...current, bases });
      return;
    }
    if (typeof data === 'string' && data.startsWith('model:')) {
      const match = /^model:([a-z0-9-]{0,64}):(\d{1,12})$/.exec(data);
      if (match) {
        const workId = match[1] ?? '';
        if (!workId || current.device === 'helper')
          socket.serializeAttachment({
            ...current,
            model: { workId, revision: Number(match[2]) },
          });
      }
      return;
    }
    if (typeof data === 'string' && data.startsWith('miss:')) {
      const lease = this.pending.get(data.slice(5));
      if (lease?.socket === socket) {
        if (lease.retry) lease.retry();
        else lease.resolve(null);
      }
      return;
    }
    if (typeof data === 'string' && data.startsWith('ready:')) {
      const capacity = Number(data.slice(6));
      if (
        Number.isInteger(capacity) &&
        capacity >= 0 &&
        capacity <= (current.device === 'web' ? 1 : 4)
      )
        socket.serializeAttachment({
          ...current,
          ready: capacity > 0,
          capacity,
        });
      return;
    }
    if (typeof data !== 'string' && data.byteLength > 8_000_036) {
      this.close(socket);
      return;
    }
    const key =
      typeof data === 'string'
        ? data
        : new TextDecoder().decode(data.slice(0, 36));
    const lease = this.pending.get(key);
    if (lease?.socket === socket)
      lease.resolve(
        typeof data === 'string' || data.byteLength <= 36
          ? null
          : data.slice(36),
      );
  }
  close(socket: WebSocket) {
    for (const lease of this.pending.values())
      if (lease.socket === socket) lease.resolve(null);
    try {
      socket.close(1000, 'Disconnected');
    } catch {
      /* The peer may have already gone away. */
    }
  }
}
