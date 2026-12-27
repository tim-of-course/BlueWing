import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { fits } from './review-actions';
import { workspaceTab } from './workspace-actions';
import { apiVersion, type Directory } from '../../src/cloud/protocol';

// Leave both forms, their redirects and their Origin headers to the browser.
// Only the third-party application's loopback callback is a test double.
test('OAuth browser sign-in, denial, approval and PKCE token exchange', async ({
  page,
  baseURL,
}) => {
  const origin = new URL(String(baseURL)).origin;
  const run = randomUUID();
  const path = '/return/' + run;
  let callback: URL | undefined, referer: string | undefined;
  const receiver = createServer((req, res) => {
    const incoming = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || incoming.pathname !== path) {
      res.writeHead(404).end();
      return;
    }
    callback = incoming;
    referer = req.headers.referer;
    res
      .writeHead(200, {
        'content-type': 'text/plain',
        'cache-control': 'no-store',
      })
      .end('Back in the test client');
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const label = 'Browser consent ' + run;
  const rpc = origin + '/mcp';
  const api = page.request;
  // Use the browser's cookie jar for the first-party API too. The Node
  // request client handles Secure cookies on HTTP loopback differently.
  const member = await page.context().newPage();
  const session = (path: string, method = 'GET', body?: object) =>
    member.evaluate(
      async ({ path, method, body, version }) => {
        const response = await fetch(path, {
          method,
          headers: {
            'x-bluewing-api': version,
            'content-type': 'application/json',
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return {
          status: response.status,
          directory:
            path === '/api/account' && response.ok
              ? ((await response.json()) as Directory)
              : null,
        };
      },
      { path, method, body, version: apiVersion },
    );
  const account = async () => {
    const { status, directory } = await session('/api/account');
    expect(status).toBe(200);
    if (!directory) throw new Error('No directory');
    return directory;
  };
  try {
    await member.goto('/api/version');
    const address = receiver.address();
    if (!address || typeof address === 'string')
      throw new Error('Need a loopback port');
    const redirect = 'http://127.0.0.1:' + String(address.port) + path;
    const registration = await api.post('/oauth/register', {
      data: {
        client_name: label,
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        response_types: ['code'],
        grant_types: ['authorization_code', 'refresh_token'],
      },
    });
    expect(registration.status()).toBe(201);
    const { client_id: clientId } = (await registration.json()) as {
      client_id: string;
    };
    const authorize = async () => {
      const verifier = randomBytes(48).toString('base64url');
      const state = randomUUID();
      const url = new URL('/authorize', origin);
      url.search = new URLSearchParams({
        state,
        client_id: clientId,
        redirect_uri: redirect,
        resource: rpc,
        response_type: 'code',
        scope: 'bluewing offline_access',
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
      }).toString();
      const pageResponse = await page.goto(url.href);
      expect(pageResponse?.status()).toBe(200);
      return { state, verifier };
    };
    const submit = async (name: string, status: number) => {
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' &&
          new URL(r.url()).pathname === '/authorize',
      );
      await page.getByRole('button', { name, exact: true }).click();
      const reply = await response;
      expect({
        origin: await reply.request().headerValue('origin'),
        status: reply.status(),
      }).toEqual({ origin, status });
    };
    const denied = await authorize();
    const key = await readFile(
      origin.startsWith('https:')
        ? 'output/test-owner.txt'
        : 'output/local-owner.txt',
      'utf8',
    );
    await page.getByLabel('Access key').fill(key.trim());
    await submit('Continue', 303);
    const select = page.getByRole('combobox', { name: 'Share', exact: true });
    await expect(select).toBeVisible();
    await select.selectOption('*');
    await submit('Deny', 302);
    await expect(page.getByText('Back in the test client')).toBeVisible();
    expect(callback?.searchParams.get('state')).toBe(denied.state);
    expect(callback?.searchParams.get('error')).toBe('access_denied');
    expect(callback?.searchParams.has('code')).toBe(false);
    expect(referer).toBeUndefined();
    expect(
      (await account()).connections.some((c) => c.label.startsWith(label)),
    ).toBe(false);
    // Begin with only a signed-in workspace. No project, key or tool
    // configuration is supplied to the setup panel by the test.
    await member.goto('/');
    const button = (name: string) =>
      member.getByRole('button', { name, exact: true });
    const capture = async (name: string) => {
      if (
        process.env.BLUEWING_SCREENSHOTS === '1' &&
        origin.startsWith('http:') &&
        member.context().browser()?.browserType().name() === 'chromium'
      ) {
        await member.screenshot({
          path: 'tmp/setup-' + name + '.png',
          animations: 'disabled',
        });
      }
    };
    const launch = member.getByRole('button', { name: /Start with Wingman/ });
    await expect(launch).toBeInViewport();
    await capture('start');
    await member.setViewportSize({ width: 360, height: 640 });
    await expect(launch).toBeInViewport();
    await fits(member, '.wingman-start');
    await launch.click();
    await member.setViewportSize({ width: 1280, height: 720 });
    const setup = member.getByRole('dialog', { name: 'Set up Wingman' });
    if ((await account()).projects.length)
      await setup.getByRole('combobox').selectOption('');
    const name = 'Wingman trial ' + run.slice(0, 8);
    await setup.getByLabel('New project name').fill(name);
    await button('Create and continue').click();
    await expect(setup.getByLabel('URL')).toHaveValue(rpc);
    const project = (await account()).projects.find((p) => p.name === name);
    if (!project) throw new Error('No test project');
    await setup.getByText('View prompt').click();
    await expect(setup.getByLabel('prompt')).toHaveValue(
      new RegExp(project.id + '.*wingman_read.*wingman_send'),
    );
    await expect(setup).toContainText('Propose changes');
    await setup.getByText('View prompt').click();
    await capture('apps');
    await member.setViewportSize({ width: 360, height: 740 });
    await fits(member, '.wingman-setup');
    await capture('mobile');
    await button('Claude').click();
    await expect(
      setup.getByRole('link', { name: /Claude Connectors/ }),
    ).toBeVisible();
    await button('Other app').click();
    await member.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined });
    });
    await button('Copy prompt').click();
    await expect(setup.getByLabel('prompt')).toBeFocused();
    await expect(setup.getByRole('status')).toContainText('Copy command');
    await button('Open Wingman').click();
    await expect(workspaceTab(member, 'wingman')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await member
      .getByLabel('Message', { exact: true })
      .fill('Can you hear me?');
    await button('Send').click();
    await expect(member.getByRole('log')).toContainText('Can you hear me?');
    await member
      .getByRole('log')
      .getByRole('button', { name: 'Connect AI app' })
      .click();
    await expect(setup.getByLabel('URL')).toHaveValue(rpc);
    const approved = await authorize();
    await select.selectOption(project.id);
    await page
      .getByRole('combobox', { name: 'Access', exact: true })
      .selectOption('draft');
    await page.getByRole('checkbox').check();
    await submit('Allow', 302);
    await expect(page.getByText('Back in the test client')).toBeVisible();
    expect(callback?.searchParams.get('state')).toBe(approved.state);
    expect(referer).toBeUndefined();
    const code = callback?.searchParams.get('code');
    if (!code) throw new Error('Approval did not issue an authorization code');
    const token = await api.post('/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        redirect_uri: redirect,
        code,
        code_verifier: approved.verifier,
        resource: rpc,
        client_id: clientId,
      },
    });
    expect(token.status()).toBe(200);
    const grant = (await account()).connections.find((c) =>
      c.label.startsWith(label),
    );
    expect(grant).toMatchObject({
      kind: 'grant',
      projectId: project.id,
      writable: 2,
      noCloudJobs: 1,
    });
    const { access_token: bearer } = (await token.json()) as {
      access_token: string;
    };
    const headers = {
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + bearer,
      'mcp-protocol-version': '2025-11-25',
    };
    const tools = await api.post('/mcp', {
      headers,
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(tools.status()).toBe(200);
    const catalog = await tools.text();
    expect(catalog.includes('"work_edit"')).toBe(true);
    expect(catalog.includes('"work_submit"')).toBe(false);
    const call = async (name: string, args: object) => {
      const response = await api.post('/mcp', {
        headers,
        data: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name, arguments: { projectId: project.id, ...args } },
        },
      });
      expect(response.status()).toBe(200);
      return response.text();
    };
    expect(await call('wingman_read', {})).toContain('Can you hear me?');
    await expect(setup.getByText('New reply in Wingman')).toBeHidden();
    await call('wingman_send', {
      operationId: randomUUID(),
      text: 'Hello from the test client',
    });
    await member.bringToFront();
    await expect(setup.getByText('New reply in Wingman')).toBeVisible();
    await button('Open Wingman').click();
    await expect(member.getByRole('log')).toContainText(
      'Hello from the test client',
    );
    await button('Wingman options').click();
    await member.getByRole('menuitem', { name: 'Connect AI app' }).click();
    await expect(setup.getByLabel('URL')).toHaveValue(rpc);
    await button('Close').click();
    await member.setViewportSize({ width: 1280, height: 720 });
    await button('Project menu').click();
    await member.locator('.project-menu').getByText('Connect AI app').click();
    await expect(setup.getByLabel('URL')).toHaveValue(rpc);
    await button('Open Wingman').click();
    await expect(member.getByRole('log')).toContainText(
      'Hello from the test client',
    );
  } finally {
    receiver.close();
    receiver.closeAllConnections();
    // Only retire grants created by this particular test client.
    const { directory } = await session('/api/account');
    if (directory) {
      const grants = directory.connections;
      for (const grant of grants.filter(
        (c) => c.kind === 'grant' && c.label.startsWith(label),
      ))
        expect(
          (await session('/api/connections/' + grant.id, 'DELETE')).status,
        ).toBe(200);
      await session('/api/logout', 'POST');
    }
  }
});
