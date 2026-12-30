import { mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createProject } from '../../src/core/geometry.ts';
import { accountApi, authenticate, checkProject } from '../src/access.ts';
import { copyProject, importProject } from '../src/transfers.ts';

// Bun shares this mock with every test file in the process, and other files construct rooms.
mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx, env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
const { sourceProjects } = await import('../src/compute.ts');
const { ProjectRoom } = await import('../src/rooms.ts');
const { newSources } = await import('../src/work.ts');

const source = '00000000-0000-4000-8000-000000000001';
const copied = '00000000-0000-4000-8000-000000000002';
const imported = '00000000-0000-4000-8000-000000000003';
const other = '00000000-0000-4000-8000-000000000004';
const actor = {
  id: 'member',
  key: 'session',
  orgId: 'org',
  kind: 'session',
  role: 'owner',
  writable: true,
};
const project = (id) => ({
  ...createProject('Plans'),
  id,
  sheets: {
    s: {
      id: 's',
      assetId: 'file',
      name: 'A1',
      pageIndex: 0,
      width: 612,
      height: 396,
    },
  },
});
const post = (data) => {
  const body = JSON.stringify(data);
  return new Request('https://example.test/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(body.length),
    },
    body,
  });
};

// Every agent call asks whether its project shows files of another project.
// PRAGMA optimize, which D1 recommends, must not make that read all its files.
for (const statistics of ['', 'PRAGMA optimize=0x10002', 'ANALYZE'])
  test(`an access check reads only linked files ${statistics || 'without statistics'}`, async () => {
    const db = new Database(':memory:');
    const dir = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(dir).sort())
      db.exec(readFileSync(new URL(name, dir), 'utf8'));
    db.exec(`INSERT INTO organizations(id,name) VALUES('org','A');
      INSERT INTO members(id,org_id,name,role) VALUES('member','org','A','owner');
      INSERT INTO projects(id,org_id,name,creator,ready) VALUES('${source}','org','Plans','member',1),('${copied}','org','Copy','member',1);
      INSERT INTO credentials(id,member_id,kind,label,project_id,writable,expires) VALUES('grant','member','grant','MCP','${source}',1,unixepoch()+60);
      CREATE TEMP TABLE n AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000) SELECT i FROM n;
      INSERT INTO projects(id,org_id,name,creator,ready) SELECT 'project'||i,'org','C','member',1 FROM n;
      INSERT INTO assets(project_id,id,name,bytes,creator,ready) SELECT '${source}','f'||i,'a',1,'member',1 FROM n;
      INSERT INTO assets(project_id,id,name,bytes,creator,ready) SELECT 'project'||i,'f'||j,'a',1,'member',1 FROM n,(SELECT i AS j FROM n LIMIT 10);
      INSERT INTO assets(project_id,id,name,bytes,creator,ready,source_project_id) SELECT '${copied}','f'||i,'a',1,'member',1,'${source}' FROM n;`);
    if (statistics) db.exec(statistics);
    const plans = [];
    const env = {
      DIRECTORY: {
        prepare(sql) {
          plans.push(
            db
              .query('EXPLAIN QUERY PLAN ' + sql)
              .all()
              .map(({ detail }) => detail)
              .filter((detail) => detail.includes(' assets ')),
          );
          return {
            bind: (...args) => ({
              first: async () => db.query(sql).get(...args),
            }),
          };
        },
      },
    };
    const agent = await authenticate(env, 'grant', 'grant');
    assert.equal(agent.scopedLinks, 0);
    assert.equal((await checkProject(env, actor, source)).linked, 0);
    assert.equal((await checkProject(env, actor, copied)).linked, 1);
    assert.equal(plans.length, 3);
    for (const plan of plans)
      assert.deepEqual(plan, [
        'SEARCH assets USING INDEX linked_assets (project_id=?)',
      ]);
    db.close();
  });

// D1 bills for every row read. Reading one project's files, or the storage of
// one organization, must not walk the rows of everyone else.
for (const statistics of [false, true])
  test(`project and storage queries stay in scope ${statistics ? 'with' : 'without'} statistics`, async () => {
    const db = new Database(':memory:');
    const dir = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(dir).sort())
      db.exec(readFileSync(new URL(name, dir), 'utf8'));
    db.exec(`INSERT INTO organizations(id,name) VALUES('org','A'),('peer','B');
      INSERT INTO members(id,org_id,name,role) VALUES('member','org','A','owner'),('else','peer','B','owner');
      INSERT INTO credentials(id,member_id,kind,label,writable,expires) VALUES('session','member','session','Web',1,unixepoch()+60);
      INSERT INTO projects(id,org_id,name,creator,ready,revision) VALUES('${source}','org','Plans','member',1,0),
        ('${imported}','org','Plans','member',0,-1),('${other}','peer','B','else',1,0);
      INSERT INTO assets(project_id,id,name,bytes,creator,ready) VALUES('${source}','file','a',10,'member',1),
        ('${source}','staged','a',5,'member',0),('${imported}','file','a',10,'member',1);
      INSERT INTO attachments(id,project_id,owner,bytes) VALUES('note','${source}','member',3),('theirs','${other}','else',900);
      CREATE TEMP TABLE n AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) SELECT i FROM n;
      INSERT INTO organizations(id,name) SELECT 'org'||i,'C' FROM n;
      INSERT INTO members(id,org_id,name,role) SELECT 'member'||i,'org'||i,'C','owner' FROM n;
      INSERT INTO credentials(id,member_id,kind,digest,label,expires) SELECT 'key'||i,'member'||i,'token','d'||i,'C',unixepoch()+60 FROM n;
      INSERT INTO projects(id,org_id,name,creator,ready) SELECT 'project'||i,'org'||i,'C','member'||i,1 FROM n;
      INSERT INTO assets(project_id,id,name,bytes,creator,ready) SELECT '${other}','f'||i,'b',1000,'else',1 FROM n;`);
    if (statistics) db.exec('ANALYZE');
    const env = {
      DIRECTORY: {
        prepare(sql) {
          for (const { detail } of db
            .query('EXPLAIN QUERY PLAN ' + sql)
            .all()) {
            // Unfinished uploads and uncounted images are few, whoever owns them.
            assert.doesNotMatch(
              detail,
              /staged_assets(?! \(ready=\? AND created>\?\))|^SCAN (?!stored_bytes|json_each|CONSTANT|f USING COVERING INDEX uncounted_attachments)/,
              sql,
            );
            // The total must not visit each project's files.
            if (sql.includes('stored_bytes'))
              assert.doesNotMatch(detail, /org_projects|project_attachments/);
          }
          const bind = (...args) => ({
            all: async () => ({ results: db.query(sql).all(...args) }),
            first: async () => db.query(sql).get(...args),
            run: async () => ({
              meta: { changes: db.query(sql).run(...args).changes },
            }),
          });
          return { bind };
        },
      },
      PROJECTS: {
        getByName: () => ({
          lines: async () => ({
            ok: true,
            value: { name: 'Plans', assets: ['file'] },
          }),
          receive: async () => ({ ok: true }),
          initialize: async () => ({ ok: true }),
        }),
      },
    };
    const account = await accountApi(
      env,
      actor,
      new Request('https://example.test/api/account'),
      '/api/account',
    );
    assert.equal((await account.json()).storage.bytes, 28);
    const jobs = [
      { task: { kind: 'image', mode: 'plan', sheet: { assetId: 'file' } } },
    ];
    const files = await sourceProjects(env, source, jobs);
    assert.equal(files.get('file').project, source);
    jobs[0].task.sheet.assetId = 'staged';
    await assert.rejects(sourceProjects(env, source, jobs), /Missing PDF/);
    const attach = (assetId) =>
      ProjectRoom.prototype.assetCheck.call(
        { env },
        source,
        newSources({
          direction: 'after',
          changes: { records: [{ collection: 'sheets', after: { assetId } }] },
        }),
      );
    await attach('file');
    await assert.rejects(attach('staged'), /Upload the PDF/);
    await copyProject(env, actor, source, post({ id: copied, revision: 0 }));
    await importProject(env, actor, imported, post(project(imported)));
    assert.deepEqual(
      db
        .query(
          'SELECT p.ready,a.id,a.source_project_id AS source FROM projects p JOIN assets a ON a.project_id=p.id WHERE p.id IN (?,?) ORDER BY p.id',
        )
        .all(copied, imported),
      [
        { ready: 1, id: 'file', source },
        { ready: 1, id: 'file', source: null },
      ],
    );
    db.close();
  });
