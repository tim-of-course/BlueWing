import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import {
  PdfAvailabilityError,
  type PdfiumSource,
} from '../../src/pdf/pdfium-source';
import { sheetTextPdf } from '../browser/pdf-fixtures';

const check = () => {};
const wait = (pending: Promise<void>) => pending;

async function open() {
  const bytes = sheetTextPdf();
  let source!: PdfiumSource;
  const pdf = await PdfiumDocument.open(
    { length: bytes.length },
    (rangeId, begin, end) => {
      queueMicrotask(() => {
        source.receive({
          type: 'range-result',
          rangeId,
          bytes: bytes.slice(begin, end),
        });
      });
    },
    (value) => {
      source = value;
    },
    check,
  );
  const [first, second] = await pdf.import('asset', 'test.pdf', check);
  assert.ok(first && second);
  return { pdf, source, first, second, fn: pdf.runtime.fn };
}

void test('availability fallback closes idle text and page handles before the old document', async () => {
  const { pdf, source, first, second, fn } = await open();
  const prior = await pdf.text(second, check);
  const closed: string[] = [];
  const closeText = fn.FPDFText_ClosePage,
    closePage = fn.FPDF_ClosePage,
    closeDoc = fn.FPDF_CloseDocument;
  fn.FPDFText_ClosePage = (p) => {
    closed.push('text');
    closeText(p);
  };
  fn.FPDF_ClosePage = (p) => {
    closed.push('page');
    closePage(p);
  };
  fn.FPDF_CloseDocument = (p) => {
    closed.push('document');
    closeDoc(p);
  };
  source.page = () => Promise.reject(new PdfAvailabilityError());
  assert.ok((await pdf.find(first, 'A101', check)).hasText);
  assert.deepEqual(closed.slice(0, 2), ['text', 'page']);
  assert.deepEqual(await pdf.text(second, check), prior);
  assert.ok(closed.includes('document'));
});

void test('later lookups and crops share one parse until a full-sheet render', async () => {
  const { pdf, second, fn } = await open();
  let pages = 0,
    texts = 0,
    resets = 0;
  const load = fn.EPDFDoc_StartLoadPageByObjectNumber,
    text = fn.FPDFText_LoadPage,
    reset = fn.EPDFPage_ResetRenderCache;
  fn.EPDFDoc_StartLoadPageByObjectNumber = (...args) => {
    pages++;
    return load(...args);
  };
  fn.FPDFText_LoadPage = (p) => {
    texts++;
    return text(p);
  };
  fn.EPDFPage_ResetRenderCache = (p) => {
    resets++;
    return reset(p);
  };
  const bounds = { x: 0, y: 0, width: 100, height: 100 };
  await pdf.text(second, check);
  await pdf.find(second, 'PLAN', check);
  await pdf.lines(
    second,
    { bounds, includeText: true, axis: 'any', minLength: 1, limit: 10 },
    check,
  );
  await pdf.pixels(second, bounds, 1, check, wait);
  await pdf.pixels(second, bounds, 2, check, wait);
  assert.deepEqual([pages, texts, resets], [1, 1, 2]);
  await pdf.pixels(
    second,
    { ...bounds, width: second.width, height: second.height },
    0.2,
    check,
    wait,
  );
  await pdf.text(second, check);
  assert.deepEqual([pages, texts], [2, 2]);
});

void test('a cancelled parse or draw releases the page for the next caller', async () => {
  const { pdf, second, fn } = await open();
  const bounds = { x: 0, y: 0, width: 100, height: 100 };
  const abort = () => Promise.reject(new Error('cancelled'));
  const parse = fn.EPDFPage_ContinueLoad;
  fn.EPDFPage_ContinueLoad = () => 0;
  await assert.rejects(
    pdf.pixels(second, bounds, 1, check, abort),
    /cancelled/,
  );
  fn.EPDFPage_ContinueLoad = parse;
  const expected = await pdf.pixels(second, bounds, 1, check, wait);
  const start = fn.EPDF_RenderPageBitmapWithMatrix_Start;
  fn.EPDF_RenderPageBitmapWithMatrix_Start = (...args) => {
    start(...args);
    return 1;
  };
  const interrupted = pdf.pixels(second, bounds, 1, check, abort);
  const retry = pdf.text(second, check);
  await assert.rejects(interrupted, /cancelled/);
  fn.EPDF_RenderPageBitmapWithMatrix_Start = start;
  await retry;
  assert.deepEqual(await pdf.pixels(second, bounds, 1, check, wait), expected);
});

void test('fallback keeps the old document alive through an active parse', async () => {
  const { pdf, source, first, second, fn } = await open();
  const parse = fn.EPDFPage_ContinueLoad;
  const close = fn.FPDF_CloseDocument;
  let closed = false;
  fn.FPDF_CloseDocument = (p) => {
    closed = true;
    close(p);
  };
  fn.EPDFPage_ContinueLoad = () => {
    fn.EPDFPage_ContinueLoad = parse;
    return 0;
  };
  let swapped = false;
  const bounds = { x: 0, y: 0, width: 100, height: 100 };
  await pdf.pixels(second, bounds, 1, check, async (pending) => {
    await pending;
    if (swapped) return;
    source.page = () => Promise.reject(new PdfAvailabilityError());
    await pdf.text(first, check);
    swapped = true;
    assert.equal(closed, false);
  });
  assert.ok(swapped);
  await pdf.text(second, check);
  assert.ok(closed);
});

void test('a lookup opens its own page while a drawing of the same sheet waits', async () => {
  const { pdf, second, fn } = await open();
  const start = fn.EPDF_RenderPageBitmapWithMatrix_Start;
  const close = fn.FPDF_ClosePage;
  let closed = 0;
  fn.FPDF_ClosePage = (p) => {
    closed++;
    close(p);
  };
  fn.EPDF_RenderPageBitmapWithMatrix_Start = (...args) => {
    start(...args);
    return 1;
  };
  const expected = await pdf.text(second, check);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const bounds = { x: 0, y: 0, width: 100, height: 100 };
  const drawing = pdf.pixels(second, bounds, 1, check, () => paused);
  assert.deepEqual(await pdf.text(second, check), expected);
  assert.equal(closed, 0);
  resume();
  await drawing;
  // Only one copy of a sheet is kept.
  assert.equal(closed, 1);
});

void test('a large PDFium heap keeps only the current sheet', async () => {
  const { pdf, first, second, fn } = await open();
  const close = fn.FPDF_ClosePage;
  let closed = 0;
  fn.FPDF_ClosePage = (p) => {
    closed++;
    close(p);
  };
  await pdf.text(first, check);
  await pdf.text(second, check);
  assert.equal(closed, 0);
  pdf.runtime.mem.free(pdf.runtime.mem.alloc(300 * 1024 * 1024));
  await pdf.text(second, check);
  assert.equal(closed, 1);
  await pdf.text(second, check);
  assert.equal(closed, 1);
  await pdf.text(first, check);
  assert.equal(closed, 2);
});
