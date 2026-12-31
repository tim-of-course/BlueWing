import { createProject as emptyProject } from '../../src/core/geometry';
import { library } from './access';
import { id, requireThat, requireWrite, str, type Actor } from './common';
import { room, type Env } from './env';
import { unwrap } from './ledger';

/** An agent cannot see that a similar job exists, so it never starts a second
 * project under the same name. */
export async function newName(
  env: Env,
  actor: Actor,
  projectId: string,
  title: unknown,
) {
  const name = str(title, 'project name', 250);
  const same = await env.DIRECTORY.prepare(
    'SELECT id FROM projects WHERE org_id=? AND ready=1 AND id<>? AND lower(name)=lower(?)',
  )
    .bind(actor.orgId, projectId, name)
    .first<{ id: string }>();
  requireThat(
    !same,
    409,
    actor.projectId
      ? 'A project with this name already exists. Use its saved connection, or ask the user for a setup prompt from that project.'
      : 'A project with this name already exists. Use it, or choose another name.',
    same && !actor.projectId ? { projectId: same.id } : undefined,
  );
  return name;
}

/** Repeating this with the same ID and name returns the same project. A
 * `terminal` key is issued only in the step that publishes a new project, so
 * a repeat can never open an existing project or replace a revoked key. */
export async function createProject(
  env: Env,
  actor: Actor,
  newId: unknown,
  title: unknown,
  terminal?: { connection: string; digest: string },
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
  if (terminal) {
    const { connection, digest } = terminal;
    await env.DIRECTORY.batch([
      env.DIRECTORY.prepare(
        `INSERT OR IGNORE INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,no_cloud_jobs,terminal)
         SELECT ?,c.member_id,'token',?,c.label,p.id,1,c.expires,c.no_cloud_jobs,1
         FROM credentials c JOIN members m ON m.id=c.member_id
         JOIN projects p ON p.id=? AND p.org_id=m.org_id AND p.ready=0
         WHERE c.id=? AND c.terminal=1 AND c.parent_id IS NULL AND c.writable=1
         AND c.expires>unixepoch() AND m.disabled=0 AND m.role!='viewer'`,
      ).bind(connection, digest, projectId, actor.key),
      env.DIRECTORY.prepare(
        `UPDATE projects SET ready=1 WHERE id=? AND org_id=? AND ready=0
         AND EXISTS (SELECT 1 FROM credentials WHERE id=? AND project_id=? AND digest=?)`,
      ).bind(projectId, actor.orgId, connection, projectId, digest),
    ]);
    const issued = await env.DIRECTORY.prepare(
      'SELECT 1 FROM credentials WHERE id=? AND project_id=? AND digest=? AND expires>unixepoch()',
    )
      .bind(connection, projectId, digest)
      .first();
    requireThat(issued, 409, 'Could not connect to a new project');
    return snapshot;
  }
  await env.DIRECTORY.prepare(
    'UPDATE projects SET ready=1 WHERE id=? AND org_id=? AND ready=0',
  )
    .bind(projectId, actor.orgId)
    .run();
  return snapshot;
}
