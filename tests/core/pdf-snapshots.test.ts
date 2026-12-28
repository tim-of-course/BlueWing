import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Application } from '../../src/app/application';
import { createProject } from '../../src/core/geometry';
import { ProjectSession } from '../../src/core/session';
import { PdfDocuments } from '../../src/pdf/documents';
import type { Sheet } from '../../src/core/types';
import type {
  PdfWorkerRequest,
  PdfWorkerResponse,
} from '../../src/pdf/worker-protocol';

const sheet: Sheet = {
  id: 'page',
  name: 'Page',
  assetId: 'plan',
  pageIndex: 0,
  width: 720,
  height: 480,
};

// Ask for a range on every text request, including after import.
class Reader {
  onmessage?: (event: { data: PdfWorkerResponse }) => void;
  postMessage(message: PdfWorkerRequest) {
    const reply = (data: PdfWorkerResponse) => {
      queueMicrotask(() => this.onmessage?.({ data }));
    };
    if (message.type === 'open')
      reply({
        type: 'ready',
        id: message.id,
        value: { numPages: 1, version: '1' },
      });
    if (message.type === 'import')
      reply({
        type: 'result',
        id: message.id,
        value: [{ ...sheet, assetId: message.assetId }],
      });
    if (message.type === 'text')
      reply({ type: 'range', rangeId: message.id, begin: 0, end: 1 });
    if (message.type === 'range-result')
      reply({
        type: 'result',
        id: message.rangeId,
        value: {
          status: 'text',
          text: String(message.bytes?.[0]),
          region: { x: 0, y: 0, width: 1, height: 1 },
          characterCount: 1,
          truncated: false,
        },
      });
  }
  terminate() {}
}

void test('desktop copies survive worker eviction, share opens and close with the project', async () => {
  const original = globalThis.Worker;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.Worker = Reader as unknown as typeof Worker;
  const files = new Map<string, number>();
  let copies = 0;
  let full = false;
  function invoke(
    command: string,
    args: { params: string[]; rowId: number; token: string },
  ) {
    switch (command) {
      case 'database_query':
        return Promise.resolve([
          { row_id: Number(args.params[0]), byte_length: 350 * 1024 ** 2 },
        ]);
      case 'database_snapshot_blob': {
        if (full) return Promise.reject(new Error('disk full'));
        const token = String(++copies);
        files.set(token, args.rowId);
        return Promise.resolve({ token, length: 350 * 1024 ** 2 });
      }
      case 'file_snapshot_read':
        return Promise.resolve([files.get(args.token)]);
      case 'file_snapshot_release':
        files.delete(args.token);
        return Promise.resolve();
      case 'database_transaction':
        return full
          ? Promise.reject(new Error('disk full'))
          : Promise.resolve();
      default:
        throw new Error(command);
    }
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke } },
  });
  try {
    const app = new Application(true);
    app.session = new ProjectSession(createProject('Test'), app.storage);
    const read = async (assetId: string) => {
      assert.equal((await app.pdf.text({ ...sheet, assetId })).text, assetId);
    };
    await Promise.all([read('1'), read('1')]);
    for (const id of ['2', '3', '1', '2', '3']) await read(id);
    assert.equal(copies, 3);
    await read('4');
    await read('5');
    assert.deepEqual([...files.values()], [2, 3, 4, 5]);
    full = true;
    await assert.rejects(read('6'), /disk full/);
    full = false;
    await read('6');
    await app.pdf.clear();
    assert.equal(files.size, 0);
    await read('1');
    assert.equal(copies, 7);
    await app.pdf.clear();

    const file = {
      name: 'plan.pdf',
      data: new Uint8Array(),
      nativeSource: { token: 'import', length: 350 * 1024 ** 2 },
    };
    files.set('import', 42);
    const [page] = await app.importBytes(file, app.observe());
    assert.ok(page);
    assert.equal((await app.pdf.text(page)).text, '42');
    assert.equal(copies, 7);
    await app.session.dispatch({ name: 'history.undo', ...app.observe() });
    assert.equal(files.size, 0);
    files.set('import', 42);
    full = true;
    await assert.rejects(app.importBytes(file, app.observe()), /disk full/);
    assert.equal(files.size, 0);
  } finally {
    globalThis.Worker = original;
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

void test('cancelled visits share pending desktop copies and reuse completed ones', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = Reader as unknown as typeof Worker;
  let copies = 0;
  const closed: number[] = [];
  let finish!: () => void;
  const copying = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let abort: AbortController | undefined;
  const pdf = new PdfDocuments(
    async () => {
      const file = ++copies;
      await copying;
      return {
        length: 350_000_000,
        read() {
          abort?.abort();
          return Promise.resolve(Uint8Array.of(file));
        },
        close() {
          closed.push(file);
          return Promise.resolve();
        },
      };
    },
    undefined,
    true,
  );
  try {
    const first = new AbortController();
    const pending = pdf.text(sheet, first.signal);
    await Promise.resolve();
    first.abort();
    await assert.rejects(pending, /abort/i);
    const next = pdf.text(sheet);
    finish();
    assert.equal((await next).text, '1');
    for (let i = 0; i < 24; i++) {
      abort = new AbortController();
      await assert.rejects(
        pdf.text({ ...sheet, assetId: String(i % 3) }, abort.signal),
        /abort/i,
      );
    }
    assert.equal(copies, 4);
    assert.deepEqual(closed, []);
    await pdf.clear();
    assert.deepEqual(closed.sort(), [1, 2, 3, 4]);
  } finally {
    globalThis.Worker = original;
  }
});

void test('sheet changes release unused documents only after the last user finishes', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = Reader as unknown as typeof Worker;
  const closed: number[] = [];
  const file = (id: number) => ({
    length: 1,
    read: () => Promise.resolve(Uint8Array.of(id)),
    close() {
      closed.push(id);
      return Promise.resolve();
    },
  });
  const pdf = new PdfDocuments(() => Promise.resolve(file(1)), undefined, true);
  try {
    const importing = pdf.import(sheet.assetId, 'plan.pdf', new Uint8Array());
    pdf.retainAssets({});
    assert.deepEqual(await importing, [sheet]);
    const reading = pdf.text(sheet);
    pdf.retainAssets({});
    assert.equal((await reading).text, '1');
    assert.deepEqual(closed, [1]);

    const saved = file(2);
    pdf.keepSnapshot(sheet.assetId, saved);
    await pdf.text(sheet);
    pdf.keepSnapshot(sheet.assetId, saved);
    pdf.keepSnapshot(sheet.assetId, file(3));
    assert.equal((await pdf.text(sheet)).text, '2');
    assert.deepEqual(closed, [1]);
    await pdf.clear();
    assert.deepEqual(closed, [1, 2, 3]);
  } finally {
    globalThis.Worker = original;
  }
});
