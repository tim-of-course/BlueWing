import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Pilot, connect, call, uuid, edit } from './pilot.mjs';
import { pdfFile } from './studio-plan.mjs';

// Include a mixed page, a scan without text and a dense sheet of notes.
function scan() {
  const n = 1536 * 1024;
  const paper = Buffer.alloc(n);
  let state = 15;
  for (let i = 0; i < n; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const x = i % 1536,
      y = Math.floor(i / 1536);
    paper[i] = x % 173 < 2 || y % 157 < 2 ? 42 : 222 + (state >>> 27);
  }
  const page =
    'q 612 0 0 408 0 0 cm /Image Do Q\nBT /F 12 Tf 65 220 Td (TYPICAL PARTITION) Tj ET\n';
  const data = paper.toString('hex') + '>';
  const photo = page.split('BT')[0];
  const notes =
    'BT /F 2 Tf 25 400 Td 3 TL\n' +
    ('( ' + 'ROOM SCHEDULE '.repeat(13) + ') Tj T*\n').repeat(90) +
    'ET\n';
  return pdfFile([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 3 /Kids [3 0 R 7 0 R 9 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 408] /Resources << /Font << /F 4 0 R >> /XObject << /Image 6 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${page.length} >>\nstream\n${page}endstream`,
    `<< /Type /XObject /Subtype /Image /Width 1536 /Height 1024 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${data.length} >>\nstream\n${data}\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 408] /Resources << /XObject << /Image 6 0 R >> >> /Contents 8 0 R >>',
    `<< /Length ${photo.length} >>\nstream\n${photo}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 408] /Resources << /Font << /F 4 0 R >> >> /Contents 10 0 R >>',
    `<< /Length ${notes.length} >>\nstream\n${notes}endstream`,
  ]);
}
const pilot = new Pilot();
await pilot.login();
const { id: projectId } = await pilot.create(
  'Scan compression ' + uuid().slice(0, 6),
);
const assetId = uuid(),
  sheetId = 'sheet';
const { token, credential } = await pilot.access(projectId);
let client;
try {
  await pilot.upload(projectId, assetId, scan());
  await pilot.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, {
      name: 'batch',
      payload: {
        commands: [sheetId, 'photo', 'notes'].map((id, pageIndex) => ({
          name: 'sheet.put',
          payload: {
            id,
            assetId,
            name: 'A' + String(pageIndex + 1),
            pageIndex,
            width: 612,
            height: 408,
          },
        })),
      },
    }),
  );
  client = await connect(token);
  const screen = await call(client, 'sheet_search', {
    projectId,
    terms: ['a1', 'kitchen'],
  });
  assert.deepEqual(screen.review, [
    { sheetId: 'photo', reason: 'no readable text' },
    { sheetId: 'notes', reason: 'truncated' },
  ]);
  assert.equal(screen.matches[0].nameOnly, true);
  assert.deepEqual(screen.matches[0].terms, ['a1']);
  const terms = ['partition', 'SCHEDULE'];
  const first = await call(client, 'sheet_search', {
    projectId,
    terms,
    limit: 2,
  });
  assert.equal(first.next, 2);
  assert.equal(first.matches[0].sheetId, sheetId);
  assert.deepEqual(first.sources, { cache: 2 });
  const last = await call(client, 'sheet_search', {
    projectId,
    terms,
    offset: first.next,
    revision: first.revision,
  });
  assert.equal(last.next, null);
  assert.equal(last.matches[0].sheetId, 'notes');
  assert.deepEqual(last.sources, { cache: 1 });
  const region = { sheetId, maxDimension: 1536 };
  const render = (regions) =>
    call(client, 'sheet_render', { projectId, compute: 'cloud', regions });
  const result = await render([region, { ...region, jpegQuality: 82 }]);
  assert.equal(result.content[1].mimeType, 'image/png');
  assert.equal(result.content[3].mimeType, 'image/jpeg');
  const a = Buffer.from(result.content[1].data, 'base64');
  const b = Buffer.from(result.content[3].data, 'base64');
  assert.ok(b.length < a.length && b.length > 2000);
  assert.equal(a.readUInt32BE(0), 0x89504e47);
  assert.equal(b.readUInt16BE(0), 0xffd8);
  const meta = JSON.parse(result.content[2].text);
  assert.deepEqual(result.meta.pixelToPage, meta.pixelToPage);
  assert.equal(meta.width, 1536);
  assert.equal(meta.height, 1024);
  const again = await render([{ ...region, jpegQuality: 82 }]);
  assert.equal(again.meta.source, 'cache');
  assert.ok(again.image === result.content[3].data);
  const inspect = await client.callTool({
    name: 'sheet_inspect',
    arguments: {
      projectId,
      ...region,
      mode: 'combined',
      jpegQuality: 68,
      compute: 'cloud',
    },
  });
  assert.equal(
    inspect.content.find((b) => b.type === 'image')?.mimeType,
    'image/jpeg',
  );
  assert.ok(inspect.content[0].text.includes('TYPICAL PARTITION'));
  console.log(
    '1536 x 1024 synthetic scan. PNG',
    a.length,
    'bytes, JPEG 82',
    b.length,
    'bytes. Identical transforms. Cache and inspection passed.',
  );
} finally {
  await client?.close();
  await pilot.revoke(credential);
  await pilot.signout();
}
