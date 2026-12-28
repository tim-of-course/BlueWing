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

void test('closing the project cancels pending parts and never sends a sheet edit', () =>
  hosted(async (store, session) => {
    const started = gate();
    const methods: string[] = [];
    globalThis.fetch = (url, init) => {
      methods.push(String(init?.method));
      if ((url as string).endsWith('/start'))
        return Promise.resolve(Response.json({ partSize: 8 }));
      if (init?.method === 'PUT') {
        started.release();
        return new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => {
            reject(new Error('cancelled'));
          }),
        );
      }
      return Promise.resolve(Response.json({}));
    };
    store.stageAsset({ id: 'new', name: 'plan.pdf', data: new Uint8Array(1) });
    const pending = session.dispatchWithoutProject({
      ...session.observation,
      name: 'sheet.put',
      payload: { ...session.project.sheets.s, id: 'new', assetId: 'new' },
    });
    await started.promise;
    const rejected = assert.rejects(pending, /abort/i);
    await store.close();
    await rejected;
    assert.deepEqual(methods, ['POST', 'PUT', 'DELETE']);
  }));

void test('only failed parts retry, and quota and authorization failures clean up immediately', async () => {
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
  try {
    for (const status of [503, 401, 413, 502]) {
      elapsed = 0;
      const paths: string[] = [];
      let tries = 0;
      globalThis.fetch = (url, init) => {
        const part = (url as string).split('/').at(-1) ?? '';
        paths.push(init?.method === 'DELETE' ? 'delete' : part);
        if (part === 'start')
          return Promise.resolve(Response.json({ partSize: 1 }));
        if (part === '2' && (status === 502 || ++tries <= 3))
          return Promise.resolve(
            Response.json({ error: 'failed' }, { status }),
          );
        return Promise.resolve(
          Response.json({ partNumber: Number(part), etag: part }),
        );
      };
      const pending = uploadSource('projects/test', source, () => {});
      if (status === 503) await pending;
      else await assert.rejects(pending, /failed/);
      if (status === 502) {
        assert.equal(elapsed, 60_000);
        assert.equal(paths.at(-1), 'delete');
        continue;
      }
      assert.equal(elapsed > 0, status === 503);
      assert.deepEqual(paths, [
        'start',
        '1',
        '2',
        '3',
        ...(status === 503 ? ['2', '2', '2', 'complete'] : ['delete']),
      ]);
    }
  } finally {
    globalThis.fetch = original;
    globalThis.setTimeout = timer;
    Date.now = now;
  }
});
