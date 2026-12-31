import { Pilot, uuid, call, connect, origin, edit } from './pilot.mjs';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';
import process from 'node:process';

const draft = process.argv.includes('--draft');
const user = new Pilot();
await user.login();
const path = '/api/account';
const before = await user.api(path);
const project = before.projects[0] ?? (await user.create('OAuth test'));
const endpoint = origin + '/mcp';
const req = async (url, init, expected = 200) => {
  const r = await fetch(url, { redirect: 'manual', ...init });
  if (r.status !== expected)
    throw new Error(
      new URL(url).pathname +
        ' ' +
        String(r.status) +
        ' ' +
        new URL(url).pathname ===
        '/oauth/token'
        ? 'Unexpected token response'
        : (await r.text()).slice(0, 200),
    );
  return r;
};
const metadata = await req(endpoint, { method: 'POST' }, 401);
const resourceURL = metadata.headers
  .get('www-authenticate')
  ?.match(/resource_metadata="([^"]+)"/)?.[1];
assert.ok(resourceURL?.startsWith(origin));
const resources = await (await req(resourceURL)).json();
assert.equal(resources.resource, endpoint);
const oauth = await (
  await req(origin + '/.well-known/oauth-authorization-server')
).json();
const redirect = 'http://127.0.0.1:37590/callback';
const registration = await (
  await req(
    oauth.registration_endpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Bluewing test <consent>',
        redirect_uris: [redirect],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    },
    201,
  )
).json();
const verifier = randomBytes(48).toString('base64url');
const state = uuid();
const params = new URLSearchParams({
  client_id: registration.client_id,
  response_type: 'code',
  redirect_uri: redirect,
  state,
  code_challenge_method: 'S256',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  scope: 'bluewing offline_access',
  resource: endpoint,
});
const page = await req(oauth.authorization_endpoint + '?' + String(params), {
  headers: { cookie: user.cookie },
});
const form = await page.text();
const handle = form.match(/name="handle" value="([^"]+)"/)?.[1];
if (!handle) throw new Error('No consent handle on page');
const member = form.match(/name="member" value="([^"]+)"/)?.[1];
assert.equal(member, before.user.id);
assert.match(form, /every project/i);
assert.ok(!form.includes('name="projectId"'));
assert.ok(!form.includes('<consent>'));
assert.ok(form.includes('value="draft"'));
assert.ok(form.includes('name="noCloudJobs"'));
const cookies = page.headers
  .getSetCookie()
  .map((h) => h.split(';')[0])
  .join('; ');
for (const rejected of ['null', 'https://other.invalid']) {
  await req(
    oauth.authorization_endpoint,
    {
      method: 'POST',
      headers: { origin: rejected, cookie: user.cookie + '; ' + cookies },
      body: new URLSearchParams({
        handle,
        member,
        decision: 'approve',
        write: 'yes',
      }),
    },
    403,
  );
}
const changed = await req(
  oauth.authorization_endpoint,
  {
    method: 'POST',
    headers: { origin, cookie: user.cookie + '; ' + cookies },
    body: new URLSearchParams({
      handle,
      member: uuid(),
      decision: 'approve',
      write: 'yes',
    }),
  },
  409,
);
assert.match(await changed.text(), /Account changed/);
const consent = await req(
  oauth.authorization_endpoint,
  {
    method: 'POST',
    headers: { origin, cookie: user.cookie + '; ' + cookies },
    body: new URLSearchParams({
      handle,
      member,
      decision: 'approve',
      write: draft ? 'draft' : 'yes',
      // A consent page from before connections covered every project.
      ...(draft ? { noCloudJobs: 'yes', projectId: project.id } : {}),
    }),
  },
  302,
);
const callback = new URL(consent.headers.get('location'));
assert.equal(callback.searchParams.get('state'), state);
const token = await (
  await req(oauth.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: registration.client_id,
      code: callback.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: endpoint,
    }),
  })
).json();
assert.ok(token.access_token && token.refresh_token);
const client = await connect(token.access_token);
const descriptors = (await client.listTools()).tools;
const profile = descriptors.find((tool) => tool._meta?.['openai/profile']);
assert.ok(profile?.outputSchema);
assert.equal(profile.annotations.readOnlyHint, true);
assert.deepEqual(profile._meta.securitySchemes, [
  { type: 'oauth2', scopes: ['bluewing'] },
]);
const identity = await client.callTool({ name: profile.name, arguments: {} });
assert.deepEqual(identity.structuredContent, {
  id: before.user.id,
  name: before.user.name,
  nickname: before.user.orgName,
});
assert.deepEqual(
  JSON.parse(identity.content[0].text),
  identity.structuredContent,
);
const visible = await call(client, 'project_list');
assert.ok(visible.projects.some((p) => p.id === project.id));
const { projects } = await user.api(path);
const all = draft ? [project] : projects;
assert.equal(visible.projects.length, Math.min(50, all.length));
assert.equal(visible.next, all.length > 50 ? 50 : null);
assert.equal(visible.canEdit, !draft);
assert.equal(visible.cloudJobsAllowed, !draft);
assert.ok(visible.canPropose);
assert.equal(
  descriptors.some((t) => t.name === 'project_edit'),
  !draft,
);
assert.ok(descriptors.some((t) => t.name === 'work_edit'));
for (const name of ['project_create', 'plan_upload', 'project_import'])
  assert.equal(
    descriptors.some((t) => t.name === name),
    !draft,
    name,
  );
const worker = await connect(
  token.access_token,
  new URL(endpoint + '?profile=trace'),
);
try {
  const available = (await worker.listTools()).tools.map((t) => t.name);
  assert.ok(available.includes('work_edit'));
  assert.ok(
    !available.includes('work_submit') && !available.includes('project_edit'),
  );
  assert.equal(
    (await call(worker, 'project_read', { projectId: project.id })).projectId,
    project.id,
  );
} finally {
  await worker.close();
}
console.log(
  'OAuth metadata, dynamic registration, consent, PKCE and access to every project verified.',
);
await client.close();
const refreshed = await (
  await req(oauth.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: registration.client_id,
      refresh_token: token.refresh_token,
      resource: endpoint,
    }),
  })
).json();
const grant = (await user.api(path)).connections.find(
  (c) => c.kind === 'grant' && !before.connections.some((k) => c.id === k.id),
);
assert.ok(grant);
assert.equal(grant.noCloudJobs, Number(draft));
const reconnected = await connect(refreshed.access_token);
assert.deepEqual(
  await call(reconnected, 'get_profile'),
  identity.structuredContent,
);
const resumed = await call(reconnected, 'project_list');
assert.equal(resumed.projects.length, visible.projects.length);
assert.equal(resumed.canEdit, !draft);
assert.equal(resumed.cloudJobsAllowed, !draft);
assert.ok(resumed.canPropose);
await reconnected.close();
await user.revoke(grant.id);
const rpc = {
  method: 'POST',
  headers: {
    authorization: 'Bearer ' + refreshed.access_token,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  },
};
const deniedResource = async () => {
  const revoked = await req(
    endpoint,
    {
      ...rpc,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    },
    401,
  );
  const challenge = revoked.headers.get('www-authenticate') ?? '';
  assert.match(challenge, /Bearer .*error="invalid_token"/);
  assert.equal(
    challenge.match(/resource_metadata="([^"]+)"/)?.[1],
    resourceURL,
  );
};
if (draft) await deniedResource();
const staleRefresh = await req(
  oauth.token_endpoint,
  {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: registration.client_id,
      refresh_token: refreshed.refresh_token,
      resource: endpoint,
    }),
  },
  400,
);
assert.equal((await staleRefresh.json()).error, 'invalid_grant');
if (!draft) await deniedResource();
console.log(
  'Revoked OAuth grant rejected at both the resource and token endpoint.',
);
const login = await user.api(
  '/api/members',
  'POST',
  { name: 'Read-only test', role: 'viewer' },
  201,
);
const viewer = new Pilot();
const person = await viewer.login(login.key);
try {
  await viewer.api('/api/projects/' + project.id);
  await viewer.api(
    '/api/projects/' + project.id + '/edit',
    'POST',
    edit(project.revision, {
      name: 'project.rename',
      payload: { name: 'Viewer' },
    }),
    403,
  );
  await viewer.api(
    '/api/connections',
    'POST',
    { label: 'Example', writable: true },
    403,
  );
  const legacy = await viewer.access(project.id, false);
  await viewer.api(
    '/api/connections',
    'POST',
    { label: 'Proposals', draftOnly: true },
    403,
  );
  const tools = await (
    await req(endpoint, {
      ...rpc,
      headers: {
        ...rpc.headers,
        authorization: 'Bearer ' + legacy.token,
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
  ).text();
  assert.ok(tools.includes('project_read') && !tools.includes('project_edit'));
  await viewer.revoke(legacy.credential);
} finally {
  await user.api('/api/members/' + person.id, 'DELETE');
}
await viewer.api(path, 'GET', undefined, 401);
await user.signout();
console.log(
  'Viewer permissions, previous MCP protocol and session removal verified.',
);
