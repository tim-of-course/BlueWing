import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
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
  RELEASE?: WorkerVersionMetadata;
}

// All room methods exchange plain data. The SDK's recursive proxy type drops
// validated unknown command payloads to never and widens PDF matrix tuples.
// Model the by-value RPC surface directly, without exposing stream pipelining.
type RoomClient<T> = {
  [K in Exclude<keyof T, 'fetch'>]: T[K] extends (...args: infer P) => infer R
    ? (...args: P) => Promise<Awaited<R>>
    : never;
};
export const room = (env: Env, actor: { orgId: string }, projectId: string) =>
  env.PROJECTS.getByName(
    `${actor.orgId}:${projectId}`,
  ) as unknown as RoomClient<ProjectRoom> & Pick<Fetcher, 'fetch'>;
export const workspace = (
  env: Env,
  actor: { orgId: string },
  projectId: string,
  workId: string,
) =>
  env.WORK.getByName(
    `${actor.orgId}:${projectId}:${workId}`,
  ) as unknown as RoomClient<WorkRoom>;
