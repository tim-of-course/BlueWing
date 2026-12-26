import { directoryKey } from './pdf-index';
import { validateProject } from '../../src/core/commands';
import { checkWriter } from './access';
import {
  body,
  id,
  integer,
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

/** Fork a saved project at an exact revision. Source IDs come only from the
 * authorized snapshot, never from the caller. Reserve a distinct unpublished
 * state so an upload, import or ordinary create cannot take over the copy. */
export async function copyProject(
  env: Env,
  actor: Actor,
  source: string,
  request: Request,
) {
  requireThat(actor.kind === 'session', 403, 'Copy from the web editor.');
  await checkWriter(env, actor, source);
  const input = await body(request, 2048);
  const target = id(input.id),
    revision = integer(input.revision, 'revision');
  requireThat(
    /^[a-f0-9-]{36}$/.test(target) && target !== source,
    400,
    'Choose a fresh project UUID.',
  );
  const existing = () =>
    env.DIRECTORY.prepare(
      'SELECT ready,revision,name FROM projects WHERE id=? AND org_id=? AND creator=? AND copied_from=? AND copied_revision=?',
    )
      .bind(target, actor.orgId, actor.id, source, revision)
      .first<{ ready: number; revision: number; name: string }>();
  const previous = await existing();
  if (previous?.ready === 1) return json({ id: target, name: previous.name });
  const live = room(env, actor, source);
  const { snapshot } =
    input.historical === true
      ? unwrap(await live.version(actor, revision))
      : unwrap(await live.sync(actor, -1));
  requireThat(
    snapshot?.revision === revision,
    409,
    'The saved project changed. Refresh before copying it.',
  );
  const name = ('Copy of ' + snapshot.name).slice(0, 250).trim();
  const files = [
    ...new Set(Object.values(snapshot.sheets).map((sheet) => sheet.assetId)),
  ];
  if (!previous)
    await env.DIRECTORY.prepare(
      'INSERT OR IGNORE INTO projects(id,org_id,name,creator,revision,copied_from,copied_revision) VALUES (?,?,?,?,-2,?,?)',
    )
      .bind(target, actor.orgId, name, actor.id, source, revision)
      .run();
  const reserved = previous ?? (await existing());
  if (reserved?.ready === 1) return json({ id: target, name: reserved.name });
  requireThat(
    reserved?.ready === 0 && reserved.revision === -2,
    409,
    'This project ID is reserved.',
  );
  // Each SQL statement stays small, even for thousands of individual PDFs.
  // A lost acknowledgement can be retried with the same destination ID.
  for (let i = 0; i < files.length; i += 1000) {
    await env.DIRECTORY.prepare(
      `INSERT OR IGNORE INTO assets(project_id,id,name,bytes,creator,ready,source_project_id,source_asset_id)
      SELECT ?,id,name,bytes,?,1,COALESCE(source_project_id,project_id),source_asset_id FROM assets
      WHERE project_id=? AND ready=1 AND id IN (SELECT value FROM json_each(?))`,
    )
      .bind(target, actor.id, source, JSON.stringify(files.slice(i, i + 1000)))
      .run();
  }
  unwrap(
    await room(env, actor, target).initialize({
      ...snapshot,
      id: target,
      name,
      revision: 0,
    }),
  );
  await checkWriter(env, actor, source);
  const publish = await env.DIRECTORY.prepare(
    `UPDATE projects SET revision=0,ready=1,updated=unixepoch()
     WHERE id=? AND revision=-2 AND ready=0 AND
     (SELECT count(*) FROM assets WHERE project_id=? AND ready=1)=?`,
  )
    .bind(target, target, files.length)
    .run();
  requireThat(
    publish.meta.changes === 1 || (await existing())?.ready === 1,
    409,
    'One or more source PDFs are unavailable. The copy was not published.',
  );
  return json({ id: target, name });
}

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
    'SELECT id,upload_id AS uploadId FROM assets WHERE project_id=? AND source_project_id IS NULL',
  )
    .bind(projectId)
    .all<{ id: string; uploadId: string | null }>();
  const keys: string[] = [];
  for (const asset of rows.results) {
    const key = objectKey(actor.orgId, projectId, asset.id);
    keys.push(key, directoryKey(key));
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
