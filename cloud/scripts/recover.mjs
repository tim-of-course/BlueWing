// Operator-only. Wrangler's account permission is the recovery credential.
// No password reset links, new organizations or temporary public routes.
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const [where, organization, member, action, ...extra] = process.argv.slice(2);
const identifier =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
if (
  !['--local', '--remote'].includes(where) ||
  !identifier.test(organization) ||
  !identifier.test(member) ||
  extra.length ||
  (action !== undefined && action !== '--rotate')
)
  throw new Error(
    'Use recover.mjs --local|--remote ORGANIZATION_UUID MEMBER_UUID [--rotate]. Omit --rotate to check the target.',
  );
const root = resolve(import.meta.dirname, '..');
function query(sql) {
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/wrangler/bin/wrangler.js',
      'd1',
      'execute',
      'bluewing-pilot-directory',
      where,
      '--command',
      sql,
      '--json',
      '--yes',
    ],
    {
      cwd: root,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    },
  );
  if (result.status === 0)
    try {
      const [response] = JSON.parse(result.stdout);
      if (response.success && Array.isArray(response.results))
        return response.results;
    } catch {
      /* Do not forward command output or credential digests. */
    }
  throw new Error(
    'D1 query failed. Check the Wrangler account and database. If a key file was written, verify whether it works before retrying.',
  );
}
// Operators must identify the specific active account in its organization.
// Keep the login row ID, even after expiry. An old bootstrap --resume can
// therefore never reinsert the old key.
const target = `m.org_id='${organization}' AND m.id='${member}' AND m.disabled=0`;
const rows = query(`SELECT m.name,m.role,o.name AS organization FROM members m
  JOIN organizations o ON o.id=m.org_id
  JOIN credentials c ON c.member_id=m.id AND c.kind='login'
  WHERE ${target}`);
if (rows.length !== 1)
  throw new Error(
    'No unique active membership and sign-in key for that organization.',
  );
console.log(where, JSON.stringify(rows[0]));
if (action === '--rotate') {
  const key = 'bwl_' + randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(key).digest('hex');
  const directory = resolve(root, '../output');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = resolve(directory, 'Bluewing-recovery-' + randomUUID() + '.txt');
  writeFileSync(path, key + '\n', { mode: 0o600, flag: 'wx' });
  console.log('Private recovery file', path);
  // One atomic statement. The old login stops working at the same instant
  // that every session, helper, personal token and OAuth grant expires.
  const result = query(`UPDATE credentials SET
    digest=CASE WHEN kind='login' THEN '${digest}' ELSE digest END,
    expires=CASE WHEN kind='login' THEN unixepoch()+31536000 ELSE 0 END
    WHERE member_id IN (
      SELECT m.id FROM members m JOIN credentials l ON l.member_id=m.id AND l.kind='login'
      WHERE ${target} GROUP BY m.id HAVING COUNT(*)=1
    ) RETURNING kind`);
  if (result.filter((c) => c.kind === 'login').length !== 1)
    throw new Error(
      'Membership changed before recovery. Check the organization again.',
    );
  console.log(
    'Replaced one sign-in key and expired',
    result.length - 1,
    'other credentials.',
  );
} else
  console.log(
    'Check only. Pass --rotate to replace the sign-in key and expire all other credentials for this member.',
  );
