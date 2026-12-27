import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { Pilot, origin, uuid, connect, call, edit } from '../tests/pilot.mjs';
import { sampleCommands, studioPdf } from '../tests/studio-plan.mjs';

const studio = process.argv.includes('--studio');
if (studio) assert.equal(origin, 'https://bluewing-pilot.tjceight.workers.dev');
const pilot = new Pilot();
const account = await pilot.login(
  studio ? readFileSync('output/Bluewing-owner.txt', 'utf8').trim() : undefined,
);
const name = 'Alder Yard · Studio build-out';
let credential, client;
try {
  const directory = await pilot.api('/api/account');
  const saved = directory.projects.find((p) => p.name === name);
  if (studio && saved) throw new Error('A studio sample already exists');
  assert.equal(account.role, 'owner');
  const { id: projectId } = await pilot.create(name);
  console.log('Sample', origin + '/?project=' + projectId);
  const assetId = uuid();
  const library = await pilot.api('/api/library');
  const plan = studioPdf();
  await pilot.upload(projectId, assetId, plan, 'Alder Yard - Level 01.pdf');
  const result = await pilot.api(
    '/api/projects/' + projectId + '/edit',
    'POST',
    edit(0, {
      name: 'batch',
      payload: { commands: sampleCommands(assetId, library) },
    }),
  );
  assert.equal(result.revision, 1);
  const connection = await pilot.access(projectId, false);
  credential = connection.credential;
  client = await connect(connection.token);
  const takeoff = await call(client, 'project_read', { projectId });
  assert.equal(takeoff.sheets.length, 2);
  assert.equal(takeoff.counts.geometries, 6);
  const totals = await call(client, 'estimate', { projectId, name: 'totals' });
  console.log(
    'Sample quantities',
    totals.data.complete,
    totals.data.records.length,
  );
  assert.equal(totals.data.complete, true);
  assert.ok(totals.data.records.length >= 3);
  const multi = await call(client, 'sheet_render', {
    projectId,
    regions: [
      { sheetId: 'partitions', maxDimension: 1600, mode: 'combined' },
      { sheetId: 'ceiling', maxDimension: 1152 },
    ],
  });
  assert.equal(multi.content.filter((b) => b.type === 'image').length, 2);
  writeFileSync('tmp/studio-preview.png', Buffer.from(multi.image, 'base64'));
  const info = await call(client, 'sheet_text', {
    projectId,
    sheetId: 'partitions',
  });
  assert.match(info.data.text, /ALDER YARD/);
  console.log('Read back a complete estimate, both sheets and vector text.');
} finally {
  await client?.close();
  if (credential) await pilot.revoke(credential);
  await pilot.signout();
}
