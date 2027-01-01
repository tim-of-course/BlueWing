import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { URL } from 'node:url';
import { agent, owner, rooms } from './rooms.mjs';
import { authenticate, checkProject } from '../src/access.ts';
import { room } from '../src/env.ts';
import { unwrap } from '../src/ledger.ts';
import {
  allowsUpload,
  heldCommands,
  holdCommands,
  issueUpload,
} from '../src/uploads.ts';
import { projectLines, textStream } from '../../src/cloud/project-stream.ts';
import { createProject } from '../../src/core/geometry.ts';

const origin = 'https://bluewing.test';
function setup() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.exec(`INSERT INTO organizations(id,name) VALUES('org','A');
    INSERT INTO members(id,org_id,name,role) VALUES('m','org','A','owner'),('n','org','B','owner');
    INSERT INTO projects(id,org_id,name,creator,ready,revision) VALUES
      ('live','org','Live','m',1,3),('other','org','Other','m',1,3),
      ('mine','org','Import','m',0,-1),('theirs','org','Import','n',0,-1);`);
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.query(sql).get(...args),
    run: async () => ({
      meta: { changes: db.query(sql).run(...args).changes },
    }),
  });
  const connection = (id, writable, project = null, expires = 9e9) => {
    db.query(
      "INSERT INTO credentials(id,member_id,kind,label,project_id,writable,expires) VALUES(?,'m','token','K',?,?,?)",
    ).run(id, project, writable, expires);
    return { ...agent, id: 'm', key: id, projectId: project };
  };
  return { db, env: { DIRECTORY: { prepare: statement } }, connection };
}
const ticket = ({ run }) => /bwu_[\w-]{43}/.exec(run)[0];

test('only a live, editing connection to every project gets an upload link', async () => {
  const { env, db, connection } = setup();
  const now = Math.floor(Date.now() / 1000);
  connection('boss', 1);
  const worker = connection('worker', 1);
  db.exec("UPDATE credentials SET parent_id='boss' WHERE id='worker'");
  for (const actor of [
    connection('read', 0),
    connection('propose', 2),
    connection('bound', 1, 'live'),
    connection('expired', 1, null, now - 1),
    worker,
  ])
    await assert.rejects(issueUpload(env, actor, origin, 'live'), /ended/);
  const lead = connection('lead', 1, null, now + 600);
  const issued = await issueUpload(env, lead, origin, 'live');
  assert.match(
    issued.run,
    /^node bluewing-upload\.mjs https:\/\/bluewing\.test\/upload\/live\/bwu_/,
  );
  assert.equal(Date.parse(issued.expiresAt) / 1000, now + 600);
  const row = db.query("SELECT * FROM credentials WHERE label='Upload'").get();
  assert.equal(row.expires, now + 600, 'It ends with its connection');
  assert.ok(!JSON.stringify(row).includes(ticket(issued)));
  for (let i = 1; i < 64; i++) await issueUpload(env, lead, origin);
  await assert.rejects(issueUpload(env, lead, origin), /too many/);
});

test('a link reaches one project or its own imports, and dies with its connection', async () => {
  const { env, db, connection } = setup();
  const lead = connection('lead', 1);
  const plans = await authenticate(
    env,
    'token',
    ticket(await issueUpload(env, lead, origin, 'live')),
  );
  assert.equal(plans.upload, true);
  assert.equal(plans.projectId, 'live');
  await checkProject(env, plans, 'live', true);
  await assert.rejects(checkProject(env, plans, 'other', true));
  const token = ticket(await issueUpload(env, lead, origin));
  const imports = await authenticate(env, 'token', token);
  await checkProject(env, imports, 'mine', true);
  for (const id of ['live', 'theirs'])
    await assert.rejects(checkProject(env, imports, id, true), /not found/);

  const allowed = (actor, method, action) =>
    allowsUpload(actor, method, '/api/projects/live/' + action, action);
  assert.ok(allowed(plans, 'PUT', 'assets/a/1'));
  assert.ok(allowed(plans, 'POST', 'sheets'));
  assert.ok(!allowed(imports, 'POST', 'sheets'));
  assert.ok(allowed(plans, 'POST', 'commands'));
  assert.ok(!allowed(imports, 'POST', 'commands'));
  assert.ok(allowed(plans, 'PUT', 'handoffs/main'));
  assert.ok(!allowed(imports, 'PUT', 'handoffs/main'));
  for (const actor of [plans, imports])
    for (const [method, action] of [
      ['GET', 'assets/a'],
      ['HEAD', 'assets/a'],
      ['GET', ''],
      ['GET', 'commands'],
      ['GET', 'handoffs'],
      ['GET', 'handoffs/main'],
      ['POST', 'edit'],
      ['POST', 'messages'],
    ])
      assert.ok(!allowed(actor, method, action), method + action);

  db.query("DELETE FROM credentials WHERE id='lead'").run();
  await assert.rejects(authenticate(env, 'token', token));
});

test('held commands return unchanged to the same member and project only', async () => {
  const files = new Map();
  const env = {
    FILES: {
      put: async (key, text) => void files.set(key, text),
      get: async (key) =>
        files.has(key)
          ? { json: async () => JSON.parse(files.get(key)) }
          : null,
    },
  };
  const hold = (commands, actor = agent) => {
    const text = JSON.stringify({ commands });
    return holdCommands(
      env,
      actor,
      'job',
      new Request(origin, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(text.length),
        },
        body: text,
      }),
    );
  };
  const commands = Array.from({ length: 300 }, (_, i) => ({
    name: 'geometry.put',
    payload: { id: 'g' + i, points: [{ x: i, y: 0.1 }] },
  }));
  const { commandsId, ...sent } = await hold(commands);
  assert.deepEqual(sent, { commands: 300 });
  assert.equal((await hold(commands)).commandsId, commandsId);
  assert.ok([...files.keys()].every((key) => key.startsWith('derived/')));

  const args = { projectId: 'job', commandsId };
  assert.deepEqual(await heldCommands(env, agent, args), {
    projectId: 'job',
    commands,
  });
  for (const [actor, projectId] of [
    [agent, 'other'],
    [{ ...agent, id: 'peer' }, 'job'],
    [{ ...agent, orgId: 'elsewhere' }, 'job'],
  ])
    await assert.rejects(
      heldCommands(env, actor, { ...args, projectId }),
      /no longer held/,
    );

  for (const bad of [
    undefined,
    [],
    [{ payload: {} }],
    [...commands, commands[0]],
  ])
    await assert.rejects(hold(bad), /1 to 300 commands/);
  await assert.rejects(
    heldCommands(env, agent, { ...args, commands }),
    /either/,
  );
  await assert.rejects(
    heldCommands(env, agent, { projectId: 'job' }),
    /either/,
  );
  // Other estimates have no commands at all.
  await heldCommands(env, agent, { projectId: 'job' }, false);
});

const page = (id, order = 0) => ({
  name: 'sheet.put',
  payload: {
    id,
    assetId: 'asset',
    name: 'Page ' + id,
    pageIndex: order,
    order,
    width: 612,
    height: 792,
  },
});
for (const [where, large] of [
  ['the room', false],
  ['the project server', true],
])
  test(`uploaded pages follow the last sheet through ${where}`, async () => {
    const world = rooms();
    const { prepare } = world.env.DIRECTORY;
    world.env.DIRECTORY.prepare = (sql) =>
      sql.startsWith('SELECT id FROM assets')
        ? {
            bind: () => ({ all: async () => ({ results: [{ id: 'asset' }] }) }),
          }
        : prepare(sql);
    const project = createProject('Job', 'job');
    for (let i = 0; i < (large ? 9000 : 2); i++)
      project.sheets['s' + i] = {
        ...page('s' + i, i).payload,
        name: 'x'.repeat(large ? 1000 : 10),
        rotation: 0,
        pdfToPage: [1, 0, 0, -1, 0, 792],
      };
    const last = Object.keys(project.sheets).length - 1;
    const live = room(world.env, owner, 'job');
    unwrap(
      await live.receive(
        textStream(projectLines(project), '\n'),
        { id: 'job', name: 'Job' },
        ['asset'],
        true,
      ),
    );
    // Someone saves during the upload.
    unwrap(
      await live.edit(owner, {
        operationId: 'busy',
        expectedRevision: 0,
        name: 'project.rename',
        payload: { name: 'Busy' },
      }),
    );
    const upload = { ...agent, upload: true, projectId: 'job' };
    const send = (operationId, ...ids) =>
      live.edit(upload, {
        operationId,
        expectedRevision: 0,
        name: 'batch',
        payload: { commands: ids.map((id, i) => page(id, i)) },
        addSheets: true,
      });
    const saved = unwrap(await send('first', 'a', 'b'));
    assert.equal(saved.revision, 2);
    assert.equal(unwrap(await send('first', 'a', 'b')).replayed, true);
    assert.equal(unwrap(await send('second', 'a')).result.changed, false);
    unwrap(await send('third', 'c'));
    const text = await new Response(unwrap(await live.model())).text();
    for (const [id, order] of [
      ['a', last + 1],
      ['b', last + 2],
      ['c', last + 3],
    ])
      assert.match(
        text,
        new RegExp(`"id":"${id}"[^{}]*"order":${String(order)}\\b`),
      );
  });
