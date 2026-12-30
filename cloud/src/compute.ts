import { DurableObject } from 'cloudflare:workers';
import {
  frame,
  type ComputeTask,
  type Job,
  type ModelReference,
  type ModelUpdate,
} from '../../src/cloud/jobs';
import { cacheable, renderIdentity } from '../../src/cloud/pdf-task';
import { validJpeg } from '../../src/cloud/jpeg';
import { readModelImage } from '../../src/cloud/model-packet';
import {
  rulesOut,
  type PageMatches,
  type PageText,
} from '../../src/pdf/page-text';
import {
  hash,
  objectKey,
  diagnostic,
  Problem,
  requireThat,
  type Actor,
} from './common';
import { room, type Env } from './env';
import { attempt, unwrap, type Outcome } from './ledger';

import { directoryKey, pagesKey } from './pdf-index';
import { reserve } from './allowance';
import { engine } from './remote';
const engineVersion = 'pdfium-3';
// Page text saved by earlier renderers does not say if a search can use it.
const textVersion = engineVersion + '-searchable';
export type PageLookup = { id: string; version: string };
export type ExtractedPage = PageLookup & { bytes: ArrayBuffer };
// These are the only PDF results worth keeping with the project. A search
// over many sheets should be one local read batch, not one R2 request per page.
export function wholePage(task: ComputeTask): PageLookup | undefined {
  if (task.kind === 'text' && !task.needle) return savedPage(task);
}
/** Where a page's text is kept, for its own readers and to skip a phrase. */
export function savedPage(task: ComputeTask): PageLookup | undefined {
  if (task.kind !== 'text' || task.titleBlock) return;
  const { sheet, bounds } = task;
  if (
    bounds.x !== 0 ||
    bounds.y !== 0 ||
    bounds.width !== sheet.width ||
    bounds.height !== sheet.height
  )
    return;
  return {
    id: sheet.id,
    version: JSON.stringify([
      textVersion,
      sheet.assetId,
      sheet.pageIndex,
      sheet.width,
      sheet.height,
      sheet.rotation,
      sheet.pdfToPage,
    ]),
  };
}
/** Answer a job from saved page text. A phrase needs its own search unless
 * the text proves that the search would find nothing. */
export function fromPageText(task: ComputeTask, saved: ArrayBuffer) {
  if (task.kind !== 'text' || !task.needle) return saved;
  const page = JSON.parse(new TextDecoder().decode(saved)) as PageText;
  if (!rulesOut(page, task.needle)) return;
  const none: PageMatches = { hasText: true, more: false, matches: [] };
  return new TextEncoder().encode(JSON.stringify(none)).buffer;
}
type Provenance = 'helper' | 'web' | 'cloud' | 'cache' | 'team';
export interface Computed {
  source: Provenance;
  bytes: ArrayBuffer;
}
interface RenderInput {
  orgId: string;
  characters: number;
  key: string;
  source: string | null;
  task: ComputeTask;
  /** Milliseconds this job may wait for a place, and has waited so far. */
  patience?: number;
  waited?: number;
}
interface Waiting extends RenderInput {
  spare: number | undefined;
  result: Promise<Computed>;
  start: () => void;
}
// All running and waiting jobs on a host share this memory bound.
const maxCharacters = 12_000_000;
// One organization can fill at most half of the line.
const line = { jobs: 256, characters: 4_000_000 };
const maxWait = 20_000;
// The queue moves within seconds. Only the limit per minute needs a minute.
const busy = { code: 'RENDERER_BUSY', retryAfterSeconds: 10 };
const queueFull = 'Renderer queue is full. Retry shortly.';
function notBusy(
  condition: unknown,
  message = 'Renderer is busy. Retry shortly.',
): asserts condition {
  requireThat(condition, 429, message, busy);
}
function valid(bytes: ArrayBuffer, task: ComputeTask | ModelUpdate['task']) {
  if (bytes.byteLength > 8_000_000) return false;
  if (task.kind === 'image') {
    const expected = task.survey ?? frame(task.bounds, task.dimension);
    const view = new DataView(bytes);
    if (task.jpegQuality !== undefined)
      return validJpeg(bytes, expected, task.maxImageBytes);
    return (
      bytes.byteLength >= 32 &&
      view.getUint32(0) === 0x89504e47 &&
      view.getUint32(4) === 0x0d0a1a0a &&
      view.getUint32(16) === expected.width &&
      view.getUint32(20) === expected.height
    );
  }
  try {
    if (task.kind === 'calculate' && task.render) {
      readModelImage(bytes, task.render.width, task.render.height);
      return true;
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (task.kind === 'calculate' && task.impact)
      return (
        !!value &&
        typeof value === 'object' &&
        'quantityChanges' in value &&
        Array.isArray(value.quantityChanges)
      );
    if (task.kind === 'lines')
      return (
        !!value &&
        typeof value === 'object' &&
        'segments' in value &&
        Array.isArray(value.segments) &&
        value.segments.length <= 100 &&
        (!task.includeText || 'labels' in value)
      );
    if (task.kind === 'text' && task.needle)
      return (
        !!value &&
        typeof value === 'object' &&
        'matches' in value &&
        Array.isArray(value.matches) &&
        value.matches.length <= 40
      );
    if (task.kind === 'text')
      return (
        !!value &&
        typeof value === 'object' &&
        'text' in value &&
        typeof value.text === 'string' &&
        value.text.length <= 12000 &&
        'truncated' in value &&
        typeof value.truncated === 'boolean'
      );
    return !!value && typeof value === 'object';
  } catch {
    return false;
  }
}
/** Combine the network trip, never the trust boundary. A helper can serve
 * one or two batches while other agents use the rest of its capacity.
 * A declined batch falls back to ordinary routing for the same revision. */
export async function tryTextPages(
  env: Env,
  actor: Actor,
  misses: Job[],
  placement: unknown,
  workId?: string,
) {
  const found = new Map<Job, Computed>();
  const team = placement === 'team';
  const one = async (pages: Job[]) => {
    const [first, ...others] = pages;
    if (!first || !others.length) return;
    const additionalPages = others.flatMap((job) =>
      job.task.kind === 'text' ? [job.task] : [],
    );
    if (additionalPages.length !== others.length || first.task.kind !== 'text')
      return;
    const job = { ...first, ...(workId ? { workId } : {}), additionalPages };
    const fingerprint = await hash('pages:' + JSON.stringify(job));
    const reply = await room(env, actor, first.projectId)
      .device(actor, job, fingerprint, {
        deviceOnly: placement === 'device' || team || actor.noCloudJobs === 1,
        team,
        small: true,
      })
      .catch(() => null);
    if (!reply || reply.bytes.byteLength > pages.length * 100_000) return;
    try {
      const data: unknown = JSON.parse(new TextDecoder().decode(reply.bytes));
      if (!Array.isArray(data) || data.length !== pages.length) return;
      pages.forEach((page, i) => {
        const bytes = new TextEncoder().encode(JSON.stringify(data[i])).buffer;
        if (valid(bytes, page.task))
          found.set(page, { source: reply.source, bytes });
      });
    } catch {
      // Reissue individual pages if a helper returned malformed output.
    }
  };
  for (let i = 0; i < misses.length; i += 16)
    await Promise.all([
      one(misses.slice(i, i + 8)),
      one(misses.slice(i + 8, i + 16)),
    ]);
  return found;
}
/** Keep the full model out of the HTTP Worker and off the wire on a hit.
 * Never run a partial model in the cloud. Misses re-read the pinned revision. */
export async function tryUpdate(
  env: Env,
  actor: Actor,
  update: ModelUpdate,
  placement: unknown,
) {
  if (placement === 'cloud') return;
  const team = placement === 'team';
  // A shared machine is allowed to receive a live view only. A revision
  // suffix can contain old values which are no longer in that view.
  if (team && update.changes.length > 0) return;
  const serialized = JSON.stringify(update);
  const fingerprint = await hash(
    'update:' + engineVersion + ':' + actor.orgId + ':' + serialized,
  );
  const reply = await room(env, actor, update.projectId)
    .device(actor, update, fingerprint, {
      deviceOnly: placement === 'device' || team || actor.noCloudJobs === 1,
      team,
      small: serialized.length <= 100_000,
      modelCharacters: serialized.length,
    })
    .catch(() => null);
  if (reply && valid(reply.bytes, update.task)) return reply;
}
/** Ask only a running renderer that still has this calculation. Every other
 * outcome returns nothing, and the caller sends the project as usual. */
export async function tryReference(
  env: Env,
  actor: Actor,
  job: ModelReference,
) {
  if (actor.noCloudJobs !== 0) return;
  const { host } = await preferred(env, actor.orgId);
  const reply = await host.reuse(actor.orgId, job).catch(() => undefined);
  return reply?.ok ? reply.value : undefined;
}
/** Calculate from a project that stays on the project server. A device that
 * already has the exact revision goes first. Nothing is returned if the server
 * no longer holds it, and the caller prepares the job again. */
export async function computeReference(
  env: Env,
  actor: Actor,
  { model, ...job }: ModelReference,
  placement: unknown,
): Promise<Computed | undefined> {
  if (placement !== 'cloud') {
    const team = placement === 'team';
    const fingerprint = await hash(
      ['model', engineVersion, actor.orgId, model, JSON.stringify(job)].join(),
    );
    const reply = await room(env, actor, job.projectId)
      .device(actor, job, fingerprint, {
        deviceOnly: placement === 'device' || team || actor.noCloudJobs === 1,
        team,
        small: true,
      })
      .catch(() => null);
    if (reply && valid(reply.bytes, job.task)) return reply;
    requireAny(placement);
  }
  requireCloud(actor);
  // The recursive RPC type drops a failure with unknown details.
  const reply = (await engine(env, actor.orgId).reuse(actor.orgId, {
    ...job,
    model,
  })) as unknown as Outcome<Computed>;
  return !reply.ok && reply.status === 404 ? undefined : unwrap(reply);
}
function requireAny(placement: unknown) {
  requireThat(
    placement !== 'team',
    503,
    'No team helper accepted this job. Ask the owner to connect it, or select auto.',
  );
  requireThat(
    placement !== 'device',
    503,
    'No ready device accepted this job. Open Bluewing with device compute enabled or start the helper.',
  );
}
function requireCloud(actor: Actor) {
  requireThat(
    actor.noCloudJobs === 0,
    403,
    'This connection permits devices and cached results only. Connect a helper or use an eligible browser tab.',
    { code: 'DEVICE_REQUIRED' },
  );
}
/** Resolve only server-selected sources. These locations are never returned
 * to MCP clients or included in a helper's job. */
export async function sourceProjects(env: Env, projectId: string, jobs: Job[]) {
  const ids = new Set<string>();
  for (const { task } of jobs)
    if (task.kind !== 'calculate' && task.mode !== 'takeoff')
      ids.add(task.sheet.assetId);
  if (!ids.size) return;
  // +ready keeps SQLite on the project key, not the index of all ready files.
  const files = await env.DIRECTORY.prepare(
    `SELECT id,COALESCE(source_project_id,project_id) AS project,COALESCE(source_asset_id,id) AS asset FROM assets
     WHERE project_id=? AND +ready=1 AND id IN (SELECT value FROM json_each(?))`,
  )
    .bind(projectId, JSON.stringify([...ids]))
    .all<{ id: string; project: string; asset: string }>();
  requireThat(
    files.results.length === ids.size,
    404,
    'Missing PDF in linked project',
  );
  return new Map(files.results.map((row) => [row.id, row]));
}
async function preferred(env: Env, orgId: string) {
  const shard = parseInt((await hash(orgId)).slice(0, 2), 16) % 2;
  return {
    host: env.RENDER.getByName('render-' + String(shard)),
    spare: 1 - shard,
  };
}
export async function compute(
  env: Env,
  actor: Actor,
  job: Job,
  placement: unknown,
  sources?: Map<string, { project: string; asset: string }>,
  began = Date.now(),
): Promise<Computed> {
  requireThat(
    placement === undefined ||
      placement === 'auto' ||
      placement === 'device' ||
      placement === 'cloud' ||
      placement === 'team',
    400,
    'Select auto, device, team or cloud',
  );
  const { task, projectId } = job;
  const linked =
    task.kind === 'calculate' ? undefined : sources?.get(task.sheet.assetId);
  const source =
    task.kind === 'calculate' || task.mode === 'takeoff'
      ? null
      : objectKey(
          actor.orgId,
          linked?.project ?? projectId,
          linked?.asset ?? task.sheet.assetId,
        );
  const namespace = source ?? actor.orgId + ':' + projectId;
  // A source crop remains valid after unrelated drawing edits. Actor-provided
  // results are never written to a shared cache.
  const serialized = JSON.stringify(renderIdentity(task));
  const fingerprint = await hash(
    engineVersion + ':' + namespace + ':' + serialized,
  );
  // Only exact server-rendered PDF results can be reused by another
  // authorized reference to this same original. Keep overlays private.
  const scope = cacheable(task) && linked ? linked.project : projectId;
  const key = `derived/${actor.orgId}/${scope}/${fingerprint}`;
  const team = placement === 'team';
  if (!team && placement !== 'device' && cacheable(task) && !wholePage(task)) {
    const cached = await env.FILES.get(key);
    if (cached) return { source: 'cache', bytes: await cached.arrayBuffer() };
  }
  if (placement !== 'cloud') {
    const reply = await room(env, actor, projectId)
      .device(actor, job, fingerprint, {
        deviceOnly: placement === 'device' || team || actor.noCloudJobs === 1,
        team,
        small: serialized.length <= 100_000,
        modelCharacters: task.kind === 'calculate' ? serialized.length : 0,
      })
      .catch(() => null);
    if (reply && valid(reply.bytes, task)) return reply;
    requireAny(placement);
  }
  // A restricted key can reuse an authorized cached result. It must not
  // start paid work, including explicit cloud requests and helper retries.
  if (actor.noCloudJobs === 1 && cacheable(task)) {
    // The original caller may have received its response before R2 finishes
    // publishing the bytes. This read-only RPC can never start a renderer.
    const { host } = await preferred(env, actor.orgId);
    const hot = await host.cached(key).catch(() => undefined);
    if (hot) return hot;
  }
  requireCloud(actor);
  // Keep the organization's PDFs and quantity jobs on one warm instance.
  // Document identity is still part of the render and PDFium cache keys.
  const { host, spare } = await preferred(env, actor.orgId);
  return unwrap(
    await host.render(
      {
        key,
        source,
        task,
        orgId: actor.orgId,
        characters: serialized.length,
        // One call can need many jobs in turn. Clients often stop listening
        // after a minute, so the whole call shares one wait.
        patience: Math.max(0, began + maxWait - Date.now()),
      },
      spare,
    ),
  );
}

/** Keep an expensive source open for a burst. The object coalesces duplicate
 * renders, streams only requested PDF ranges, and sleeps between bursts. */
export class RenderHost extends DurableObject<Env> {
  private inflight = new Map<string, Promise<Computed>>();
  private waiting = new Map<string, Waiting>();
  // Organizations of the renders that have a place.
  private placed: string[] = [];
  private forwarded = 0;
  private queuedCharacters = 0;
  // Bridge the brief gap between replying and R2 publishing a trusted result.
  // Late arrivals in the same burst should not consume another cloud slot.
  private recent = new Map<string, { bytes: ArrayBuffer; until: number }>();
  private recentBytes = 0;
  private remember(key: string, bytes: ArrayBuffer) {
    const limit = 6 * 1024 * 1024;
    if (bytes.byteLength > limit) return;
    while (
      this.recent.size >= 64 ||
      this.recentBytes + bytes.byteLength > limit
    ) {
      const first = this.recent.entries().next().value;
      if (!first) break;
      this.recent.delete(first[0]);
      this.recentBytes -= first[1].bytes.byteLength;
    }
    this.recent.set(key, { bytes, until: Date.now() + 4000 });
    this.recentBytes += bytes.byteLength;
  }
  private sizes = new Map<string, Promise<number | undefined>>();
  // Uploaded originals are immutable. Avoid HEAD on every crop or search.
  private async sizeOf(source: string) {
    const saved = this.sizes.get(source);
    if (saved) return saved;
    if (this.sizes.size >= 256) {
      const first = this.sizes.keys().next().value;
      if (first) this.sizes.delete(first);
    }
    const reading = this.env.FILES.head(source).then((file) => file?.size);
    this.sizes.set(source, reading);
    let size;
    try {
      size = await reading;
      return size;
    } finally {
      if (size === undefined && this.sizes.get(source) === reading)
        this.sizes.delete(source);
    }
  }
  /** Also holds an organization's large projects, and stays open between
   * edits, because opening one again takes several seconds. */
  private get isEngine() {
    return this.ctx.id.name?.startsWith('engine-') ?? false;
  }
  private async start() {
    const container = this.ctx.container;
    if (!this.env.LOCAL_RENDERER) {
      requireThat(container, 503, 'Cloud renderer is not configured');
      if (!container.running) {
        const image = container.images.renderer;
        requireThat(image, 503, 'Renderer image is not available');
        container.start({
          image,
          // A two-thread run with paired near-limit models, previews and
          // 4096-pixel crops peaked at 1,643 MiB. Keep room for PDFium.
          instance: this.isEngine
            ? { vcpu: 2, memoryMib: 4096, diskMb: 2000 }
            : { vcpu: 1, memoryMib: 2560, diskMb: 2000 },
          ...(this.isEngine
            ? { env: { NODE_OPTIONS: '--max-old-space-size=3072' } }
            : {}),
          enableInternet: false,
        });
      }
      await container.setInactivityTimeout(this.isEngine ? 600_000 : 60_000);
    }
  }
  private send(path: string, request: RequestInit) {
    const local = this.env.LOCAL_RENDERER;
    if (local) return fetch(local + path, request);
    const { container } = this.ctx;
    requireThat(container, 503, 'Cloud renderer is not configured');
    return container.getTcpPort(8080).fetch('http://renderer' + path, request);
  }
  private async openRenderer() {
    await this.start();
    const request = { headers: { upgrade: 'websocket' } };
    for (let i = 0; i < 35; i++) {
      try {
        const result = await this.send('/compute', request);
        if (result.webSocket) return result.webSocket;
        await result.body?.cancel();
      } catch (error) {
        if (i === 34) console.warn('Renderer unavailable', diagnostic(error));
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(750, (i + 1) * 100)),
      );
    }
    throw new Problem(503, 'Renderer is starting. Retry shortly.');
  }
  private async run({
    key,
    source,
    task,
    orgId,
    waited = 0,
  }: RenderInput): Promise<Computed> {
    const [size, assetKey] = await Promise.all([
      source ? this.sizeOf(source) : 0,
      source ? hash(source) : 'model',
      this.meter(orgId),
    ]);
    requireThat(size !== undefined, 404, 'PDF no longer available');
    const socket = await this.openRenderer();
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      let ended = false;
      let pending = false;
      const finish = (error?: unknown, value?: ArrayBuffer) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        try {
          socket.close(1000, 'Done');
        } catch {
          /* Peer already closed. */
        }
        if (value) resolve(value);
        else
          reject(
            error instanceof Problem
              ? error
              : new Problem(503, 'Cloud render interrupted. Retry shortly.'),
          );
      };
      const timer = setTimeout(() => {
        finish();
      }, 90000 - waited);
      socket.addEventListener('message', (event) => {
        if (ended) return;
        if (event.data instanceof ArrayBuffer) {
          finish(undefined, event.data);
          return;
        }
        if (typeof event.data !== 'string') {
          finish();
          return;
        }
        if (pending) {
          finish();
          return;
        }
        pending = true;
        const sendRange = async () => {
          const message = JSON.parse(String(event.data)) as {
            begin: number;
            end: number;
            // With a range, read the separately stored page entries.
            directory?: boolean;
            error?: string;
            retryable?: boolean;
          };
          if (message.error)
            throw new Problem(
              message.retryable === true ? 503 : 422,
              message.error,
            );
          if (message.directory && source) {
            const { begin, end } = message;
            const file = await (
              end
                ? this.env.FILES.get(pagesKey(source), {
                    range: { offset: begin, length: end - begin },
                  })
                : this.env.FILES.get(directoryKey(source))
            ).catch(() => null);
            const data = file ? await file.arrayBuffer() : new ArrayBuffer(0);
            pending = false;
            if (!ended) socket.send(data);
            return;
          }
          const { begin, end } = message;
          requireThat(
            source &&
              Number.isSafeInteger(begin) &&
              Number.isSafeInteger(end) &&
              begin >= 0 &&
              end <= size &&
              end > begin &&
              end - begin <= 4 * 1024 * 1024,
            500,
            'Invalid PDF range',
          );
          const file = await this.env.FILES.get(source, {
            range: { offset: begin, length: end - begin },
          });
          requireThat(file, 404, 'Missing PDF source');
          const data = await file.arrayBuffer();
          pending = false;
          if (!ended) socket.send(data);
        };
        void sendRange().catch((error: unknown) => {
          finish(error);
        });
      });
      socket.addEventListener('error', () => {
        finish();
      });
      socket.addEventListener('close', () => {
        finish();
      });
      socket.binaryType = 'arraybuffer';
      socket.accept();
      socket.send(JSON.stringify({ key: assetKey, size, task, indexed: true }));
    });
    requireThat(valid(bytes, task), 502, 'Renderer returned invalid output');
    if (cacheable(task)) {
      this.remember(key, bytes);
      if (!wholePage(task)) {
        this.ctx.waitUntil(
          this.env.FILES.put(key, bytes, {
            httpMetadata: {
              contentType:
                task.kind === 'image'
                  ? task.jpegQuality === undefined
                    ? 'image/png'
                    : 'image/jpeg'
                  : 'application/json',
            },
          }),
        );
      }
    }
    return { source: 'cloud', bytes };
  }
  private async spill(input: RenderInput, spare: number) {
    const other = this.env.RENDER.getByName('render-' + String(spare));
    // Omit the spare to guarantee one hop, including simultaneous bursts
    // from organizations with different preferred hosts. Only the host
    // doing the work will reserve an allowance or start a container.
    const result = unwrap(await other.render(input));
    if (cacheable(input.task)) this.remember(input.key, result.bytes);
    return result;
  }
  cached(key: string): Computed | undefined {
    const hot = this.recent.get(key);
    if (!hot) return;
    if (hot.until > Date.now()) return { source: 'cache', bytes: hot.bytes };
    this.recent.delete(key);
    this.recentBytes -= hot.bytes.byteLength;
  }
  private opening: Promise<void> | undefined;
  /** Relay to the project server. The room asking has checked access. */
  override async fetch(request: Request) {
    const running = this.ctx.container?.running;
    await this.start();
    if (!running) this.opening = undefined;
    // Only a request without a body can be repeated until the server is up.
    this.opening ??= this.waitUntilReady();
    try {
      await this.opening;
    } catch (error) {
      this.opening = undefined;
      throw error;
    }
    return this.send(new URL(request.url).pathname, {
      method: 'POST',
      body: request.body,
      signal: request.signal,
    });
  }
  private async waitUntilReady() {
    for (let i = 0; i < 60; i++) {
      try {
        const reply = await this.send('/', {});
        await reply.body?.cancel();
        if (reply.ok) return;
      } catch (error) {
        if (i === 59) console.warn('Project server', diagnostic(error));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Problem(503, 'The project server is starting. Retry shortly.');
  }
  private async ask(orgId: string, { task, model, large }: ModelReference) {
    const container = this.ctx.container;
    const local = this.env.LOCAL_RENDERER;
    requireThat(
      local || container?.running,
      large ? 404 : 503,
      'Renderer is not running',
    );
    const request = {
      method: 'POST',
      body: JSON.stringify({ ...task, model }),
      // A hit takes milliseconds, or up to about two seconds behind another
      // calculation. Giving up sooner repeats work on a busy renderer.
      // A large project always calculates here, however long that takes.
      signal: AbortSignal.timeout(large ? 60_000 : 2000),
    };
    await this.start();
    if (large) await this.meter(orgId);
    const response = await this.send('/model', request);
    const bytes = await response.arrayBuffer();
    requireThat(
      response.status !== 422,
      422,
      'This estimate could not be calculated. Check the revision, name and filters.',
    );
    notBusy(response.status !== 429);
    // An older renderer answers any request, without this header.
    requireThat(
      response.headers.get('x-bluewing-model') === model && valid(bytes, task),
      404,
      'Calculation is not available',
    );
    if (!large) await this.meter(orgId);
    return { source: 'cloud' as const, bytes };
  }
  /** Count one container job. Only the host doing the work calls this, after
   * it has merged identical requests and checked its recent results. */
  private async meter(orgId: string) {
    requireThat(
      (await this.env.CLOUD_LIMIT.limit({ key: orgId })).success,
      429,
      'Organization cloud render limit reached. Wait a minute, or use a device or team helper.',
    );
    await reserve(this.env, orgId);
  }
  reuse(orgId: string, job: ModelReference): Promise<Outcome<Computed>> {
    return attempt(() => {
      const key = job.model + JSON.stringify(job.task);
      const prior = this.inflight.get(key);
      if (prior) return prior;
      notBusy(this.inflight.size < 16);
      const result = this.ask(orgId, job).finally(() => {
        this.inflight.delete(key);
        this.advance();
      });
      this.inflight.set(key, result);
      return result;
    });
  }
  render(input: RenderInput, spare?: number): Promise<Outcome<Computed>> {
    return attempt(() => {
      const { key, characters } = input;
      const prior = this.inflight.get(key) ?? this.waiting.get(key)?.result;
      if (prior) return prior;
      const hot = this.cached(key);
      if (hot) return hot;
      notBusy(this.queuedCharacters + characters <= maxCharacters, queueFull);
      const ready = this.hasPlace(spare);
      if (!ready) this.checkLine(input);
      this.queuedCharacters += characters;
      return ready ? this.begin(input, spare) : this.wait(input, spare);
    });
  }
  private spills(spare?: number) {
    return spare !== undefined && this.inflight.size - this.forwarded >= 16;
  }
  private hasPlace(spare?: number) {
    return (
      this.inflight.size < 32 &&
      (this.spills(spare)
        ? this.forwarded < 16
        : this.inflight.size - this.forwarded < 24)
    );
  }
  private begin(input: RenderInput, spare?: number) {
    const spill = this.spills(spare);
    if (spill) this.forwarded++;
    this.placed.push(input.orgId);
    const result = (
      spill && spare !== undefined ? this.spill(input, spare) : this.run(input)
    ).finally(() => {
      if (spill) this.forwarded--;
      this.placed.splice(this.placed.indexOf(input.orgId), 1);
      this.queuedCharacters -= input.characters;
      this.inflight.delete(input.key);
      this.advance();
    });
    this.inflight.set(input.key, result);
    return result;
  }
  private checkLine({
    orgId,
    characters,
    patience = 0,
    waited = 0,
  }: RenderInput) {
    const all = [...this.waiting.values()];
    const own = all.filter((job) => job.orgId === orgId);
    const held = (jobs: RenderInput[]) =>
      jobs.reduce((total, job) => total + job.characters, characters);
    notBusy(
      patience > waited &&
        all.length < line.jobs &&
        own.length < line.jobs / 2 &&
        held(all) <= line.characters &&
        held(own) <= line.characters / 2,
      queueFull,
    );
  }
  private wait(input: RenderInput, spare?: number) {
    const { key, characters, patience = 0, waited = 0 } = input;
    const since = Date.now();
    let start = () => {};
    const result = new Promise<Computed>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        this.queuedCharacters -= characters;
        reject(new Problem(429, queueFull, busy));
      }, patience - waited);
      start = () => {
        clearTimeout(timer);
        this.waiting.delete(key);
        const total = waited + Date.now() - since;
        resolve(this.begin({ ...input, waited: total }, spare));
      };
    });
    this.waiting.set(key, { ...input, spare, result, start });
    return result;
  }
  /** Fill free places. The organization with the fewest renders goes first,
   * then the oldest job, so one large burst cannot hold up everyone else. */
  private advance() {
    for (;;) {
      let next: Waiting | undefined;
      let fewest = Infinity;
      for (const job of this.waiting.values()) {
        if (!this.hasPlace(job.spare)) continue;
        const count = this.placed.filter((id) => id === job.orgId).length;
        if (count >= fewest) continue;
        next = job;
        fewest = count;
      }
      if (!next) return;
      next.start();
    }
  }
}
