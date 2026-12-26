import { now, requireThat, type Actor } from './common';
import type { Ledger, Operation } from './ledger';
import { active, type Work } from './work';

export interface Ticket {
  queue: string;
  order: number;
  state: 'pending' | 'claimed' | 'ready' | 'blocked';
  worker?: string;
  attempt: number;
  handoffRevision: number;
  updated: number;
  note?: string;
}

export type Next = {
  queue: string;
  worker: string;
  takeNext: boolean;
  report?: {
    workId: string;
    expectedRevision: number;
    attempt: number;
    status: 'ready' | 'blocked' | 'release';
    note?: string;
  };
};

type Queued = Work & { ticket: Ticket };
function roster(items: Work[], owner: string, queue: string) {
  return items
    .filter((w): w is Queued => w.owner === owner && w.ticket?.queue === queue)
    .sort((a, b) => a.ticket.order - b.ticket.order);
}
function counts(items: Queued[]) {
  const tally = { pending: 0, claimed: 0, ready: 0, blocked: 0 };
  for (const work of items) tally[work.ticket.state]++;
  return tally;
}

export function workCursor(ledger: Ledger) {
  return ledger.kv.get<number>('work-cursor') ?? 0;
}
// The roster cursor and the receipt are in the same transaction. Live project
// revisions only change when the actual drawing changes.
export function advanceWork(ledger: Ledger) {
  ledger.kv.put('work-cursor', workCursor(ledger) + 1);
}
export function workPage(
  ledger: Ledger,
  actor: Actor,
  queue?: string,
  offset = 0,
) {
  const all = active(ledger);
  const own = queue ? roster(all, actor.id, queue) : undefined;
  const items = own ?? all;
  const work: Work[] = [];
  let used = 0;
  for (const item of items.slice(offset)) {
    // Colleagues can see occupied scopes. Only the owner sees the queue and notes.
    const visible = { ...item };
    if (visible.owner !== actor.id) delete visible.ticket;
    used += JSON.stringify(visible).length;
    if (used > 48_000) break;
    work.push(visible);
  }
  return {
    work,
    workCursor: workCursor(ledger),
    nextWorkOffset:
      offset + work.length < items.length ? offset + work.length : null,
    ...(own ? { counts: counts(own) } : {}),
  };
}

type Receipt = {
  assignment:
    (Queued & { workId: string; revision: number; attempt: number }) | null;
  counts: ReturnType<typeof counts>;
  workCursor: number;
};

// A report always arrives through the previous WorkRoom's serialized queue,
// including recovery by the coordinator. No late save can cross a handoff.
export function pull(
  ledger: Ledger,
  actor: Actor,
  op: Operation,
  input: Next,
  draftRevision?: number,
) {
  const prior = ledger.replay(op) as Receipt | undefined;
  if (prior) return { value: prior, changed: false };
  const { queue, worker, takeNext, report } = input;
  requireThat(
    takeNext || report,
    400,
    'Report work or ask for the next assignment.',
  );
  const items = roster(active(ledger), actor.id, queue).filter(
    (item) => !actor.draftOnly || item.proposal,
  );
  const changed: Queued[] = [];
  if (report) {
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
    ticket.state = report.status === 'release' ? 'pending' : report.status;
    if (releasing) delete ticket.worker;
    if (report.note) ticket.note = report.note;
    else if (!releasing) delete ticket.note;
    ticket.handoffRevision = report.expectedRevision;
    ticket.updated = now();
    changed.push(current);
  }
  let assignment: Receipt['assignment'] = null;
  if (takeNext) {
    const held = items.find(
      (item) =>
        item.ticket.state === 'claimed' && item.ticket.worker === worker,
    );
    requireThat(
      !held,
      409,
      'This worker has an assignment. Resume or release it first.',
      { workId: held?.id },
    );
    const next = items.find(
      (item) => item.ticket.state === 'pending' && item.id !== report?.workId,
    );
    if (next) {
      const ticket = next.ticket;
      ticket.attempt++;
      ticket.worker = worker;
      ticket.updated = now();
      ticket.state = 'claimed';
      assignment = {
        ...next,
        workId: next.id,
        revision: ticket.handoffRevision,
        attempt: ticket.attempt,
      };
      changed.push(next);
    }
  }
  const value = {
    assignment,
    counts: counts(items),
    workCursor: workCursor(ledger) + (changed.length ? 1 : 0),
  };
  // Record empty pulls too. A delayed retry must never consume a newly queued task.
  ledger.commit(actor, op, value, () => {
    if (changed.length) advanceWork(ledger);
    for (const work of changed) ledger.kv.put('work:' + work.id, work);
  });
  return { value, changed: !!changed.length };
}
