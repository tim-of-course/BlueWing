import { now, requireThat, type Actor } from './common';
import type { CommandCall } from '../../src/core/types';
import type { Ledger, Operation } from './ledger';
import { active, commitWork, workCursor, type Work } from './work';

export interface Ticket {
  queue: string;
  order: number;
  state: 'pending' | 'claimed' | 'ready' | 'blocked';
  worker?: string;
  attempt: number;
  handoffRevision: number;
  updated: number;
  leaseUntil?: number;
  note?: string;
}

export type Next = {
  queue: string;
  worker: string;
  takeNext: boolean;
  inspect?: {
    compute?: 'auto' | 'device' | 'cloud';
    maxDimension?: number;
    maxImageBytes?: number;
    jpegQuality?: number;
    limit?: number;
  };
  leaseSeconds?: number;
  /** Set while a held pull can keep waiting. An empty pull is then not final. */
  waitSeconds?: number;
  report?: {
    workId: string;
    expectedRevision: number;
    attempt: number;
    status: 'ready' | 'blocked' | 'release' | 'renew' | 'finish';
    note?: string;
    commands?: CommandCall[];
  };
};

type Queued = Work & { ticket: Ticket };
function visible(actor: Actor, item: Work) {
  return item.owner === actor.id && (!actor.draftOnly || item.proposal);
}
function roster(items: Work[], actor: Actor, queue: string) {
  return items
    .filter(
      (w): w is Queued => !!visible(actor, w) && w.ticket?.queue === queue,
    )
    .sort((a, b) => a.ticket.order - b.ticket.order);
}
function summary(items: Queued[]) {
  const tally = { pending: 0, claimed: 0, ready: 0, blocked: 0 };
  let nextExpiry = Infinity;
  for (const { ticket } of items) {
    tally[ticket.state]++;
    if (ticket.leaseUntil) nextExpiry = Math.min(nextExpiry, ticket.leaseUntil);
  }
  return {
    counts: tally,
    ...(Number.isFinite(nextExpiry) ? { nextExpiry } : {}),
  };
}

const lapsed = ({ ticket }: Queued, time: number) =>
  ticket.state === 'claimed' && (ticket.leaseUntil ?? Infinity) <= time;

export interface Standby {
  actor: Actor;
  queue: string;
  operationId: string;
  /** Present while asleep. A worker already called keeps its place without it. */
  call?: () => void;
}
/** Call one waiting worker per free task, first come first served. Returns
 * when the next lease that could free a task runs out. */
export function callStandbys(ledger: Ledger, standbys: Iterable<Standby>) {
  const items = active(ledger);
  const time = now();
  const taken = new Set<string>();
  const rosters = new Map<string, Queued[]>();
  let nextExpiry = Infinity;
  for (const standby of standbys) {
    const { actor, queue } = standby;
    const key = [actor.id, actor.draftOnly, queue].join(':');
    const own = rosters.get(key) ?? roster(items, actor, queue);
    rosters.set(key, own);
    const free = own.find(
      (item) =>
        !taken.has(item.id) &&
        (item.ticket.state === 'pending' || lapsed(item, time)),
    );
    if (free) {
      taken.add(free.id);
      standby.call?.();
    } else
      for (const { ticket } of own)
        if (ticket.leaseUntil && ticket.leaseUntil > time)
          nextExpiry = Math.min(nextExpiry, ticket.leaseUntil);
  }
  return nextExpiry;
}
export function queueProgress(ledger: Ledger, actor: Actor, queue: string) {
  return summary(roster(active(ledger), actor, queue));
}
export type QueueView = 'counts' | 'tickets';
export function queuePage(
  ledger: Ledger,
  actor: Actor,
  queue: string,
  view: QueueView,
  offset = 0,
) {
  const own = roster(active(ledger), actor, queue);
  const progress = { ...summary(own), workCursor: workCursor(ledger) };
  if (view === 'counts') return progress;
  const decided = own.filter(
    (item) => item.ticket.state === 'ready' || item.ticket.state === 'blocked',
  );
  // Only frozen drafts have a known handoff revision. A claim still in
  // progress may have private saves the project has not seen yet.
  const tickets = decided
    .slice(offset, offset + 32)
    .map(({ id, proposal, ticket: t }) => ({
      workId: id,
      attempt: t.attempt,
      expectedRevision: t.handoffRevision,
      status: t.state,
      ...(proposal ? { proposal: true } : {}),
      ...(t.note ? { note: t.note } : {}),
    }));
  return {
    ...progress,
    tickets,
    nextWorkOffset:
      offset + tickets.length < decided.length ? offset + tickets.length : null,
  };
}
export function workPage(
  ledger: Ledger,
  actor: Actor,
  queue?: string,
  offset = 0,
) {
  const all = active(ledger);
  const own = queue ? roster(all, actor, queue) : undefined;
  const items = own ?? all;
  const work: Work[] = [];
  let used = 0;
  for (const item of items.slice(offset)) {
    // Colleagues can see occupied scopes. Only the owner sees the queue and notes.
    const row = { ...item };
    if (!visible(actor, item)) delete row.ticket;
    used += JSON.stringify(row).length;
    if (used > 48_000) break;
    work.push(row);
  }
  return {
    work,
    workCursor: workCursor(ledger),
    nextWorkOffset:
      offset + work.length < items.length ? offset + work.length : null,
    ...(own ? summary(own) : {}),
  };
}

export interface Finished {
  workId: string;
  attempt: number;
  revision: number;
  changed: boolean;
  status: 'ready' | 'blocked';
  review?: { liveRevision: number; changedRecords: number; warnings: string[] };
  reviewError?: { status: number; message: string };
}

export type NextReceipt = ReturnType<typeof summary> & {
  assignment:
    (Queued & { workId: string; revision: number; attempt: number }) | null;
  workCursor: number;
  saved?: Finished;
};

// A report always arrives through the previous WorkRoom's serialized queue,
// including recovery by the coordinator. No late save can cross a handoff.
export function pull(
  ledger: Ledger,
  actor: Actor,
  op: Operation,
  input: Next,
  draftRevision?: number,
  handoff?: string,
  saved?: Finished,
): {
  value: NextReceipt | { handoff: string } | { waiting: true };
  changed: boolean;
} {
  const prior = ledger.replay(op) as NextReceipt | undefined;
  if (prior) return { value: prior, changed: false };
  const { queue, worker, takeNext, report, leaseSeconds, waitSeconds } = input;
  requireThat(
    takeNext || report,
    400,
    'Report work or ask for the next assignment.',
  );
  requireThat(
    !leaseSeconds || takeNext || report?.status === 'renew',
    400,
    'Set leaseSeconds when claiming or renewing an assignment.',
  );
  const items = roster(active(ledger), actor, queue);
  const time = now();
  const changed: Queued[] = [];
  if (report) {
    requireThat(
      report.status !== 'finish' && !report.commands,
      400,
      'Save the final batch before reporting.',
    );
    const current = items.find((item) => item.id === report.workId);
    requireThat(current, 404, 'Unknown or closed assignment in this queue.');
    const ticket = current.ticket;
    requireThat(
      report.expectedRevision === draftRevision,
      409,
      'Read the current draft before reporting it.',
      { revision: draftRevision },
    );
    requireThat(
      ticket.attempt === report.attempt && ticket.state !== 'pending',
      409,
      'Assignment changed. Check activity before reporting.',
    );
    const releasing = report.status === 'release';
    requireThat(
      releasing || (ticket.state === 'claimed' && ticket.worker === worker),
      409,
      'Only the assigned worker can finish this attempt.',
    );
    requireThat(
      report.status !== 'blocked' || report.note,
      400,
      'Describe the blocker in note.',
    );
    if (report.status === 'renew') {
      requireThat(
        !takeNext && leaseSeconds,
        400,
        'To renew set takeNext to false and specify leaseSeconds.',
      );
      ticket.leaseUntil = time + leaseSeconds;
    } else {
      ticket.state = report.status === 'release' ? 'pending' : report.status;
      delete ticket.leaseUntil;
    }
    if (releasing) delete ticket.worker;
    if (report.note) ticket.note = report.note;
    else if (!releasing && report.status !== 'renew') delete ticket.note;
    ticket.handoffRevision = report.expectedRevision;
    ticket.updated = time;
    changed.push(current);
  }
  let assignment: NextReceipt['assignment'] = null;
  if (takeNext) {
    const expired = (item: Queued) => lapsed(item, time);
    const held = items.find(
      (item) =>
        item.ticket.state === 'claimed' && item.ticket.worker === worker,
    );
    requireThat(
      !held || (!report && expired(held)),
      409,
      'This worker has an assignment. Resume or release it first.',
      { workId: held?.id },
    );
    // A report already holds a different WorkRoom's queue. Only a fresh pull
    // may take an expired claim. Never hold two workspace queues at once.
    const next =
      held ??
      items.find(
        (item) => item.ticket.state === 'pending' && item.id !== report?.workId,
      ) ??
      (!report ? items.find(expired) : undefined);
    if (next) {
      const ticket = next.ticket;
      if (expired(next)) {
        // The first pass is just a hint. Go through this draft's queue before
        // advancing its attempt, checking eligibility again after any save.
        if (!handoff) return { value: { handoff: next.id }, changed: false };
        if (waitSeconds && handoff !== next.id)
          return { value: { waiting: true }, changed: false };
        requireThat(
          handoff === next.id && draftRevision !== undefined,
          409,
          'Another worker reclaimed this task. Retry work_next.',
        );
        ticket.handoffRevision = draftRevision;
      }
      ticket.attempt++;
      ticket.worker = worker;
      ticket.updated = time;
      ticket.state = 'claimed';
      if (leaseSeconds) ticket.leaseUntil = time + leaseSeconds;
      else delete ticket.leaseUntil;
      assignment = {
        ...next,
        workId: next.id,
        revision: ticket.handoffRevision,
        attempt: ticket.attempt,
      };
      changed.push(next);
    }
  }
  if (waitSeconds && !assignment)
    return { value: { waiting: true }, changed: false };
  const value = {
    ...(saved ? { saved } : {}),
    assignment,
    ...summary(items),
    workCursor: workCursor(ledger) + (changed.length ? 1 : 0),
  };
  // Record empty pulls too. A delayed retry must never consume a newly queued task.
  if (changed.length) commitWork(ledger, actor, op, value, changed);
  else ledger.commit(actor, op, value);
  return { value, changed: !!changed.length };
}
