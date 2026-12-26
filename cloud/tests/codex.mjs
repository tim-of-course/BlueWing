// Optional real client check. Use the installed Codex MCP transport with a
// disposable CODEX_HOME. No model turn, personal config or API key is used.
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import process from 'node:process';
import assert from 'node:assert/strict';
import {
  Pilot,
  edit,
  sheet,
  trace,
  uuid,
  origin,
  openLoopback,
} from './pilot.mjs';

export async function verifyCodex({
  local = false,
  authorize,
  relay = false,
} = {}) {
  assert.ok(!relay || (!local && authorize));
  const user = new Pilot();
  await user.login();
  const { id: projectId } = await user.create(
    'Codex transport ' + uuid().slice(0, 6),
  );
  const asset = uuid();
  await user.upload(projectId, asset);
  const path = '/api/projects/' + projectId;
  await user.api(path + '/edit', 'POST', edit(0, sheet(asset)));
  const access = authorize
    ? null
    : await user.api(
        '/api/connections',
        'POST',
        { projectId, label: 'Codex test transport', draftOnly: true },
        201,
      );
  const root = realpathSync(tmpdir());
  const home = mkdtempSync(join(root, 'bluewing-mcp-'));
  const pending = new Map();
  let completeLogin, deviceKey;
  let child,
    helper,
    seq = 0;
  function rpc(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + ' timed out'));
      }, 45000);
      pending.set(id, (response) => {
        clearTimeout(timer);
        if (response.error)
          reject(
            new Error(
              method +
                ' ' +
                (access
                  ? String(response.error.message)
                      .replaceAll(access.token, '[key]')
                      .slice(0, 280)
                  : 'request failed (' + String(response.error.code) + ')'),
            ),
          );
        else resolve(response.result);
      });
      child.stdin.write(JSON.stringify({ method, id, params }) + '\n');
    });
  }
  try {
    if (local) helper = await openLoopback(projectId, access.token);
    const url = local ? helper.endpoint.href : origin + '/mcp';
    if (relay) {
      // Codex still connects to the public endpoint. A separate read-only
      // helper can accept that member's jobs but cannot publish an edit.
      deviceKey = await user.access(projectId, false);
      helper = await openLoopback(projectId, deviceKey.token);
    }
    writeFileSync(
      join(home, 'config.toml'),
      [
        'mcp_oauth_credentials_store = "file"',
        '[mcp_servers.bluewing]',
        'url = ' + JSON.stringify(url),
        access ? 'bearer_token_env_var = "BLUEWING_MCP_TOKEN"' : '',
        'startup_timeout_sec = 25',
        'tool_timeout_sec = 40',
        '[analytics]',
        'enabled = false',
      ].join('\n'),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(path|pathext|systemroot|windir|temp|tmp|lang|comspec)$/i.test(name),
      ),
    );
    child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
      cwd: home,
      env: {
        ...env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: home,
        ...(access ? { BLUEWING_MCP_TOKEN: access.token } : {}),
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const end = () => {
      completeLogin?.(null);
      for (const resolve of pending.values())
        resolve({ error: { message: 'Codex stopped before replying.' } });
      pending.clear();
    };
    child.once('exit', end);
    child.once('error', end);
    createInterface({ input: child.stdout }).on('line', (line) => {
      const data = JSON.parse(line);
      if (data.method === 'mcpServer/oauthLogin/completed')
        completeLogin?.(data.params);
      if (data.method || !pending.has(data.id)) return;
      pending.get(data.id)(data);
      pending.delete(data.id);
    });
    const info = await rpc('initialize', {
      clientInfo: { name: 'bluewing-verification', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    const start = () =>
      rpc('thread/start', {
        cwd: home,
        ephemeral: true,
        approvalPolicy: 'never',
        sandbox: 'read-only',
      });

    let threadId = (await start()).thread.id;
    if (authorize) {
      const completed = new Promise((resolve) => {
        completeLogin = resolve;
      });
      const { authorizationUrl, loginId } = await rpc('mcpServer/oauth/login', {
        name: 'bluewing',
        threadId,
        // Exercise automatic registration on the hosted service. Local dev
        // can run without an external client metadata document fetch.
        ...(origin.startsWith('http:') ? { clientRegistration: 'dcr' } : {}),
        timeoutSecs: 45,
      });
      const destination = new URL(authorizationUrl);
      assert.equal(destination.origin, origin);
      assert.equal(destination.pathname, '/authorize');
      const redirect = new URL(destination.searchParams.get('redirect_uri'));
      assert.equal(redirect.protocol, 'http:');
      assert.ok(
        ['127.0.0.1', 'localhost', '[::1]'].includes(redirect.hostname),
      );
      await authorize(authorizationUrl, projectId);
      const cancel = setTimeout(() => completeLogin(null), 50000);
      const result = await completed;
      clearTimeout(cancel);
      assert.ok(result, 'No Codex OAuth completion notification');
      assert.equal(result.name, 'bluewing');
      assert.equal(result.loginId, loginId);
      assert.equal(result.success, true, 'Codex could not complete OAuth');
      // Check that a new thread can reload the credentials from this temporary home.
      threadId = (await start()).thread.id;
    }
    const status = await rpc('mcpServerStatus/list', {
      threadId,
      serverName: 'bluewing',
    });
    const entry = status.data.find((s) => s.name === 'bluewing');
    const tools = Object.keys(entry?.tools ?? {});
    if (authorize) assert.equal(entry?.authStatus, 'oAuth');
    console.log(
      'Codex MCP discovery',
      info.userAgent.split(' ')[0],
      tools.length,
      'tools',
      entry?.authStatus,
    );
    assert.ok(
      tools.includes('work_edit') &&
        !tools.includes('project_edit') &&
        !tools.includes('work_submit'),
    );
    const use = async (tool, args = {}) => {
      const result = await rpc('mcpServer/tool/call', {
        threadId,
        server: 'bluewing',
        tool,
        arguments: tool === 'project_list' ? args : { projectId, ...args },
      });
      assert.ok(
        !result.isError,
        tool + ' ' + result.content[0]?.text?.slice(0, 200),
      );
      return result.content.map((block) =>
        block.type === 'text' ? JSON.parse(block.text) : block,
      );
    };
    const [view] = await use('project_read');
    assert.equal(view.revision, 1);
    const [meta, png] = await use('sheet_render', {
      regions: [{ sheetId: 'sheet', maxDimension: 512 }],
      compute: local ? 'device' : relay ? 'auto' : 'cloud',
    });
    assert.equal(png.type, 'image');
    assert.equal(png.mimeType, 'image/png');
    assert.ok(png.data.startsWith('iVBOR'));
    if (local) assert.equal(meta.source, 'local');
    if (relay) {
      assert.equal(meta.source, 'helper');
      const [projects] = await use('project_list');
      assert.equal(projects.cloudJobsAllowed, false);
      const [activity] = await use('activity');
      assert.equal(activity.compute.cloud, 0);
      assert.equal(activity.compute.helper, 1);
    }
    const queue = 'Codex';
    await use('work_start', {
      queue,
      operationId: uuid(),
      agents: [
        { sheetId: 'sheet', takeoffId: 'main', agent: 'QA', scope: 'QA' },
      ],
    });
    const identity = { queue, worker: 'Codex transport' };
    const [claim] = await use('work_next', {
      ...identity,
      operationId: uuid(),
    });
    const { workId, attempt } = claim.assignment;
    const save = {
      ...identity,
      operationId: uuid(),
      takeNext: false,
      report: {
        workId,
        attempt,
        expectedRevision: 0,
        status: 'finish',
        commands: [trace('codex-count', 42)],
      },
    };
    const [checked] = await use('work_next', save);
    assert.equal(checked.saved.status, 'ready');
    assert.deepEqual((await use('work_next', save))[0], checked);
    assert.equal(
      (await use('project_read', { workId }))[0].counts.geometries,
      1,
    );
    assert.equal((await use('project_read'))[0].counts.geometries, 0);
    console.log(
      'Codex',
      meta.source,
      'PNG, private draft, final save, duplicate receipt and unchanged live revision passed.',
    );
  } finally {
    if (child && child.exitCode === null && child.pid) {
      const done = new Promise((resolve) => child.once('close', resolve));
      child.stdin.end();
      const terminate = setTimeout(() => child.kill(), 5000);
      await done;
      clearTimeout(terminate);
    }
    helper?.device.kill();

    if (dirname(home) === root && realpathSync(home) === home)
      await rm(home, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 250,
      });
    if (deviceKey) await user.revoke(deviceKey.credential);
    if (access) await user.revoke(access.credential);
    else {
      // The login is scoped to a fresh random project created by this run.
      const { connections } = await user.api('/api/account');
      for (const grant of connections)
        if (grant.kind === 'grant' && grant.projectId === projectId)
          await user.revoke(grant.id);
    }
    await user.signout();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await verifyCodex({ local: process.argv.includes('--loopback') });
