import { apiVersion, type Edit } from '../../src/cloud/protocol';
import { createProject } from '../../src/core/geometry';
import {
  accountApi,
  authenticate,
  checkProject,
  library,
  limit,
  login,
  sameSite,
  session,
} from './access';
import { assetApi } from './assets';
import { countImages, imageApi } from './chat';
import { callback, identityApi } from './identity';
import { copyProject, importProject, storageReport } from './transfers';
import {
  body,
  failure,
  id,
  integer,
  json,
  Problem,
  requireThat,
  requireWrite,
  str,
  type Actor,
} from './common';
import { room, workspace, type Env } from './env';
import { unwrap } from './ledger';
import { skillApi } from './skills';
import { terminalApi, pairingApi } from './terminal';
import { emptyTrash, recoverProject, trashProject } from './trash';
import { provider } from './oauth';
export { ProjectRoom, WorkRoom } from './rooms';
export { RenderHost } from './compute';

type Reply = ReadableStream<Uint8Array> | undefined;
/** Large projects arrive as a stream of the reply's last fields. */
function projectReply(request: Request, sync: object, edit?: object) {
  const { stream, ...rest } = sync as { stream?: Reply };
  if (!stream) return json(edit ? { ...edit, sync: rest } : rest);
  if (request.headers.get('x-bluewing-catch-up-v1') !== '1') {
    // An edit was saved. Its reply only loses the project itself.
    if (edit) return json({ ...edit, sync: rest });
    throw new Problem(
      409,
      'Bluewing has been updated. Reload this tab to open this project.',
    );
  }
  const text = (value: object) => JSON.stringify(value).slice(0, -1);
  const comma = Object.keys(rest).length ? ',' : '';
  const start = `${edit ? text(edit) + ',"sync":' : ''}${text(rest)}${comma}`;
  const encoder = new TextEncoder();
  const wrap = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(start));
    },
    flush(controller) {
      controller.enqueue(encoder.encode(edit ? '}}' : '}'));
    },
  });
  const { headers } = json(null);
  return new Response(stream.pipeThrough(wrap), { headers });
}

async function create(env: Env, actor: Actor, request: Request) {
  requireWrite(actor);
  const input = await body(request, 2048);
  const projectId = id(input.id);
  requireThat(
    /^[a-f0-9-]{36}$/.test(projectId),
    400,
    'Create a project with a new UUID',
  );
  const name = str(input.name, 'project name', 250);
  const project = createProject(
    name,
    projectId,
    (await library(env, actor)).standardSizes,
  );
  const inserted = await env.DIRECTORY.prepare(
    'INSERT OR IGNORE INTO projects(id,org_id,name,creator) VALUES(?,?,?,?)',
  )
    .bind(projectId, actor.orgId, name, actor.id)
    .run();
  if (!inserted.meta.changes) {
    const existing = await env.DIRECTORY.prepare(
      'SELECT id FROM projects WHERE id=? AND org_id=? AND creator=? AND name=? AND revision>=0 AND copied_from IS NULL AND ready IN (0,1)',
    )
      .bind(projectId, actor.orgId, actor.id, name)
      .first();
    requireThat(existing, 409, 'This project ID is in use');
  }
  const snapshot = unwrap(
    await room(env, actor, projectId).initialize(project),
  );
  await env.DIRECTORY.prepare(
    'UPDATE projects SET ready=1 WHERE id=? AND org_id=? AND ready=0',
  )
    .bind(projectId, actor.orgId)
    .run();
  return json(snapshot, 201);
}
async function api(request: Request, env: Env, url: URL) {
  const path = url.pathname;
  const method = request.method;
  const bearer = request.headers.get('authorization');
  if (path.startsWith('/api/terminal/')) return terminalApi(env, request, path);
  const device = !!bearer;
  if (!device) sameSite(request);
  if (!device && path === '/api/login' && method === 'POST')
    return login(env, request);
  if (!device && (path === '/api/sign-in' || path.startsWith('/api/sign-in/')))
    return identityApi(env, request, url);
  if (path === '/api/version' && method === 'GET') return json({ apiVersion });
  const match = /^\/api\/projects\/([^/]+)(?:\/(.*))?$/.exec(path);
  const action = match?.[2] ?? '';
  const compact =
    request.headers.get('x-bluewing-members-v2') === '1'
      ? (2 as const)
      : request.headers.get('x-bluewing-members-v1') === '1';
  if (device)
    requireThat(
      match &&
        ['GET', 'HEAD'].includes(method) &&
        (action === 'device' ||
          action === 'model' ||
          action.startsWith('assets/')),
      403,
      'Use the MCP endpoint',
    );
  const actor = device
    ? await authenticate(env, 'token', bearer.replace(/^Bearer /i, ''))
    : await session(env, request);
  requireThat(!actor.terminal, 403, 'Use the MCP endpoint');
  const member =
    action === 'live'
      ? url.searchParams.get('member')
      : request.headers.get('x-bluewing-member');
  requireThat(
    !member || member === actor.id,
    401,
    'Your account changed. Reload this tab.',
  );
  await limit(env.API_LIMIT, 'editor:' + actor.id);
  if (!['GET', 'HEAD'].includes(method) && path !== '/api/logout') {
    requireThat(
      request.headers.get('x-bluewing-api') === apiVersion,
      409,
      'Bluewing has been updated. Reload this tab.',
    );
  }
  if (path.startsWith('/api/pairings'))
    return pairingApi(env, actor, request, path);
  if (path === '/api/projects' && method === 'POST')
    return create(env, actor, request);
  if (path === '/api/skills' || path.startsWith('/api/skills/'))
    return skillApi(env, actor, request, path);
  if (path === '/api/storage' && method === 'GET')
    return storageReport(env, actor);
  if (
    path.startsWith('/api/imports/') &&
    (method === 'POST' || method === 'DELETE')
  )
    return importProject(
      env,
      actor,
      id(path.slice('/api/imports/'.length)),
      request,
    );
  if (!match) return accountApi(env, actor, request, path);
  const projectId = id(match[1]);
  if (action === 'trash' && method === 'POST')
    return trashProject(env, actor, projectId);
  if (action === 'recover' && method === 'POST')
    return recoverProject(env, actor, projectId);
  await checkProject(env, actor, projectId, action.startsWith('assets/'));
  if (action === 'copy' && method === 'POST')
    return copyProject(env, actor, projectId, request);
  const object = room(env, actor, projectId);
  if (action === 'proposals' && method === 'GET') {
    requireWrite(actor);
    return json(unwrap(await object.inbox(actor)));
  }
  const proposal = /^proposals\/([^/]+)(?:\/(apply|discard))?$/.exec(action);
  if (proposal) {
    requireWrite(actor);
    const workId = id(proposal[1]);
    const address = { projectId, workId };
    const draft = workspace(env, actor, projectId, workId);
    if (!proposal[2] && method === 'GET')
      return json(unwrap(await draft.inspectDraft(actor, address)));
    requireThat(proposal[2] && method === 'POST', 405, 'Invalid review action');
    const value = await body(request, 2048);
    const operationId = id(value.operationId);
    const revision = integer(value.expectedRevision, 'draft revision');
    const attempt =
      value.attempt === undefined
        ? undefined
        : integer(value.attempt, 'assignment attempt');
    if (proposal[2] === 'discard')
      return json(
        unwrap(
          await draft.discard(actor, address, operationId, revision, attempt),
        ),
      );
    const liveRevision = integer(value.expectedLiveRevision, 'live revision');
    return json(
      unwrap(
        await draft.submit(
          actor,
          address,
          operationId,
          revision,
          liveRevision,
          value.acceptWarnings !== true,
          attempt,
        ),
      ),
    );
  }
  if (action.startsWith('images/'))
    return imageApi(env, actor, projectId, id(action.slice(7)), request);
  if (action === 'messages' && method === 'GET') {
    const after = integer(
      Number(url.searchParams.get('after') ?? -1),
      'cursor',
      -1,
    );
    return json(unwrap(await object.messages(actor, after, 100)));
  }
  if (action === 'messages' && method === 'POST') {
    const value = await body(request);
    return json(unwrap(await object.send(actor, id(value.operationId), value)));
  }
  if (action === 'chat-mode' && method === 'POST') {
    const { chatOnly } = await body(request, 256);
    requireThat(
      typeof chatOnly === 'boolean',
      400,
      'Choose a conversation mode.',
    );
    return json(unwrap(await object.setChatOnly(actor, chatOnly)));
  }
  if (action === 'pause' && method === 'POST') {
    const { paused } = await body(request, 256);
    requireThat(typeof paused === 'boolean', 400, 'Choose pause or resume');
    return json(unwrap(await object.pause(actor, paused)));
  }
  if (action.startsWith('assets/')) {
    const [, asset, part, ...more] = action.split('/');
    requireThat(!more.length, 404, 'Invalid asset route');
    return assetApi(env, actor, projectId, id(asset), part ?? '', request);
  }
  if ((action === 'live' || action === 'device') && method === 'GET') {
    requireThat(
      request.headers.get('upgrade')?.toLowerCase() === 'websocket',
      400,
      'Use WebSocket',
    );
    requireThat(
      device
        ? action === 'device'
        : action === 'live' && request.headers.get('origin') === url.origin,
      403,
      'Invalid connection',
    );
    return object.fetch('https://project.internal/', {
      headers: {
        upgrade: 'websocket',
        'x-member': actor.id,
        'x-key': actor.key,
        'x-device': device
          ? actor.computeOnly
            ? 'team'
            : 'helper'
          : url.searchParams.get('compute') === '1'
            ? 'web'
            : 'watch',
      },
    });
  }
  if (action === 'model' && method === 'GET') {
    const workId = url.searchParams.get('work');
    requireThat(
      device && !(workId && actor.computeOnly),
      403,
      'Open this project in the editor.',
    );
    const lines = workId
      ? await workspace(env, actor, projectId, id(workId)).model(actor, {
          projectId,
          workId,
        })
      : await object.model();
    return new Response(unwrap(lines), {
      headers: {
        'content-type': 'application/x-ndjson',
        'cache-control': 'private, no-store',
      },
    });
  }
  if (!action && method === 'GET') {
    const after = integer(
      Number(url.searchParams.get('after') ?? -1),
      'revision',
      -1,
    );
    return projectReply(
      request,
      unwrap(await object.sync(actor, after, compact)),
    );
  }
  if (method === 'GET' && /^versions\/\d+$/.test(action)) {
    return projectReply(
      request,
      unwrap(
        await object.version(
          actor,
          integer(Number(action.slice('versions/'.length)), 'revision'),
        ),
      ),
    );
  }
  if (action === 'compute' && method === 'GET')
    return json(await object.computeReport(actor));
  if (action === 'activity' && method === 'GET') {
    return json(
      unwrap(
        await object.activity(
          actor,
          integer(Number(url.searchParams.get('after') ?? 0), 'revision'),
        ),
      ),
    );
  }
  if (action === 'edit' && method === 'POST') {
    const edit = (await body(request, 1_500_000)) as unknown as Edit;
    const reply = unwrap(await object.edit(actor, edit));
    const sync = unwrap(
      await object.sync(actor, edit.expectedRevision, compact),
    );
    return projectReply(request, sync, reply);
  }
  throw new Problem(404, 'Unknown project operation');
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return await api(request, env, url);
      if (url.pathname === '/auth/callback')
        return await callback(env, request, url);
      if (
        url.pathname === '/authorize' ||
        url.pathname === '/mcp' ||
        url.pathname.startsWith('/.well-known/') ||
        url.pathname.startsWith('/oauth/')
      ) {
        if (
          url.pathname === '/oauth/register' ||
          (url.pathname === '/authorize' && request.method === 'GET')
        )
          await limit(
            env.LOGIN_LIMIT,
            request.headers.get('cf-connecting-ip') ?? 'local',
          );
        return await provider(url.origin).fetch(request, env, ctx);
      }
      return await env.ASSETS.fetch(request);
    } catch (error) {
      return failure(error);
    }
  },
  async scheduled(_event: ScheduledController, env: Env) {
    await emptyTrash(env);
    await countImages(env);
  },
} satisfies ExportedHandler<Env>;
