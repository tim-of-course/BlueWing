import process from 'node:process';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { cacheable, renderIdentity } from '../../../src/cloud/pdf-task';
import { addLine, readLines } from '../../../src/cloud/project-stream';
import { catchUp, type WireChange } from '../../../src/cloud/ownership-delta';
import type { Project } from '../../../src/core/types';
import { heartbeat } from '../../../src/cloud/heartbeat';
import {
  reuseModel,
  type DeviceRequest,
  type PullRequest,
  type ReuseRequest,
  type UpdateRequest,
} from '../../../src/cloud/jobs';
import { LocalModels } from './local-models';
import { Pool } from './pool';
import { Originals } from './originals';
import { listen } from './bridge';
import { checkDevice, CheckFailure } from './check';

const args = process.argv.slice(2);
const [url, projectId, file] = args.filter((arg) => !arg.startsWith('--'));
const listenArg = args.find((arg) => arg.startsWith('--listen='));
const checking = args.includes('--check');
if (!url || !projectId || !/^[a-z0-9][\w.-]*$/i.test(projectId))
  throw new Error(
    'Usage: node build/device.mjs <Bluewing URL> <project ID> [token file]',
  );
const origin = new URL(url);
if (
  origin.protocol !== 'https:' &&
  !(
    origin.protocol === 'http:' &&
    ['localhost', '127.0.0.1'].includes(origin.hostname)
  )
)
  throw new Error('Use the HTTPS Bluewing URL.');
const base = origin.origin + '/api/projects/' + encodeURIComponent(projectId);
const token = file
  ? readFileSync(file, 'utf8').trim()
  : process.env.BLUEWING_MCP_TOKEN;
if (!token || !/^bw[mc]_/.test(token))
  throw new Error(
    'Provide a Bluewing MCP or team helper key using BLUEWING_MCP_TOKEN or a private file.',
  );
if ((listenArg || checking) && token.startsWith('bwc_'))
  throw new Error(
    'Team helpers are outbound only. Remove --listen and --check.',
  );
const headers = { authorization: 'Bearer ' + token };
const concurrency = Math.min(
  4,
  Math.max(1, Math.floor(Number(process.env.BLUEWING_SLOTS) || 2)),
);
const pool = new Pool(concurrency);
const originals = new Originals(args);
const stats = args.includes('--stats');
const sizes = new Map<string, Promise<number>>();
async function sizeOf(path: string) {
  const saved = sizes.get(path);
  if (saved) return saved;
  const reading = fetch(path, {
    method: 'HEAD',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  }).then((reply) => {
    const size = Number(reply.headers.get('content-length'));
    if (!reply.ok || !Number.isSafeInteger(size) || size <= 0)
      throw new Error('Unable to open PDF');
    return size;
  });
  if (sizes.size >= 256) {
    const first = sizes.keys().next().value;
    if (first) sizes.delete(first);
  }
  sizes.set(path, reading);
  try {
    return await reading;
  } catch (error) {
    if (sizes.get(path) === reading) sizes.delete(path);
    throw error;
  }
}
// Cache only inside this user's project helper. Edits change the fingerprint
// of dependent work without invalidating a crop of an immutable PDF.
const cached = new Map<string, Uint8Array>();
const inflight = new Map<string, Promise<Uint8Array>>();
let used = 0;
async function local(request: DeviceRequest) {
  if (request.job.projectId !== projectId) throw new Error('Project mismatch');
  const { task } = request.job;
  // Personal remote and loopback clients share one immutable PDF. A rename,
  // calibration or new search phrase does not change those source bytes.
  const key =
    task.kind !== 'calculate' && cacheable(task)
      ? JSON.stringify([task.sheet.assetId, renderIdentity(task)])
      : request.fingerprint;
  if (!key) return processJob(request);
  const hit = cached.get(key);
  if (hit) {
    if (stats) console.log('Device cache hit', task.kind);
    cached.delete(key);
    cached.set(key, hit);
    return hit;
  }
  const running = inflight.get(key);
  if (running) return running;
  const pending = processJob(request).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, pending);
  const output = await pending;
  if (output.length <= 8_000_000 && !cached.has(key)) {
    // Thousands of small text results fit alongside a handful of images.
    while (cached.size >= 1024 || used + output.length > 32 * 1024 * 1024) {
      const entry = cached.entries().next().value;
      if (!entry) break;
      used -= entry[1].length;
      cached.delete(entry[0]);
    }
    cached.set(key, output);
    used += output.length;
  }
  return output;
}
async function answer(request: DeviceRequest): Promise<Uint8Array> {
  const { additionalPages, ...job } = request.job;
  if (!additionalPages) return local(request);
  const pages = [job.task, ...additionalPages];
  if (
    pages.length > 8 ||
    pages.some((page) => page.kind !== 'text' || page.needle || page.titleBlock)
  )
    throw new Error('Invalid text batch');
  // Occupy one slot, preserving the ordinary per-page cache for loopback
  // clients. Each item is already a bounded JSON document.
  const parts: string[] = [];
  for (const task of pages) {
    const bytes = await local({ ...request, job: { ...job, task } });
    parts.push(new TextDecoder().decode(bytes));
  }
  if (stats) console.log('Text batch pages', pages.length);
  return Buffer.from('[' + parts.join(',') + ']');
}
const capacityLimit = 4;
let running = 0;
let attempts = 0;

async function processJob({ job }: DeviceRequest) {
  const { task } = job;
  const asset =
    task.kind === 'calculate' || task.mode === 'takeoff'
      ? undefined
      : task.sheet.assetId;
  if (asset && !/^[a-z0-9][\w.-]*$/i.test(asset))
    throw new Error('Invalid PDF ID');
  const path = base + '/assets/' + encodeURIComponent(asset ?? '');
  const size = asset ? await sizeOf(path) : 0;
  return pool.run(
    asset ?? 'model',
    size,
    task,
    originals.reader(
      asset,
      size,
      async () => {
        const response = await fetch(path + '/parts', {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(6000),
        });
        if (response.status !== 200)
          throw new Error('Source verification unavailable');
        return (await response.json()) as {
          partSize: number;
          sha256: string[];
        };
      },
      async (begin, end) => {
        const response = await fetch(path, {
          headers: {
            ...headers,
            range: `bytes=${String(begin)}-${String(end - 1)}`,
          },
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
        });
        if (response.status !== 206) throw new Error('Unable to read PDF');
        if (stats) console.log('PDF network bytes', end - begin);
        return new Uint8Array(await response.arrayBuffer());
      },
    ),
    async (begin, end) => {
      const response = await fetch(path + '/directory', {
        headers: end
          ? { ...headers, range: `bytes=${String(begin)}-${String(end - 1)}` }
          : headers,
        redirect: 'error',
        signal: AbortSignal.timeout(end ? 20000 : 6000),
      });
      if (!response.ok) throw new Error('No PDF directory');
      const index = new Uint8Array(await response.arrayBuffer());
      if (stats) console.log('Directory network bytes', index.length);
      return index;
    },
    projectId,
  );
}

let currentSocket: WebSocket | undefined;
function advertise() {
  if (currentSocket?.readyState === WebSocket.OPEN)
    currentSocket.send('bases:' + models.bases());
}
const models = new LocalModels(projectId, advertise);
/** Hold a large project here, so later estimates do not need the server. */
const pulling = new Set<string>();
async function pull(workId: string) {
  const response = await fetch(
    base + '/model' + (workId ? '?work=' + encodeURIComponent(workId) : ''),
    { headers, redirect: 'error', signal: AbortSignal.timeout(120_000) },
  );
  if (!response.ok || !response.body) throw new Error('Project unavailable');
  const project: Record<string, unknown> = {};
  const edits: WireChange[] = [];
  for await (const line of readLines(response.body)) {
    const value = JSON.parse(line) as object;
    if (Array.isArray(value)) edits.push(...(value as WireChange[]));
    else addLine(project, value);
  }
  const model = project as unknown as Project;
  catchUp(model, edits);
  models.remember(workId, model);
  console.log('Project ready at revision', model.revision);
}
function connect() {
  const socket = new WebSocket(base.replace(/^http/, 'ws') + '/device', {
    headers,
    handshakeTimeout: 15_000,
    maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false,
  });
  let monitor: ReturnType<typeof heartbeat> | undefined;
  socket.on('open', () => {
    monitor = heartbeat(
      () => {
        socket.send('ping');
      },
      () => {
        console.warn('No response from Bluewing. Reconnecting…');
        socket.terminate();
      },
    );
    attempts = 0;
    currentSocket = socket;
    advertise();
    socket.send('batch:text');
    socket.send('survey:1');
    socket.send('pull:1');
    socket.send('members:1');
    socket.send('members:2');
    socket.send('ready:' + String(concurrency));
    if (probe) {
      void probe().then(
        () => process.exit(0),
        (error: unknown) => {
          console.error(
            error instanceof CheckFailure
              ? error.message
              : 'The device check could not reach both MCP endpoints.',
          );
          process.exit(1);
        },
      );
      return;
    }
    console.log(
      'Bluewing is ready for this project with',
      concurrency,
      'local compute slots. Press Ctrl+C to stop.',
    );
  });
  socket.on('message', (raw) => {
    monitor?.received();
    if (!Buffer.isBuffer(raw) || raw.toString('utf8', 0, 4) === 'pong') return;
    let message = JSON.parse(raw.toString('utf8')) as
      | DeviceRequest
      | ReuseRequest
      | UpdateRequest
      | PullRequest
      | { kind: 'notice' };
    if (message.kind === 'pull') {
      const { workId } = message;
      if (pulling.has(workId)) return;
      pulling.add(workId);
      void pull(workId)
        .catch(() => {
          console.warn('Could not download the project for local estimates');
        })
        .finally(() => {
          pulling.delete(workId);
        });
      return;
    }
    if (message.kind === 'notice' || message.jobId.length !== 36) return;
    const workId = message.job.workId ?? '';
    try {
      if (message.kind === 'update') {
        const { job } = message;
        const prepared = models.resolve(
          { version: 1, jobs: [], workId, deviceOnly: true, update: job },
          models.get(job.from.workId),
        );
        const full = prepared.jobs[0];
        if (!full) throw new Error('Missing calculation');
        message = { ...message, kind: 'compute', job: { ...full, workId } };
      } else if (message.kind === 'model') {
        const cached = models.get(workId);
        if (!cached) throw new Error('Evicted model');
        message = reuseModel(message, cached.project);
      } else if (message.job.task.kind === 'calculate') {
        models.resolve(
          { version: 1, jobs: [message.job], workId, deviceOnly: true },
          undefined,
        );
      }
    } catch {
      socket.send(
        message.kind === 'model' ? 'miss:' + message.jobId : message.jobId,
      );
      advertise();
      return;
    }
    if (running >= capacityLimit) {
      socket.send(message.jobId);
      return;
    }
    running++;
    const start = Date.now();
    void answer(message)
      .then(
        (bytes) => {
          if (socket.readyState !== 1) return;
          if (bytes.length > 8_000_000) socket.send(message.jobId);
          else socket.send(Buffer.concat([Buffer.from(message.jobId), bytes]));
          console.log(
            message.job.task.kind,
            bytes.length,
            'bytes in',
            Date.now() - start,
            'ms',
          );
        },
        (error: unknown) => {
          if (socket.readyState === 1) socket.send(message.jobId);
          console.warn(
            error instanceof Error ? error.message : 'Declined compute request',
          );
        },
      )
      .finally(() => {
        running--;
      });
  });
  socket.on('error', (error) => {
    if (/response: (401|403|404)/.test(error.message)) {
      console.error('Connection denied. Check the URL, project and MCP key.');
      process.exit(1);
    }
    console.warn('Disconnected. Retrying…');
  });
  socket.on('close', () => {
    monitor?.stop();
    if (checking) {
      console.error(
        'Lost the connection during the device check. Check your network and retry.',
      );
      process.exit(1);
    }
    if (currentSocket === socket) currentSocket = undefined;
    setTimeout(
      connect,
      Math.min(30000, 500 * 2 ** attempts++) + Math.random() * 500,
    );
  });
}
const listener =
  listenArg || checking
    ? listen(
        listenArg ? Number(listenArg.slice('--listen='.length)) : 0,
        origin.origin,
        projectId,
        token,
        local,
        models,
      )
    : undefined;
const probe =
  checking && listener
    ? () => checkDevice(listener, origin.origin, projectId, token)
    : undefined;
connect();
