import { validateProject } from '../../src/core/commands';
import {
  body,
  id,
  json,
  objectKey,
  requireThat,
  requireWrite,
  room,
  str,
  type Actor,
  type Env,
} from './common';
import { command, unwrap } from './ledger';

/** Fence a failed import before releasing its reservations. A late cancel
 * after a lost success response must never affect a published project. Keep
 * the reserved UUID so a partially initialized room cannot be reused. */
async function cancelImport(env: Env, actor: Actor, projectId: string) {
  const result = await env.DIRECTORY.prepare(
    'UPDATE projects SET ready=3 WHERE id=? AND org_id=? AND creator=? AND revision=-1 AND ready IN (0,3)',
  )
    .bind(projectId, actor.orgId, actor.id)
    .run();
  requireThat(
    result.meta.changes === 1,
    409,
    'Only your unpublished imports can be cancelled',
  );
  const rows = await env.DIRECTORY.prepare(
    'SELECT id,upload_id AS uploadId FROM assets WHERE project_id=?',
  )
    .bind(projectId)
    .all<{ id: string; uploadId: string | null }>();
  const keys: string[] = [];
  for (const asset of rows.results) {
    const key = objectKey(actor.orgId, projectId, asset.id);
    keys.push(key);
    if (asset.uploadId)
      await env.FILES.resumeMultipartUpload(key, asset.uploadId)
        .abort()
        .catch(() => {});
  }
  for (let i = 0; i < keys.length; i += 500)
    await env.FILES.delete(keys.slice(i, i + 500));
  await env.DIRECTORY.prepare('DELETE FROM assets WHERE project_id=?')
    .bind(projectId)
    .run();
  return json({ cancelled: true });
}

/** Source uploads target a hidden project until all referenced files and a
 * validated snapshot are durable. Existing projects cannot be replaced. */
export async function importProject(
  env: Env,
  actor: Actor,
  projectId: string,
  request: Request,
) {
  requireWrite(actor);
  requireThat(
    /^[a-f0-9-]{36}$/.test(projectId),
    400,
    'Use a fresh project UUID',
  );
  if (request.method === 'DELETE') return cancelImport(env, actor, projectId);
  const payload = await body(request, 8_000_000);
  const name = str(payload.name, 'project name', 250);
  if (payload.begin === true) {
    await env.DIRECTORY.prepare(
      'INSERT OR IGNORE INTO projects(id,org_id,name,creator,revision) VALUES (?,?,?,?,-1)',
    )
      .bind(projectId, actor.orgId, name, actor.id)
      .run();
  }
  const row = await env.DIRECTORY.prepare(
    'SELECT ready,revision FROM projects WHERE id=? AND org_id=? AND creator=? AND name=?',
  )
    .bind(projectId, actor.orgId, actor.id, name)
    .first<{ ready: number; revision: number }>();
  requireThat(row, 409, 'Could not reserve this import');
  if (row.ready === 1 && !payload.begin) return json({ id: projectId, name });
  requireThat(
    row.revision === -1 && row.ready === 0,
    409,
    'This project already exists',
  );
  if (payload.begin === true) return json({ id: projectId });
  const project = await command(() => {
    validateProject(payload);
    return payload;
  });
  requireThat(
    project.id === projectId && project.revision === 0,
    400,
    'Invalid import identity',
  );
  const files = await env.DIRECTORY.prepare(
    'SELECT id FROM assets WHERE project_id=? AND ready=1',
  )
    .bind(projectId)
    .all<{ id: string }>();
  const ready = new Set(files.results.map((value) => value.id));
  for (const sheet of Object.values(project.sheets))
    requireThat(
      ready.has(id(sheet.assetId)),
      409,
      'Upload every referenced source PDF before publishing',
    );
  unwrap(await room(env, actor, projectId).initialize(project));
  const published = await env.DIRECTORY.prepare(
    'UPDATE projects SET revision=0,ready=1,updated=unixepoch() WHERE id=? AND revision=-1 AND ready=0',
  )
    .bind(projectId)
    .run();
  requireThat(
    published.meta.changes === 1,
    409,
    'Import already completed or cancelled. Check the project list.',
  );
  return json({ id: projectId, name });
}
