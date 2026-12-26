// Provision a new isolated organization. Only a digest reaches Wrangler and D1.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const remote = process.argv.includes('--remote');
const qa = process.argv.includes('--qa');
const peer = process.argv.includes('--peer');
const dir = resolve(import.meta.dirname, '..');
const output = resolve(dir, '../output');
const owner = peer
  ? remote
    ? 'test-peer'
    : 'local-peer'
  : remote
    ? qa
      ? 'test-owner'
      : 'Bluewing-owner'
    : 'local-owner';
const file = resolve(output, owner + '.txt');
const sql = resolve(dir, 'build', owner + '.sql');
if (qa && !remote) throw new Error('Use the local owner for local tests.');
if (existsSync(file) && !process.argv.includes('--resume'))
  throw new Error(
    'An owner key already exists. Keep it safe. Use --resume only after a failed provisioning.',
  );
if (!existsSync(file)) {
  const org = randomUUID(),
    member = randomUUID(),
    token = 'bwl_' + randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  mkdirSync(output, { recursive: true });
  mkdirSync(resolve(dir, 'build'), { recursive: true });
  writeFileSync(file, token + '\n', { flag: 'wx', mode: 0o600 });
  writeFileSync(
    sql,
    `INSERT OR IGNORE INTO organizations (id,name) VALUES ('${org}','${peer ? 'Bluewing Test Peer' : qa ? 'Bluewing Verification' : 'Bluewing Studio'}');
INSERT OR IGNORE INTO members (id,org_id,name,role) VALUES ('${member}','${org}','Owner','owner');
INSERT OR IGNORE INTO credentials (id,member_id,kind,digest,label,expires) VALUES ('${randomUUID()}','${member}','login','${digest}','Owner sign in',unixepoch()+31536000);`,
  );
}
const result = spawnSync(
  process.execPath,
  [
    'node_modules/wrangler/bin/wrangler.js',
    'd1',
    'execute',
    'bluewing-pilot-directory',
    remote ? '--remote' : '--local',
    '--file',
    sql,
    '--yes',
  ],
  { cwd: dir, stdio: 'inherit' },
);
if (result.status !== 0)
  throw new Error('Provisioning failed. Retry with --resume.');
console.log('Private owner key saved to', file);
