import { authenticate, checkProject, limit } from './access';
import {
  body,
  hash,
  id,
  json,
  requireThat,
  uid,
  type Actor,
  type Env,
} from './common';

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
    await db.batch([
      db.prepare('DELETE FROM terminal_pairings WHERE expires<=unixepoch()'),
      db
        .prepare(
          `INSERT INTO terminal_pairings(id, member_id, project_id, writable, no_cloud_jobs, expires)
       VALUES(?,?,?,?,?,unixepoch()+600)`,
        )
        .bind(
          invitation,
          actor.id,
          project,
          write,
          input.noCloudJobs === true ? 1 : 0,
        ),
    ]);
    return json({ invitation }, 201);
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
  // Atomically consume exactly the claim the editor saw. Check role, active
  // session, project and membership again in the issuing statement.
  const [issued] = await db.batch([
    db
      .prepare(
        `INSERT INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,no_cloud_jobs,terminal)
   SELECT t.id,t.member_id,'token',t.digest,'Terminal · '||t.device,t.project_id,t.writable,unixepoch()+7776000,t.no_cloud_jobs,1
   FROM terminal_pairings t JOIN members m ON m.id=t.member_id
   JOIN credentials s ON s.member_id=m.id AND s.kind='session'
   JOIN projects p ON p.id=t.project_id AND p.org_id=m.org_id
   WHERE t.id=? AND t.member_id=? AND t.code=? AND t.expires>unixepoch()
   AND s.id=? AND s.expires>unixepoch() AND m.disabled=0 AND p.ready=1
   AND (t.writable=0 OR m.role!='viewer')`,
      )
      .bind(key, actor.id, pending.code, actor.key),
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
    requireThat(row, 409, 'Request expired or already claimed. Start again.');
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
  requireThat(
    path === '/api/terminal/status' && request.method === 'GET',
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
    access: actor.draftOnly && actor.role !== 'viewer' ? 'propose' : 'read',
    devicesOnly: !!actor.noCloudJobs,
  });
}
