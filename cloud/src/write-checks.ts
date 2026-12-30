import { checkWriter } from './access';
import { requireWrite, type Actor } from './common';
import type { Env } from './env';
import type { Ledger } from './ledger';

const maxAge = 1000;

/** Writes with one credential that were waiting when its check started. */
interface Group {
  /** Set when the check starts. Later writes then need another group. */
  check?: Promise<void>;
  started: number;
  /** Work that takes time may have run since the clock last moved. */
  late: boolean;
  ready: Promise<void>;
  members: Promise<unknown>[];
}

/** Checks write access without holding the project's only queue for D1.
 *
 * Writes that wait together share one check per credential. No write commits on
 * a check that started before that write arrived, or before the previous group
 * with the same credential finished. A check over a second old when the write's
 * turn comes is repeated in the queue, because writes ahead of it can be slow.
 *
 * A credential has at most one running and one waiting group. Credentials never
 * wait for each other's groups, so a slow or failed check stays with its own. */
export class WriteChecks {
  private groups = new Map<string, Group>();
  constructor(
    private readonly env: Env,
    private readonly ledger: Ledger,
    private readonly projectId: () => string,
  ) {}

  /** Run one write in the project's queue. It must await `check` before it
   * reads or changes anything that needs write access. */
  run<T>(
    actor: Actor,
    action: (check: (scope?: 'live' | 'draft') => Promise<void>) => Promise<T>,
  ) {
    const group = this.join(actor);
    const reply = group.ready.then(() =>
      this.ledger.run(() =>
        action(async (scope = 'live') => {
          requireWrite(actor, scope);
          await group.check;
          // Workers stop the clock while code runs, and a timer moves it. A
          // group enters the queue at once, so only its own writes come between
          // its members. Claims and messages are too short to count, and a
          // timer for each would let every other event delay the queue.
          if (group.late) await new Promise((done) => setTimeout(done, 0));
          group.late = scope === 'live';
          if (Date.now() - group.started < maxAge) return;
          // The rest of this group arrived earlier, so it can share this too.
          void this.start(group, actor);
          await group.check;
        }),
      ),
    );
    group.members.push(reply);
    return reply;
  }

  private join(actor: Actor) {
    // Everything the check reads from the actor.
    const key = JSON.stringify([
      actor.orgId,
      actor.id,
      actor.key,
      actor.role,
      actor.writable,
      actor.draftOnly,
    ]);
    const previous = this.groups.get(key);
    if (previous && !previous.check) return previous;
    const group: Group = {
      started: 0,
      late: true,
      members: [],
      ready: Promise.resolve(),
    };
    group.ready = Promise.all(previous?.members ?? []).then(async () => {
      // A failure is reported by each write, in its turn.
      await this.start(group, actor).catch(() => undefined);
      // Its members are complete, because the check has started.
      void Promise.all(group.members).then(() => {
        if (this.groups.get(key) === group) this.groups.delete(key);
      });
    });
    this.groups.set(key, group);
    return group;
  }

  private start(group: Group, actor: Actor) {
    group.started = Date.now();
    group.check = (async () => {
      await checkWriter(this.env, actor, this.projectId(), 'draft');
    })();
    return group.check;
  }
}
