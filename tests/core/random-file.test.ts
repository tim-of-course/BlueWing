import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import { openFile, provide } from '../../src/pdf/random-file';
import { sparsePdf } from '../browser/pdf-fixtures';

const idle = () => {};
async function open(failAt?: number) {
  const source = sparsePdf().range;
  const bytes = await source.read(0, source.length);
  const reads: number[] = [];
  let failures = 0;
  const pdf = await PdfiumDocument.open(
    {
      openFile: (runtime) =>
        openFile(
          runtime,
          (range) => {
            const size = range.end - range.begin;
            reads.push(size);
            provide(
              range,
              reads.length === failAt
                ? undefined
                : bytes.subarray(range.begin, range.end),
            );
          },
          source.length,
          undefined,
          () => failures++,
        ),
    },
    idle,
    idle,
    idle,
  );
  return { pdf, reads, length: source.length, failures: () => failures };
}

void test('the seeking reader needs a fraction of a large PDF', async () => {
  const { pdf, reads, length, failures } = await open();
  const [sheet] = await pdf.import('plan', 'Plan.pdf', idle);
  assert.ok(sheet);
  await pdf.text(sheet, idle);
  assert.equal(pdf.intact, true);
  assert.equal(failures(), 0);
  assert.ok(reads.reduce((sum, size) => sum + size, 0) < length / 4);
});

void test('one unavailable range fails every later read and reports once', async () => {
  const clean = await open();
  const opening = clean.reads.length;
  const { pdf, reads, failures } = await open(opening + 1);
  const sheets = await pdf.import('plan', 'Plan.pdf', idle).catch(() => []);
  for (const sheet of sheets) await pdf.text(sheet, idle).catch(idle);
  const [sheet] = await clean.pdf.import('plan', 'Plan.pdf', idle);
  assert.ok(sheet);
  await pdf.text(sheet, idle).catch(idle);
  assert.equal(failures(), 1);
  assert.equal(reads.length, opening + 1);
});
