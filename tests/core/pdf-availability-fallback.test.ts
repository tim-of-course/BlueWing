import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  createPdfRuntime,
  type PdfRuntimeModule,
} from '@embedpdf/engine-runtime';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import { openFile, provide, type Range } from '../../src/pdf/random-file';
import {
  PdfAvailabilityError,
  PdfiumSource,
} from '../../src/pdf/pdfium-source';
import {
  rotatedCropPdf,
  sheetTextPdf,
  vectorPdf,
} from '../browser/pdf-fixtures';

void test('a PDF availability error falls back to a complete document and loads the page', async () => {
  const bytes = vectorPdf();
  const wasmBinary = await readFile(
    'node_modules/@embedpdf/engine-runtime-wasm32/lib/embedpdf.wasm',
  );
  const runtime = await createPdfRuntime({ prefer: 'wasm', wasmBinary });
  runtime.fn.EPDF_InitThread();
  const source = new PdfiumSource(
    runtime,
    bytes.length,
    (rangeId, begin, end) => {
      queueMicrotask(() => {
        source.receive({
          type: 'range-result',
          rangeId,
          bytes: bytes.slice(begin, end),
        });
      });
    },
  );
  const streamed = await source.document(() => {});
  const document = Object.assign(
    Object.create(PdfiumDocument.prototype) as object,
    { runtime, source, document: streamed },
  ) as unknown as PdfiumDocument;
  source.page = () => Promise.reject(new PdfAvailabilityError());
  const page = await document['page'](
    0,
    () => {},
    (pending) => pending,
  );
  assert.notEqual(page, 0n);
  assert.equal(runtime.fn.FPDF_GetPageWidthF(page), 64);
  runtime.fn.FPDF_ClosePage(page);
});

void test('a closed document leaves a runtime that reads the next PDF like a new one', async () => {
  const wasmBinary = await readFile(
    'node_modules/@embedpdf/engine-runtime-wasm32/lib/embedpdf.wasm',
  );
  let callbacks = 0;
  const start = async (): Promise<PdfRuntimeModule> => {
    const runtime = await createPdfRuntime({ prefer: 'wasm', wasmBinary });
    runtime.fn.EPDF_InitThread();
    const cb: PdfRuntimeModule['cb'] = {
      register: (kind, run) => {
        callbacks++;
        return runtime.cb.register(kind, run);
      },
      dispose: (callback) => {
        callbacks--;
        runtime.cb.dispose(callback);
      },
    };
    return { ...runtime, cb };
  };
  const readers = ['memory', 'ranged', 'seeking'] as const;
  const blocks: Range[] = [];
  const check = () => {};
  const open = (
    bytes: Uint8Array,
    reader: (typeof readers)[number],
    runtime: PdfRuntimeModule,
  ) => {
    let source: PdfiumSource | undefined;
    return PdfiumDocument.open(
      reader === 'memory'
        ? { bytes }
        : reader === 'ranged'
          ? { length: bytes.length }
          : {
              openFile: (runtime) =>
                openFile(
                  runtime,
                  (range) => {
                    blocks.push(range);
                    provide(range, bytes.subarray(range.begin, range.end));
                  },
                  bytes.length,
                ),
            },
      (rangeId, begin, end) => {
        queueMicrotask(() =>
          source?.receive({
            type: 'range-result',
            rangeId,
            bytes: bytes.slice(begin, end),
          }),
        );
      },
      (value) => {
        source = value;
      },
      check,
      undefined,
      runtime,
    );
  };
  const read = async (document: PdfiumDocument) => {
    const sheets = await document.import('plan', 'Plan.pdf', check);
    const texts = [];
    for (const sheet of sheets) texts.push(await document.text(sheet, check));
    return { sheets: sheets.map((sheet) => ({ ...sheet, id: '' })), texts };
  };
  let warm = await start();
  for (const reader of [...readers, ...readers])
    for (const bytes of [sheetTextPdf(), rotatedCropPdf(), vectorPdf()]) {
      const earlier = blocks.splice(0);
      const reused = await open(bytes, reader, warm);
      // A late answer for the previous PDF lands in memory nothing reads.
      for (const range of earlier)
        provide(range, new Uint8Array(range.end - range.begin).fill(1));
      const actual = await read(reused);
      warm = reused.close();
      const fresh = await open(bytes, reader, await start());
      assert.deepEqual(actual, await read(fresh));
      fresh.close();
    }
  // Every document's memory was released, so the heap has not moved on.
  const probe = () => {
    const pointer = warm.mem.alloc(4_000_000);
    warm.mem.free(pointer);
    return pointer;
  };
  const before = probe();
  for (let index = 0; index < 100; index++)
    for (const reader of readers)
      warm = (await open(vectorPdf(), reader, warm)).close();
  assert.equal(probe(), before);
  assert.equal(callbacks, 0);
});

void test('a late range answer for a closed PDF never reaches the next one', async () => {
  const wasmBinary = await readFile(
    'node_modules/@embedpdf/engine-runtime-wasm32/lib/embedpdf.wasm',
  );
  const runtime = await createPdfRuntime({ prefer: 'wasm', wasmBinary });
  runtime.fn.EPDF_InitThread();
  const { length } = vectorPdf();
  const requests: number[] = [];
  const source = () =>
    new PdfiumSource(runtime, length, (rangeId) => requests.push(rangeId));
  const closed = source();
  void closed.document(() => {});
  closed.dispose();
  const next = source();
  const opening = next.document(() => {});
  const [late, current] = requests;
  assert.ok(late && current);
  assert.equal(
    next.receive({
      type: 'range-result',
      rangeId: late,
      bytes: new Uint8Array(length),
    }),
    false,
  );
  assert.equal(
    next.receive({ type: 'range-result', rangeId: late, error: 'Closed' }),
    false,
  );
  assert.equal(
    next.receive({
      type: 'range-result',
      rangeId: current,
      bytes: vectorPdf(),
    }),
    true,
  );
  assert.ok(await opening);
});
