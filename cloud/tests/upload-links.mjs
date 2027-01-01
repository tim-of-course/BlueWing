// An agent connected once creates a project, uploads its plans, edits from a
// file, stores a handoff document and imports a desktop file, all with the
// downloaded uploader and no browser.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import {
  Pilot,
  call,
  connect,
  deviceScript,
  openLoopback,
  origin,
  sheet,
  trace,
  uuid,
} from './pilot.mjs';

const fixture = readFileSync('tests/fixtures/sheet-name-plan.pdf');
const root = mkdtempSync(join(tmpdir(), 'bw-upload-'));
const qa = new Pilot();
await qa.login();
const keys = [];
const clients = [];
const open = async (body, endpoint) => {
  const issued = await qa.api(
    '/api/connections',
    'POST',
    { label: 'Upload check', projectId: null, ...body },
    201,
  );
  keys.push(issued.credential);
  const client = await connect(issued.token, endpoint);
  clients.push(client);
  return { ...issued, client };
};
const script = join(root, 'bluewing-upload.mjs');
/** Run the command a tool returned, on files in this folder. */
const upload = (issued, files, fail = false, takeoff) =>
  new Promise((done, reject) => {
    const [, , link] = issued.run.split(' ');
    execFile(
      process.execPath,
      [
        script,
        link,
        ...files.map((file) => join(root, file)),
        ...[takeoff ?? []].flat().flatMap((id) => ['--takeoff', id]),
      ],
      { windowsHide: true, timeout: 60000 },
      (error, stdout, stderr) => {
        try {
          assert.equal(Boolean(error), fail, stdout + stderr);
          assert.ok(!(stdout + stderr).includes('bwu_'));
          done(stdout ? JSON.parse(stdout) : stderr);
        } catch (cause) {
          reject(cause);
        }
      },
    );
  });
const read = async (id) => (await qa.api('/api/projects/' + id)).snapshot;
const token = ({ run }) => /bwu_[\w-]{43}/.exec(run)[0];
const status = async (ticket, path, method = 'GET', body) => {
  const response = await fetch(origin + path, {
    method,
    headers: {
      authorization: 'Bearer ' + ticket,
      'x-bluewing-api': '1',
      'content-type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  await response.body?.cancel();
  return response.status;
};
/** The same tables the desktop app saves. */
function desktop(path, name) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE project (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0), format_version INTEGER NOT NULL);
    CREATE TABLE records (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(collection,id));
    CREATE TABLE assets (id TEXT PRIMARY KEY, name TEXT NOT NULL, data BLOB NOT NULL);
    PRAGMA user_version=1;`);
  db.prepare('INSERT INTO project VALUES(1,?,?,4,?)').run(
    uuid(),
    name,
    empty.formatVersion,
  );
  const record = db.prepare('INSERT INTO records VALUES(?,?,?)');
  for (const [id, takeoff] of Object.entries(empty.takeoffs))
    record.run('takeoffs', id, JSON.stringify(takeoff));
  for (const id of [
    'construction',
    'review',
    'standardSizes',
    'allowSpecialOrderStuds',
    'notes',
    'categoryColors',
  ])
    if (empty[id] !== undefined)
      record.run('extensions', id, JSON.stringify(empty[id]));
  record.run('sheets', 'sheet', JSON.stringify(sheet('plan').payload));
  record.run(
    'geometries',
    'count',
    JSON.stringify({
      id: 'count',
      name: 'Doors',
      kind: 'count',
      sheetId: 'sheet',
      points: [{ x: 20, y: 30 }],
    }),
  );
  db.prepare('INSERT INTO assets VALUES(?,?,?)').run('plan', 'A2.pdf', fixture);
  db.close();
}
let empty;
let helper;
try {
  const download = await fetch(origin + '/bluewing-upload.mjs');
  assert.equal(download.status, 200);
  writeFileSync(script, Buffer.from(await download.arrayBuffer()));
  writeFileSync(join(root, 'A.pdf'), fixture);
  copyFileSync('tests/fixtures/assessment-plan.pdf', join(root, 'B.pdf'));
  writeFileSync(join(root, 'C.pdf'), fixture);
  writeFileSync(join(root, 'broken.pdf'), 'Not a PDF');

  const lead = await open({ writable: true });
  const name = 'Agent project ' + uuid().slice(0, 6);
  const operationId = uuid();
  const created = await call(lead.client, 'project_create', {
    operationId,
    name,
  });
  const { projectId } = created;
  await assert.rejects(
    call(lead.client, 'project_create', { operationId: uuid(), name }),
    /already exists/,
  );
  assert.equal(
    (await call(lead.client, 'project_create', { operationId, name }))
      .projectId,
    projectId,
  );
  const base = '/api/projects/' + projectId;
  empty = await read(projectId);
  assert.equal(empty.name, name);
  assert.ok(
    (await call(lead.client, 'project_list')).projects.some(
      (p) => p.id === projectId,
    ),
  );

  const plans = await call(lead.client, 'plan_upload', { projectId });
  const first = await upload(plans, ['A.pdf']);
  assert.equal(first.added[0].sheets, 2);
  // Repeating a command finds what it already added.
  const both = await upload(plans, ['A.pdf', 'B.pdf']);
  assert.equal(both.added.length, 2);
  const partial = await upload(plans, ['broken.pdf'], true);
  assert.equal(partial.failed.length, 1);
  await upload(plans, ['missing.pdf'], true);
  const { sheets } = await read(projectId);
  const pages = Object.values(sheets).sort((a, b) => a.order - b.order);
  assert.deepEqual(
    pages.map((page) => page.order),
    [0, 1, 2],
  );
  const source = await qa.request(base + '/assets/' + pages[0].assetId);
  assert.deepEqual(Buffer.from(await source.arrayBuffer()), fixture);
  const image = await call(lead.client, 'sheet_render', {
    projectId,
    regions: [{ sheetId: pages[0].id, maxDimension: 384 }],
  });
  assert.ok(image.image.startsWith('iVBOR'));

  // A long edit goes from a file to a preview and then the project, by ID.
  const batch = Array.from({ length: 200 }, (_, i) => {
    const command = trace('wall-' + i, i);
    command.payload.sheetId = pages[0].id;
    return command;
  });
  writeFileSync(join(root, 'edits.json'), JSON.stringify(batch));
  writeFileSync(
    join(root, 'wrapped.json'),
    JSON.stringify({ commands: batch }),
  );
  writeFileSync(join(root, 'bad.json'), '[{');
  const held = await upload(plans, ['edits.json', 'wrapped.json']);
  const [{ commandsId, commands }] = held.added;
  assert.equal(commands, 200);
  assert.equal(held.added[1].commandsId, commandsId);
  const invalid = await upload(plans, ['bad.json'], true);
  assert.match(invalid.failed[0].error, /not valid JSON/);
  const before = await read(projectId);
  assert.equal(Object.keys(before.geometries).length, 0);
  const batchEdit = {
    projectId,
    takeoffId: Object.keys(before.takeoffs)[0],
    expectedRevision: before.revision,
    operationId: uuid(),
    commandsId,
  };
  await call(lead.client, 'estimate', {
    projectId,
    name: 'preview',
    commandsId,
    limit: 1,
  });
  assert.equal((await read(projectId)).revision, before.revision);
  await call(lead.client, 'project_edit', batchEdit);
  const after = await read(projectId);
  assert.equal(after.revision, before.revision + 1);
  for (const { payload } of batch)
    assert.deepEqual(after.geometries[payload.id].points, payload.points);
  assert.equal(
    (await call(lead.client, 'project_edit', batchEdit)).replayed,
    true,
  );
  const { work } = await call(lead.client, 'work_start', {
    projectId,
    operationId: uuid(),
    agents: [{ agent: 'A', takeoffId: batchEdit.takeoffId, scope: 'Walls' }],
  });
  const { workId } = work[0];
  const draft = trace(workId.slice(0, 8) + '-wall');
  draft.payload.sheetId = pages[0].id;
  writeFileSync(join(root, 'draft.json'), JSON.stringify([draft]));
  const drafted = await upload(plans, ['draft.json']);
  const saved = await call(lead.client, 'work_edit', {
    projectId,
    workId,
    expectedRevision: 0,
    operationId: uuid(),
    commandsId: drafted.added[0].commandsId,
  });
  assert.equal(saved.revision, 1);
  for (const extra of [
    { commands: batch.slice(0, 1) },
    { commandsId: undefined },
  ])
    await assert.rejects(
      call(lead.client, 'project_edit', {
        ...batchEdit,
        operationId: uuid(),
        ...extra,
      }),
      /either commands or commandsId/,
    );

  // A handoff document belongs to one takeoff and replaces its last version.
  const handoff = (draft, text) =>
    `<script type="application/json" id="bluewing-handoff">{"draft": ${draft}}</script><p>${text}</p>`;
  const { takeoffId } = batchEdit;
  const file = base + '/handoffs?takeoffId=' + takeoffId;
  assert.deepEqual(await qa.api(base + '/handoffs'), []);
  for (const [draft, state] of [
    [true, 'Draft'],
    [false, 'Complete'],
  ]) {
    const text = handoff(draft, 'Café 10′-0″ ' + state);
    writeFileSync(join(root, 'handoff.html'), text);
    const stored = await upload(plans, ['handoff.html'], false, takeoffId);
    assert.equal(stored.added[0].status, state);
    const reply = await qa.request(file);
    assert.match(reply.headers.get('content-disposition'), /^attachment/);
    assert.equal(await reply.text(), text);
    const [listed, ...others] = await qa.api(base + '/handoffs');
    assert.equal(others.length, 0);
    assert.equal(listed.takeoffId, takeoffId);
    assert.equal(listed.draft, draft);
  }
  for (const unclear of [undefined, ['gone', takeoffId]])
    assert.match(
      await upload(plans, ['handoff.html'], true, unclear),
      /one --takeoff/,
    );
  const missing = await upload(plans, ['handoff.html'], true, 'gone');
  assert.match(missing.failed[0].error, /Takeoff not found/);
  writeFileSync(join(root, 'plain.html'), '<p>No status</p>');
  const twice = handoff(true, '') + handoff(false, '');
  writeFileSync(join(root, 'two.html'), twice);
  // HTML also allows spaces around = and no quotes.
  writeFileSync(
    join(root, 'spaced.html'),
    twice.replace('id="bluewing-handoff"', 'id = bluewing-handoff'),
  );
  for (const name of ['plain.html', 'two.html', 'spaced.html']) {
    const unclear = await upload(plans, [name], true, takeoffId);
    assert.match(unclear.failed[0].error, /draft/);
  }
  assert.equal(await status(token(plans), file), 403);

  // Pausing agents stops links that are already open.
  await qa.api(base + '/pause', 'POST', { paused: true });
  const refused = await upload(plans, ['C.pdf'], true);
  assert.match(refused.failed[0].error, /paused/);
  await qa.api(base + '/pause', 'POST', { paused: false });

  desktop(join(root, 'job.bluewing'), 'Desktop job');
  const intake = await call(lead.client, 'project_import');
  const { added } = await upload(intake, ['job.bluewing']);
  const imported = await read(added[0].projectId);
  assert.equal(imported.name, 'Desktop job');
  assert.equal(imported.geometries.count.name, 'Doors');
  assert.equal(imported.sheets.sheet.name, sheet('plan').payload.name);

  // A link writes files where it was issued for. It reads nothing.
  for (const [ticket, id] of [
    [token(plans), projectId],
    [token(intake), added[0].projectId],
  ]) {
    for (const path of [
      '/api/account',
      '/api/projects/' + id,
      '/api/projects/' + id + '/assets/' + pages[0].assetId,
      '/api/projects/' + id + '/messages',
    ])
      assert.ok([401, 403, 404].includes(await status(ticket, path)), path);
    assert.ok(
      [401, 403].includes(
        await status(ticket, '/mcp', 'POST', {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        }),
      ),
    );
    assert.ok(
      [401, 403].includes(
        await status(ticket, '/api/projects/' + id + '/edit', 'POST', {}),
      ),
    );
  }
  assert.ok(
    [403, 404].includes(
      await status(
        token(plans),
        '/api/projects/' + added[0].projectId + '/sheets',
        'POST',
        { operationId: uuid(), sheets: [] },
      ),
    ),
  );
  assert.ok(
    !(await qa.api('/api/account')).connections.some(
      (c) => c.label === 'Upload',
    ),
  );

  // Less access never shows the tools that add projects or files.
  const adding = ['project_create', 'plan_upload', 'project_import'];
  for (const access of [
    { writable: false },
    { draftOnly: true },
    { writable: true, projectId },
  ]) {
    const { client } = await open(access);
    const { tools } = await client.listTools();
    assert.ok(!tools.some((tool) => adding.includes(tool.name)));
  }

  // A key for every project also works through a helper on this computer.
  assert.ok(deviceScript);
  helper = await openLoopback(projectId, lead.token);
  const local = await connect(lead.token, helper.endpoint);
  clients.push(local);
  for (const id of [projectId, added[0].projectId])
    assert.equal(
      (await call(local, 'project_read', { projectId: id })).projectId,
      id,
    );
  const detail = { sheetId: 'sheet', maxDimension: 320 };
  const other = await call(local, 'sheet_render', {
    projectId: added[0].projectId,
    regions: [detail],
  });
  assert.ok(other.image.startsWith('iVBOR'));

  await qa.revoke(keys.shift());
  const ended = await upload(plans, ['A.pdf'], true);
  assert.match(ended.failed[0].error, /\w/);
  assert.equal(await status(token(plans), base + '/sheets', 'POST', {}), 401);
  console.log(
    'One connection created a project, uploaded plans, edited from a file, stored a handoff document, imported a desktop file, repeated safely and lost its upload links when revoked.',
  );
} finally {
  for (const client of clients) await client.close().catch(() => {});
  helper?.device.kill();
  for (const key of keys) await qa.revoke(key);
  await qa.signout();
  rmSync(root, { recursive: true, force: true });
}
