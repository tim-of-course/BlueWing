import { createLibrary, validateLibrary } from '../../src/core/assemblies';
import { allowance, configure } from './allowance';
import { email, emailSignIn } from './identity';
import { listTrash } from './trash';
import type {
  Account,
  Connection,
  Directory,
  Member,
  ProjectInfo,
} from '../../src/cloud/protocol';
import {
  body,
  hash,
  id,
  json,
  now,
  Problem,
  requireThat,
  requireWrite,
  secret,
  str,
  uid,
  type Actor,
} from './common';
import type { Env } from './env';

const cookieName = '__Host-bluewing';
const month = 30 * 86400;

export function sameSite(request: Request) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    requireThat(
      request.headers.get('origin') === new URL(request.url).origin,
      403,
      'Open Bluewing to perform this action',
    );
  }
}
export async function limit(binding: RateLimit, key: string) {
  requireThat(
    (await binding.limit({ key })).success,
    429,
    'Too many requests. Try again in a minute.',
  );
}
export async function authenticate(
  env: Env,
  kind: Actor['kind'],
  handle: string,
): Promise<Actor> {
  const digest = kind === 'grant' ? handle : await hash(handle);
  const result = await env.DIRECTORY.prepare(
    `SELECT m.id, m.name, m.role, o.id AS orgId, o.name AS orgName,
    c.id AS key, c.kind, c.terminal, c.parent_id AS parentId, c.project_id AS projectId, c.writable,c.compute_only AS computeOnly,
    c.no_cloud_jobs AS noCloudJobs,
    CASE WHEN p.id IS NOT NULL THEN EXISTS (
      SELECT 1 FROM assets WHERE project_id=p.id AND source_project_id IS NOT NULL
    ) END AS scopedLinks
    FROM credentials c JOIN members m ON c.member_id=m.id JOIN organizations o ON m.org_id=o.id
    LEFT JOIN projects p ON p.id=c.project_id AND p.org_id=m.org_id AND p.ready=1
    WHERE c.${kind === 'grant' ? 'id' : 'digest'}=? AND c.kind=? AND c.expires>unixepoch() AND m.disabled=0
    AND (c.project_id IS NULL OR p.id IS NOT NULL)`,
  )
    .bind(digest, kind)
    .first<Omit<Actor, 'writable' | 'draftOnly'> & { writable: number }>();
  requireThat(result, 401, 'Sign in again or request a fresh access key.');
  // 0 read, 1 edit, 2 propose. Older Workers grant live edits only for 1.
  return {
    ...result,
    writable: result.writable === 1,
    draftOnly: result.writable === 2,
    upload: kind === 'token' && handle.startsWith('bwu_'),
  };
}
export async function session(env: Env, request: Request) {
  const cookie = request.headers
    .get('cookie')
    ?.split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(cookieName + '='));
  requireThat(cookie, 401, 'Sign in to Bluewing');
  return authenticate(env, 'session', cookie.slice(cookieName.length + 1));
}
export function account({ id, name, role, orgId, orgName }: Actor): Account {
  return { id, name, role, orgId, orgName };
}
function cookie(token: string, seconds: number) {
  return `${cookieName}=${token}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${String(seconds)}`;
}
export async function login(env: Env, request: Request) {
  const { key } = await body(request, 2048);
  const result = await signIn(env, request, key);
  return json(result.account, 200, { 'set-cookie': result.cookie });
}
export async function signIn(env: Env, request: Request, key: unknown) {
  await limit(
    env.LOGIN_LIMIT,
    request.headers.get('cf-connecting-ip') ?? 'local',
  );
  return startSession(
    env,
    `FROM credentials c JOIN members m ON c.member_id=m.id
    JOIN organizations o ON o.id=m.org_id
    WHERE c.digest=? AND c.kind='login' AND c.expires>unixepoch() AND m.disabled=0`,
    [await hash(str(key, 'access key'))],
  );
}
/** Open a session for the one member the eligibility clause selects. */
export async function startSession(
  env: Env,
  eligible: string,
  values: string[],
) {
  const sid = secret('bws_');
  const sessionId = uid();
  const digest = await hash(sid);
  const db = env.DIRECTORY;
  // One transaction, including the eligibility check. A retry after a lost
  // acknowledgement uses the same session and rechecks the member's access even
  // if recovery or an account suspension happened between attempts.
  const statements = [
    db
      .prepare(
        `DELETE FROM credentials WHERE member_id=(SELECT m.id ${eligible}) AND expires<=unixepoch()`,
      )
      .bind(...values),
    db
      .prepare(
        `INSERT INTO credentials (id,member_id,kind,digest,label,writable,expires)
       SELECT ?,m.id,'session',?,'Web',1,? ${eligible}
       ON CONFLICT(id) DO NOTHING`,
      )
      .bind(sessionId, digest, now() + month, ...values),
    db
      .prepare(
        `SELECT m.id,m.name,m.role,o.id AS orgId,o.name AS orgName ${eligible}
       AND EXISTS (SELECT 1 FROM credentials s WHERE s.id=? AND s.member_id=m.id
       AND s.digest=? AND s.kind='session' AND s.expires>unixepoch())`,
      )
      .bind(...values, sessionId, digest),
  ];
  for (let attempt = 0; ; attempt++) {
    try {
      const [, , verified] = await db.batch<Account>(statements);
      const caller = verified?.results[0];
      requireThat(caller, 401, 'Sign in again or request a fresh access key.');
      return { account: caller, cookie: cookie(sid, month) };
    } catch (error) {
      if (!transientDirectoryError(error)) throw error;
      console.warn(
        attempt
          ? 'Sign-in exhausted storage retry'
          : 'Sign-in retrying storage',
      );
      if (attempt)
        throw new Problem(
          503,
          'Sign-in is temporarily unavailable. Try again shortly.',
        );
      await new Promise((resolve) =>
        setTimeout(resolve, 50 + Math.random() * 100),
      );
    }
  }
}
function transientDirectoryError(error: unknown) {
  if (!(error instanceof Error) || error instanceof Problem) return false;
  const cause =
    error.cause instanceof Error ? error.cause.message : error.cause;
  // D1's documented retryable storage and transport failures only.
  return /Network connection lost|storage caused object to be reset|reset because its code was updated/.test(
    error.message + ' ' + (typeof cause === 'string' ? cause : ''),
  );
}
export async function checkProject(
  env: Env,
  actor: Actor,
  projectId: string,
  upload = false,
) {
  requireThat(
    !actor.projectId || actor.projectId === projectId,
    403,
    'Connection is scoped to a different project',
  );
  // The credential lookup already proved the project is published in this
  // organization. No cached authorizations. A queued write still checks
  // membership again inside its room after waiting for earlier writers.
  if (actor.projectId === projectId && actor.scopedLinks != null)
    return { linked: actor.scopedLinks };
  const result = await env.DIRECTORY.prepare(
    `SELECT EXISTS (SELECT 1 FROM assets WHERE project_id=projects.id AND source_project_id IS NOT NULL) AS linked
     FROM projects WHERE id=? AND org_id=? AND ((ready=1 AND ?) OR (ready=0 AND revision=-1 AND creator=?))`,
  )
    .bind(
      projectId,
      actor.orgId,
      // A link for importing can only reach its member's unpublished imports.
      actor.upload ? 0 : 1,
      upload && (actor.kind === 'session' || actor.upload) ? actor.id : null,
    )
    .first<{ linked: number }>();
  requireThat(result, 404, 'Project not found');
  return result;
}
/** Recheck inside the mutation queue. A request may have waited behind other writers. */
export async function checkWriter(
  env: Env,
  actor: Actor,
  projectId: string,
  scope: 'live' | 'draft' = 'live',
) {
  requireWrite(actor, scope);
  const valid = await env.DIRECTORY.prepare(
    `SELECT 1 FROM credentials c JOIN members m ON m.id=c.member_id
    JOIN projects p ON p.org_id=m.org_id
    WHERE p.id=? AND p.ready=1 AND m.org_id=? AND m.id=? AND c.id=? AND m.disabled=0 AND m.role!='viewer'
    AND c.writable=? AND c.compute_only=0 AND (c.project_id IS NULL OR c.project_id=p.id) AND c.expires>unixepoch()`,
  )
    .bind(projectId, actor.orgId, actor.id, actor.key, actor.draftOnly ? 2 : 1)
    .first();
  requireThat(valid, 403, 'Write access is no longer available');
}
/** An activity request can have been asleep when membership was revoked. */
export async function checkReader(env: Env, actor: Actor, projectId: string) {
  const valid = await env.DIRECTORY.prepare(
    `SELECT 1 FROM credentials c JOIN members m ON m.id=c.member_id
    JOIN projects p ON p.org_id=m.org_id
    WHERE p.id=? AND p.ready=1 AND m.org_id=? AND m.id=? AND c.id=? AND m.disabled=0 AND c.compute_only=0
    AND (c.project_id IS NULL OR c.project_id=p.id) AND c.expires>unixepoch()`,
  )
    .bind(projectId, actor.orgId, actor.id, actor.key)
    .first();
  requireThat(valid, 403, 'This connection no longer has project access');
}
export function listProjects(
  env: Env,
  actor: Actor,
  page?: { offset: number; limit: number; search: string },
) {
  return env.DIRECTORY.prepare(
    `SELECT id,name,revision,updated FROM projects
    WHERE org_id=? AND ready=1 AND (? IS NULL OR id=?)
    AND (?='' OR instr(lower(name),lower(?))>0)
    ORDER BY updated DESC,name,id LIMIT ? OFFSET ?`,
  )
    .bind(
      actor.orgId,
      actor.projectId,
      actor.projectId,
      page?.search ?? '',
      page?.search ?? '',
      page?.limit ?? -1,
      page?.offset ?? 0,
    )
    .all<ProjectInfo>()
    .then((r) => r.results);
}
async function uniqueEmail<T>(write: Promise<T>) {
  try {
    return await write;
  } catch (error) {
    if (error instanceof Error && /UNIQUE.*members\.email/.test(error.message))
      throw new Problem(409, 'A Bluewing member already uses this email.');
    throw error;
  }
}
async function directory(env: Env, actor: Actor): Promise<Directory> {
  const [projects, trashed, members, connections, storage, usage] =
    await Promise.all([
      listProjects(env, actor),
      listTrash(env, actor),
      env.DIRECTORY.prepare(
        'SELECT id,name,role,email FROM members WHERE org_id=? AND disabled=0 ORDER BY created',
      )
        .bind(actor.orgId)
        .all<Member>(),
      env.DIRECTORY.prepare(
        "SELECT id,kind,label,project_id AS projectId,writable,compute_only AS computeOnly,no_cloud_jobs AS noCloudJobs,expires FROM credentials WHERE member_id=? AND parent_id IS NULL AND kind IN ('token','grant') AND expires>unixepoch() ORDER BY created DESC",
      )
        .bind(actor.id)
        .all<Connection>(),
      // Bind the organization in the view too, or SQLite totals every file.
      env.DIRECTORY.prepare(
        `SELECT o.storage_limit AS "limit",(SELECT COALESCE(sum(bytes),0) FROM stored_bytes WHERE org_id=?1) AS bytes FROM organizations o WHERE o.id=?1`,
      )
        .bind(actor.orgId)
        .first<Directory['storage']>(),
      allowance(env, actor),
    ]);
  requireThat(storage, 404, 'Organization not found');
  return {
    user: account(actor),
    projects,
    trashed,
    members: members.results,
    connections: connections.results,
    storage,
    allowance: usage,
    emailSignIn: emailSignIn(env, actor.orgId),
  };
}
export async function issueAccess(
  env: Env,
  actor: Actor,
  kind: 'token' | 'grant',
  label: string,
  projectId: string | null,
  writable: boolean,
  computeOnly = false,
  draftOnly = false,
  noCloudJobs = false,
) {
  requireThat(
    !computeOnly || !noCloudJobs,
    400,
    'Team helpers already run on a device.',
  );
  requireThat(
    !draftOnly || (!computeOnly && !writable),
    400,
    'Choose only one permission for the connection',
  );
  if (computeOnly)
    requireThat(
      actor.role === 'owner' && kind === 'token' && projectId && !writable,
      403,
      'Only owners can create a read-only team helper key for one project',
    );
  if (projectId) await checkProject(env, actor, projectId);
  if (writable || draftOnly) requireWrite(actor);
  const credential = uid();
  const token = kind === 'token' ? secret(computeOnly ? 'bwc_' : 'bwm_') : null;
  const issued = await env.DIRECTORY.prepare(
    `INSERT INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,compute_only,no_cloud_jobs)
     SELECT ?,member_id,?,?,?,?,?,?,?,? FROM credentials
     WHERE id=? AND member_id=? AND kind='session' AND expires>unixepoch()`,
  )
    .bind(
      credential,
      kind,
      token ? await hash(token) : null,
      label,
      projectId,
      draftOnly ? 2 : writable ? 1 : 0,
      now() + 3 * month,
      computeOnly ? 1 : 0,
      noCloudJobs ? 1 : 0,
      actor.key,
      actor.id,
    )
    .run();
  requireThat(
    issued.meta.changes === 1,
    401,
    'Sign in again to issue a connection.',
  );
  return { credential, token, noCloudJobs };
}
export async function library(env: Env, actor: Actor) {
  const row = await env.DIRECTORY.prepare(
    'SELECT library FROM organizations WHERE id=?',
  )
    .bind(actor.orgId)
    .first<{ library: string | null }>();
  const value: unknown = row?.library
    ? JSON.parse(row.library)
    : createLibrary();
  validateLibrary(value);
  return value;
}
export async function accountApi(
  env: Env,
  actor: Actor,
  request: Request,
  path: string,
): Promise<Response> {
  const method = request.method;
  if (method === 'PUT' && path === '/api/allowance')
    return json(await configure(env, actor, await body(request, 512)));
  if (method === 'GET' && path === '/api/account')
    return json(await directory(env, actor));
  if (method === 'POST' && path === '/api/logout') {
    await env.DIRECTORY.prepare('DELETE FROM credentials WHERE id=?')
      .bind(actor.key)
      .run();
    return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  }
  if (method === 'POST' && path === '/api/connections') {
    const value = await body(request, 2048);
    requireThat(
      value.noCloudJobs === undefined || typeof value.noCloudJobs === 'boolean',
      400,
      'Choose whether to block hosted render and calculation jobs.',
    );
    const result = await issueAccess(
      env,
      actor,
      'token',
      str(value.label, 'label', 80),
      value.projectId ? id(value.projectId) : null,
      value.writable === true,
      value.computeOnly === true,
      value.draftOnly === true,
      value.noCloudJobs === true,
    );
    return json(result, 201);
  }
  if (method === 'DELETE' && path.startsWith('/api/connections/')) {
    await env.DIRECTORY.prepare(
      "DELETE FROM credentials WHERE id=? AND member_id=? AND kind IN ('token','grant')",
    )
      .bind(id(path.slice('/api/connections/'.length)), actor.id)
      .run();
    return json({ ok: true });
  }
  if (method === 'GET' && path === '/api/library')
    return json(await library(env, actor));
  if (method === 'PUT' && path === '/api/library') {
    requireWrite(actor);
    const value = await body(request, 1500000);
    try {
      validateLibrary(value);
    } catch {
      throw new Problem(400, 'Invalid assembly library');
    }
    const changed = await env.DIRECTORY.prepare(
      'UPDATE organizations SET library=?,library_revision=? WHERE id=? AND library_revision=?',
    )
      .bind(
        JSON.stringify(value),
        value.revision,
        actor.orgId,
        value.revision - 1,
      )
      .run();
    requireThat(
      changed.meta.changes === 1,
      409,
      'Library changed. Refresh and retry.',
    );
    return json({ ok: true });
  }
  if (path.startsWith('/api/members')) {
    requireThat(actor.role === 'owner', 403, 'Owner access required');
    if (method === 'POST' && path === '/api/members') {
      const value = await body(request, 2048);
      const member = uid();
      const address = value.email ? email(value.email) : null;
      requireThat(
        !address || emailSignIn(env, actor.orgId),
        400,
        'Email sign-in is not set up.',
      );
      // A member with an email signs in with it. Others get a private key.
      const key = address ? null : secret('bwl_');
      const role = value.role;
      requireThat(
        role === 'editor' || role === 'viewer',
        400,
        'Choose editor or viewer',
      );
      await uniqueEmail(
        env.DIRECTORY.batch([
          env.DIRECTORY.prepare(
            'INSERT INTO members(id,org_id,name,role,email) VALUES(?,?,?,?,?)',
          ).bind(
            member,
            actor.orgId,
            str(value.name, 'name', 80),
            role,
            address,
          ),
          ...(key
            ? [
                env.DIRECTORY.prepare(
                  "INSERT INTO credentials(id,member_id,kind,digest,label,expires) VALUES(?,?,'login',?,'Sign in',?)",
                ).bind(uid(), member, await hash(key), now() + 12 * month),
              ]
            : []),
        ]),
      );
      return json({ key }, 201);
    }
    if (method === 'PUT' && path.startsWith('/api/members/')) {
      const value = await body(request, 2048);
      const member = id(path.slice('/api/members/'.length));
      const address = value.email ? email(value.email) : null;
      requireThat(
        !address || emailSignIn(env, actor.orgId),
        400,
        'Email sign-in is not set up.',
      );
      const found = await env.DIRECTORY.prepare(
        `SELECT EXISTS(SELECT 1 FROM credentials WHERE member_id=m.id AND kind='login' AND expires>unixepoch()) AS keyed
         FROM members m WHERE id=? AND org_id=? AND disabled=0`,
      )
        .bind(member, actor.orgId)
        .first<{ keyed: number }>();
      requireThat(found, 404, 'Member not found');
      requireThat(
        address || found.keyed,
        409,
        'This member has no access key, so they need a sign-in email.',
      );
      // Whoever used the old email may not be this member. End the access it
      // opened, except the session making this change. Keys an owner issued stay.
      await uniqueEmail(
        env.DIRECTORY.batch([
          env.DIRECTORY.prepare(
            `DELETE FROM credentials WHERE kind!='login' AND id!=? AND member_id=(
             SELECT id FROM members WHERE id=? AND org_id=? AND email IS NOT NULL AND email IS NOT ?)`,
          ).bind(actor.key, member, actor.orgId, address),
          env.DIRECTORY.prepare(
            'UPDATE members SET email=? WHERE id=? AND org_id=? AND disabled=0',
          ).bind(address, member, actor.orgId),
        ]),
      );
      return json({ ok: true });
    }
    if (method === 'DELETE' && path.startsWith('/api/members/')) {
      const member = id(path.slice('/api/members/'.length));
      await env.DIRECTORY.batch([
        env.DIRECTORY.prepare(
          "UPDATE members SET disabled=1 WHERE org_id=? AND id=? AND role!='owner'",
        ).bind(actor.orgId, member),
        env.DIRECTORY.prepare(
          'DELETE FROM credentials WHERE member_id IN (SELECT id FROM members WHERE id=? AND org_id=? AND disabled=1)',
        ).bind(member, actor.orgId),
      ]);
      return json({ ok: true });
    }
  }
  throw new Problem(404, 'Route not found');
}
