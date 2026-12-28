import { afterEach, test } from 'bun:test';
import assert from 'node:assert/strict';
import { accountApi } from '../src/access.ts';
import { callback, identityApi } from '../src/identity.ts';
import { directory, send } from './directory.mjs';

const origin = 'https://bluewing.test';
const vars = {
  WORKOS_CLIENT_ID: 'client_test',
  WORKOS_API_KEY: 'secret_test',
  POCKETBASE_URL: 'https://pocketbase.test/',
  POCKETBASE_ORG: 'ours',
};
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
function reply(status, data) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    if (status instanceof Error) throw status;
    return Response.json(data, { status });
  };
  return calls;
}
const start = async (env, back = '/') => {
  const url = new URL(
    '/api/sign-in/workos?return=' + encodeURIComponent(back),
    origin,
  );
  const response = await identityApi(env, new Request(url), url);
  return {
    location: new URL(response.headers.get('location')),
    cookie: response.headers.get('set-cookie').split(';')[0],
  };
};
const finish = (env, cookie, state) => {
  const url = new URL('/auth/callback', origin);
  url.search = new URLSearchParams({ code: 'one-time', state }).toString();
  return callback(env, new Request(url, { headers: { cookie } }), url);
};
const sessions = (db) =>
  db
    .query("SELECT member_id AS id FROM credentials WHERE kind='session'")
    .all();
const user = (email, email_verified = true) => ({
  user: { email, email_verified },
});

test('a verified WorkOS email opens its own membership and returns to the page', async () => {
  const { db, env } = directory(vars);
  const { location, cookie } = await start(env, '/?project=abc');
  assert.equal(location.searchParams.get('provider'), 'authkit');
  assert.equal(
    location.searchParams.get('redirect_uri'),
    origin + '/auth/callback',
  );
  assert.doesNotMatch(location.href, /secret_test/);
  const calls = reply(200, user('Owner@Theirs.test'));
  const done = await finish(env, cookie, location.searchParams.get('state'));
  assert.equal(done.headers.get('location'), origin + '/?project=abc');
  assert.match(done.headers.get('set-cookie'), /__Host-bluewing=bws_/);
  assert.equal(calls[0].body.client_secret, 'secret_test');
  assert.deepEqual(sessions(db), [{ id: 'other' }]);
});
test('connecting an AI app resumes its whole request after sign-in', async () => {
  const { env } = directory(vars);
  const back =
    '/authorize?client_id=a.b&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fcallback&state=x.y%3D';
  const { location, cookie } = await start(env, back);
  reply(200, user('owner@ours.test'));
  const done = await finish(env, cookie, location.searchParams.get('state'));
  assert.equal(done.headers.get('location'), origin + back);
});
for (const [name, status, data, reason] of [
  ['an unverified email', 200, user('owner@ours.test', false), 'failed'],
  ['an unknown email', 200, user('stranger@ours.test'), 'member'],
  ['a rejected code', 400, { error: 'invalid_grant' }, 'failed'],
  ['a WorkOS outage', 503, {}, 'unavailable'],
  ['a network failure', new Error('offline'), null, 'unavailable'],
])
  test(name + ' never opens a session', async () => {
    const { db, env } = directory(vars);
    const { location, cookie } = await start(env);
    reply(status, data);
    const done = await finish(env, cookie, location.searchParams.get('state'));
    assert.equal(done.headers.get('location'), origin + '/?sign-in=' + reason);
    assert.deepEqual(sessions(db), []);
  });
test('a removed member cannot sign in with a remembered email', async () => {
  const { db, env } = directory(vars);
  db.exec("UPDATE members SET disabled=1 WHERE id='owner'");
  const { location, cookie } = await start(env);
  reply(200, user('owner@ours.test'));
  const done = await finish(env, cookie, location.searchParams.get('state'));
  assert.match(done.headers.get('location'), /sign-in=member$/);
  assert.deepEqual(sessions(db), []);
});
test('a callback this browser did not start is refused before contacting WorkOS', async () => {
  const { db, env } = directory(vars);
  const { location, cookie } = await start(env);
  const calls = reply(200, user('owner@ours.test'));
  await finish(env, '', location.searchParams.get('state'));
  await finish(env, cookie, 'forged');
  await finish(env, '__Host-bluewing-sign-in=', '');
  assert.equal(calls.length, 0);
  assert.deepEqual(sessions(db), []);
});
test('sign-in only ever returns to this site', async () => {
  const { env } = directory(vars);
  for (const back of ['https://evil.test/', '//evil.test', '/\\evil.test'])
    await assert.rejects(start(env, back), { status: 400 });
  const { location, cookie } = await start(env, '/.//evil.test');
  reply(200, user('owner@ours.test'));
  const done = await finish(env, cookie, location.searchParams.get('state'));
  assert.equal(new URL(done.headers.get('location')).origin, origin);
});

const password = (env, email = 'owner@ours.test') => {
  const path = '/api/sign-in/password';
  return identityApi(
    env,
    send('POST', path, { email, password: 'correct' }),
    new URL(path, origin),
  );
};
test('PocketBase passwords open only the organization they back', async () => {
  const { db, env } = directory(vars);
  const calls = reply(200, {
    record: { email: 'owner@ours.test', verified: true },
  });
  const response = await password(env);
  assert.equal((await response.json()).orgId, 'ours');
  assert.equal(
    calls[0].url,
    'https://pocketbase.test/api/collections/users/auth-with-password',
  );
  // Our PocketBase must never vouch for another company's member.
  reply(200, { record: { email: 'owner@theirs.test', verified: true } });
  await assert.rejects(password(env, 'owner@theirs.test'), { status: 403 });
  assert.deepEqual(sessions(db), [{ id: 'owner' }]);
});
test('PocketBase failures are distinct and never open a session', async () => {
  const { db, env } = directory(vars);
  reply(200, { record: { email: 'owner@ours.test', verified: false } });
  await assert.rejects(password(env), { status: 403, message: /Verify/ });
  reply(400, { message: 'Failed to authenticate.' });
  await assert.rejects(password(env), { status: 401 });
  reply(502, null);
  await assert.rejects(password(env), { status: 503 });
  assert.deepEqual(sessions(db), []);
});
test('sign-in methods appear only when configured', async () => {
  const url = new URL('/api/sign-in', origin);
  const options = async (extra) =>
    (await identityApi(directory(extra).env, new Request(url), url)).json();
  assert.deepEqual(await options({}), { sso: false, password: null });
  assert.deepEqual(await options(vars), {
    sso: true,
    password: 'Ours',
  });
  const { env } = directory();
  await assert.rejects(password(env), { status: 404 });
  await assert.rejects(start(env), { status: 404 });
});
test('owners add and correct sign-in emails without exposing other companies', async () => {
  const { db, env, actor } = directory(vars);
  const api = (id, method, path, data) =>
    accountApi(env, actor(id), send(method, path, data), path);
  const added = await api('owner', 'POST', '/api/members', {
    name: 'New',
    role: 'editor',
    email: 'New@Ours.test',
  });
  assert.deepEqual(await added.json(), { key: null });
  assert.equal(
    db
      .query("SELECT count(*) AS n FROM members WHERE email='new@ours.test'")
      .get().n,
    1,
  );
  const keyed = await api('owner', 'POST', '/api/members', {
    name: 'Keyed',
    role: 'viewer',
  });
  assert.match((await keyed.json()).key, /^bwl_/);
  await assert.rejects(
    api('owner', 'PUT', '/api/members/editor', { email: 'owner@theirs.test' }),
    { status: 409 },
  );
  await assert.rejects(
    api('owner', 'PUT', '/api/members/other', { email: 'taken@ours.test' }),
    { status: 404 },
  );
  await assert.rejects(
    api('editor', 'PUT', '/api/members/editor', { email: 'a@ours.test' }),
    { status: 403 },
  );
});
test('replacing an email ends the access the old one opened', async () => {
  const { db, env, actor } = directory(vars);
  const path = '/api/members/owner';
  const put = (data) =>
    accountApi(
      env,
      actor('owner', { key: 'current' }),
      send('PUT', path, data),
      path,
    );
  const kept = () =>
    db
      .query('SELECT id FROM credentials ORDER BY id')
      .all()
      .map((row) => row.id);
  for (const [id, member, kind] of [
    ['agent', 'owner', 'token'],
    ['app', 'owner', 'grant'],
    ['current', 'owner', 'session'],
    ['key', 'owner', 'login'],
    ['old', 'owner', 'session'],
    ['theirs', 'other', 'session'],
  ])
    db.query(
      'INSERT INTO credentials(id,member_id,kind,digest,label,expires) VALUES(?,?,?,?,?,?)',
    ).run(id, member, kind, id, id, 9e9);
  await put({ email: 'owner@ours.test' });
  assert.equal(kept().length, 6);
  // A refused change must not sign anyone out.
  await assert.rejects(put({ email: 'owner@theirs.test' }), { status: 409 });
  assert.equal(kept().length, 6);
  await put({ email: 'right@ours.test' });
  assert.deepEqual(kept(), ['current', 'key', 'theirs']);
});
test('a member always keeps one way to sign in', async () => {
  const { env, actor } = directory(vars);
  const path = '/api/members/owner';
  await assert.rejects(
    accountApi(env, actor('owner'), send('PUT', path, { email: '' }), path),
    { status: 409, message: /no access key/ },
  );
});
test('PocketBase alone offers email sign-in only to its own organization', async () => {
  const { env, actor } = directory({
    POCKETBASE_URL: vars.POCKETBASE_URL,
    POCKETBASE_ORG: 'ours',
  });
  const add = (id) =>
    accountApi(
      env,
      actor(id),
      send('POST', '/api/members', {
        name: 'New',
        role: 'viewer',
        email: id + '-new@site.test',
      }),
      '/api/members',
    );
  assert.equal((await add('owner')).status, 201);
  await assert.rejects(add('other'), { status: 400 });
});
