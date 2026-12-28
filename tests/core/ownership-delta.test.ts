import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  expandOwnership,
  packOwnership,
  type WireChange,
} from '../../src/cloud/ownership-delta';
import type { Directory } from '../../src/cloud/protocol';
import { CloudStorage } from '../../src/cloud/storage';
import { LocalModels } from '../../cloud/renderer/src/local-models';
import { createProject } from '../../src/core/geometry';
import {
  packRevision,
  type JournalChange,
} from '../../src/core/membership-delta';
import { ProjectSession, type RevisionChange } from '../../src/core/session';
import type { ModelUpdate } from '../../src/cloud/jobs';
import type { Project } from '../../src/core/types';
import type { PdfDocuments } from '../../src/pdf/documents';

function serialized<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function source(size: number) {
  const project = createProject('Ownership', crypto.randomUUID());
  project.sheets.s = {
    id: 's',
    name: 'Plan',
    assetId: 'asset',
    pageIndex: 0,
    width: 612,
    height: 396,
  };
  const geometries = Array.from({ length: size }, () => {
    const id = crypto.randomUUID();
    project.geometries[id] = {
      id,
      name: 'Count',
      kind: 'count',
      sheetId: 's',
      points: [{ x: 1, y: 1 }],
    };
    return id;
  });
  project.takeoffs.co = {
    id: 'co',
    name: 'Change',
    kind: 'change-order',
    mainTakeoffId: 'main',
    owned: { geometries, groups: ['g'], recipes: [], assignments: [] },
  };
  project.groups.g = { id: 'g', name: 'Framing', geometryIds: geometries };
  return { project, ids: geometries };
}
class Replica extends ProjectSession {
  receive(updates: WireChange[]) {
    this.synchronize(expandOwnership(updates, () => this.workspaceView()));
  }
}
async function commit(
  session: ProjectSession,
  name: string,
  payload?: unknown,
): Promise<RevisionChange> {
  await session.dispatchWithoutProject({
    ...session.observation,
    takeoffId: 'co',
    name,
    payload,
  });
  const change = session.lastChange;
  assert.ok(change);
  return change;
}
const pack = (change: RevisionChange) =>
  serialized(packOwnership(packRevision(change)));

void test('ownership deltas restore the exact journal entry, singly and as a suffix', async () => {
  const { project, ids } = source(200);
  const head = new ProjectSession(project);
  const live = new Replica(project);
  const wire: WireChange[] = [];
  const saved: JournalChange[] = [];
  const save = async (name: string, payload?: unknown) => {
    const before = head.project;
    const change = await commit(head, name, payload);
    const packed = pack(change);
    assert.equal(
      JSON.stringify(expandOwnership([packed], () => before)),
      JSON.stringify([packRevision(change)]),
    );
    live.receive([packed]);
    assert.equal(live.serializeProject(), head.serializeProject());
    wire.push(packed);
    saved.push(serialized(packRevision(change)));
    return packed;
  };
  const added = crypto.randomUUID();
  assert.ok(
    'format' in (await save('geometry.copy', { id: ids[3], newId: added })),
  );
  await save('geometry.delete', { id: ids[90] });
  await save('history.undo');
  await save('history.undo');
  await save('history.redo');
  await save('batch', {
    commands: [ids[0], ids[100], ids[199]].map((id) => ({
      name: 'geometry.delete',
      payload: { id },
    })),
  });
  await save('takeoff.rename', { id: 'co', name: 'Second' });
  await save('takeoff.delete', { id: 'co' });
  await save('history.undo');
  await save('geometry.delete', { id: ids[7] });
  assert.equal(
    JSON.stringify(expandOwnership(wire, () => project)),
    JSON.stringify(saved),
  );
  for (const at of [0, 4]) {
    const late = new Replica(project);
    late.receive(wire.slice(0, at));
    late.receive(wire);
    assert.equal(late.serializeProject(), head.serializeProject());
  }
});

void test('an ownership delta stays small and rejects a base or body that does not match', async () => {
  const sizes = [];
  for (const size of [6, 2000]) {
    const { project, ids } = source(size);
    const head = new ProjectSession(project);
    const change = await commit(head, 'geometry.copy', {
      id: ids[0],
      newId: crypto.randomUUID(),
    });
    const packed = pack(change);
    sizes.push(JSON.stringify(packed).length);
    if (size === 6) {
      assert.ok(!('format' in packed));
      continue;
    }
    assert.ok('format' in packed && packed.format === 'members/2');
    const swapped = serialized(project);
    swapped.takeoffs.co?.owned.geometries?.reverse();
    const shorter = serialized(project);
    shorter.takeoffs.co?.owned.geometries?.pop();
    const missing = serialized(project);
    delete missing.takeoffs.co;
    for (const base of [swapped, shorter, missing])
      assert.throws(
        () => expandOwnership([packed], () => base),
        /does not match/,
      );
  }
  assert.ok((sizes[1] ?? Infinity) < 3000);
});

void test('a helper drops a cached model that rejects a delta, then accepts a snapshot', async () => {
  const { project, ids } = source(200);
  const head = new ProjectSession(project);
  const change = await commit(head, 'geometry.delete', { id: ids[5] });
  const models = new LocalModels(project.id);
  const wire = (value: Project) => ({
    version: 1 as const,
    deviceOnly: true,
    jobs: [
      {
        projectId: project.id,
        takeoffId: 'co',
        revision: value.revision,
        task: { kind: 'calculate' as const, project: value },
      },
    ],
  });
  const update = {
    projectId: project.id,
    takeoffId: 'co',
    revision: 1,
    task: { kind: 'calculate' },
    from: { workId: '', revision: 0, compact: 2 },
    changes: [pack(change)],
  } as ModelUpdate;
  const send = () =>
    models.resolve(
      { version: 1, deviceOnly: true, jobs: [], update },
      models.get(''),
    );
  const wrong = serialized(project);
  wrong.takeoffs.co?.owned.geometries?.reverse();
  models.resolve(wire(wrong) as never, undefined);
  assert.throws(send, /does not match/);
  assert.equal(models.bases(), '');
  models.resolve(wire(serialized(project)) as never, undefined);
  send();
  assert.equal(
    JSON.stringify(models.get('')?.project),
    head.serializeProject(),
  );
});

void test('a browser that rejects a delta keeps the saved edit and fetches one snapshot', async () => {
  const { project, ids } = source(200);
  const head = new ProjectSession(project);
  const history = { undo: [], redo: [] };
  const store = new CloudStorage({
    user: { id: 'one', role: 'editor', orgId: 'org' },
  } as unknown as Directory);
  const requests: string[] = [];
  let offline = false;
  const globals = {
    history: { replaceState() {} },
    location: { origin: 'http://localhost', protocol: 'http:' },
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
    document: new EventTarget(),
    WebSocket: class {
      close() {}
    },
    fetch: async (url: string, init: RequestInit) => {
      const edit = init.method === 'POST';
      requests.push(edit ? 'edit' : (url.split('?')[1] ?? 'open'));
      if (!edit) {
        if (offline) throw new TypeError('offline');
        return Response.json({
          snapshot: head.project,
          revision: head.project.revision,
          history,
        });
      }
      const { name, payload } = JSON.parse(init.body as string) as {
        name: string;
        payload: unknown;
      };
      const packed = pack(await commit(head, name, payload));
      assert.ok('format' in packed && packed.format === 'members/2');
      const [span] = packed.spans;
      assert.ok(span);
      span[4] ^= 1;
      return Response.json({
        result: { changed: true, preview: false },
        sync: { revision: packed.revision, changes: [packed], history },
      });
    },
  };
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  try {
    await store.open(project.id);
    const session = store.attach(await store.load(), {} as PdfDocuments);
    const remove = (id: string | undefined) =>
      session.dispatchWithoutProject({
        ...session.observation,
        takeoffId: 'co',
        name: 'geometry.delete',
        payload: { id },
      });
    // Two edits queued together must both survive the recovery between them.
    const replies = await Promise.all([remove(ids[0]), remove(ids[1])]);
    assert.ok(replies.every((reply) => reply.changed));
    await settle();
    assert.deepEqual(requests, ['open', 'edit', 'edit', 'after=-1']);
    assert.equal(session.serializeProject(), head.serializeProject());
    assert.equal(Object.keys(session.project.geometries).length, 198);

    // An unreachable server is reported, without a tight retry loop.
    offline = true;
    requests.length = 0;
    await remove(ids[2]);
    await settle();
    assert.deepEqual(requests, ['edit', 'after=-1']);
    assert.equal(store.status, 'Reconnecting');
    offline = false;
    store.refresh();
    await settle();
    assert.equal(requests.at(-1), 'after=-1');
    assert.equal(session.serializeProject(), head.serializeProject());
    store.refresh();
    await settle();
    assert.equal(requests.at(-1), 'after=3');
  } finally {
    await store.close();
    for (const key of Object.keys(globals)) {
      const descriptor = saved[key as keyof typeof saved];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
