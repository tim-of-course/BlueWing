import type { TrashedProject } from '../../src/cloud/protocol';
import {
  diagnostic,
  handoffPrefix,
  json,
  objectKey,
  requireThat,
  type Actor,
} from './common';
import { room, type Env } from './env';
import { directoryKey, pagesKey } from './pdf-index';

const keep = 14 * 86400;

function requireOwner(actor: Actor) {
  requireThat(
    actor.kind === 'session' && actor.role === 'owner',
    403,
    'Only owners can delete or recover a project.',
  );
}

export async function listTrash(env: Env, actor: Actor) {
  if (actor.role !== 'owner') return [];
  const { results } = await env.DIRECTORY.prepare(
    `SELECT id,name,trashed+${String(keep)} AS deletes FROM projects
     WHERE org_id=? AND ready=2 ORDER BY trashed DESC,id`,
  )
    .bind(actor.orgId)
    .all<TrashedProject>();
  return results;
}

/** Every access check needs a published project, so this one change ends all
 * editing, sharing and agent work. Nothing is removed, so recovery is exact. */
export async function trashProject(env: Env, actor: Actor, projectId: string) {
  requireOwner(actor);
  const moved = await env.DIRECTORY.prepare(
    'UPDATE projects SET ready=2,trashed=unixepoch() WHERE id=? AND org_id=? AND ready=1',
  )
    .bind(projectId, actor.orgId)
    .run();
  if (!moved.meta.changes)
    await requireState(env, actor, projectId, 2, 'Project not found');
  await room(env, actor, projectId).disconnect();
  return json({ ok: true });
}

export async function recoverProject(
  env: Env,
  actor: Actor,
  projectId: string,
) {
  requireOwner(actor);
  const moved = await env.DIRECTORY.prepare(
    'UPDATE projects SET ready=1,trashed=NULL WHERE id=? AND org_id=? AND ready=2',
  )
    .bind(projectId, actor.orgId)
    .run();
  if (!moved.meta.changes)
    await requireState(
      env,
      actor,
      projectId,
      1,
      'This project can no longer be recovered.',
    );
  return json({ ok: true });
}

/** A repeated request already did its work. */
async function requireState(
  env: Env,
  actor: Actor,
  projectId: string,
  ready: number,
  message: string,
) {
  const found = await env.DIRECTORY.prepare(
    'SELECT 1 FROM projects WHERE id=? AND org_id=? AND ready=?',
  )
    .bind(projectId, actor.orgId, ready)
    .first();
  requireThat(found, 404, message);
}

/** Runs every hour. Each step can be repeated, so a project that fails part
 * way is finished by a later run. */
export async function emptyTrash(env: Env) {
  const db = env.DIRECTORY;
  // Claiming here means a recovery either wins or is refused.
  await db
    .prepare(
      `UPDATE projects SET ready=4 WHERE ready=2 AND trashed<=unixepoch()-${String(keep)}`,
    )
    .run();
  const due = await db
    .prepare(
      'SELECT id,org_id AS orgId FROM projects WHERE ready=4 AND trashed IS NOT NULL ORDER BY trashed LIMIT 50',
    )
    .all<{ id: string; orgId: string }>();
  for (const project of due.results)
    try {
      await erase(env, project);
    } catch (error) {
      console.error('Trashed project was not erased', diagnostic(error));
    }
  await removeOriginals(env);
}

async function erase(env: Env, { id, orgId }: { id: string; orgId: string }) {
  await room(env, { orgId }, id).erase();
  await removeFiles(env, `orgs/${orgId}/projects/${id}/messages/`);
  await removeFiles(env, handoffPrefix(orgId, id));
  const db = env.DIRECTORY;
  await db.batch([
    ...[
      'DELETE FROM credentials WHERE project_id=?',
      'DELETE FROM terminal_pairings WHERE project_id=?',
      'DELETE FROM attachments WHERE project_id=?',
      'DELETE FROM assets WHERE project_id=? AND source_project_id IS NOT NULL',
    ].map((sql) => db.prepare(sql).bind(id)),
    db.prepare("UPDATE projects SET trashed=NULL,name='' WHERE id=?").bind(id),
  ]);
}

/** Originals stay while a copy or a matching import in another project uses
 * them. An erased project cannot gain a new link, so an unused file is safe
 * to remove. */
async function removeOriginals(env: Env) {
  const db = env.DIRECTORY;
  const { results } = await db
    .prepare(
      `SELECT a.project_id AS projectId,a.id,p.org_id AS orgId
       FROM projects p JOIN assets a ON a.project_id=p.id
       WHERE p.ready=4 AND p.trashed IS NULL AND NOT EXISTS (
         SELECT 1 FROM assets r WHERE r.source_project_id=a.project_id
         AND COALESCE(r.source_asset_id,r.id)=a.id)
       LIMIT 500`,
    )
    .all<{ projectId: string; id: string; orgId: string }>();
  for (const { projectId, id, orgId } of results) {
    const key = objectKey(orgId, projectId, id);
    await removeFiles(env, key + '.preview/');
    await env.FILES.delete([key, directoryKey(key), pagesKey(key)]);
    await db
      .prepare('DELETE FROM assets WHERE project_id=? AND id=?')
      .bind(projectId, id)
      .run();
  }
}

async function removeFiles(env: Env, prefix: string) {
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({
      prefix,
      ...(cursor ? { cursor } : {}),
    });
    if (page.objects.length)
      await env.FILES.delete(page.objects.map(({ key }) => key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
