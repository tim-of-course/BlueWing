import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudStorage } from '../../src/cloud/storage';
import { uploadSource } from '../../src/cloud/upload';
import type { Directory, Edit } from '../../src/cloud/protocol';
import type { Sheet } from '../../src/core/types';
import type { PdfDocuments } from '../../src/pdf/documents';
import { fixture } from '../fixtures/quantity-project';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function hosted(
  run: (
    store: CloudStorage,
    session: ReturnType<CloudStorage['attach']>,
  ) => Promise<void>,
) {
  const project = fixture();
  project.id = crypto.randomUUID();
  const store = new CloudStorage({
    user: { id: 'one', role: 'editor', orgId: 'org' },
  } as Directory);
  const globals = {
    history: { replaceState() {} },
    location: { origin: 'http://localhost', protocol: 'http:' },
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
    document: new EventTarget(),
    WebSocket: class {
      close() {}
    },
    fetch: () =>
      Promise.resolve(
        Response.json({
          snapshot: project,
          revision: 0,
          history: { undo: [], redo: [] },
        }),
      ),
  };
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  try {
    await store.open(project.id);
    const session = store.attach(await store.load(), {} as PdfDocuments);
    await run(store, session);
  } finally {
    await store.close();
    for (const key of Object.keys(globals)) {
      const descriptor = saved[key as keyof typeof saved];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

void test('refresh and unrelated edits pass a pending import, which appends after concurrent sheets', () =>
  hosted(async (store, session) => {
    const started = gate(),
      complete = gate();
    const project = session.project;
    const page = project.sheets.s;
    assert.ok(page);
    const sync = () => ({
      snapshot: project,
      revision: project.revision,
      history: { undo: [], redo: [] },
    });
    const edits: Edit[] = [];
    let starts = 0;
    globalThis.fetch = async (url, init) => {
      if ((url as string).endsWith('/start')) {
        starts++;
        return Response.json({ partSize: 8 });
      }
      if (init?.method === 'PUT')
        return Response.json({ partNumber: 1, etag: 'one' });
      if ((url as string).endsWith('/complete')) {
        started.release();
        await complete.promise;
        return Response.json({ ready: true });
      }
      if (init?.method === 'GET') return Response.json(sync());
      const edit = JSON.parse(init?.body as string) as Edit;
      edits.push(edit);
      if (edit.name === 'batch' && edit.expectedRevision < project.revision)
        return Response.json({ error: 'Sheet changed' }, { status: 409 });
      project.revision++;
      return Response.json({
        sync: sync(),
        result: { changed: true, preview: false },
      });
    };
    store.stageAsset({ id: 'new', name: 'plan.pdf', data: new Uint8Array(1) });
    const commands = [0, 1].map((index) => ({
      name: 'sheet.put',
      payload: {
        ...page,
        id: 'p' + String(index),
        assetId: 'new',
        order: index + 1,
      },
    }));
    const pending = session.dispatchWithoutProject({
      ...session.observation,
      name: 'batch',
      payload: { commands },
    });
    await started.promise;
    assert.equal(store.progress, 'Uploading 100%');
    project.sheets.remote = { ...page, id: 'remote', order: 4 };
    project.revision++;
    store.refresh();
    await session.dispatchWithoutProject({
      ...session.observation,
      name: 'project.rename',
      payload: { name: 'Test' },
    });
    assert.equal(session.project.sheets.remote?.order, 4);
    assert.deepEqual(
      edits.map((edit) => [edit.name, edit.expectedRevision]),
      [['project.rename', 0]],
    );
    project.sheets.late = { ...page, id: 'late', order: 7 };
    project.revision++;
    complete.release();
    await pending;
    assert.equal(starts, 1);
    assert.equal(store.progress, '');
    assert.deepEqual(
      edits.map((edit) => edit.expectedRevision),
      [0, 2, 3],
    );
    assert.notEqual(edits[1]?.operationId, edits[2]?.operationId);
    const pages = (edits[2]?.payload as { commands: { payload: Sheet }[] })
      .commands;
    assert.deepEqual(
      pages.map((c) => [c.payload.id, c.payload.order]),
      [
        ['p0', 8],
        ['p1', 9],
      ],
    );
  }));

void test('closing the project stops after the parts in flight and never sends a sheet edit', () =>
  hosted(async (store, session) => {
    const started = gate(),
      sent = gate();
    const methods: string[] = [];
    globalThis.fetch = (url, init) => {
      methods.push(String(init?.method));
      if ((url as string).endsWith('/start'))
        return Promise.resolve(Response.json({ partSize: 1 }));
      if (init?.method === 'PUT') {
        started.release();
        return sent.promise.then(() =>
          Response.json({ partNumber: 1, etag: 'one' }),
        );
      }
      return Promise.resolve(Response.json({}));
    };
    store.stageAsset({ id: 'new', name: 'plan.pdf', data: new Uint8Array(9) });
    const pending = session.dispatchWithoutProject({
      ...session.observation,
      name: 'sheet.put',
      payload: { ...session.project.sheets.s, id: 'new', assetId: 'new' },
    });
    await started.promise;
    const rejected = assert.rejects(pending, /abort/i);
    await store.close();
    sent.release();
    await rejected;
    assert.deepEqual(methods, ['POST', 'PUT', 'PUT', 'PUT', 'DELETE']);
  }));

void test('an import outlasts repeated sheet conflicts, even during a draft, without uploading again', () =>
  hosted(async (store, session) => {
    const project = session.project;
    const page = project.sheets.s;
    assert.ok(page);
    const sync = () => ({
      snapshot: project,
      revision: project.revision,
      history: { undo: [], redo: [] },
    });
    let conflicts = 12,
      moving = true,
      puts = 0;
    const edits: Edit[] = [];
    globalThis.fetch = (url, init) => {
      const reply = (value: unknown, status = 200) =>
        Promise.resolve(Response.json(value, { status }));
      if ((url as string).endsWith('/start')) return reply({ partSize: 8 });
      if (init?.method === 'PUT') {
        puts++;
        return reply({ partNumber: 1, etag: 'one' });
      }
      if ((url as string).endsWith('/complete')) return reply({ ready: true });
      if (init?.method === 'GET') return reply(sync());
      const edit = JSON.parse(init?.body as string) as Edit;
      edits.push(edit);
      if (conflicts-- > 0) {
        if (moving) {
          const id = 'remote' + String(conflicts);
          project.sheets[id] = { ...page, id, order: 100 - conflicts };
          project.revision++;
        }
        return reply({ error: 'Sheet changed' }, 409);
      }
      project.revision++;
      return reply({ sync: sync(), result: { changed: true } });
    };
    const add = (id: string) => {
      store.stageAsset({ id, name: 'plan.pdf', data: new Uint8Array(1) });
      return session.dispatchWithoutProject({
        ...session.observation,
        name: 'sheet.put',
        payload: { ...page, id, assetId: id, order: 1 },
      });
    };
    store.drafting = () => true;
    await add('new');
    assert.equal(puts, 1);
    assert.equal(edits.length, 13);
    assert.equal(new Set(edits.map((edit) => edit.operationId)).size, 13);
    assert.equal((edits.at(-1)?.payload as Sheet).order, 101);

    // A conflict that no new revision explains cannot be retried away.
    conflicts = 5;
    moving = false;
    edits.length = 0;
    await assert.rejects(add('other'), /Sheet changed/);
    assert.equal(edits.length, 1);
  }));

void test('a part is only sent again once the server answers, a bounded number of times', async () => {
  const original = globalThis.fetch;
  const timer = globalThis.setTimeout;
  const now = Date.now;
  let elapsed = 0;
  Date.now = () => elapsed;
  globalThis.setTimeout = ((callback: () => void, ms: number) => {
    elapsed += ms;
    return timer(callback, 0);
  }) as typeof setTimeout;
  const source = {
    id: 'pdf',
    name: 'plan.pdf',
    length: 3,
    read: (_offset: number, length: number) => new Uint8Array(length),
  };
  // Run one upload whose second part fails, and list its later requests.
  const upload = async (
    status: number,
    part: (sends: number) => boolean,
    probe: (probes: number) => boolean = () => true,
  ) => {
    elapsed = 0;
    const paths: string[] = [];
    const count = (path: string) => paths.filter((p) => p === path).length;
    globalThis.fetch = (url, init) => {
      const path = (url as string).split('/').at(-1) ?? '';
      paths.push(init?.method === 'DELETE' ? 'delete' : path);
      const ok =
        path === '2'
          ? part(count('2'))
          : path !== 'start' || count('start') === 1 || probe(count('start'));
      if (!ok && !status) return Promise.reject(new TypeError('offline'));
      return Promise.resolve(
        ok
          ? Response.json({ partSize: 1, partNumber: Number(path), etag: path })
          : Response.json({ error: 'failed' }, { status }),
      );
    };
    const error = await uploadSource('projects/test', source, () => {}).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    assert.deepEqual(paths.slice(0, 4), ['start', '1', '2', '3']);
    return { error, rest: paths.slice(4) };
  };
  try {
    const recovered = await upload(
      503,
      (sends) => sends > 1,
      (probes) => probes > 6,
    );
    assert.equal(recovered.error, undefined);
    assert.deepEqual(recovered.rest, [
      ...Array<string>(6).fill('start'),
      '2',
      'complete',
    ]);
    const resend = ['start', '2'];
    for (const status of [503, 0]) {
      const broken = await upload(status, () => false);
      assert.ok(broken.error);
      assert.deepEqual(broken.rest, [
        ...resend,
        ...resend,
        ...resend,
        'delete',
      ]);
      const down = await upload(
        status,
        () => false,
        () => false,
      );
      assert.ok(down.error);
      assert.equal(elapsed, 60_000);
      assert.ok(!down.rest.includes('2'));
      assert.equal(down.rest.at(-1), 'delete');
    }
    for (const status of [401, 403, 413, 429]) {
      const refused = await upload(status, () => false);
      assert.ok(refused.error);
      assert.equal(elapsed, 0);
      assert.deepEqual(refused.rest, ['delete']);
    }
  } finally {
    globalThis.fetch = original;
    globalThis.setTimeout = timer;
    Date.now = now;
  }
});
