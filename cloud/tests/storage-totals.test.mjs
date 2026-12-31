import { spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { partSize } from '../../src/cloud/protocol.ts';
import { assetApi } from '../src/assets.ts';
import * as chat from '../src/chat.ts';
import { hash } from '../src/common.ts';
import { terminalApi } from '../src/terminal.ts';
import { copyProject, importProject, storageReport } from '../src/transfers.ts';
import { emptyTrash, recoverProject, trashProject } from '../src/trash.ts';

const dir = new URL('../migrations/', import.meta.url);
const migrations = readdirSync(dir)
  .sort()
  .map((name) => readFileSync(new URL(name, dir), 'utf8'));
const totals = migrations.findIndex((sql) => sql.includes('org_storage'));
// What a total meant before it was kept: every file, added up.
const added = `SELECT COALESCE(sum(bytes),0) AS bytes FROM (
  SELECT p.org_id,a.bytes FROM projects p JOIN assets a ON p.id=a.project_id
    WHERE a.source_project_id IS NULL AND (a.ready=1 OR a.created>unixepoch()-604800)
  UNION ALL SELECT p.org_id,f.bytes FROM projects p JOIN attachments f ON p.id=f.project_id
) WHERE org_id=?`;
const kept =
  'SELECT COALESCE(sum(bytes),0) AS bytes FROM stored_bytes WHERE org_id=?';
const sums = 'ab'.repeat(32);
const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

function setup() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const sql of migrations.slice(0, totals)) db.exec(sql);
  for (const org of ['a', 'b'])
    db.exec(`INSERT INTO organizations(id,name) VALUES('${org}','O');
      INSERT INTO members(id,org_id,name,role) VALUES('m${org}','${org}','M','owner');
      INSERT INTO credentials(id,member_id,kind,label,writable,expires) VALUES('k${org}','m${org}','session','Web',1,unixepoch()+9999);`);
  // D1 reports every row a statement changed, including those of its triggers.
  const changed = () => db.query('SELECT total_changes() AS n').get().n;
  const execute = (sql, args) => {
    const before = changed();
    db.query(sql).run(...args);
    return { meta: { changes: changed() - before } };
  };
  // A request can fail before a write is saved, or lose the reply after it.
  const fault = { in: Infinity, saved: false };
  const write = (action) => {
    if (fault.in-- > 0) return action();
    fault.in = Infinity;
    if (fault.saved) action();
    throw new Error('D1 connection lost');
  };
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.query(sql).all(...args) }),
    first: async () => db.query(sql).get(...args),
    run: async () => write(() => execute(sql, args)),
    read: () => db.query(sql).all(...args),
  });
  const files = { broken: false, uploads: 0 };
  const upload = (id) => ({
    uploadId: id,
    abort: async () => {},
    complete: async () => ({
      size: db.query('SELECT bytes FROM assets WHERE upload_id=?').get(id)
        .bytes,
    }),
  });
  const env = {
    SOURCE_REUSE: 'verified',
    API_LIMIT: { limit: async () => ({ success: true }) },
    DIRECTORY: {
      prepare: (sql) => statement(sql),
      batch: async (list) => {
        const all = db.transaction(() =>
          list.map((item, i) => {
            // One that fails part way must undo the statements before it.
            if (i && fault.in === 0 && !fault.saved) write(() => {});
            return { results: item.read() };
          }),
        );
        return fault.in === 0 && !fault.saved ? all() : write(all);
      },
    },
    FILES: {
      createMultipartUpload: async () => {
        if (files.broken) throw new Error('R2 failed');
        return upload('u' + String(++files.uploads));
      },
      resumeMultipartUpload: (_, id) => upload(id),
      put: async () => {
        if (files.broken) throw new Error('R2 failed');
      },
      head: async () => null,
      delete: async () => {},
      list: async () => ({ objects: [], truncated: false }),
    },
    PROJECTS: {
      getByName: (name) => ({
        disconnect: async () => {},
        contact: async () => ({ stopped: false }),
        initialize: async () => ({ ok: true, value: {} }),
        erase: async () => {},
        receive: async () => ({ ok: true }),
        lines: async () => ({
          ok: true,
          value: {
            name: 'Plans',
            assets: db
              .query('SELECT id FROM assets WHERE project_id=? AND ready=1')
              .all(name.split(':')[1])
              .map(({ id }) => id),
          },
        }),
      }),
    },
  };
  const actor = (org) => ({
    id: 'm' + org,
    key: 'k' + org,
    orgId: org,
    kind: 'session',
    role: 'owner',
    writable: true,
  });
  const send = (data, type = 'application/json', method = 'POST') =>
    new Request('https://example.test/', {
      method,
      ...(method === 'POST'
        ? {
            headers: {
              'content-type': type,
              'content-length': String(data.length),
            },
            body: data,
          }
        : {}),
    });
  const post = (data) => send(JSON.stringify(data));
  const project = (org, id) =>
    db
      .query(
        "INSERT INTO projects(id,org_id,name,creator,ready) VALUES(?,?,'P',?,1)",
      )
      .run(id, org, 'm' + org);
  const asset = (org, id, file, path, request) =>
    assetApi(env, actor(org), id, file, path, request);
  const start = (org, id, file, bytes, partHashes) =>
    asset(org, id, file, 'start', post({ name: 'N', bytes, partHashes }));
  const image = (org, id, size) =>
    chat.imageApi(
      env,
      actor(org),
      id,
      'new',
      send('x'.repeat(size), 'image/png'),
    );
  return {
    db,
    env,
    files,
    fault,
    actor,
    post,
    send,
    project,
    asset,
    start,
    image,
    changed,
    migrate: () => {
      for (const sql of migrations.slice(totals)) db.exec(sql);
    },
    total: (org, sql = kept) => db.query(sql).get(org).bytes,
  };
}

test('the kept total equals every file added up through random work', async () => {
  // Lost requests are logged, and so is the count before the migration.
  const log = spyOn(console, 'error').mockImplementation(() => {});
  const done = {};
  const limited = { accepted: 0, refused: 0 };
  for (let seed = 1; seed <= 8; seed++) {
    const t = setup();
    const { db, env, files, fault, actor, post, send } = t;
    db.exec('UPDATE organizations SET storage_limit=3000');
    let x = seed * 7919;
    const random = (n) => (x = (x * 48271) % 2147483647) % n;
    const pick = (list) => list[random(list.length)];
    let next = 0;
    const fresh = () => uuid(++next);
    for (const org of ['a', 'b'])
      for (let i = 0; i < 3; i++) t.project(org, fresh());
    const projects = (org, where) =>
      db
        .query(`SELECT id FROM projects WHERE org_id=? AND ${where}`)
        .all(org)
        .map(({ id }) => id);
    const uploads = (org) =>
      db
        .query(
          'SELECT a.project_id AS project,a.id FROM assets a JOIN projects p ON p.id=a.project_id WHERE p.org_id=? AND a.ready=0',
        )
        .all(org);
    // Accept and refuse exactly what adding up every file would.
    const reserve = async (org, size, action) => {
      const fits = t.total(org, added) + size <= 3000;
      const clean = fault.in === Infinity;
      const error = await action().then(
        () => undefined,
        (reason) => reason,
      );
      const refused = /limit/.test(error?.message);
      if (clean) {
        assert.equal(refused, !fits, 'The limit');
        limited[refused ? 'refused' : 'accepted']++;
      }
      if (error) throw error;
    };
    const work = {
      start: (org) => {
        const project = pick(projects(org, 'ready=1'));
        const [id, size] = [fresh(), 5 + random(900)];
        const known = db
          .query('SELECT 1 FROM assets WHERE project_id=? AND id=?')
          .get(project, id);
        const action = () => t.start(org, project, id, size);
        return known ? action() : reserve(org, size, action);
      },
      stage: (org) =>
        t.start(
          org,
          pick(projects(org, 'ready=0 AND revision=-1')),
          fresh(),
          5 + random(90),
        ),
      failedStart: async (org) => {
        files.broken = true;
        await work.start(org).finally(() => (files.broken = false));
      },
      complete: async (org) => {
        const { project, id } = pick(uploads(org));
        await t.asset(
          org,
          project,
          id,
          'complete',
          post({ parts: [{ partNumber: 1, etag: 'e' }] }),
        );
        // The stored part digests are not simulated, so mark it as verified.
        const { bytes } = db
          .query('SELECT bytes FROM assets WHERE project_id=? AND id=?')
          .get(project, id);
        db.query(
          'UPDATE assets SET verified_key=? WHERE project_id=? AND id=?',
        ).run(
          await hash(JSON.stringify([org, bytes, partSize, sums])),
          project,
          id,
        );
      },
      cancel: async (org) => {
        const { project, id } = pick(uploads(org));
        await t.asset(org, project, id, '', send('', '', 'DELETE'));
      },
      expire: async (org) => {
        const { project, id } = pick(uploads(org));
        db.query(
          'UPDATE assets SET created=unixepoch()-604800-? WHERE project_id=? AND id=?',
        ).run(random(2), project, id);
      },
      share: async (org) => {
        const { bytes } = pick(
          db
            .query(
              'SELECT a.bytes FROM assets a JOIN projects p ON p.id=a.project_id WHERE p.org_id=? AND p.ready=1 AND a.ready=1',
            )
            .all(org),
        );
        const reply = await t.start(
          org,
          pick(projects(org, 'ready<2')),
          fresh(),
          bytes,
          sums,
        );
        assert.equal((await reply.json()).ready, true);
      },
      copy: (org) =>
        copyProject(
          env,
          actor(org),
          pick(projects(org, 'ready=1')),
          post({ id: fresh(), revision: 0 }),
        ),
      import: (org) =>
        importProject(
          env,
          actor(org),
          fresh(),
          post({ begin: true, name: 'I' }),
        ),
      cancelImport: (org) =>
        importProject(
          env,
          actor(org),
          pick(projects(org, 'ready=0 AND revision=-1')),
          send('', '', 'DELETE'),
        ),
      trash: (org) =>
        trashProject(env, actor(org), pick(projects(org, 'ready=1'))),
      recover: (org) =>
        recoverProject(env, actor(org), pick(projects(org, 'ready=2'))),
      erase: async (org) => {
        db.query('UPDATE projects SET trashed=1 WHERE id=?').run(
          pick(projects(org, 'ready=2')),
        );
        await emptyTrash(env);
      },
      image: (org) => {
        const project = pick(projects(org, 'ready=1'));
        const size = 1 + random(300);
        return reserve(org, size, () => t.image(org, project, size));
      },
      failedImage: async (org) => {
        files.broken = true;
        await work.image(org).finally(() => (files.broken = false));
      },
      count: () => chat.countImages(env),
    };
    const names = [
      ...Object.keys(work),
      'start',
      'complete',
      'complete',
      'image',
    ];
    const step = async () => {
      const name = pick(names);
      const org = pick(['a', 'b']);
      const other = org === 'a' ? 'b' : 'a';
      const before = t.total(other);
      // Sometimes the first attempt fails and the same request is sent again.
      if (random(4) === 0) {
        Object.assign(fault, { in: random(3), saved: random(2) === 1 });
        const same = [x, next];
        await work[name](org).catch(() => {});
        fault.in = Infinity;
        files.broken = false;
        for (const id of ['a', 'b'])
          assert.equal(t.total(id), t.total(id, added), `${seed} ${name} lost`);
        [x, next] = same;
      }
      const attempt = await work[name](org).then(
        () => true,
        () => false,
      );
      if (attempt !== name.startsWith('failed'))
        done[name] = (done[name] ?? 0) + 1;
      for (const id of ['a', 'b'])
        assert.equal(t.total(id), t.total(id, added), `${seed} ${name}`);
      // The hourly jobs serve everyone. Other work stays in one organization.
      if (name !== 'erase') assert.equal(t.total(other), before, name);
      // Unfinished uploads in an erased project count, but have no category.
      const lost = db
        .query(
          'SELECT COALESCE(sum(a.bytes),0) AS n FROM assets a JOIN projects p ON p.id=a.project_id WHERE p.org_id=? AND p.ready=4 AND a.ready=0 AND a.source_project_id IS NULL AND a.created>unixepoch()-604800',
        )
        .get(org).n;
      const { reused, ...parts } = (
        await (await storageReport(env, actor(org))).json()
      ).totals;
      assert.ok(reused >= 0);
      assert.equal(
        Object.values(parts).reduce((sum, n) => sum + n, 0) + lost,
        t.total(org),
      );
    };
    // This Worker also runs on the older schema. Then it migrates with files.
    for (let i = 0; i < 60; i++) await step();
    t.migrate();
    for (const id of ['a', 'b']) assert.equal(t.total(id), t.total(id, added));
    for (let i = 0; i < 140; i++) await step();
    db.close();
  }
  log.mockRestore();
  for (const name of [
    'start',
    'failedStart',
    'complete',
    'cancel',
    'expire',
    'share',
    'copy',
    'cancelImport',
    'recover',
    'erase',
    'image',
    'failedImage',
    'trash',
    'import',
    'stage',
    'count',
  ])
    assert.ok(done[name] > 5, `${name} ran ${done[name]} times`);
  assert.ok(
    limited.accepted > 50 && limited.refused > 50,
    JSON.stringify(limited),
  );
}, 30_000);

test('a statement whose change count is checked fires no trigger', async () => {
  const t = setup();
  t.migrate();
  t.project('a', uuid(1));
  assert.deepEqual(
    t.db
      .query(
        "SELECT DISTINCT tbl_name AS name FROM sqlite_master WHERE type='trigger' ORDER BY 1",
      )
      .all(),
    [{ name: 'assets' }, { name: 'attachments' }],
  );
  const before = t.changed();
  await t.image('a', uuid(1), 7);
  assert.equal(t.changed() - before, 1);
  // The hourly count moves the image into the total and never repeats it.
  for (let i = 0; i < 2; i++) {
    await chat.countImages(t.env);
    assert.equal(t.total('a'), 7);
    assert.equal(t.db.query('SELECT bytes FROM org_storage').get().bytes, 7);
  }
});

test('uploads and images at the limit never pass it', async () => {
  const t = setup();
  t.migrate();
  t.project('a', uuid(1));
  t.project('b', uuid(2));
  t.db.exec("UPDATE organizations SET storage_limit=1000 WHERE id='a'");
  await t.start('a', uuid(1), 'first', 100);
  const replies = await Promise.allSettled(
    Array.from({ length: 30 }, (_, i) =>
      i % 2 ? t.image('a', uuid(1), 100) : t.start('a', uuid(1), 'f' + i, 100),
    ),
  );
  const refused = replies.filter(({ status }) => status === 'rejected');
  assert.equal(refused.length, 21);
  for (const { reason } of refused) assert.match(reason.message, /limit/);
  assert.equal(t.total('a'), 1000);
  await t.start('b', uuid(2), 'f', 5000);
  // An abandoned upload gives its space back after seven days.
  t.db.exec(
    "UPDATE assets SET created=unixepoch()-604800 WHERE project_id='" +
      uuid(1) +
      "' AND id='first'",
  );
  assert.equal(t.total('a'), 900);
  await t.image('a', uuid(1), 100);
  await assert.rejects(t.image('a', uuid(1), 1), /limit/);
});

test('any direct change to a file keeps the totals', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const t = setup();
    t.migrate();
    for (let i = 0; i < 6; i++) t.project(i % 2 ? 'a' : 'b', uuid(i));
    let x = seed * 7919;
    const random = (n) => (x = (x * 48271) % 2147483647) % n;
    const write = (sql, ...args) => {
      try {
        t.db.query(sql).run(...args);
      } catch (error) {
        assert.match(error.message, /UNIQUE/);
      }
    };
    for (let i = 0; i < 300; i++) {
      const [id, to] = [uuid(random(6)), uuid(random(6))];
      const [file, size, on] = ['f' + random(5), 1 + random(99), random(2)];
      const from = random(3) ? null : to;
      const [sql, ...args] = [
        [
          'INSERT OR IGNORE INTO assets(project_id,id,name,bytes,creator,ready,source_project_id) VALUES(?,?,?,?,?,?,?)',
          ...[id, file, 'N', size, 'ma', on, from],
        ],
        [
          'INSERT INTO assets(project_id,id,name,bytes,creator,ready) VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET bytes=excluded.bytes,ready=excluded.ready',
          ...[id, file, 'N', size, 'ma', on],
        ],
        [
          'UPDATE assets SET project_id=?,bytes=?,ready=?,source_project_id=? WHERE project_id=? AND id=?',
          ...[to, size, on, from, id, file],
        ],
        [
          'UPDATE assets SET bytes=bytes+1,ready=1-ready WHERE project_id=?',
          id,
        ],
        ['DELETE FROM assets WHERE project_id=? AND bytes>?', id, size],
        [
          'INSERT OR IGNORE INTO attachments(id,project_id,owner,bytes) VALUES(?,?,?,?)',
          ...[file, id, 'ma', size],
        ],
        [
          'UPDATE attachments SET project_id=?,bytes=?,counted=? WHERE id=?',
          ...[to, size, on, file],
        ],
        ['DELETE FROM attachments WHERE project_id=?', id],
      ][random(8)];
      write(sql, ...args);
      for (const org of ['a', 'b'])
        assert.equal(t.total(org), t.total(org, added), `${seed} ${sql}`);
    }
    t.db.close();
  }
});

test('the documented statement finds and repairs a wrong total', async () => {
  const guide = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const repair = /INSERT INTO org_storage[^;]*;/.exec(guide)[0];
  const t = setup();
  t.migrate();
  t.project('a', uuid(1));
  t.project('b', uuid(2));
  for (const [org, id] of [
    ['a', uuid(1)],
    ['b', uuid(2)],
  ]) {
    await t.image(org, id, 40);
    await chat.countImages(t.env);
    await t.image(org, id, 2);
  }
  const run = () => t.db.query(repair).all();
  assert.deepEqual(run(), []);
  t.db.exec("UPDATE org_storage SET bytes=7 WHERE org_id='a'");
  assert.deepEqual(run(), [{ org_id: 'a' }]);
  t.db.exec('DELETE FROM org_storage');
  assert.equal(run().length, 2);
  for (const org of ['a', 'b']) assert.equal(t.total(org), 42);
  assert.deepEqual(run(), []);
});

test('the hourly count waits for the migration', async () => {
  const t = setup();
  t.project('a', uuid(1));
  await t.image('a', uuid(1), 5);
  const log = spyOn(console, 'error').mockImplementation(() => {});
  await chat.countImages(t.env);
  assert.equal(log.mock.calls[0][0], 'Chat images were not counted');
  log.mockRestore();
  t.migrate();
  assert.equal(t.total('a'), 5);
});

test('uploads and projects from a terminal keep the totals', async () => {
  const t = setup();
  t.project('a', uuid(1));
  const [lead, second] = ['x', 'y'].map((c) => 'bwm_' + c.repeat(43));
  t.db
    .query(
      "INSERT INTO credentials(id,member_id,kind,digest,label,project_id,writable,expires,terminal) VALUES('lead','ma','token',?,'T',?,1,unixepoch()+9999,1)",
    )
    .run(await hash(lead), uuid(1));
  const check = (bytes) => {
    for (const sql of [kept, added]) assert.equal(t.total('a', sql), bytes);
    assert.equal(t.total('b'), 0);
  };
  const call = async (key, path, data, method = 'POST') => {
    const request = method === 'POST' ? t.post(data) : t.send('', '', method);
    request.headers.set('authorization', 'Bearer ' + key);
    return (await terminalApi(t.env, request, '/api/terminal/' + path)).json();
  };
  const start = (key, file, bytes) =>
    call(key, `assets/${file}/start`, { name: 'N', bytes });
  const complete = (key, file) =>
    call(key, `assets/${file}/complete`, {
      parts: [{ partNumber: 1, etag: 'e' }],
    });

  await start(lead, 'early', 10);
  await complete(lead, 'early');
  await start(lead, 'open', 20);
  check(30);
  t.migrate();
  check(30);
  await complete(lead, 'open');
  await complete(lead, 'open');
  assert.equal((await start(lead, 'open', 20)).ready, true);
  check(30);
  // Starting an abandoned file again first removes its expired reservation.
  await start(lead, 'late', 40);
  check(70);
  t.db.exec("UPDATE assets SET created=unixepoch()-604800 WHERE id='late'");
  check(30);
  await start(lead, 'late', 50);
  check(80);
  await complete(lead, 'late');
  await start(lead, 'dropped', 5);
  await call(lead, 'assets/dropped', undefined, 'DELETE');
  check(80);
  for (let i = 0; i < 2; i++)
    await call(lead, 'projects', {
      id: uuid(2),
      connection: 'second',
      name: 'New',
      token: second,
    });
  check(80);
  await start(second, 'plan', 7);
  await complete(second, 'plan');
  check(87);
  assert.equal(t.db.query('SELECT bytes FROM org_storage').get().bytes, 87);
  t.db.exec("UPDATE organizations SET storage_limit=90 WHERE id='a'");
  await assert.rejects(start(second, 'big', 5), /limit/);
  check(87);
});
