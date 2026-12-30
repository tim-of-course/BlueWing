import type { Allowance } from '../../src/cloud/protocol';
import { integer, requireThat, type Actor, type Fields } from './common';
import type { Env } from './env';

export async function allowance(env: Env, actor: Actor): Promise<Allowance> {
  const data = await env.DIRECTORY.prepare(
    `SELECT max_jobs AS "limit", revision,
     CASE WHEN day=date('now') THEN jobs ELSE 0 END AS used
     FROM render_allowances WHERE org_id=?`,
  )
    .bind(actor.orgId)
    .first<Allowance>();
  return data ?? { limit: null, used: 0, revision: 0 };
}
export async function configure(env: Env, actor: Actor, input: Fields) {
  requireThat(
    actor.kind === 'session' && actor.role === 'owner',
    403,
    'Only the organization owner can set a cloud limit.',
  );
  const limit =
    input.limit === null
      ? null
      : integer(input.limit, 'daily jobs', 0, 1_000_000);
  const revision = integer(input.revision, 'revision');
  const [, saved] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare(
      'INSERT OR IGNORE INTO render_allowances(org_id) VALUES (?)',
    ).bind(actor.orgId),
    env.DIRECTORY.prepare(
      `UPDATE render_allowances SET max_jobs=?, revision=revision+1
       WHERE org_id=? AND revision=? AND EXISTS (
         SELECT 1 FROM members WHERE id=? AND org_id=? AND role='owner' AND disabled=0
       )`,
    ).bind(limit, actor.orgId, revision, actor.id, actor.orgId),
  ]);
  requireThat(
    saved?.meta.changes,
    409,
    'The cloud limit changed. Reopen Team and try again.',
  );
  return allowance(env, actor);
}

// RenderHost coalesces duplicates first. This single statement arbitrates the
// last slot across projects and both hosts before starting a container.
export async function reserve(env: Env, orgId: string) {
  const saved = await env.DIRECTORY.prepare(
    `INSERT INTO render_allowances(org_id,jobs) VALUES (?,1)
     ON CONFLICT(org_id) DO UPDATE SET
       jobs=CASE WHEN day=excluded.day THEN jobs+1 ELSE 1 END,
       day=excluded.day
     WHERE max_jobs IS NULL OR (CASE WHEN day=excluded.day THEN jobs ELSE 0 END)<max_jobs`,
  )
    .bind(orgId)
    .run();
  requireThat(
    saved.meta.changes,
    403,
    'Organization cloud job limit reached. Use a personal or team device, or ask the owner to change the daily limit in Team. Usage resets at midnight UTC.',
    { code: 'CLOUD_JOB_LIMIT', reset: '00:00 UTC' },
  );
}
