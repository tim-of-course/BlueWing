import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { DeviceRequest } from '../../../src/cloud/jobs';
import { cacheable } from '../../../src/cloud/pdf-task';
import { isToolProfile } from '../../../src/cloud/tool-profiles';
import {
  formatJobs,
  OutputLimit,
  type OutputBlock,
} from '../../../src/cloud/results';

import type { LocalModels, WireJobs, CachedModel } from './local-models';
interface Connection {
  projectId: string;
  compute: Compute;
  models: LocalModels;
}

type Compute = (request: DeviceRequest) => Promise<Uint8Array>;
const maximum = 1_500_000;
const local = '127.0.0.1';
const timeout = 100_000;
const key = 'bluewing.local/jobs';

function authorized(value: string | undefined, secret: string) {
  const header = Buffer.from(value ?? '');
  const expected = Buffer.from('Bearer ' + secret);
  return header.length === expected.length && timingSafeEqual(header, expected);
}

interface Envelope {
  result?: { _meta?: Record<string, WireJobs>; content?: OutputBlock[] };
}
class Fallback extends Error {
  constructor(
    readonly revision: number,
    readonly snapshot = false,
  ) {
    super('Retry the same revision without a model hint');
  }
}

/** The remote endpoint owns tool schemas, OAuth, access checks and all edits.
 * Only its validated, project-scoped jobs are executable here. Never forward
 * the prepared snapshot to the model, including on failure. */
async function complete(
  text: string,
  { projectId, compute, models }: Connection,
  base?: CachedModel,
) {
  const message = JSON.parse(text) as Envelope;
  const wire = message.result?._meta?.[key];
  if (!wire) return text;
  if (
    (wire.version as unknown) !== 1 ||
    !Array.isArray(wire.jobs) ||
    wire.jobs.length > (wire.search ? 32 : 12) ||
    wire.jobs.some((job) => job.projectId !== projectId)
  )
    throw new Error('Unsupported local job');
  let prepared;
  try {
    prepared = models.resolve(wire, base);
    const result = await formatJobs(prepared, async (job) => {
      const fingerprint = cacheable(job.task)
        ? ''
        : createHash('sha256').update(JSON.stringify(job.task)).digest('hex');
      const output = await compute({
        kind: 'compute',
        jobId: crypto.randomUUID(),
        job,
        fingerprint,
      });
      return { bytes: Uint8Array.from(output).buffer, source: 'local' };
    });
    const extra = message.result?.content ?? [];
    if (wire.claimFirst && extra[0]) {
      result.content.unshift(extra[0]);
      result.content.push(...extra.slice(1));
    } else result.content.push(...extra);
    return JSON.stringify({ ...message, result });
  } catch (error) {
    const limited = error instanceof OutputLimit;
    if (wire.claimFirst) {
      const [receipt, ...rest] = message.result?.content ?? [];
      if (!receipt) throw new Error('Missing claim receipt');
      return JSON.stringify({
        ...message,
        result: {
          content: [
            receipt,
            {
              type: 'text',
              text: JSON.stringify({
                inspectionError:
                  'Local inspection unavailable. Retry sheet_inspect for this assignment.',
                status: limited ? 413 : 503,
              }),
            },
            ...rest,
          ],
        },
      });
    }
    const revision = wire.update?.revision ?? wire.jobs[0]?.revision;
    // A rejected model update needs a fresh snapshot even for device-only jobs.
    if (!prepared && wire.update && base)
      throw new Fallback(wire.update.revision, true);
    if (!limited && !wire.deviceOnly && revision !== undefined)
      throw new Fallback(revision);
    const failure = {
      status: limited ? 413 : 503,
      error: limited
        ? error.message
        : 'Local compute unavailable. Try a smaller job or use cloud compute.',
    };
    return JSON.stringify({
      ...message,
      result: {
        content: [{ type: 'text', text: JSON.stringify(failure) }],
        isError: true,
      },
    });
  }
}
async function completeBody(
  body: string,
  mime: string,
  connection: Connection,
  base?: CachedModel,
) {
  if (!body.trim()) return body;
  if (mime.startsWith('application/json'))
    return complete(body, connection, base);
  if (!mime.startsWith('text/event-stream'))
    throw new Error('Invalid response');
  // Legacy stateless MCP emits one JSON object on each data line.
  const lines = body.split('\n');
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('data:') && line.slice(5).trim())
      lines[i] =
        'data: ' + (await complete(line.slice(5).trim(), connection, base));
  }
  return lines.join('\n');
}

async function serve(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  connection: Connection,
  token: string,
) {
  const { projectId, models } = connection;
  res.setHeader('cache-control', 'no-store');
  const path = req.url ?? '';
  if (
    req.headers.host !== local + ':' + String(req.socket.localPort) ||
    req.headers.origin !== undefined ||
    !(
      path === '/mcp' ||
      (path.startsWith('/mcp?profile=') &&
        isToolProfile(path.slice('/mcp?profile='.length)))
    )
  ) {
    res.writeHead(403).end();
    return;
  }
  if (!authorized(req.headers.authorization, token)) {
    res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  if (
    req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json'
  ) {
    res.writeHead(415).end();
    return;
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const input of req as AsyncIterable<Buffer>) {
    length += input.length;
    if (length > maximum) {
      res.writeHead(413).end();
      return;
    }
    chunks.push(input);
  }
  const body = Buffer.concat(chunks);
  const headers = new Headers({
    'content-type': 'application/json',
    authorization: 'Bearer ' + token,
    accept: req.headers.accept ?? 'application/json, text/event-stream',
    'x-bluewing-local-v1': projectId,
    'x-bluewing-impact-v1': '1',
    'x-bluewing-search-v1': '1',
    'x-bluewing-survey-v1': '1',
    'x-bluewing-members-v1': '1',
    'x-bluewing-members-v2': '1',
    'x-bluewing-claims-v1': '1',
    'x-bluewing-fit-v1': '1',
  });
  for (const [name, value] of Object.entries(req.headers)) {
    if (
      typeof value === 'string' &&
      (name.startsWith('mcp-') || name.startsWith('mcp_'))
    )
      headers.set(name, value);
  }
  const base = models.offer(body.toString('utf8'));
  if (base)
    headers.set(
      'x-bluewing-model-v1',
      base.workId + ':' + String(base.project.revision),
    );
  const relay = async (payload: typeof body | string = body) => {
    const response = await fetch(origin + path, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    const contentType =
      response.headers.get('content-type') ?? 'application/json';
    const data = await response.text();
    const output = response.ok
      ? await completeBody(data, contentType, connection, base)
      : data;
    for (const [name, value] of response.headers)
      if (name.startsWith('mcp-') || name === 'retry-after')
        res.setHeader(name, value);
    res.writeHead(response.status, { 'content-type': contentType });
    res.end(output);
  };
  try {
    await relay();
  } catch (error) {
    if (!(error instanceof Fallback)) throw error;
    // Only prevalidated read jobs can enter this path. Recheck access on retry.
    const call = JSON.parse(body.toString()) as {
      method: string;
      params?: { name: string; arguments?: Record<string, unknown> };
    };
    if (
      call.method !== 'tools/call' ||
      ![
        'sheet_render',
        'sheet_survey',
        'sheet_text',
        'sheet_titles',
        'sheet_find',
        'sheet_search',
        'sheet_lines',
        'sheet_inspect',
        'estimate',
        'construction_render',
        'work_review',
      ].includes(call.params?.name ?? '')
    )
      throw error;
    const args = call.params?.arguments;
    if (
      !args ||
      typeof args !== 'object' ||
      (!error.snapshot && args.compute === 'device')
    )
      throw error;
    if (!error.snapshot) args.compute = 'cloud';
    // The local job was already pinned by the server. A concurrent edit
    // must yield a conflict, never silently move this request to a later head.
    args[
      call.params?.name === 'work_review' ? 'expectedLiveRevision' : 'revision'
    ] = error.revision;
    if (!error.snapshot) headers.delete('x-bluewing-local-v1');
    headers.delete('x-bluewing-model-v1');
    await relay(JSON.stringify(call));
  }
}
export function listen(
  port: number,
  origin: string,
  projectId: string,
  token: string,
  compute: Compute,
  models: LocalModels,
) {
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535)))
    throw new Error('Choose a loopback port from 1024 to 65535.');
  const connection = { projectId, compute, models };
  const server = createServer(
    { headersTimeout: 8000, requestTimeout: 20_000 },
    (req, res) => {
      void serve(req, res, origin, connection, token).catch(() => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
    },
  );
  server.maxConnections = 64;
  server.on('error', () => {
    console.error(
      'Could not bind the loopback MCP port. Choose another --listen port.',
    );
  });
  server.listen(port, local, () => {
    const address = server.address();
    if (address && typeof address === 'object')
      console.log(
        'Local MCP http://127.0.0.1:' + String(address.port) + '/mcp',
      );
  });
  return server;
}
