import { directoryKey, pagesKey } from './pdf-index';
import { validateProject } from '../../src/core/commands';
import { createProject } from '../../src/core/geometry';
import { checkWriter, library } from './access';
import {
  body,
  bytes,
  id,
  integer,
  json,
  objectKey,
  requireThat,
  requireWrite,
  str,
  type Actor,
} from './common';
import { room, type Env } from './env';
import { projectLimit, textLimit } from '../../src/cloud/project-stream';
import { command, unwrap } from './ledger';
import type { StorageReport } from '../../src/cloud/protocol';

// Cancelling an import invalidates all its uploads. While a member is
// active, nobody else may interrupt their work. A removed member cannot
// return to release those reservations, so the owner can clean them up.
const canDiscard = `(p.creator=? OR (?='owner' AND EXISTS(
  SELECT 1 FROM members m WHERE m.id=p.creator AND m.org_id=p.org_id AND m.disabled=1
)))`;

export async function storageReport(env: Env, actor: Actor) {
  requireThat(actor.kind === 'session', 403, 'Open storage in the editor.');
  const [files, staged] = await env.DIRECTORY.batch([
    env.DIRECTORY.prepare(
      `SELECT
        COALESCE(sum(a.bytes) FILTER (WHERE a.source_project_id IS NULL AND p.ready IN (1,4) AND a.ready=1),0) AS originals,
        COALESCE(sum(a.bytes) FILTER (WHERE a.source_project_id IS NOT NULL AND p.ready=1 AND a.ready=1),0) AS reused,
        COALESCE(sum(a.bytes) FILTER (WHERE a.source_project_id IS NULL AND p.ready=1 AND a.ready=0),0) AS uploading,
        COALESCE(sum(a.bytes) FILTER (WHERE a.source_project_id IS NULL AND p.ready IN (0,3)),0) AS importing,
        COALESCE(sum(a.bytes) FILTER (WHERE a.source_project_id IS NULL AND p.ready=2),0) AS trashed,
        (SELECT COALESCE(sum(f.bytes),0) FROM attachments f JOIN projects p2 ON f.project_id=p2.id WHERE p2.org_id=?) AS attachments
      FROM projects p JOIN assets a ON p.id=a.project_id
      WHERE p.org_id=? AND (a.ready=1 OR a.created>unixepoch()-604800)`,
    ).bind(actor.orgId, actor.orgId),
    env.DIRECTORY.prepare(
      `SELECT p.id,p.name,p.created,p.creator<>? AS former,sum(a.bytes) AS bytes
      FROM projects p JOIN assets a ON a.project_id=p.id
      WHERE p.org_id=? AND p.ready IN (0,3) AND p.revision=-1 AND ${canDiscard}
        AND a.source_project_id IS NULL AND (a.ready=1 OR a.created>unixepoch()-604800)
      GROUP BY p.id ORDER BY bytes DESC,p.id LIMIT 26`,
    ).bind(actor.id, actor.orgId, actor.id, actor.role),
  ]);
  const totals = files?.results[0] as StorageReport['totals'] | undefined;
  requireThat(totals && staged, 503, 'Storage details are unavailable.');
  return json({
    totals,
    unfinished: staged.results.slice(
      0,
      25,
    ) as unknown as StorageReport['unfinished'],
    more: staged.results.length > 25,
  } satisfies StorageReport);
}

/** Create an empty project. Repeating a request returns the same project. */
export async function startProject(
  env: Env,
  actor: Actor,
  projectId: string,
  title: unknown,
) {
  requireWrite(actor);
  requireThat(
    /^[a-f0-9-]{36}$/.test(projectId),
    400,
    'Create a project with a new UUID',
  );
  const name = str(title, 'project name', 250);
  const project = createProject(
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
  const saved = unwrap(
    await live.lines(actor, revision, input.historical === true),
  );
  const name = ('Copy of ' + saved.name).slice(0, 250).trim();
  const files = saved.assets;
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
  // +ready keeps SQLite on the project key, not the index of all ready files.
  for (let i = 0; i < files.length; i += 1000) {
    await env.DIRECTORY.prepare(
      `INSERT OR IGNORE INTO assets(project_id,id,name,bytes,creator,ready,source_project_id,source_asset_id)
      SELECT ?,id,name,bytes,?,1,COALESCE(source_project_id,project_id),source_asset_id FROM assets
      WHERE project_id=? AND +ready=1 AND id IN (SELECT value FROM json_each(?))`,
    )
      .bind(target, actor.id, source, JSON.stringify(files.slice(i, i + 1000)))
      .run();
  }
  unwrap(
    await room(env, actor, target).receive(
      saved.lines,
      { id: target, name },
      files,
      saved.large,
    ),
  );
  await checkWriter(env, actor, source);
  const publish = await env.DIRECTORY.prepare(
    `UPDATE projects SET revision=0,ready=1,updated=unixepoch()
     WHERE id=? AND revision=-2 AND ready=0 AND
     (SELECT count(*) FROM assets WHERE project_id=? AND +ready=1)=?`,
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
    `UPDATE projects AS p SET ready=3 WHERE p.id=? AND p.org_id=? AND ${canDiscard}
      AND p.revision=-1 AND p.ready IN (0,3)`,
  )
    .bind(projectId, actor.orgId, actor.id, actor.role)
    .run();
  requireThat(
    result.meta.changes === 1,
    409,
    'Only eligible unpublished imports can be cancelled',
  );
  const rows = await env.DIRECTORY.prepare(
    'SELECT id,upload_id AS uploadId FROM assets WHERE project_id=? AND source_project_id IS NULL',
  )
    .bind(projectId)
    .all<{ id: string; uploadId: string | null }>();
  const keys: string[] = [];
  for (const asset of rows.results) {
    const key = objectKey(actor.orgId, projectId, asset.id);
    keys.push(key, directoryKey(key), pagesKey(key));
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
  if (request.headers.get('content-type') === 'application/x-ndjson') {
    const length = bytes(request, projectLimit * 2);
    const row = await env.DIRECTORY.prepare(
      'SELECT name,ready,revision FROM projects WHERE id=? AND org_id=? AND creator=?',
    )
      .bind(projectId, actor.orgId, actor.id)
      .first<{ name: string; ready: number; revision: number }>();
    requireThat(row && request.body, 409, 'Could not reserve this import');
    const { name } = row;
    if (row.ready === 1) return json({ id: projectId, name });
    requireThat(
      row.revision === -1 && row.ready === 0,
      409,
      'This project already exists',
    );
    unwrap(
      await room(env, actor, projectId).receive(
        request.body as ReadableStream<Uint8Array>,
        { id: projectId, name },
        await readyAssets(env, projectId),
        length > textLimit,
      ),
    );
    return publish(env, projectId, name);
  }
  const payload = await body(request, textLimit);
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
  const ready = new Set(await readyAssets(env, projectId));
  for (const sheet of Object.values(project.sheets))
    requireThat(
      ready.has(id(sheet.assetId)),
      409,
      'Upload every referenced source PDF before publishing',
    );
  unwrap(await room(env, actor, projectId).initialize(project));
  return publish(env, projectId, name);
}
async function readyAssets(env: Env, projectId: string) {
  const files = await env.DIRECTORY.prepare(
    'SELECT id FROM assets WHERE project_id=? AND +ready=1',
  )
    .bind(projectId)
    .all<{ id: string }>();
  return files.results.map((value) => value.id);
}
async function publish(env: Env, projectId: string, name: string) {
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
