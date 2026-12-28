import {
  OAuthProvider,
  OAuthError,
  AuthorizationError,
  CimdFetchError,
} from '@cloudflare/workers-oauth-provider';
import {
  authenticate,
  issueAccess,
  limit,
  listProjects,
  sameSite,
  session,
  signIn,
} from './access';
import {
  bytes,
  canWrite,
  failure,
  id,
  Problem,
  requireThat,
  str,
  type Actor,
  type Env,
} from './common';
import { passwordLogin, signInOptions } from './identity';
import { mcp } from './mcp';

const providerNames = {
  microsoft: 'Microsoft',
  google: 'Google',
  apple: 'Apple',
};
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) => '&#' + String(character.charCodeAt(0)) + ';',
  );
function page(content: string, headers = new Headers(), status = 200) {
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'no-store');
  headers.set(
    'content-security-policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  // Preserve Origin on same-origin form POSTs. Omit the referrer at the external callback.
  headers.set('referrer-policy', 'same-origin');
  headers.set('x-frame-options', 'DENY');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect Bluewing</title>
  <style>*{box-sizing:border-box}body{margin:0;display:grid;min-height:100vh;place-items:center;font:15px/1.55 system-ui,sans-serif;color:#182b40;background:#edf2f7}
  main{margin:20px;max-width:470px;border-radius:12px;background:white;border:1px solid #d4dee9;padding:32px;overflow-wrap:anywhere}h1{line-height:1.2;font-size:23px}b{color:#205997}
  input[type=password],input[type=email],select{width:100%;border:1px solid #b8c7d6;border-radius:6px;padding:9px;font:inherit}label{display:block;margin:16px 0}
  button{font:inherit;font-weight:600;background:#17589a;border:0;padding:9px 20px;color:white;border-radius:6px;cursor:pointer}button+button{background:#edf2f7;color:#183854}small{color:#486074}</style>
  </head><body><main><b>Bluewing</b>${content}</main></body></html>`,
    { headers, status },
  );
}
async function prompt(env: Env, request: Request, message = '') {
  const { providers, password } = await signInOptions(env);
  const { pathname, search } = new URL(request.url);
  const back = encodeURIComponent(pathname + search);
  return page(`<h1>Sign in to connect</h1>${message}
    ${providers.map((name) => `<p><a href="/api/sign-in/${name}?return=${back}">Continue with ${providerNames[name]}</a></p>`).join('')}
    ${password ? `<form method="post"><input type="hidden" name="step" value="password"><label>${escape(password)} email<input type="email" name="email" required autocomplete="username"></label><label>Password<input type="password" name="password" required autocomplete="current-password"></label><button>Sign in</button></form><p>Or use a personal access key.</p>` : '<p>Use the personal access key supplied by your Bluewing organization.</p>'}
    <form method="post"><input type="hidden" name="step" value="login"><label>Access key<input type="password" name="key" required autocomplete="current-password"></label><button>Continue</button></form>`);
}
async function authorize(env: Env, req: Request) {
  const oauth = env.OAUTH_PROVIDER;
  if (req.method === 'GET') {
    const auth = await oauth.parseAuthRequest(req);
    requireThat(
      auth.codeChallengeMethod === 'S256' && auth.codeChallenge,
      400,
      'Connect using OAuth with PKCE (S256).',
    );
    const actor = await session(env, req).catch((e: unknown) => {
      if (e instanceof Problem && e.status === 401) return null;
      throw e;
    });
    if (!actor) return prompt(env, req);
    const [details, projects] = await Promise.all([
      oauth.describeConsent(auth),
      listProjects(env, actor),
    ]);
    const consent = await oauth.beginConsent(auth);
    const options = projects
      .map((p) => `<option value="${escape(p.id)}">${escape(p.name)}</option>`)
      .join('');
    return page(
      `<h1>Connect ${escape(details.clientName)}?</h1>
      <p>${details.clientDomain ? 'Published by ' + escape(details.clientDomain) + '.' : 'This app’s name is unverified.'} Access goes to <strong>${escape(details.redirectHost)}</strong>.
      ${details.redirectIsLoopback ? 'Continue only if you just started sign-in from an app on this computer.' : ''}</p>
      <p>Signed in as ${escape(actor.name)} · ${escape(actor.orgName)}</p>
      <form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(consent.handle)}">
        <input type="hidden" name="member" value="${escape(actor.id)}">
        <label>Share<select name="projectId" required>${options || '<option value="" selected disabled>Select access</option>'}<option value="*">All current and future organization projects</option></select></label>
        <p>The app can read estimates, plan images and text, your Wingman messages and attachments in these projects, and the organization’s skills and assembly library. It can request calculations on connected devices or in the cloud.</p>
        ${canWrite(actor) ? '<label>Access<select name="write"><option value="no">Read only</option><option value="draft">Propose changes</option><option value="yes">Edit live projects</option></select></label><p>For Wingman replies, choose Propose changes. The app can send messages and save private drafts. Review drafts in Bluewing before applying them.</p>' : ''}
        <label><input type="checkbox" name="noCloudJobs" value="yes"> Devices and cached results only<br><small>Block new hosted rendering and calculation jobs. Storage and other online services still apply.</small></label>
        <p><small>Requested scopes · ${escape(details.scope.join(', ') || 'Bluewing')}<br>Revoke this connection in Bluewing at any time.</small></p>
        <button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button>
      </form>`,
      consent.headers,
    );
  }
  requireThat(req.method === 'POST', 405, 'Use GET or POST');
  sameSite(req);
  bytes(req, 16384);
  const form = await req.formData();
  const step = form.get('step');
  if (step === 'login' || step === 'password') {
    try {
      const result =
        step === 'password'
          ? await passwordLogin(
              env,
              req,
              form.get('email'),
              form.get('password'),
            )
          : await signIn(env, req, form.get('key'));
      return new Response(null, {
        status: 303,
        headers: {
          location: req.url,
          'set-cookie': result.cookie,
          'cache-control': 'no-store',
        },
      });
    } catch (error) {
      if (error instanceof Problem && [401, 403].includes(error.status))
        return prompt(
          env,
          req,
          `<p>${step === 'login' ? 'Access key not recognized.' : escape(error.message)}</p>`,
        );
      throw error;
    }
  }
  const actor = await session(env, req);
  const handle = str(form.get('handle'), 'approval handle', 1024);
  if (form.get('decision') !== 'approve') {
    const denial = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denial.headers });
  }
  // The provider binds the request to this browser. The organization can
  // change in another tab while the consent form is open in that browser.
  if (form.get('member') !== actor.id)
    return page(
      '<h1>Account changed</h1><p>Restart the connection from the app and check the account before allowing access.</p>',
      undefined,
      409,
    );
  const approved = await oauth.approveConsent(req, handle);
  const auth = approved.request;
  const details = await oauth.describeConsent(auth);
  const project = form.get('projectId');
  requireThat(typeof project === 'string', 400, 'Select a project');
  const writable = form.get('write') === 'yes' && canWrite(actor);
  const label = details.clientName.slice(0, 96) + ' · ' + details.redirectHost;
  const { credential } = await issueAccess(
    env,
    actor,
    'grant',
    label,
    project === '*' ? null : id(project),
    writable,
    false,
    form.get('write') === 'draft',
    form.get('noCloudJobs') === 'yes',
  );
  const { redirectTo } = await oauth.completeAuthorization({
    request: auth,
    userId: actor.id,
    metadata: { label },
    scope: auth.scope,
    props: { credential },
    revokeExistingGrants: false,
  });
  approved.headers.set('location', redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

// A D1 revoke takes effect immediately, even while a token remains in KV.
// Only tear down the corresponding provider grant for this validated token.
async function retireGrant(env: Env, request: Request, credential: string) {
  const token = request.headers
    .get('authorization')
    ?.replace(/^Bearer[\t ]+/i, '');
  if (!token) return;
  const summary = await env.OAUTH_PROVIDER.unwrapToken<{ credential?: string }>(
    token,
  );
  if (summary?.grant.props.credential === credential)
    await env.OAUTH_PROVIDER.revokeGrant(summary.grantId, summary.userId);
}
async function protectedApi(request: Request, env: Env, ctx: ExecutionContext) {
  const props = ctx.props as { credential?: string; external?: Actor };
  try {
    const actor =
      props.external ??
      (await authenticate(env, 'grant', str(props.credential, 'grant')));
    requireThat(!actor.computeOnly, 403, 'A team helper key cannot use MCP');
    await limit(env.API_LIMIT, actor.id);
    return await mcp(env, actor, request, ctx);
  } catch (error) {
    const response = failure(error);
    if (response.status === 401 && !props.external && props.credential) {
      const metadata = new URL(
        '/.well-known/oauth-protected-resource/mcp',
        request.url,
      );
      response.headers.set(
        'WWW-Authenticate',
        'Bearer realm="Bluewing", error="invalid_token", resource_metadata="' +
          metadata.href +
          '"',
      );
      ctx.waitUntil(
        retireGrant(env, request, props.credential).catch(() => {
          console.warn('Provider grant cleanup deferred to refresh.');
        }),
      );
    }
    return response;
  }
}

export function provider(origin: string) {
  const resource = origin + '/mcp';
  return new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: { fetch: protectedApi },
    defaultHandler: {
      async fetch(request, env) {
        if (new URL(request.url).pathname !== '/authorize')
          return new Response(null, { status: 404 });
        try {
          return await authorize(env, request);
        } catch (error) {
          if (error instanceof AuthorizationError && error.redirectTo)
            return Response.redirect(error.redirectTo, 302);
          if (
            error instanceof AuthorizationError ||
            error instanceof CimdFetchError
          )
            return page(
              '<h1>Connection expired or invalid</h1><p>Start again from the app you want to connect.</p>',
              undefined,
              400,
            );
          return failure(error);
        }
      },
    },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    accessTokenTTL: 3600,
    refreshTokenTTL: 90 * 86400,
    clientRegistrationTTL: 90 * 86400,
    scopesSupported: ['bluewing', 'offline_access'],
    requiredScopes: ['bluewing'],
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      resource_name: 'Bluewing',
    },
    clientIdMetadataDocumentEnabled: true,
    allowTokenExchangeGrant: false,
    async tokenExchangeCallback({ env, props, userId }) {
      // Also check clients that refresh first, before making an MCP call.
      // The provider revokes its grant on invalid_grant. A temporary storage
      // failure must not invalidate an otherwise good grant.
      const { credential } = props as { credential?: string };
      if (credential) {
        try {
          const active = await authenticate(env, 'grant', credential);
          if (active.id === userId) return;
        } catch (error) {
          if (!(error instanceof Problem && error.status === 401)) throw error;
        }
      }
      throw new OAuthError('invalid_grant', {
        description: 'Access ended. Connect to Bluewing again.',
      });
    },
    async resolveExternalToken({ env, token }) {
      if (!token.startsWith('bwm_') && !token.startsWith('bww_')) return null;
      try {
        return {
          props: { external: await authenticate(env, 'token', token) },
          audience: resource,
        };
      } catch (error) {
        if (error instanceof Problem && error.status === 401) return null;
        throw error;
      }
    },
  });
}
