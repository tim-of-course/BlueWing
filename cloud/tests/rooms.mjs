import { mock } from 'bun:test';
import { ProjectServer } from '../src/project-server.ts';
import { readLines } from '../../src/cloud/project-stream.ts';

// Bun shares this mock with every test file in the process.
void mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx, env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
globalThis.WebSocketRequestResponsePair ??= class {};
const { ProjectRoom, WorkRoom } = await import('../src/rooms.ts');

function storage() {
  const rows = new Map();
  return {
    rows,
    setAlarm: () => Promise.resolve(),
    kv: {
      get: (key) => structuredClone(rows.get(key)),
      put: (key, value) => void rows.set(key, structuredClone(value)),
      delete: (key) => rows.delete(key),
      list: ({ prefix }) =>
        structuredClone([...rows].filter(([key]) => key.startsWith(prefix))),
    },
    transactionSync(perform) {
      const saved = new Map(rows);
      try {
        perform();
      } catch (error) {
        rows.clear();
        for (const [key, value] of saved) rows.set(key, value);
        throw error;
      }
    },
  };
}
/** The container's routes, without HTTP. */
export async function respond(server, path, body) {
  if (path === '/load') {
    const lines = readLines(new Response(body).body);
    return Response.json(await server.load(lines));
  }
  const input = JSON.parse(body);
  if (path === '/project') return Response.json(await server.run(input));
  if (path === '/outline') {
    const outline = server.outline(input);
    return outline
      ? Response.json(outline)
      : new Response(null, { status: 404 });
  }
  const lines = server.read(input);
  return lines
    ? new Response([...lines].join('\n'))
    : new Response(null, { status: 404 });
}
/** Real rooms that share one project server and keep their rows. */
export function rooms(send) {
  const saved = new Map();
  const tasks = [];
  const calls = [];
  /** Accepted sockets of the live project. They outlive an evicted object. */
  const sockets = [];
  const state = { server: new ProjectServer(), send, calls, sockets };
  const open = (Room, live) => (name) => {
    let room = live.get(name);
    if (!room) {
      if (!saved.has(name)) saved.set(name, storage());
      const ctx = {
        id: { name },
        storage: saved.get(name),
        waitUntil: (task) => tasks.push(task),
        setWebSocketAutoResponse() {},
        getWebSocketAutoResponseTimestamp: (socket) => socket.pinged ?? null,
        getWebSockets: (tag) =>
          Room === ProjectRoom
            ? sockets.filter((s) => !tag || s.tags.includes(tag))
            : [],
      };
      room = new Room(ctx, env);
      live.set(name, room);
    }
    return room;
  };
  const projects = new Map();
  const drafts = new Map();
  const env = {
    MEMBERSHIP_JOURNAL: 'compact',
    WORKSPACE_STORAGE: 'pinned',
    DIRECTORY: {
      prepare: () => ({
        bind: () => ({
          first: () => Promise.resolve({ 1: 1 }),
          run: () => Promise.resolve({ meta: { changes: 1 } }),
          all: () => Promise.resolve({ results: [{ id: 'asset' }] }),
        }),
      }),
    },
    PROJECTS: { getByName: open(ProjectRoom, projects) },
    WORK: { getByName: open(WorkRoom, drafts) },
    RENDER: {
      getByName: () => ({
        fetch: (url, { body }) => {
          const path = new URL(url).pathname;
          calls.push(path);
          return state.send
            ? state.send(path, body)
            : respond(state.server, path, body);
        },
      }),
    },
  };
  return Object.assign(state, {
    env,
    saved,
    /** Every object loses its memory, as after an idle hour. */
    evict() {
      projects.clear();
      drafts.clear();
    },
    async settle() {
      while (tasks.length) await tasks.pop();
    },
  });
}
export const owner = {
  id: 'owner',
  key: 'session',
  orgId: 'org',
  name: 'Owner',
  kind: 'session',
  role: 'owner',
  writable: true,
  noCloudJobs: 0,
};
export const agent = { ...owner, key: 'agent', kind: 'token' };
