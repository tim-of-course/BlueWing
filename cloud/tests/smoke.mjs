import {
  Pilot,
  uuid,
  call,
  connect,
  sheet,
  edit,
  trace,
  origin,
} from './pilot.mjs';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

const browser = new Pilot();
const account = await browser.login();
console.log('Organization sign-in', account.role, origin);
const { id: projectId } = await browser.create(
  'Cloud acceptance ' + uuid().slice(0, 6),
);
const base = '/api/projects/' + projectId;
const { credential, token } = await browser.access(projectId);
let mcp;
try {
  const assetId = uuid();
  await browser.upload(projectId, assetId);
  const commit = await browser.api(
    base + '/edit',
    'POST',
    edit(0, sheet(assetId)),
  );
  assert.equal(commit.revision, 1);
  console.log('R2 source and revision', projectId, commit.revision);
  mcp = await connect(token);
  const tools = await mcp.listTools();
  console.log('MCP tools', tools.tools.map((t) => t.name).join(', '));
  assert.equal((await call(mcp, 'project_list')).projects.length, 1);
  const context = await call(mcp, 'project_read', { projectId });
  assert.equal(context.counts.sheets, 1);
  const bounds = { x: 350, y: 255, width: 200, height: 120 };
  const crop = {
    projectId,
    regions: [{ sheetId: 'sheet', bounds, maxDimension: 1000 }],
  };
  const render = await call(mcp, 'sheet_render', crop);
  assert.equal(Buffer.from(render.image, 'base64').readUInt32BE(16), 1000);
  console.log(
    'Rendered',
    render.meta.source,
    render.meta.width,
    render.meta.height,
  );
  const text = await call(mcp, 'sheet_text', {
    projectId,
    sheetId: 'sheet',
    bounds,
  });
  assert.match(text.data.text, /FLOOR PLAN/);
  const warm = await call(mcp, 'sheet_render', crop);
  assert.equal(warm.image, render.image);
  console.log('Second render', warm.meta.source);
  const input = {
    projectId,
    takeoffId: 'main',
    expectedRevision: 1,
    operationId: uuid(),
    commands: [trace('count')],
  };
  assert.equal((await call(mcp, 'project_edit', input)).revision, 2);
  assert.equal((await call(mcp, 'project_edit', input)).replayed, true);
  const stale = await call(
    mcp,
    'project_edit',
    { ...input, commands: [trace('second', 20)], operationId: uuid() },
    true,
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.details.revision, 2);
  const view = await browser.api(base + '?after=1');
  assert.equal(view.changes.length, 1);
  const estimate = await call(mcp, 'estimate', { projectId, name: 'totals' });
  assert.equal(estimate.revision, 2);
  const overlay = await call(mcp, 'sheet_render', {
    projectId,
    regions: [{ sheetId: 'sheet', mode: 'combined', maxDimension: 960 }],
  });
  assert.ok(overlay.image.length > 100);
  const jobs = await browser.api(base + '/compute');
  assert.ok(jobs.cloud >= 3 && jobs.cache >= 1, JSON.stringify(jobs));
  assert.equal((await call(mcp, 'activity', { projectId })).compute.cache, 1);
  console.log(
    'Saved, replayed and calculated at',
    estimate.revision,
    'via',
    estimate.source,
  );
} finally {
  await mcp?.close();
  await browser.revoke(credential);
  await browser.signout();
}
