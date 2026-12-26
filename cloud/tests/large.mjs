import { Pilot, call, connect, uuid, edit } from './pilot.mjs';
import { studioPdf, sampleCommands } from './studio-plan.mjs';
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import process from 'node:process';

const pilot = new Pilot();
await pilot.login();
const { id: projectId } = await pilot.create(
  'Studio performance ' + uuid().slice(0, 6),
);
const path = '/api/projects/' + projectId;
const assetId = uuid();
const { token, credential } = await pilot.access(projectId);
let client;
try {
  const source = studioPdf(18 * 1024 * 1024);
  const started = Date.now();
  await pilot.upload(projectId, assetId, source);
  console.log(
    '3 parts uploaded',
    source.length,
    'bytes in',
    Date.now() - started,
    'ms',
  );
  const raw = path + '/assets/' + assetId;
  const start = 8 * 1024 * 1024 - 500;
  for (const offset of [0, start, source.length - 1000]) {
    const r = await pilot.request(raw, 'GET', undefined, 206, {
      Range: `bytes=${offset}-${offset + 999}`,
    });
    assert.deepEqual(
      Buffer.from(await r.arrayBuffer()),
      source.subarray(offset, offset + 1000),
    );
  }
  await pilot.request(raw, 'GET', undefined, 416, { Range: 'bytes=20000000-' });
  await pilot.request(raw + '/1', 'PUT', source.subarray(0, 1024), 409);
  const library = await pilot.api('/api/library');
  const commands = sampleCommands(assetId, library);
  await pilot.api(
    path + '/edit',
    'POST',
    edit(0, { name: 'batch', payload: { commands } }),
  );
  client = await connect(token);
  const run = (tool, args, error = false) =>
    call(client, tool, { projectId, ...args }, error);
  const titles = await run('sheet_titles', {
    sheetIds: ['partitions', 'ceiling'],
  });
  assert.equal(titles.sheets.length, 2);
  assert.match(titles.sheets[0].text, /A1.01/);
  assert.ok(titles.sheets[0].region.x > 0);
  const found = await run('sheet_find', {
    needle: 'Studio',
    sheetIds: ['partitions', 'ceiling'],
  });
  assert.equal(found.sheets.length, 2);
  assert.ok(found.sheets.every((s) => s.hasText && s.matches.length >= 2));
  const partition = found.sheets[0].matches.find(
    (m) => m.x > 300 && m.x < 900 && m.y > 350 && m.y < 700,
  );
  assert.ok(partition);
  const bounds = {
    x: partition.x - 100,
    y: partition.y - 100,
    width: partition.width + 200,
    height: partition.height + 200,
  };
  const cropped = await run('sheet_text', { sheetId: 'partitions', bounds });
  assert.match(cropped.data.text, /OPEN STUDIO/);
  console.log(
    'Found studio text on two sheets and used the returned page bounds to read the room.',
  );
  const lines = await run('sheet_lines', {
    sheetId: 'partitions',
    near: { x: 895, y: 400 },
    axis: 'vertical',
    bounds: { x: 870, y: 360, width: 80, height: 60 },
    minLength: 150,
  });
  assert.deepEqual(lines.data.segments[0], [894, 336, 894, 768]);
  assert.equal(lines.feetPerUnit * 432, 24);
  console.log(
    'Located a 24 ft partition from a precise stroke through a small region.',
  );
  const detailArgs = {
    projectId,
    sheetId: 'partitions',
    bounds: { x: 260, y: 300, width: 710, height: 500 },
    near: { x: 895, y: 400 },
    axis: 'vertical',
    minLength: 150,
  };
  const detail = await client.callTool({
    name: 'sheet_inspect',
    arguments: detailArgs,
  });
  assert.ok(!detail.isError, detail.content[0].text.slice(0, 150));
  assert.equal(detail.content.length, 1);
  const packet = JSON.parse(detail.content[0].text);
  assert.deepEqual(packet.data.segments[0], lines.data.segments[0]);
  assert.match(packet.data.labels.text, /OPEN STUDIO/);
  assert.ok(packet.traces.some((g) => g.measurement.length.value === 24));
  assert.ok(packet.groups.length && packet.assignments.length);
  const illustrated = await client.callTool({
    name: 'sheet_inspect',
    arguments: { ...detailArgs, maxDimension: 1000 },
  });
  assert.equal(illustrated.content.length, 3);
  const imageInfo = JSON.parse(illustrated.content[1].text);
  assert.equal(imageInfo.mode, 'combined');
  assert.equal(imageInfo.revision, packet.revision);
  assert.equal(illustrated.content[2].type, 'image');
  assert.equal(
    Buffer.from(illustrated.content[2].data, 'base64').readUInt32BE(16),
    1000,
  );
  console.log(
    'One inspection returned a calibrated 24 ft run, text, vector endpoints and applied assemblies with an optional combined image.',
  );
  const regions = Array.from({ length: 6 }, (_, i) => ({
    sheetId: 'partitions',
    bounds: { x: 100 + i * 340, y: 250, width: 330, height: 650 },
    maxDimension: 770,
  }));
  const time = Date.now();
  const batch = await run('sheet_render', { regions });
  assert.equal(batch.content.length, 12);
  const elapsed = Date.now() - time;
  const again = Date.now();
  const repeated = await Promise.all(
    regions.map((r) => run('sheet_render', { regions: [r] })),
  );
  for (const [i, item] of repeated.entries()) {
    assert.equal(item.image, batch.content[2 * i + 1].data);
    assert.equal(item.meta.height, 770);
    assert.equal(item.meta.revision, 1);
  }
  console.log(
    '6 crops in one call',
    elapsed,
    'ms. Repeat as parallel calls',
    Date.now() - again,
    'ms.',
    repeated.filter((r) => r.meta.source === 'cache').length,
    'cache hits.',
  );
  const estimates = await Promise.all(
    ['totals', 'outputs', 'pieces', 'diagnostics', 'purchases', 'coverage'].map(
      (name) => run('estimate', { name, limit: 15 }),
    ),
  );
  assert.ok(estimates.every((v) => v.revision === 1 && v.data.complete));
  const pieces = estimates.find((v) => v.data.recordType === 'pieces').data;
  assert.ok(pieces.next && pieces.total > 90);
  console.log('Parallel model reports', pieces.total, 'pieces.');
  const model = await run('construction_render', {
    preset: 'isometric',
    displayMode: 'framing',
    width: 1280,
    height: 900,
  });
  assert.equal(model.meta.visibleTraces, 6);
  assert.equal(model.meta.members, 150);
  assert.equal(model.meta.complete, true);
  const modelPng = Buffer.from(model.image, 'base64');
  assert.equal(modelPng.readUInt32BE(16), 1280);
  assert.equal(modelPng.readUInt32BE(20), 900);
  const front = await run('construction_render', {
    preset: 'right',
    geometryIds: ['w-1'],
    width: 960,
    height: 520,
  });
  assert.equal(front.meta.visibleTraces, 1);
  assert.equal(front.meta.visiblePixelBounds[0].geometryId, 'w-1');
  assert.equal(front.meta.members, 25);
  if (process.env.BLUEWING_SCREENSHOTS) {
    writeFileSync('tmp/model-iso.png', modelPng);
    writeFileSync('tmp/model-wall.png', Buffer.from(front.image, 'base64'));
  }
  console.log('3D scene and single-wall elevation match modeled counts.');
  const preview = await run('estimate', {
    name: 'preview',
    commands: [{ name: 'geometry.delete', payload: { id: 'w-1' } }],
  });
  assert.ok(preview.data.changed);
  assert.equal((await run('project_read', {})).revision, 1);
  const sheet = (await pilot.api(path)).snapshot.sheets.partitions;
  const rename = edit(1, {
    name: 'sheet.put',
    payload: { ...sheet, name: 'A1 · Plan renamed' },
  });
  await pilot.api(path + '/edit', 'POST', rename);
  const renamed = await run('sheet_render', { regions: [regions[0]] });
  assert.equal(renamed.meta.revision, 2);
  assert.equal(renamed.meta.source, 'cache');
  assert.equal(
    (await run('sheet_render', { regions: [regions[0]], revision: 1 }, true))
      .status,
    409,
  );
  console.log(
    'Preview is read-only and immutable crop is reusable after a label change.',
  );
} finally {
  await client?.close();
  await pilot.revoke(credential);
  await pilot.signout();
}
