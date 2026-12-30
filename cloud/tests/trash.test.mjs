import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { URL } from 'node:url';
import {
  emptyTrash,
  listTrash,
  recoverProject,
  trashProject,
} from '../src/trash.ts';

const owner = { id: 'm', orgId: 'org', kind: 'session', role: 'owner' };
const day = 86400;

function setup() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.exec(`INSERT INTO organizations(id,name) VALUES('org','A'),('peer','B');
    INSERT INTO members(id,org_id,name,role) VALUES('m','org','A','owner');`);
  const files = new Set();
  const calls = [];
  let broken = false;
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.query(sql).all(...args) }),
    first: async () => db.query(sql).get(...args),
    run: async () => ({
      meta: { changes: db.query(sql).run(...args).changes },
    }),
  });
  const env = {
    DIRECTORY: {
      prepare: (sql) => {
        // Keys are read whole, but only once for each erased project.
        for (const { detail } of db.query('EXPLAIN QUERY PLAN ' + sql).all()) {
          // Each original looks up its own links, not every link to its project.
          if (detail.startsWith('SEARCH r '))
            assert.match(detail, /source_project_id=\? AND <expr>=\?/);
          assert.doesNotMatch(
            detail,
            /^SCAN (?!p USING INDEX erased|credentials|terminal_pairings)/,
            sql,
          );
        }
        return statement(sql);
      },
      batch: async (list) => {
        for (const item of list) await item.run();
      },
    },
    FILES: {
      // Two at a time, so every listing has to follow its pages.
      list: async ({ prefix, cursor = '' }) => {
        const keys = [...files]
          .filter((key) => key.startsWith(prefix) && key > cursor)
          .sort();
        const objects = keys.slice(0, 2).map((key) => ({ key }));
        return keys.length > 2
          ? { objects, truncated: true, cursor: keys[1] }
          : { objects, truncated: false };
      },
      delete: async (keys) => {
        for (const key of keys) files.delete(key);
      },
    },
    PROJECTS: {
      getByName: (name) => ({
        disconnect: async () => calls.push('disconnect ' + name),
        erase: async () => {
          if (broken) throw new Error('Network connection lost');
          calls.push('erase ' + name);
        },
      }),
    },
  };
  const project = (id, org = 'org') => {
    db.query(
      'INSERT INTO projects(id,org_id,name,creator,ready) VALUES(?,?,?,?,1)',
    ).run(id, org, 'Job ' + id, 'm');
  };
  const pdf = (id, asset, source = null, sourceAsset = null) => {
    db.query(
      'INSERT INTO assets(project_id,id,name,bytes,creator,ready,source_project_id,source_asset_id) VALUES(?,?,?,10,?,1,?,?)',
    ).run(id, asset, 'Plan', 'm', source, sourceAsset);
    if (source) return;
    const key = `orgs/org/projects/${id}/sources/${asset}.pdf`;
    for (const end of ['', '.directory', '.directory-pages'])
      files.add(key + end);
    for (const page of [0, 1, 2]) files.add(`${key}.preview/v1/${page}`);
  };
  const age = (id, seconds) =>
    db
      .query('UPDATE projects SET trashed=unixepoch()-? WHERE id=?')
      .run(seconds, id);
  const state = (id) => db.query('SELECT * FROM projects WHERE id=?').get(id);
  const held = (id) =>
    [...files].filter((key) => key.includes(`/projects/${id}/`)).length;
  return {
    env,
    db,
    files,
    calls,
    project,
    pdf,
    age,
    state,
    held,
    fail: (value) => (broken = value),
  };
}

test('only an owner can trash and recover, and only in their organization', async () => {
  const { env, project, state, calls } = setup();
  project('a');
  project('b', 'peer');
  for (const actor of [
    { ...owner, role: 'editor' },
    { ...owner, kind: 'token' },
  ]) {
    await assert.rejects(trashProject(env, actor, 'a'), /Only owners/);
    await assert.rejects(recoverProject(env, actor, 'a'), /Only owners/);
  }
  await assert.rejects(trashProject(env, owner, 'b'), /not found/);
  await assert.rejects(trashProject(env, owner, 'none'), /not found/);
  assert.equal(state('a').ready, 1);
  assert.equal(state('b').ready, 1);

  await trashProject(env, owner, 'a');
  const { trashed } = state('a');
  await trashProject(env, owner, 'a');
  assert.equal(state('a').trashed, trashed, 'A repeat keeps the first date');
  assert.deepEqual(calls, ['disconnect org:a', 'disconnect org:a']);
  assert.deepEqual(await listTrash(env, owner), [
    { id: 'a', name: 'Job a', deletes: trashed + 14 * day },
  ]);
  assert.deepEqual(await listTrash(env, { ...owner, role: 'viewer' }), []);
  assert.deepEqual(await listTrash(env, { ...owner, orgId: 'peer' }), []);

  await recoverProject(env, owner, 'a');
  await recoverProject(env, owner, 'a');
  assert.equal(state('a').ready, 1);
  assert.equal(state('a').trashed, null);
  assert.deepEqual(await listTrash(env, owner), []);
});

test('a project is erased after 14 days, not before', async () => {
  const { env, db, project, pdf, age, state, held, files, calls } = setup();
  for (const id of ['live', 'early', 'due']) {
    project(id);
    pdf(id, 'plan');
    files.add(`orgs/org/projects/${id}/messages/m/note`);
    db.exec(`INSERT INTO attachments(id,project_id,owner,bytes) VALUES('n${id}','${id}','m',3);
      INSERT INTO credentials(id,member_id,kind,label,project_id,expires) VALUES('k${id}','m','token','K','${id}',1);
      INSERT INTO credentials(id,member_id,kind,label,project_id,expires,parent_id) VALUES('c${id}','m','token','K','${id}',1,'k${id}');
      INSERT INTO terminal_pairings(id,member_id,project_id,writable,no_cloud_jobs,expires) VALUES('t${id}','m','${id}',0,0,1);`);
  }
  await trashProject(env, owner, 'early');
  await trashProject(env, owner, 'due');
  age('early', 14 * day - 60);
  age('due', 14 * day);
  calls.length = 0;
  await emptyTrash(env);

  assert.deepEqual(calls, ['erase org:due']);
  assert.equal(held('due'), 0);
  for (const id of ['live', 'early']) assert.equal(held(id), 7);
  for (const table of [
    'assets',
    'attachments',
    'credentials',
    'terminal_pairings',
  ])
    assert.deepEqual(
      db
        .query(`SELECT DISTINCT project_id AS id FROM ${table} ORDER BY id`)
        .all(),
      [{ id: 'early' }, { id: 'live' }],
      table,
    );
  assert.equal(state('due').name, '');
  await assert.rejects(recoverProject(env, owner, 'due'), /no longer/);
  await recoverProject(env, owner, 'early');
  await emptyTrash(env);
  assert.equal(state('early').ready, 1);
  assert.equal(held('early'), 7);
  assert.deepEqual(calls, ['erase org:due']);
});

test('a PDF stays until the last project using it is erased', async () => {
  const { env, db, project, pdf, age, held } = setup();
  const erase = async (id) => {
    await trashProject(env, owner, id);
    age(id, 15 * day);
    await emptyTrash(env);
  };
  project('source');
  project('copy');
  project('import');
  for (const asset of ['copied', 'matched', 'alone']) pdf('source', asset);
  pdf('copy', 'copied', 'source');
  // A matching import has its own ID, which here belongs to another original.
  pdf('import', 'alone', 'source', 'matched');

  await erase('source');
  assert.equal(held('source'), 12);
  // Trash alone must not release a file its owner could still recover.
  await trashProject(env, owner, 'copy');
  await emptyTrash(env);
  assert.equal(held('source'), 12);
  await erase('copy');
  assert.equal(held('source'), 6);
  await erase('import');
  assert.equal(held('source'), 0);
  assert.equal(db.query('SELECT count(*) AS n FROM assets').get().n, 0);
});

test('a failed erase keeps the files and is finished by a later run', async () => {
  const { env, project, pdf, age, state, held, fail } = setup();
  project('a');
  pdf('a', 'plan');
  await trashProject(env, owner, 'a');
  age('a', 15 * day);
  fail(true);
  const { error } = console;
  console.error = () => {};
  try {
    await emptyTrash(env);
  } finally {
    console.error = error;
  }
  assert.equal(state('a').name, 'Job a');
  assert.equal(held('a'), 6);
  await assert.rejects(recoverProject(env, owner, 'a'), /no longer/);
  fail(false);
  await emptyTrash(env);
  assert.equal(state('a').name, '');
  assert.equal(held('a'), 0);
});
