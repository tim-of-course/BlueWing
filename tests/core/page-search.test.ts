import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PdfiumDocument } from '../../src/pdf/pdfium-document';
import { rulesOut, type PageText } from '../../src/pdf/page-text';
import { pdfFile } from '../../cloud/tests/studio-plan.mjs';

const none = () => {};
async function read(content: string) {
  const pdf = await PdfiumDocument.open(
    {
      bytes: new Uint8Array(
        pdfFile([
          '<< /Type /Catalog /Pages 2 0 R >>',
          '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 408] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
          '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
          `<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
        ]),
      ),
    },
    none,
    none,
    none,
  );
  const [sheet] = await pdf.import('asset', 'plan.pdf', none);
  assert.ok(sheet);
  const { width, height } = sheet;
  const text = (limit = 12000, x = 0) =>
    pdf.text(sheet, none, { x, y: 0, width: width - x, height }, limit);
  const find = async (needle: string) =>
    (await pdf.find(sheet, needle, none)).matches.length;
  return { text, find };
}

void test('page text rules out only phrases that PDFium cannot find', async () => {
  const { text, find } = await read(
    'BT /F 12 Tf 14 TL 40 360 Td (FIRE-RATED wall) Tj T* (gypsum) Tj T* (board 1\\275" at 45\\260) Tj T* (sound-) Tj T* (proof) Tj ET',
  );
  const page = await text();
  assert.equal(page.searchable, true);
  for (const needle of [
    'fire-rated',
    'Rated  WALL',
    'gypsum board',
    '45\u00b0',
    '\u00b0',
    '1\u00bd"',
    'b',
    'proof',
  ]) {
    assert.ok(await find(needle), needle);
    assert.equal(rulesOut(page, needle), false, needle);
  }
  for (const needle of ['kitchen', 'wall gypsum board 2', 'zq', '9']) {
    assert.equal(await find(needle), 0, needle);
    assert.equal(rulesOut(page, needle), true, needle);
  }
  // No letters to compare, so these always need a search.
  assert.equal(rulesOut(page, '\u2605'), false);
  // PDFium accepts these distant words because of the leading space.
  assert.ok(await find(' fire-rated gypsum'));
  assert.equal(rulesOut(page, ' fire-rated gypsum'), false);
});

void test('incomplete page text never rules out a phrase', async () => {
  // The first letters are left of the page. PDFium still matches the word.
  const { text, find } = await read('BT /F 40 Tf -60 200 Td (PARTITION) Tj ET');
  const clipped = await text();
  assert.ok(clipped.text && !clipped.text.includes('PARTITION'));
  assert.equal(await find('partition'), 1);
  assert.equal(clipped.searchable, undefined);
  assert.equal(rulesOut(clipped, 'partition'), false);

  const inside = await read('BT /F 12 Tf 40 200 Td (LEFT and RIGHT) Tj ET');
  assert.equal((await inside.text()).searchable, true);
  assert.equal((await inside.text(4)).searchable, undefined);
  assert.equal((await inside.text(12000, 60)).searchable, undefined);
  const older: PageText = { ...(await inside.text()) };
  delete older.searchable;
  assert.equal(rulesOut(older, 'absent'), false);
});
