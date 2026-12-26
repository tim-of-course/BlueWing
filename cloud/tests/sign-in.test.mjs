import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { diagnostic, hash } from '../src/common.ts';
import { signIn } from '../src/access.ts';

const key = 'test-login';
const request = new Request('https://example.test/api/login');

async function fixture(fail, run) {
  const db = new Database(':memory:');
  try {
    const dir = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(dir)
      .filter((s) => s.endsWith('.sql'))
      .sort())
      db.exec(readFileSync(new URL(name, dir), 'utf8'));
    db.exec(`INSERT INTO organizations(id,name) VALUES('org','Studio');
             INSERT INTO members(id,org_id,name,role) VALUES('member','org','Alice','owner');`);
    db.run(
      `INSERT INTO credentials(id,member_id,kind,digest,label,expires)
            VALUES('parent','member','login',?,'Test',unixepoch()+60)`,
      [await hash(key)],
    );
    const seen = { limits: 0, attempts: 0 };
    const env = {
      LOGIN_LIMIT: {
        limit() {
          seen.limits++;
          return { success: true };
        },
      },
      DIRECTORY: {
        prepare(sql) {
          return {
            bind:
              (...args) =>
              () => ({ results: db.query(sql).all(...args) }),
          };
        },
        async batch(statements) {
          seen.attempts++;
          fail?.(db, seen.attempts, 'before');
          const results = db.transaction(() => statements.map((s) => s()))();
          fail?.(db, seen.attempts, 'after');
          return results;
        },
      },
    };
    await run({
      login: (secret = key) => signIn(env, request, secret),
      db,
      seen,
    });
    assert.equal(seen.limits, 1);
  } finally {
    db.close();
  }
}
for (const stage of ['before', 'after']) {
  test('sign in once despite losing the connection ' + stage + ' commit', () =>
    fixture(
      (_, attempt, step) => {
        if (attempt === 1 && step === stage)
          throw new Error('D1_ERROR', {
            cause: new Error('Network connection lost'),
          });
      },
      async ({ login, db, seen }) => {
        const result = await login();
        assert.equal(seen.attempts, 2);
        assert.deepEqual(result.account, {
          id: 'member',
          name: 'Alice',
          role: 'owner',
          orgId: 'org',
          orgName: 'Studio',
        });
        const sid = result.cookie.match(
          /^__Host-bluewing=(bws_[\w-]+); HttpOnly; Secure;/,
        )?.[1];
        assert.ok(sid);
        assert.deepEqual(
          db.query("SELECT digest FROM credentials WHERE kind='session'").all(),
          [{ digest: await hash(sid) }],
        );
      },
    ),
  );
}
for (const change of [
  'UPDATE members SET disabled=1',
  "UPDATE credentials SET digest='changed' WHERE id='parent'",
]) {
  test('a retry cannot sign in after ' + change, () =>
    fixture(
      (db, attempt, stage) => {
        if (stage === 'after' && attempt === 1) {
          db.exec(change);
          throw new Error('storage caused object to be reset');
        }
      },
      async ({ login, seen }) => {
        await assert.rejects(login(), { status: 401 });
        assert.equal(seen.attempts, 2);
      },
    ),
  );
}
test('a wrong key never produces a session or a retry', () =>
  fixture(null, async ({ login, db, seen }) => {
    await assert.rejects(login('wrong'), { status: 401 });
    assert.equal(seen.attempts, 1);
    assert.deepEqual(
      db.query("SELECT id FROM credentials WHERE kind='session'").all(),
      [],
    );
  }));
test('persistent storage outages stop after one retry', () =>
  fixture(
    () => {
      throw new Error('reset because its code was updated');
    },
    async ({ login, seen }) => {
      await assert.rejects(login(), { status: 503 });
      assert.equal(seen.attempts, 2);
    },
  ));
test('unrecognized failures are never retried', () =>
  fixture(
    () => {
      throw new Error('unexpected error');
    },
    async ({ login, seen }) => {
      await assert.rejects(login(), /unexpected error/);
      assert.equal(seen.attempts, 1);
    },
  ));

test('failure categories omit request content and user-controlled error names', () => {
  const error = new Error('D1_ERROR: private drawing name');
  error.name = 'private-key';
  error.stack =
    'private-key: private drawing name\n    at privateMethod (https://private.host/private.ts:51:71)';
  assert.deepEqual(diagnostic(error), {
    kind: 'D1_ERROR',
    positions: ['.ts:51:71'],
  });
  assert.deepEqual(diagnostic('private'), { kind: 'unknown' });
});
