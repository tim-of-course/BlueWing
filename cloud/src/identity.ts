import type { SignInOptions } from '../../src/cloud/protocol';
import { limit, startSession } from './access';
import { body, json, Problem, requireThat, secret, str } from './common';
import type { Env } from './env';

// Identity services only prove an email address. Bluewing's own membership
// decides the organization and role, and its own session carries the access.
const stateCookie = '__Host-bluewing-sign-in';
const workos = 'https://api.workos.com/user_management/';

const sso = (env: Env) => !!(env.WORKOS_CLIENT_ID && env.WORKOS_API_KEY);
/** Whether this organization's members can sign in with an email. */
export const emailSignIn = (env: Env, organization: string) =>
  sso(env) || (passwordSignIn(env) && env.POCKETBASE_ORG === organization);
const passwordSignIn = (env: Env) =>
  !!(env.POCKETBASE_URL && env.POCKETBASE_ORG);

export function email(value: unknown) {
  const address = str(value, 'email', 254).toLowerCase();
  requireThat(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address), 400, 'Invalid email');
  return address;
}
export async function signInOptions(env: Env): Promise<SignInOptions> {
  const organization = passwordSignIn(env)
    ? await env.DIRECTORY.prepare('SELECT name FROM organizations WHERE id=?')
        .bind(env.POCKETBASE_ORG)
        .first<{ name: string }>()
    : null;
  return {
    sso: sso(env),
    password: organization?.name ?? null,
  };
}
async function member(env: Env, address: string, organization?: string) {
  try {
    return await startSession(
      env,
      `FROM members m JOIN organizations o ON o.id=m.org_id
       WHERE m.email=? AND m.disabled=0${organization ? ' AND m.org_id=?' : ''}`,
      organization ? [address, organization] : [address],
    );
  } catch (error) {
    if (error instanceof Problem && error.status === 401)
      throw new Problem(
        403,
        'No Bluewing member uses this email. Ask your organization owner to add it.',
      );
    throw error;
  }
}
async function post(url: string, input: unknown) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const data: unknown = await response.json().catch(() => null);
    return { status: response.status, data };
  } catch {
    // Never log the request. It holds a password or a client secret.
    return { status: 503, data: null };
  }
}
const unavailable = () =>
  new Problem(503, 'Sign-in is temporarily unavailable. Try again shortly.');
const address = (request: Request) =>
  request.headers.get('cf-connecting-ip') ?? 'local';

/** PocketBase accounts belong to one organization and open only that one. */
export async function passwordLogin(
  env: Env,
  request: Request,
  user: unknown,
  password: unknown,
) {
  requireThat(passwordSignIn(env), 404, 'Password sign-in is not set up');
  await limit(env.LOGIN_LIMIT, address(request));
  const identity = email(user);
  requireThat(
    typeof password === 'string' &&
      password.length > 0 &&
      password.length <= 256,
    401,
    'Email or password not recognized.',
  );
  const { status, data } = await post(
    String(env.POCKETBASE_URL).replace(/\/+$/, '') +
      '/api/collections/users/auth-with-password',
    { identity, password },
  );
  if (status === 429 || status >= 500) throw unavailable();
  const record = (
    data as { record?: { email?: unknown; verified?: unknown } } | null
  )?.record;
  requireThat(
    status === 200 && typeof record?.email === 'string',
    401,
    'Email or password not recognized.',
  );
  // An unverified account could claim an address its holder does not own.
  requireThat(
    record.verified === true,
    403,
    'Verify the email on your account, then sign in again.',
  );
  return member(env, email(record.email), env.POCKETBASE_ORG);
}

function redirect(url: string, ...cookies: string[]) {
  const headers = new Headers({ location: url, 'cache-control': 'no-store' });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
}
const stateValue = (value: string, seconds: number) =>
  `${stateCookie}=${value}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${String(seconds)}`;

async function begin(env: Env, request: Request, url: URL) {
  requireThat(
    env.WORKOS_CLIENT_ID && env.WORKOS_API_KEY,
    404,
    'This sign-in method is not set up',
  );
  await limit(env.LOGIN_LIMIT, address(request));
  const target = new URL(url.searchParams.get('return') ?? '/', url.origin);
  const path = target.pathname + target.search;
  requireThat(
    target.origin === url.origin && path.length <= 2500,
    400,
    'Invalid return address',
  );
  const state = secret('');
  // The hosted page also handles emailed codes, two-step login and company SSO.
  // Asking for a fresh login lets someone switch from an account without access.
  const authorize = new URL(workos + 'authorize');
  authorize.search = new URLSearchParams({
    client_id: env.WORKOS_CLIENT_ID,
    redirect_uri: url.origin + '/auth/callback',
    response_type: 'code',
    provider: 'authkit',
    max_age: '0',
    state,
  }).toString();
  return redirect(
    authorize.href,
    stateValue(state + '.' + encodeURIComponent(path), 600),
  );
}
export async function callback(env: Env, request: Request, url: URL) {
  const clear = stateValue('', 0);
  const fail = (reason: 'failed' | 'member' | 'unavailable') =>
    redirect(url.origin + '/?sign-in=' + reason, clear);
  try {
    await limit(env.LOGIN_LIMIT, address(request));
    // The path after the first dot can itself contain dots.
    const [state, ...rest] =
      request.headers
        .get('cookie')
        ?.split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith(stateCookie + '='))
        ?.slice(stateCookie.length + 1)
        .split('.') ?? [];
    const code = url.searchParams.get('code');
    // The browser that finishes must be the one that started.
    if (!code || !state || state !== url.searchParams.get('state'))
      return fail('failed');
    const { status, data } = await post(workos + 'authenticate', {
      client_id: env.WORKOS_CLIENT_ID,
      client_secret: env.WORKOS_API_KEY,
      grant_type: 'authorization_code',
      code,
    });
    if (status === 429 || status >= 500) return fail('unavailable');
    const user = (
      data as { user?: { email?: unknown; email_verified?: unknown } } | null
    )?.user;
    if (
      status !== 200 ||
      typeof user?.email !== 'string' ||
      user.email_verified !== true
    )
      return fail('failed');
    const { cookie } = await member(env, email(user.email));
    // Absolute, so a path such as //host cannot leave this site.
    return redirect(
      url.origin + decodeURIComponent(rest.join('.') || '/'),
      cookie,
      clear,
    );
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    return fail(
      error.status === 403
        ? 'member'
        : error.status === 429 || error.status >= 500
          ? 'unavailable'
          : 'failed',
    );
  }
}
export async function identityApi(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response> {
  const name = url.pathname.slice('/api/sign-in'.length).replace(/^\//, '');
  if (request.method === 'GET' && !name) return json(await signInOptions(env));
  if (request.method === 'GET' && name === 'workos')
    return begin(env, request, url);
  if (request.method === 'POST' && name === 'password') {
    const input = await body(request, 2048);
    const result = await passwordLogin(
      env,
      request,
      input.email,
      input.password,
    );
    return json(result.account, 200, { 'set-cookie': result.cookie });
  }
  throw new Problem(404, 'Unknown sign-in method');
}
