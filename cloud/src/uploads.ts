import {
  body,
  hash,
  id,
  now,
  requireThat,
  secret,
  uid,
  type Actor,
} from './common';
import { room, type Env } from './env';
import { unwrap } from './ledger';
import type { CommandCall } from '../../src/core/types';

/** Files are too large for an MCP message, and should not pass through a model.
 * An agent runs the uploader where the files are, with a link that lasts an
 * hour. It can add PDFs to one project, or import new projects when none is
 * named. It cannot read anything, and ends with the connection that made it. */
export async function issueUpload(
  env: Env,
  actor: Actor,
  origin: string,
  projectId?: string,
) {
  const token = secret('bwu_');
  const issued = await env.DIRECTORY.prepare(
    `INSERT INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,parent_id)
     SELECT ?,member_id,'token',?,'Upload',?,1,min(expires,?),id FROM credentials
     WHERE id=? AND member_id=? AND writable=1 AND project_id IS NULL AND parent_id IS NULL AND expires>unixepoch()
     AND (SELECT count(*) FROM credentials WHERE parent_id=? AND expires>unixepoch())<64
     RETURNING expires`,
  )
    .bind(
      uid(),
      await hash(token),
      projectId ?? null,
      now() + 3600,
      actor.key,
      actor.id,
      actor.key,
    )
    .first<{ expires: number }>();
  requireThat(
    issued,
    409,
    'This connection ended, or has too many open upload links. Reuse a recent link.',
  );
  const link = [origin, 'upload', ...(projectId ? [projectId] : []), token];
  return {
    download: origin + '/bluewing-upload.mjs',
    run: `node bluewing-upload.mjs ${link.join('/')} ${projectId ? '"plans.pdf"' : '"job.bluewing"'}`,
    expiresAt: new Date(issued.expires * 1000).toISOString(),
    instructions:
      'Download the uploader, then run it on the computer that has the files with Node.js 22.13 or later. Pass more files as extra arguments. Keep the link private.',
    withoutTerminal: projectId
      ? `Ask the user to open ${origin}/?project=${projectId} and drop the PDFs into the project.`
      : `Ask the user to open ${origin} and use Settings → Projects → Project files and history → Import .bluewing.`,
  };
}

/** The only requests an upload link can make. */
export function allowsUpload(
  actor: Actor,
  method: string,
  path: string,
  action: string,
) {
  if (['GET', 'HEAD'].includes(method)) return false;
  return (
    action.startsWith('assets/') ||
    (actor.projectId ? action === 'sheets' : path.startsWith('/api/imports/'))
  );
}

export async function checkPaused(env: Env, actor: Actor, projectId: string) {
  const { stopped } = await room(env, actor, projectId).contact(
    actor,
    'upload',
  );
  requireThat(!stopped, 409, 'The user has paused agents.');
}

/** Attach the pages of an uploaded PDF. The project places them after its
 * other sheets, so an edit made during the upload is never a conflict. */
export async function addSheets(
  env: Env,
  actor: Actor,
  projectId: string,
  request: Request,
) {
  const { sheets, operationId } = await body(request, 1_500_000);
  requireThat(Array.isArray(sheets), 400, 'Send the new sheets');
  const saved = unwrap(
    await room(env, actor, projectId).edit(actor, {
      name: 'batch',
      payload: {
        commands: sheets.map((payload): CommandCall => ({
          name: 'sheet.put',
          payload,
        })),
      },
      operationId: id(operationId),
      expectedRevision: 0,
      addSheets: true,
    }),
  );
  return { revision: saved.revision, added: saved.result.changed };
}
