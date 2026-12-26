import { Pilot, call, connect, uuid, edit, openLoopback } from './pilot.mjs';
import { studioPdf, sampleCommands } from './studio-plan.mjs';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import assert from 'node:assert/strict';

const { createCanvas, loadImage } = createRequire(
  import.meta.resolve('../renderer/package.json'),
)('@napi-rs/canvas');
const pixels = async (result) => {
  const image = await loadImage(Buffer.from(result.image, 'base64'));
  assert.equal(image.width, result.meta.width);
  assert.equal(image.height, result.meta.height);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  return (left = 0, top = 0, width = image.width, height = image.height) =>
    Buffer.from(ctx.getImageData(left, top, width, height).data);
};
const pilot = new Pilot();
await pilot.login();
const { id: projectId } = await pilot.create('Survey ' + uuid().slice(0, 6));
const assetId = uuid();
const { token, credential } = await pilot.access(projectId);
let client, bridge, local;
try {
  const other = uuid();
  await pilot.upload(projectId, assetId, studioPdf());
  await pilot.upload(projectId, other);
  const commands = sampleCommands(assetId, await pilot.api('/api/library'));
  commands.push({
    name: 'sheet.put',
    payload: {
      id: 'other',
      assetId: other,
      width: 612,
      height: 396,
      name: 'Other PDF',
      pageIndex: 0,
    },
  });
  await pilot.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, { name: 'batch', payload: { commands } }),
  );
  client = await connect(token);
  const run = (input, error = false, c = client) =>
    call(c, 'sheet_survey', { projectId, ...input }, error);
  const pair = [{ sheetId: 'partitions' }, { sheetId: 'ceiling' }];
  const detail = { x: 225, y: 320, width: 750, height: 545 };
  const regions = [...pair, ...pair.map((r) => ({ ...r, bounds: detail }))];
  assert.equal(
    (await run({ regions: [...pair, { sheetId: 'other' }] }, true)).status,
    400,
  );
  assert.equal((await run({ regions, titleBlocks: true }, true)).status, 400);
  assert.equal((await run({ regions, columns: 8 }, true)).status, 400);
  const args = { regions, columns: 2, maxDimension: 1280 };
  const whole = await run({ ...args, compute: 'cloud' });
  assert.equal(whole.meta.source, 'cloud');
  assert.equal(whole.meta.columns, 2);
  assert.equal(whole.meta.tiles.length, 4);
  assert.ok(Math.max(whole.meta.width, whole.meta.height) <= 1280);
  assert.equal(whole.content.length, 2);
  if (process.env.BLUEWING_SCREENSHOTS)
    writeFileSync('tmp/survey-qa.png', Buffer.from(whole.image, 'base64'));
  const crop = await pixels(whole);
  for (const [i, tile] of whole.meta.tiles.entries()) {
    assert.equal(tile.sheetId, regions[i].sheetId);
    assert.equal(tile.tile, i + 1);
    const {
      width,
      height,
      left,
      top,
      bounds,
      dimension,
      pageToPixel,
      pixelToPage,
    } = tile;
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6);
    near(bounds.x * pageToPixel[0] + pageToPixel[4], left);
    near(bounds.y * pageToPixel[3] + pageToPixel[5], top);
    near(left * pixelToPage[0] + pixelToPage[4], bounds.x);
    near(top * pixelToPage[3] + pixelToPage[5], bounds.y);
    const single = await call(client, 'sheet_render', {
      projectId,
      regions: [{ sheetId: tile.sheetId, bounds, maxDimension: dimension }],
      compute: 'cloud',
    });
    assert.ok(
      (await pixels(single))().equals(crop(left, top, width, height)),
      'Tile ' + (i + 1) + ' differs from native crop',
    );
  }
  const repeat = await run(args);
  assert.equal(repeat.meta.source, 'cache');
  assert.ok(repeat.image === whole.image);
  const titles = await run({
    regions: pair,
    titleBlocks: true,
    jpegQuality: 82,
  });
  assert.equal(titles.content[1].mimeType, 'image/jpeg');
  assert.deepEqual(titles.meta.tiles[1].bounds, {
    x: 1296,
    y: 864,
    width: 1296,
    height: 864,
  });
  bridge = await openLoopback(projectId, token);
  local = await connect(token, bridge.endpoint);
  for (const [c, route] of [
    [client, 'helper'],
    [local, 'local'],
  ]) {
    const direct = await run({ ...args, compute: 'device' }, false, c);
    assert.equal(direct.meta.source, route);
    assert.deepEqual(direct.meta.tiles, whole.meta.tiles);
    assert.ok(
      (await pixels(direct))().equals(crop()),
      route + ' pixels differ',
    );
  }
  const stress = await run(
    {
      regions: Array.from({ length: 16 }, (_, i) => regions[i % 4]),
      maxDimension: 1024,
      compute: 'device',
    },
    false,
    local,
  );
  assert.equal(stress.meta.tiles.length, 16);
  assert.ok(Math.max(stress.meta.width, stress.meta.height) <= 1024);
  console.log(
    'Each grid tile matched an independent render. Verified 16 regions, transforms, source checks, helper and loopback pixels, JPEG titles and cloud reuse.',
  );
} finally {
  await local?.close();
  await client?.close();
  if (bridge?.device.exitCode === null) bridge.device.kill();
  await pilot.revoke(credential);
  await pilot.signout();
}
