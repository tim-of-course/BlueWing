import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Pilot, connect, call, uuid, edit } from './pilot.mjs';
import { pdfFile } from './studio-plan.mjs';

// Deterministic noisy paper, a line grid and embedded label. Check file size,
// geometry and encoding independently. This is not an OCR benchmark.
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
  return pdfFile([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 408] /Resources << /Font << /F 4 0 R >> /XObject << /Image 6 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${page.length} >>\nstream\n${page}endstream`,
    `<< /Type /XObject /Subtype /Image /Width 1536 /Height 1024 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${data.length} >>\nstream\n${data}\nendstream`,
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
      name: 'sheet.put',
      payload: {
        id: sheetId,
        assetId,
        name: 'A1',
        pageIndex: 0,
        width: 612,
        height: 408,
      },
    }),
  );
  client = await connect(token);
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
