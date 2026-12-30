import {
  bytes,
  diagnostic,
  fields,
  id,
  integer,
  json,
  requireThat,
  str,
  type Actor,
  type Fields,
} from './common';
import type { Env } from './env';
import { operation, type Ledger } from './ledger';
import type { SharedPlan } from '../../src/cloud/protocol';

interface FileInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  dataUrl: string;
}
interface Chat {
  id: number;
  sender: 'agent' | 'user';
  text: string;
  createdAt: string;
  attachments: FileInfo[];
  views: Fields[];
}
function imagePath(actor: Actor, projectId: string, ref: string) {
  return `orgs/${actor.orgId}/projects/${projectId}/messages/${actor.id}/${ref}`;
}
const images = ['image/png', 'image/jpeg', 'image/webp'];
export async function imageApi(
  env: Env,
  actor: Actor,
  projectId: string,
  ref: string,
  request: Request,
) {
  if (request.method === 'POST' && ref === 'new') {
    const type = request.headers.get('content-type');
    requireThat(
      type && images.includes(type),
      400,
      'Send a PNG, JPEG or WebP image',
    );
    const size = bytes(request, 10 * 1024 * 1024);
    const key = crypto.randomUUID();
    const reserved = await env.DIRECTORY.prepare(
      `INSERT INTO attachments(id,project_id,owner,bytes)
      SELECT ?,?,?,? FROM organizations o WHERE o.id=? AND o.storage_limit>=?+
      (SELECT COALESCE(sum(bytes),0) FROM stored_bytes WHERE org_id=o.id)`,
    )
      .bind(key, projectId, actor.id, size, actor.orgId, size)
      .run();
    requireThat(
      reserved.meta.changes === 1,
      413,
      'Organization storage limit would be exceeded',
    );
    try {
      await env.FILES.put(imagePath(actor, projectId, key), request.body, {
        httpMetadata: { contentType: type },
      });
    } catch (error) {
      await env.DIRECTORY.prepare('DELETE FROM attachments WHERE id=?')
        .bind(key)
        .run();
      throw error;
    }
    return json({ id: key });
  }
  requireThat(request.method === 'GET', 405, 'Use GET');
  const image = await readImage(env, actor, projectId, ref);
  return new Response(image.body, {
    headers: {
      'content-type': image.httpMetadata?.contentType ?? 'image/png',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
/** Runs every hour. New images are added up live until they join the running
 * total of their organization, so the total is exact even if this fails, as it
 * does until migration 0011 is applied. */
export async function countImages(env: Env) {
  try {
    await env.DIRECTORY.prepare(
      `UPDATE attachments SET counted=1 WHERE id IN (
         SELECT id FROM attachments WHERE counted=0 LIMIT 10000)`,
    ).run();
  } catch (error) {
    console.error('Chat images were not counted', diagnostic(error));
  }
}
export async function readImage(
  env: Env,
  actor: Actor,
  projectId: string,
  ref: string,
) {
  const file = await env.FILES.get(imagePath(actor, projectId, id(ref)));
  requireThat(file, 404, 'Attachment not found');
  return file;
}
function safeFile(value: unknown, projectId: string): FileInfo {
  const file = fields(value);
  const ref = id(file.id);
  return {
    id: ref,
    name: str(file.name, 'image name', 256),
    width: integer(file.width, 'width', 1, 32000),
    height: integer(file.height, 'height', 1, 32000),
    dataUrl: '/api/projects/' + projectId + '/images/' + ref,
  };
}
function chatKey(actor: Actor) {
  return 'chat:' + actor.id + ':';
}
export const chatOnly = (ledger: Ledger, actor: Actor) =>
  ledger.kv.get<boolean>(chatKey(actor) + 'external') ?? false;
export function unread(ledger: Ledger, actor: Actor) {
  if (actor.parentId || chatOnly(ledger, actor)) return 0;
  const prefix = chatKey(actor);
  const latest = ledger.kv.get<number>(prefix + 'user') ?? 0;
  return latest > 0 &&
    latest > (ledger.kv.get<number>(prefix + 'seen:' + actor.key) ?? 0)
    ? latest
    : 0;
}
export const paused = (ledger: Ledger, actor: Actor) =>
  ledger.kv.get<boolean>('paused:' + actor.id) ?? false;
export function conversation(
  ledger: Ledger,
  actor: Actor,
  after: number,
  limit: number,
) {
  const prefix = chatKey(actor);
  const last = ledger.kv.get<number>(prefix + 'last') ?? 0;
  const start = after === -1 ? Math.max(0, last - limit) : after;
  const messages: Chat[] = [];
  let size = 0;
  for (let i = start + 1; i <= Math.min(last, start + limit); i++) {
    const data = ledger.kv.get<string>(prefix + String(i));
    if (!data) continue;
    const message = JSON.parse(data) as Chat;
    if (actor.kind !== 'session' && data.length > 90_000) {
      message.views = message.views.map((view) => ({
        image: view.image,
        kind: view.kind,
        sheetId: view.sheetId,
      }));
    }
    const length =
      data.length > 90_000 ? JSON.stringify(message).length : data.length;
    if (size + length > (actor.kind === 'session' ? 2_000_000 : 90_000)) break;
    messages.push(message);
    size += length;
  }
  if (actor.kind !== 'session' && !chatOnly(ledger, actor)) {
    const user = messages.findLast((m) => m.sender === 'user');
    const cursor = prefix + 'seen:' + actor.key;
    // Reading after an ID acknowledges it. Otherwise a new connection resuming
    // from there stays unread and never sleeps in activity.
    const seen = Math.max(user?.id ?? 0, Math.min(after, last));
    if (seen > (ledger.kv.get<number>(cursor) ?? 0))
      ledger.kv.put(cursor, seen);
  }
  return {
    messages,
    paused: paused(ledger, actor),
    last,
    chatOnly: chatOnly(ledger, actor),
  };
}
export async function append(
  ledger: Ledger,
  actor: Actor,
  projectId: string,
  operationId: string,
  input: Fields,
  view: (input: Fields) => SharedPlan | Promise<SharedPlan>,
) {
  const op = await operation(actor, operationId, { message: input });
  const saved = ledger.replay(op) as Chat | undefined;
  if (saved) return saved;
  requireThat(
    !chatOnly(ledger, actor),
    409,
    'The user switched to their AI chat. Continue there.',
  );
  const prefix = chatKey(actor);
  const next = (ledger.kv.get<number>(prefix + 'last') ?? 0) + 1;
  if (actor.kind === 'session')
    requireThat(
      next === input.id,
      409,
      'Another message arrived. Review it and send again.',
    );
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const attachments =
    actor.kind === 'session' && Array.isArray(input.attachments)
      ? input.attachments.map((v: unknown) => safeFile(v, projectId))
      : [];
  const views =
    actor.kind === 'session' && Array.isArray(input.views)
      ? input.views.map((v: unknown) => {
          const data = fields(v);
          requireThat(
            data.projectId === projectId,
            400,
            'Wrong project for view',
          );
          if (data.image) data.image = safeFile(data.image, projectId);
          return data;
        })
      : [];
  if (actor.kind !== 'session' && input.view)
    views.push({ ...(await view(fields(input.view))) });
  requireThat(
    attachments.length + views.length <= 8 &&
      text.length <= 32000 &&
      (text || attachments.length || views.length),
    400,
    'Provide text or a view',
  );
  const message: Chat = {
    id: next,
    sender: actor.kind === 'session' ? 'user' : 'agent',
    text,
    attachments,
    views,
    createdAt: new Date().toISOString(),
  };
  const data = JSON.stringify(message);
  requireThat(
    data.length < 350_000,
    413,
    'Reduce the number of attached views',
  );
  return ledger.commit(actor, op, message, () => {
    ledger.kv.put(prefix + String(next), data);
    ledger.kv.put(prefix + 'last', next);
    if (message.sender === 'user') ledger.kv.put(prefix + 'user', next);
  });
}
