import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs';

const directory = 'node_modules/.cache/format-check';
mkdirSync(directory, { recursive: true });
const cache = `${directory}/results`;
// Prettier can save a parse failure as clean. Publish only a successful run.
const pending = `${directory}/${randomUUID()}`;
try {
  if (existsSync(cache)) copyFileSync(cache, pending);
  const result = spawnSync(
    'bun',
    [
      'x',
      '--no-install',
      'prettier',
      '--check',
      '.',
      '--cache',
      '--cache-strategy',
      'content',
      '--cache-location',
      pending,
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status === 0) renameSync(pending, cache);
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(pending, { force: true });
}
