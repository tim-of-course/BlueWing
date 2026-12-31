import { authenticate, checkProject, limit } from './access';
import { assetApi } from './assets';
import {
  body,
  hash,
  id,
  json,
  requireThat,
  requireWrite,
  str,
  uid,
  type Actor,
} from './common';
import { createProject } from './create';
import { room, type Env } from './env';
import { unwrap } from './ledger';
import type { CommandCall } from '../../src/core/types';

// These endpoints are for a signed-in editor only. The invitation in a
// prompt identifies a pending request. It never authorizes a device.
export async function pairingApi(
  env: Env,
  actor: Actor,
  request: Request,
  path: string,
) {
  const db = env.DIRECTORY;
  const match = /^\/api\/pairings(?:\/([a-f0-9-]{36}))?$/.exec(path);
  requireThat(match && actor.kind === 'session', 404, 'Unknown pairing');
  const key = match[1];
  if (!key && request.method === 'POST') {
    const input = await body(request, 1024);
    const project = id(input.projectId);
    await checkProject(env, actor, project);
    const invitation = uid();
    const write = actor.role === 'viewer' ? 0 : 2;
    // Reopening setup resumes the same request even on another browser.
    const resume = input.resume === true;
    const [, , rows] = await db.batch([
      db.prepare('DELETE FROM terminal_pairings WHERE expires<=unixepoch()'),
      db
        .prepare(
          `INSERT INTO terminal_pairings(id, member_id, project_id, writable, no_cloud_jobs, expires)
         SELECT ?,?,?,?,?,unixepoch()+3600 WHERE NOT EXISTS (
           SELECT 1 FROM terminal_pairings WHERE member_id=? AND project_id=? AND ?
         )`,
        )
        .bind(
          invitation,
          actor.id,
          project,
          write,
          input.noCloudJobs === true ? 1 : 0,
          actor.id,
          project,
          resume ? 1 : 0,
        ),
      db
        .prepare(
          `SELECT id AS invitation,no_cloud_jobs AS offline
         FROM terminal_pairings WHERE member_id=? AND project_id=? AND (id=? OR ?)
         ORDER BY expires DESC,rowid DESC LIMIT 1`,
        )
        .bind(actor.id, project, invitation, resume ? 1 : 0),
    ]);
    const setup = rows?.results[0];
    requireThat(setup, 500, 'Could not prepare setup. Try again.');
    return json(setup, 201);
  }
  requireThat(key, 404, 'Unknown pairing');
  if (request.method === 'DELETE') {
    await db
      .prepare('DELETE FROM terminal_pairings WHERE id=? AND member_id=?')
      .bind(key, actor.id)
      .run();
    return json({ ok: true });
  }
  const pending = await db
    .prepare(
      `SELECT project_id AS project, device, code, writable, no_cloud_jobs AS offline
 FROM terminal_pairings WHERE id=? AND member_id=? AND expires>unixepoch()`,
    )
    .bind(key, actor.id)
    .first<{
      project: string;
      device: string | null;
      code: string | null;
      writable: number;
      offline: number;
    }>();
  if (!pending && request.method === 'GET') {
    const approved = await db
      .prepare(
        'SELECT project_id AS project FROM credentials WHERE id=? AND member_id=? AND terminal=1 AND expires>unixepoch()',
      )
      .bind(key, actor.id)
      .first();
    if (approved) return json({ ...approved, approved: true });
  }
  requireThat(pending, 410, 'This setup request has ended. Start a new one.');
  await checkProject(env, actor, pending.project);
  if (request.method === 'GET') return json(pending);
  requireThat(request.method === 'POST', 405, 'Use POST to approve');
  const data = await body(request, 1024);
  requireThat(
    pending.code &&
      pending.code === data.code &&
      pending.project === data.projectId,
    409,
    'Check the device and matching code.',
  );
  const edit = data.edit === true;
  requireThat(
    !edit || (pending.writable === 2 && actor.role !== 'viewer'),
    403,
    'Editing requires an editor account.',
  );
  // Atomically consume exactly the claim the editor saw. Check role, active
  // session, project and membership again in the issuing statement.
  const [issued] = await db.batch([
    db
      .prepare(
        `INSERT INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,no_cloud_jobs,terminal)
   SELECT t.id,t.member_id,'token',t.digest,'Terminal · '||t.device,t.project_id,
   CASE WHEN ?=1 AND t.writable=2 THEN 1 ELSE t.writable END,
   unixepoch()+7776000,max(t.no_cloud_jobs,?),1
   FROM terminal_pairings t JOIN members m ON m.id=t.member_id
   JOIN credentials s ON s.member_id=m.id AND s.kind='session'
   JOIN projects p ON p.id=t.project_id AND p.org_id=m.org_id
   WHERE t.id=? AND t.member_id=? AND t.code=? AND t.expires>unixepoch()
   AND s.id=? AND s.expires>unixepoch() AND m.disabled=0 AND p.ready=1
   AND (t.writable=0 OR m.role!='viewer')`,
      )
      .bind(
        edit ? 1 : 0,
        data.noCloudJobs === true ? 1 : 0,
        key,
        actor.id,
        pending.code,
        actor.key,
      ),
    db
      .prepare('DELETE FROM terminal_pairings WHERE id=? AND member_id=?')
      .bind(key, actor.id),
  ]);
  requireThat(
    issued?.meta.changes === 1,
    409,
    'Request expired or access changed. Start again.',
  );
  return json({ ok: true });
}

function token(value: unknown, worker = false) {
  requireThat(
    typeof value === 'string' &&
      (worker ? /^bww_[a-zA-Z0-9_-]{43}$/ : /^bwm_[a-zA-Z0-9_-]{43}$/).test(
        value,
      ),
    401,
    'Invalid terminal credential',
  );
  return value;
}

/** Upload one PDF part by part, the same way the editor does. The connection
 * decides the project. Pages join it through `sheets` once the file is saved. */
async function upload(
  env: Env,
  actor: Actor,
  project: string,
  path: string,
  request: Request,
) {
  requireWrite(actor);
  const [asset, part = '', ...more] = path.split('/');
  requireThat(
    !more.length && request.method !== 'GET' && request.method !== 'HEAD',
    404,
    'Unknown terminal operation',
  );
  const key = id(asset);
  if (part === 'start') {
    const { stopped } = await room(env, actor, project).contact(
      actor,
      'upload',
    );
    requireThat(!stopped, 409, 'The user has paused agents.');
    // The CLI names a file by its contents, so an abandoned upload whose
    // parts have expired would otherwise block the same file forever.
    await env.DIRECTORY.prepare(
      'DELETE FROM assets WHERE project_id=? AND id=? AND ready=0 AND created<=unixepoch()-604800',
    )
      .bind(project, key)
      .run();
  }
  return assetApi(env, actor, project, key, part, request);
}

/** Start a project and give this terminal a separate connection to it. The new
 * connection has the same member, limits and expiry as the one that asked. */
async function create(env: Env, actor: Actor, request: Request) {
  requireThat(!actor.parentId, 403, 'Only a lead can create a project');
  requireWrite(actor);
  const db = env.DIRECTORY;
  const input = await body(request, 2048);
  const projectId = id(input.id);
  const connection = id(input.connection);
  const name = str(input.name, 'project name', 250);
  const digest = await hash(token(input.token));
  const same = await db
    .prepare(
      'SELECT 1 FROM projects WHERE org_id=? AND ready=1 AND id<>? AND lower(name)=lower(?)',
    )
    .bind(actor.orgId, projectId, name)
    .first();
  requireThat(
    !same,
    409,
    'A project with this name already exists. Use its saved connection, or ask the user for a setup prompt from that project.',
  );
  await createProject(env, actor, projectId, name);
  await db
    .prepare(
      `INSERT OR IGNORE INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,no_cloud_jobs,terminal)
     SELECT ?,member_id,'token',?,label,?,1,expires,no_cloud_jobs,1 FROM credentials
     WHERE id=? AND terminal=1 AND parent_id IS NULL AND writable=1 AND expires>unixepoch()`,
    )
    .bind(connection, digest, projectId, actor.key)
    .run();
  const issued = await db
    .prepare(
      'SELECT 1 FROM credentials WHERE id=? AND project_id=? AND digest=?',
    )
    .bind(connection, projectId, digest)
    .first();
  requireThat(issued, 409, 'Could not connect to the new project');
  return json({ projectId, project: name }, 201);
}

// Cookie-free terminal endpoints. These only accept an explicit bearer.
// The terminal generates its private key locally, before submitting a claim.
export async function terminalApi(env: Env, request: Request, path: string) {
  const bearer = request.headers
    .get('authorization')
    ?.match(/^Bearer (\S+)$/)?.[1];
  requireThat(
    !request.headers.has('origin') && bearer,
    403,
    'Use the terminal client',
  );
  const db = env.DIRECTORY;
  if (path === '/api/terminal/claim' && request.method === 'POST') {
    await limit(
      env.LOGIN_LIMIT,
      request.headers.get('cf-connecting-ip') ?? 'local',
    );
    const digest = await hash(token(bearer));
    const input = await body(request, 1024);
    const device = id(input.device, 'device name');
    const code = uid().slice(0, 8).toUpperCase();
    const row = await db
      .prepare(
        `UPDATE terminal_pairings SET digest=?,device=coalesce(device,?),code=coalesce(code,?)
     WHERE id=? AND expires>unixepoch() AND (digest IS NULL OR digest=?) RETURNING project_id AS projectId,writable,code,device`,
      )
      .bind(digest, device, code, id(input.invitation), digest)
      .first();
    if (!row) {
      const key = id(input.invitation);
      const active = await db
        .prepare(
          'SELECT project_id AS projectId, digest=? AS sameKey FROM credentials WHERE id=? AND terminal=1 AND parent_id IS NULL AND expires>unixepoch()',
        )
        .bind(digest, key)
        .first<{ projectId: string; sameKey: number }>();
      if (active?.sameKey)
        return json({ approved: true, projectId: active.projectId });
      const used =
        !!active ||
        !!(await db
          .prepare(
            'SELECT 1 FROM terminal_pairings WHERE id=? AND expires>unixepoch() AND digest IS NOT NULL',
          )
          .bind(key)
          .first());
      requireThat(
        !used,
        409,
        'Another terminal already used this prompt. Request a separate prompt in Wingman.',
      );
      requireThat(
        false,
        410,
        'This prompt expired or was cancelled. Copy a new prompt in Wingman.',
      );
    }
    return json(row);
  }
  if (path === '/api/terminal/logout' && request.method === 'POST') {
    // Logout can race approval. Remove either representation in one transaction
    // even if the member has since been disabled.
    await limit(
      env.API_LIMIT,
      'terminal:' + (request.headers.get('cf-connecting-ip') ?? 'local'),
    );
    const digest = await hash(token(bearer, bearer.startsWith('bww_')));
    await db.batch([
      db.prepare('DELETE FROM terminal_pairings WHERE digest=?').bind(digest),
      db
        .prepare(
          "DELETE FROM credentials WHERE terminal=1 AND kind='token' AND digest=?",
        )
        .bind(digest),
    ]);
    return json({ ok: true });
  }
  const approval =
    path === '/api/terminal/approval' && request.method === 'GET';
  if (approval) {
    await limit(
      env.API_LIMIT,
      'approval:' + (request.headers.get('cf-connecting-ip') ?? 'local'),
    );
    const pending = await db
      .prepare(
        'SELECT 1 FROM terminal_pairings WHERE digest=? AND expires>unixepoch()',
      )
      .bind(await hash(token(bearer)))
      .first();
    if (pending) return json({ pending: true }, 202);
  }
  const actor = await authenticate(env, 'token', bearer);
  requireThat(
    actor.terminal && actor.projectId,
    403,
    'Terminal connections only',
  );
  await limit(env.API_LIMIT, actor.id);
  if (path === '/api/terminal/worker' && request.method === 'POST') {
    requireThat(!actor.parentId, 403, 'Only a lead can create a worker');
    const input = await body(request, 1024);
    const digest = await hash(token(input.token, true));
    const key = id(input.connection);
    const issued = await db
      .prepare(
        `INSERT OR IGNORE INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,no_cloud_jobs,terminal,parent_id)
      SELECT ?,member_id,'token',?,'Worker · '||?,project_id,writable,min(expires,unixepoch()+86400),no_cloud_jobs,1,id
      FROM credentials WHERE id=? AND terminal=1 AND parent_id IS NULL AND expires>unixepoch()
      AND (SELECT count(*) FROM credentials WHERE parent_id=? AND expires>unixepoch())<64`,
      )
      .bind(key, digest, key.slice(0, 8), actor.key, actor.key)
      .run();
    requireThat(
      issued.meta.changes === 1 ||
        (await db
          .prepare(
            'SELECT 1 FROM credentials WHERE id=? AND parent_id=? AND digest=? AND expires>unixepoch()',
          )
          .bind(key, actor.key, digest)
          .first()),
      409,
      'Connection expired or worker limit reached',
    );
    return json({ projectId: actor.projectId });
  }
  if (path === '/api/terminal/projects' && request.method === 'POST')
    return create(env, actor, request);
  const assets = '/api/terminal/assets/';
  if (path.startsWith(assets))
    return upload(
      env,
      actor,
      actor.projectId,
      path.slice(assets.length),
      request,
    );
  if (path === '/api/terminal/sheets' && request.method === 'POST') {
    const { sheets, operationId } = await body(request, 1_500_000);
    requireThat(Array.isArray(sheets), 400, 'Send the new sheets');
    const saved = unwrap(
      await room(env, actor, actor.projectId).edit(actor, {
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
    return json({ revision: saved.revision, added: saved.result.changed });
  }
  requireThat(
    approval || (path === '/api/terminal/status' && request.method === 'GET'),
    404,
    'Unknown terminal operation',
  );
  const row = await db
    .prepare(
      'SELECT p.name AS project, c.expires FROM credentials c JOIN projects p ON p.id=c.project_id WHERE c.id=?',
    )
    .bind(actor.key)
    .first();
  requireThat(row, 401, 'Connection ended');
  return json({
    ...row,
    member: actor.name,
    organization: actor.orgName,
    projectId: actor.projectId,
    worker: !!actor.parentId,
    access:
      actor.role === 'viewer'
        ? 'read'
        : actor.writable
          ? 'edit'
          : actor.draftOnly
            ? 'propose'
            : 'read',
    devicesOnly: !!actor.noCloudJobs,
  });
}
