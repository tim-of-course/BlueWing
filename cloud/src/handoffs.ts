import { handoffLimit, type HandoffInfo } from '../../src/cloud/protocol';
import {
  bytes,
  handoffPrefix,
  json,
  requireThat,
  requireWrite,
  str,
  type Actor,
} from './common';
import { room, type Env } from './env';
import { unwrap } from './ledger';
import { checkPaused } from './uploads';

const extension = '.html';

/** One document for each takeoff. An upload link replaces it, and everyone who
 * can open the project can read it. */
export async function handoffApi(
  env: Env,
  actor: Actor,
  projectId: string,
  request: Request,
) {
  const prefix = handoffPrefix(actor.orgId, projectId);
  const query = new URL(request.url).searchParams;
  const takeoffId = query.get('takeoffId');
  if (takeoffId === null) {
    requireThat(request.method === 'GET', 405, 'Use GET');
    const { objects } = await env.FILES.list({
      prefix,
      include: ['customMetadata'],
    });
    const handoffs = objects.map(
      ({ key, uploaded, customMetadata }): HandoffInfo => ({
        takeoffId: decodeURIComponent(
          key.slice(prefix.length, -extension.length),
        ),
        draft: customMetadata?.draft === 'true',
        updated: uploaded.getTime(),
      }),
    );
    return json(handoffs);
  }
  // A takeoff ID can be any text. The project ignores spaces around one, so
  // accepting them could replace another takeoff's document or count it twice.
  requireThat(
    takeoffId === str(takeoffId, 'takeoffId'),
    400,
    'Remove the spaces around the takeoffId.',
  );
  const key = prefix + encodeURIComponent(takeoffId) + extension;
  if (request.method === 'PUT') {
    requireThat(actor.upload, 403, 'Use an upload link.');
    const draft = query.get('draft');
    requireThat(
      draft === 'true' || draft === 'false',
      400,
      'Say whether the handoff document is a draft.',
    );
    await store(env, actor, projectId, takeoffId, key, draft, request);
    return json({ takeoffId });
  }
  requireThat(request.method === 'GET', 405, 'Use GET or PUT');
  const file = await env.FILES.get(key);
  requireThat(file, 404, 'No handoff document is stored for this takeoff.');
  return new Response(file.body, {
    headers: {
      // Never serve someone's HTML as a page of this site. The app reads the
      // text and shows it in an isolated frame.
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="handoff.html"',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function store(
  env: Env,
  actor: Actor,
  projectId: string,
  takeoffId: string,
  key: string,
  draft: string,
  request: Request,
) {
  requireWrite(actor);
  const size = bytes(request, handoffLimit);
  await checkPaused(env, actor, projectId);
  // Fails when the project has no such takeoff.
  unwrap(
    await room(env, actor, projectId).query({
      takeoffId,
      collection: 'sheets',
      limit: 1,
    }),
  );
  const ref = `handoff:${projectId}:${takeoffId}`;
  const reserved = await env.DIRECTORY.prepare(
    `INSERT INTO attachments(id,project_id,owner,bytes)
     SELECT ?,?,?,? FROM organizations o WHERE o.id=? AND o.storage_limit>=?
       +(SELECT COALESCE(sum(bytes),0) FROM stored_bytes WHERE org_id=o.id)
       -(SELECT COALESCE(sum(bytes),0) FROM attachments WHERE id=?)
     ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,bytes=max(bytes,excluded.bytes)`,
  )
    .bind(ref, projectId, actor.id, size, actor.orgId, size, ref)
    .run();
  requireThat(
    reserved.meta.changes > 0,
    413,
    'Organization storage limit would be exceeded',
  );
  try {
    await env.FILES.put(key, request.body, { customMetadata: { draft } });
  } finally {
    await settle(env, actor, projectId, key, ref);
  }
}

/** Count what is stored now, whether this upload, an earlier one or another at
 * the same moment won. Looking again after counting means the last count made
 * is always of the file that stayed. */
async function settle(
  env: Env,
  actor: Actor,
  projectId: string,
  key: string,
  ref: string,
) {
  let stored = await env.FILES.head(key);
  for (;;) {
    await (
      stored
        ? env.DIRECTORY.prepare(
            `INSERT INTO attachments(id,project_id,owner,bytes) VALUES(?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes`,
          ).bind(ref, projectId, actor.id, stored.size)
        : env.DIRECTORY.prepare('DELETE FROM attachments WHERE id=?').bind(ref)
    ).run();
    const latest = await env.FILES.head(key);
    if (latest?.size === stored?.size) return;
    stored = latest;
  }
}
