import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, URL } from 'node:url';
import assert from 'node:assert/strict';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

export const url = new URL(process.env.BLUEWING_URL ?? 'http://127.0.0.1:8797');
export const remote = url.protocol === 'https:';
export const origin = url.origin;
export const deviceScript =
  process.env.BLUEWING_TEST_DEVICE ??
  fileURLToPath(new URL('../renderer/build/device.mjs', import.meta.url));
if (remote && !/^bluewing-pilot\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname))
  throw new Error('Expected the pilot deployment');
if (!remote && !['localhost', '127.0.0.1'].includes(url.hostname))
  throw new Error('Use local development or HTTPS');
export const uuid = randomUUID;
export class Pilot {
  cookie = '';
  async request(path, method = 'GET', data, status = 200, extra = {}) {
    const headers = { origin, 'x-bluewing-api': '1', ...extra };
    if (this.cookie) headers.cookie = this.cookie;
    const init = { method, headers, redirect: 'manual' };
    if (data instanceof Uint8Array) init.body = data;
    else if (data !== undefined) {
      init.body = JSON.stringify(data);
      headers['content-type'] = 'application/json';
    }
    let response = await fetch(origin + path, init);
    // Full local suites may sign in 30 QA identities from one IP in a minute.
    if (response.status === 429 && path === '/api/login' && status === 200) {
      await response.body?.cancel();
      console.log(
        'QA login throttled. Retrying once after the one-minute window.',
      );
      await delay(61_000);
      response = await fetch(origin + path, init);
    }
    if (response.status !== status)
      throw new Error(
        [
          path,
          method,
          response.status,
          (await response.text()).slice(0, 500),
        ].join(' '),
      );
    return response;
  }
  async api(...args) {
    const r = await this.request(...args);
    return r.json();
  }
  async login(
    key = readFileSync(
      new URL(
        remote ? '../../output/test-owner.txt' : '../../output/local-owner.txt',
        import.meta.url,
      ),
      'utf8',
    ).trim(),
  ) {
    const response = await this.request('/api/login', 'POST', { key });
    this.cookie = response.headers.get('set-cookie').split(';')[0];
    return response.json();
  }
  async create(name) {
    return this.api('/api/projects', 'POST', { name, id: uuid() }, 201);
  }
  async upload(
    projectId,
    assetId,
    bytes = readFileSync(
      new URL('../../tests/fixtures/sheet-name-plan.pdf', import.meta.url),
    ),
    name = 'A2.pdf',
  ) {
    const base = '/api/projects/' + projectId + '/assets/' + assetId;
    const { partSize } = await this.api(
      base + '/start',
      'POST',
      { name, bytes: bytes.length },
      201,
    );
    const parts = [];
    for (let i = 0; i < bytes.length; i += partSize) {
      const part = await this.api(
        base + '/' + String(parts.length + 1),
        'PUT',
        bytes.subarray(i, i + partSize),
      );
      parts.push(part);
    }
    await this.api(base + '/complete', 'POST', { parts });
    const preview = await this.request(base, 'GET', undefined, 206, {
      range: 'bytes=0-9',
    });
    assert.deepEqual(
      new Uint8Array(await preview.arrayBuffer()),
      new Uint8Array(bytes.subarray(0, 10)),
    );
    const head = await this.request(base, 'HEAD');
    assert.equal(Number(head.headers.get('content-length')), bytes.length);
    return bytes;
  }
  async access(projectId, writable = true) {
    return this.api(
      '/api/connections',
      'POST',
      { projectId, writable, label: 'Pilot verification' },
      201,
    );
  }
  async revoke(id) {
    await this.api('/api/connections/' + id, 'DELETE');
  }
  async signout() {
    await this.api('/api/logout', 'POST');
    this.cookie = '';
  }
}
export async function openLoopback(
  projectId,
  token,
  options = [],
  measure = false,
) {
  const preload = measure
    ? ['--import', new URL('./device-usage.mjs', import.meta.url).href]
    : [];
  const device = spawn(
    process.execPath,
    [...preload, deviceScript, origin, projectId, '--listen=0', ...options],
    {
      env: { ...process.env, BLUEWING_MCP_TOKEN: token },
      windowsHide: true,
      stdio: measure
        ? ['ignore', 'pipe', 'inherit', 'ipc']
        : ['ignore', 'pipe', 'inherit'],
    },
  );
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Helper timed out')),
        20000,
      );
      device.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Helper exited'));
      });
      let log = '';
      device.stdout.on('data', (chunk) => {
        if (log === null) return;
        log += chunk.toString();
        const endpoint = log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)?.[0];
        if (endpoint && log.includes('is ready')) {
          clearTimeout(timer);
          log = null;
          resolve(new URL(endpoint));
        }
      });
    });
    return { device, endpoint };
  } catch (error) {
    if (device.exitCode === null) device.kill();
    throw error;
  }
}
export async function connect(token, endpoint = new URL('/mcp', url)) {
  if (
    endpoint.origin !== origin &&
    !(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')
  )
    throw new Error('Untrusted MCP test endpoint');
  const client = new Client({ name: 'bluewing-check', version: '1.0' });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
  });
  await client.connect(transport);
  return client;
}
export async function call(client, name, args = {}, error = false) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 120000,
  });
  if (Boolean(result.isError) !== error)
    throw new Error(
      name + ' ' + JSON.stringify(result.content[0]).slice(0, 450),
    );
  const value = JSON.parse(result.content[0].text);
  if (
    ['sheet_render', 'sheet_survey', 'construction_render'].includes(name) &&
    !error
  )
    return {
      meta: value,
      image: result.content[1].data,
      content: result.content,
    };
  return value;
}
export const sheet = (assetId, id = 'sheet') => ({
  name: 'sheet.put',
  payload: {
    id,
    assetId,
    name: 'A2.0 · Floor plan',
    pageIndex: 0,
    width: 612,
    height: 396,
  },
});
export const trace = (id, x = 1) => ({
  name: 'geometry.put',
  payload: {
    id,
    name: 'Count',
    kind: 'count',
    sheetId: 'sheet',
    points: [{ x, y: 12 }],
  },
});
export const edit = (expectedRevision, command, operationId = uuid()) => ({
  ...command,
  expectedRevision,
  operationId,
});
