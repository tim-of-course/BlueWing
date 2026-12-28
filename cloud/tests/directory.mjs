// The real migrations and queries on in-memory SQLite, with two organizations.
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function directory(vars = {}) {
  const db = new Database(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.exec(`INSERT INTO organizations(id,name) VALUES('ours','Ours'),('theirs','Theirs');
    INSERT INTO members(id,org_id,name,role,email) VALUES
      ('owner','ours','Owner','owner','owner@ours.test'),
      ('editor','ours','Editor','editor',NULL),
      ('other','theirs','Other','owner','owner@theirs.test');`);
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.query(sql).all(...args) }),
    first: async () => db.query(sql).get(...args),
    run: async () => ({
      meta: { changes: db.query(sql).run(...args).changes },
    }),
    batched: () => ({ results: db.query(sql).all(...args) }),
  });
  const env = {
    LOGIN_LIMIT: { limit: async () => ({ success: true }) },
    DIRECTORY: {
      prepare: (sql) => statement(sql),
      batch: async (list) =>
        db.transaction(() => list.map((s) => s.batched()))(),
    },
    ...vars,
  };
  const actor = (id, extra = {}) => {
    const { org_id: orgId, role } = db
      .query('SELECT org_id,role FROM members WHERE id=?')
      .get(id);
    return { id, orgId, role, kind: 'session', writable: true, ...extra };
  };
  return { db, env, actor };
}
export function send(method, path, data) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  return new Request('https://bluewing.test' + path, {
    method,
    headers: body
      ? {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        }
      : {},
    body,
  });
}
