import { createProject as emptyProject } from '../../src/core/geometry';
import { library } from './access';
import { id, requireThat, requireWrite, str, type Actor } from './common';
import { room, type Env } from './env';
import { unwrap } from './ledger';

/** Repeating this with the same ID and name returns the same project. */
export async function createProject(
  env: Env,
  actor: Actor,
  newId: unknown,
  title: unknown,
) {
  requireWrite(actor);
  const projectId = id(newId);
  requireThat(
    /^[a-f0-9-]{36}$/.test(projectId),
    400,
    'Create a project with a new UUID',
  );
  const name = str(title, 'project name', 250);
  const project = emptyProject(
    name,
    projectId,
    (await library(env, actor)).standardSizes,
  );
  const inserted = await env.DIRECTORY.prepare(
    'INSERT OR IGNORE INTO projects(id,org_id,name,creator) VALUES(?,?,?,?)',
  )
    .bind(projectId, actor.orgId, name, actor.id)
    .run();
  if (!inserted.meta.changes) {
    const existing = await env.DIRECTORY.prepare(
      'SELECT id FROM projects WHERE id=? AND org_id=? AND creator=? AND name=? AND revision>=0 AND copied_from IS NULL AND ready IN (0,1)',
    )
      .bind(projectId, actor.orgId, actor.id, name)
      .first();
    requireThat(existing, 409, 'This project ID is in use');
  }
  const snapshot = unwrap(
    await room(env, actor, projectId).initialize(project),
  );
  await env.DIRECTORY.prepare(
    'UPDATE projects SET ready=1 WHERE id=? AND org_id=? AND ready=0',
  )
    .bind(projectId, actor.orgId)
    .run();
  return snapshot;
}
