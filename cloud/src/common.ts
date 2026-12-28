import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { Account } from '../../src/cloud/protocol';
import type { ProjectRoom, WorkRoom } from './rooms';
import type { RenderHost } from './compute';

export interface Env {
  DIRECTORY: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PROJECTS: DurableObjectNamespace<ProjectRoom>;
  WORK: DurableObjectNamespace<WorkRoom>;
  RENDER: DurableObjectNamespace<RenderHost>;
  LOGIN_LIMIT: RateLimit;
  API_LIMIT: RateLimit;
  CLOUD_LIMIT: RateLimit;
  LOCAL_RENDERER?: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  POCKETBASE_URL?: string;
  /** The single organization whose members may use PocketBase passwords. */
  POCKETBASE_ORG?: string;
  MEMBERSHIP_JOURNAL?: string;
  SOURCE_REUSE?: string;
  WORKSPACE_STORAGE?: string;
}
export interface Actor extends Account {
  key: string;
  terminal?: number;
  parentId?: string | null;
  kind: 'session' | 'token' | 'grant';
  projectId: string | null;
  /** Source links for a project-scoped grant, checked on this request. */
  scopedLinks: number | null;
  writable: boolean;
  draftOnly: boolean;
  computeOnly: number;
  noCloudJobs: number;
}
export type Fields = Record<string, unknown>;

export class Problem extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
export function requireThat(
  condition: unknown,
  status: number,
  message: string,
  details?: unknown,
): asserts condition {
  if (!condition) throw new Problem(status, message, details);
}
export function canWrite(actor: Actor) {
  return actor.writable && actor.role !== 'viewer';
}
export function canPropose(actor: Actor) {
  return actor.role !== 'viewer' && (actor.writable || actor.draftOnly);
}
export function requireWrite(actor: Actor, scope: 'live' | 'draft' = 'live') {
  requireThat(
    scope === 'draft' ? canPropose(actor) : canWrite(actor),
    403,
    actor.draftOnly
      ? 'This connection can propose changes only.'
      : 'This connection is read only',
  );
}
export const now = () => Math.floor(Date.now() / 1000);
export const uid = () => crypto.randomUUID();
export function secret(prefix: string) {
  const random = crypto.getRandomValues(new Uint8Array(32));
  return (
    prefix +
    btoa(String.fromCharCode(...random))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')
  );
}
export async function hash(value: string) {
  return hex(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
  );
}
export function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
export function str(value: unknown, label: string, max = 128): string {
  requireThat(
    typeof value === 'string' && value.trim().length > 0 && value.length <= max,
    400,
    `Invalid ${label}`,
  );
  return value.trim();
}
export function id(value: unknown, label = 'ID'): string {
  const result = str(value, label);
  requireThat(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(result) &&
      !['prototype', 'constructor'].includes(result),
    400,
    `Invalid ${label}`,
  );
  return result;
}
export function integer(
  value: unknown,
  label: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  requireThat(
    typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    400,
    `Invalid ${label}`,
  );
  return value;
}
export function fields(value: unknown): Fields {
  requireThat(
    !!value && typeof value === 'object' && !Array.isArray(value),
    400,
    'Expected an object',
  );
  return value as Fields;
}
export function checkTree(value: unknown, depth = 0): void {
  if (!value || typeof value !== 'object') return;
  requireThat(depth < 40, 400, 'Request is nested too deeply');
  for (const [key, v] of Object.entries(value)) {
    requireThat(
      key !== '__proto__' && key !== 'constructor' && key !== 'prototype',
      400,
      'Unsupported key',
    );
    checkTree(v, depth + 1);
  }
}
export function bytes(request: Request, limit: number) {
  const length = Number(request.headers.get('Content-Length') ?? NaN);
  requireThat(
    Number.isSafeInteger(length) && length > 0 && length <= limit,
    413,
    `Provide a body of at most ${String(limit)} bytes`,
  );
  return length;
}
export async function body(
  request: Request,
  max = 1024 * 1024,
): Promise<Fields> {
  requireThat(
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ===
      'application/json',
    415,
    'Expected JSON',
  );
  bytes(request, max);
  const input: unknown = await request.json().catch(() => {
    throw new Problem(400, 'Malformed JSON');
  });
  checkTree(input);
  return fields(input);
}
export function json(data: unknown, status = 200, headers?: HeadersInit) {
  const h = new Headers(headers);
  if (status === 429 && !h.has('retry-after')) h.set('retry-after', '60');
  h.set('cache-control', 'private, no-store');
  h.set('x-content-type-options', 'nosniff');
  return Response.json(data, { status, headers: h });
}
// Only log fixed categories and generated source positions. A database or
// parser message can contain project text, keys or other request data.
export function diagnostic(error: unknown) {
  if (!(error instanceof Error)) return { kind: 'unknown' };
  const kind =
    [
      'D1_ERROR',
      'D1_EXEC_ERROR',
      'R2',
      'Network connection lost',
      'overloaded',
      'reset because',
      'timed out',
      'exceeded memory',
    ].find((marker) => error.message.includes(marker)) ??
    (error instanceof RangeError
      ? 'range'
      : error instanceof TypeError
        ? 'type'
        : error instanceof SyntaxError
          ? 'syntax'
          : 'unexpected');
  const positions = error.stack
    ?.match(/\.(?:m?js|ts):\d{1,8}:\d{1,9}/g)
    ?.slice(0, 4);
  return { kind, positions };
}
export function failure(error: unknown): Response {
  if (error instanceof Problem)
    return json({ error: error.message, details: error.details }, error.status);
  console.error('Bluewing request failed', diagnostic(error));
  return json(
    {
      error:
        'The server could not complete this request. Retry with the same operation ID.',
    },
    500,
  );
}
export function objectKey(orgId: string, projectId: string, assetId: string) {
  return `orgs/${orgId}/projects/${projectId}/sources/${assetId}.pdf`;
}
// All room methods exchange plain data. The SDK's recursive proxy type drops
// validated unknown command payloads to never and widens PDF matrix tuples.
// Model the by-value RPC surface directly, without exposing stream pipelining.
type RoomClient<T> = {
  [K in Exclude<keyof T, 'fetch'>]: T[K] extends (...args: infer P) => infer R
    ? (...args: P) => Promise<Awaited<R>>
    : never;
};
export const room = (env: Env, actor: Actor, projectId: string) =>
  env.PROJECTS.getByName(
    `${actor.orgId}:${projectId}`,
  ) as unknown as RoomClient<ProjectRoom> & Pick<Fetcher, 'fetch'>;
export const workspace = (
  env: Env,
  actor: Actor,
  projectId: string,
  workId: string,
) =>
  env.WORK.getByName(
    `${actor.orgId}:${projectId}:${workId}`,
  ) as unknown as RoomClient<WorkRoom>;
