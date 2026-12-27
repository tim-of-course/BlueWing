// Back up a QA project and a historical copy without a running editor.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Pilot, remote, origin, uuid, edit, sheet, trace } from './pilot.mjs';

const owner = new Pilot();
const account = await owner.login();
const { id } = await owner.create('Round trip ' + uuid().slice(0, 6));
const path = '/api/projects/' + id,
  asset = uuid(),
  copy = uuid();
const data = await owner.upload(id, asset);
await owner.api(path + '/edit', 'POST', edit(0, sheet(asset)));
await owner.api(path + '/edit', 'POST', edit(1, trace('saved')));
await owner.api(path + '/copy', 'POST', {
  id: copy,
  revision: 1,
  historical: true,
});
const temp = mkdtempSync(join(tmpdir(), 'bluewing-export-')),
  target = join(temp, 'export');
const run = (action, ...args) =>
  execFileSync(
    'python',
    ['cloud/scripts/archive.py', action, target, ...args],
    { windowsHide: true, stdio: 'pipe', timeout: 60000 },
  );
const auth = [
  '--origin',
  origin,
  '--key-file',
  remote ? 'output/test-owner.txt' : 'output/local-owner.txt',
];
const backup = () => run('export', ...auth, '--project', id, '--project', copy);
const file = (name) => join(target, name);
const json = (name) => JSON.parse(readFileSync(file(name), 'utf8'));
try {
  backup();
  const manifest = json('manifest.json');
  assert.equal(manifest.organization, account.orgId);
  assert.equal(manifest.projects.length, 2);
  assert.deepEqual(json('library.json'), await owner.api('/api/library'));
  for (const entry of manifest.projects) {
    assert.ok(entry.id === id || entry.id === copy);
    const db = new DatabaseSync(file(entry.file), { readOnly: true });
    try {
      assert.equal(
        db.prepare('PRAGMA integrity_check').get().integrity_check,
        'ok',
      );
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
      const original = entry.id === id;
      assert.equal(entry.revision, original ? 2 : 0);
      assert.equal(
        db.prepare('SELECT revision FROM project WHERE id=?').get(entry.id)
          .revision,
        entry.revision,
      );
      assert.equal(
        db
          .prepare(
            "SELECT count(*) AS n FROM records WHERE collection='geometries'",
          )
          .get().n,
        original ? 1 : 0,
      );
      const pdf = db.prepare('SELECT * FROM assets WHERE id=?').get(asset);
      assert.equal(pdf.name, 'A2.pdf');
      assert.deepEqual(new Uint8Array(pdf.data), new Uint8Array(data));
    } finally {
      db.close();
    }
  }
  assert.throws(backup, /exists/);
  run('verify');
  const library = json('library.json');
  const restore = (...args) => run('restore-library', ...auth, ...args);
  assert.match(restore().toString(), /Read only/);
  assert.throws(
    () =>
      run(
        'restore-library',
        '--origin',
        origin,
        '--key-file',
        remote ? 'output/test-peer.txt' : 'output/local-peer.txt',
      ),
    /different organization/,
  );
  assert.throws(() => restore('--expect-revision', '-1'), /differs from/);
  assert.deepEqual(await owner.api('/api/library'), library);
  restore('--expect-revision', String(library.revision));
  assert.deepEqual(json(`library-before-r${library.revision}.json`), library);
  assert.deepEqual(await owner.api('/api/library'), {
    ...library,
    revision: library.revision + 1,
  });
  assert.throws(
    () => restore('--expect-revision', String(library.revision)),
    /differs from/,
  );
  run('verify');
  appendFileSync(file(manifest.projects[0].file), 'broken');
  assert.throws(() => run('verify'), /missing or changed/);
  appendFileSync(file('library.json'), ' ');
  assert.throws(() => restore(), /saved library has changed/);
  console.log(
    'Two native projects with PDF bytes and a library restored. Offline checks found damage. Cross-org and stale library restores were refused.',
  );
} finally {
  rmSync(temp, { force: true, recursive: true });
}
