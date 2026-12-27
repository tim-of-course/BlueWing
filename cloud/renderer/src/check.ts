import type { Server } from 'node:http';
import { Buffer } from 'node:buffer';

export class CheckFailure extends Error {}
interface Reply {
  id: number;
  result?: {
    isError?: boolean;
    content?: { text?: string; data?: string; mimeType?: string }[];
  };
}
interface Info {
  projectId: string;
  revision: number;
  sheets?: { id: string; width: number; height: number }[];
  source?: string;
  width?: number;
  height?: number;
}

// One-shot diagnostic for the two paths a user can connect. Deliberately
// exercise the actual stateless MCP exchange including bearer authorization.
// Never print plan data, tokens or arbitrary text from the deployment.
export async function checkDevice(
  server: Server,
  origin: string,
  projectId: string,
  token: string,
) {
  const bound = server.address();
  if (!bound || typeof bound === 'string')
    throw new CheckFailure('Local port unavailable. Check --listen.');
  const local = 'http://127.0.0.1:' + String(bound.port);
  let sequence = 0;
  async function call(
    base: string,
    name: 'project_read' | 'sheet_render',
    args: Record<string, unknown>,
  ) {
    const id = ++sequence;
    const started = Date.now();
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: { projectId, ...args } },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (response.status === 401 || response.status === 403)
      throw new CheckFailure(
        'Use a personal MCP key restricted to this project.',
      );
    if (!response.ok)
      throw new CheckFailure(
        'MCP returned HTTP ' + String(response.status) + '.',
      );
    const body = await response.text();
    const lines = response.headers
      .get('content-type')
      ?.startsWith('text/event-stream')
      ? body
          .split('\n')
          .filter((s) => s.startsWith('data:'))
          .map((s) => s.slice(5).trim())
          .filter(Boolean)
      : [body];
    const result = lines
      .map((s) => JSON.parse(s) as Reply)
      .find((r) => r.id === id)?.result;
    const item = result?.content?.[0];
    if (!result || result.isError || !item?.text)
      throw new CheckFailure(
        name +
          ' failed. Check access, agent pause, and whether the plan changed. Retry with a helper slot available.',
      );
    const meta = JSON.parse(item.text) as Info;
    if (meta.projectId !== projectId || !Number.isSafeInteger(meta.revision))
      throw new CheckFailure('Unexpected project or revision.');
    return { meta, image: result.content?.[1], ms: Date.now() - started };
  }
  const {
    meta: { sheets, revision },
  } = await call(local, 'project_read', { limit: 1 });
  const sheet = sheets?.[0];
  if (!sheet)
    throw new CheckFailure(
      'Connected. Import a PDF before checking device rendering.',
    );
  const { id: sheetId, width, height } = sheet;
  const detail = {
    x: width / 4,
    y: height / 4,
    width: width / 2,
    height: height / 2,
  };
  async function crop(base: string, label: string, bounds?: typeof detail) {
    const { meta, image, ms } = await call(base, 'sheet_render', {
      revision,
      compute: 'device',
      regions: [{ sheetId, mode: 'plan', bounds, maxDimension: 512 }],
    });
    const localRequest = base === local;
    if (
      meta.revision !== revision ||
      (localRequest
        ? meta.source !== 'local'
        : meta.source !== 'helper' && meta.source !== 'web')
    )
      throw new CheckFailure(
        'The device did not answer at the requested revision.',
      );
    const bytes = Buffer.from(image?.data ?? '', 'base64');
    if (
      image?.mimeType !== 'image/png' ||
      bytes.length < 24 ||
      !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      bytes.readUInt32BE(16) !== meta.width ||
      bytes.readUInt32BE(20) !== meta.height
    )
      throw new CheckFailure('Unexpected crop or image dimensions.');
    console.log(label, 'via', meta.source, 'in', ms, 'ms');
  }
  await Promise.all([
    crop(local, 'Local page'),
    crop(local, 'Local detail', detail),
  ]);
  await crop(origin, 'Remote MCP detail', detail);
  console.log(
    'Device check passed at revision',
    revision,
    'with no hosted renders. Run without --check to stay connected.',
  );
}
