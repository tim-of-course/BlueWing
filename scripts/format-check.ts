import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs';

const directory = 'tmp';
mkdirSync(directory, { recursive: true });
const cache = `${directory}/prettier-checked.cache`;
// Prettier can save a parse failure as clean. Publish only a successful run.
const pending = `${cache}.${randomUUID()}`;
const extra = process.argv.slice(2);
const cached = extra.length === 0;
try {
  if (cached && existsSync(cache)) copyFileSync(cache, pending);
  const result = spawnSync(
    'bun',
    [
      'x',
      '--no-install',
      'prettier',
      '--check',
      '.',
      ...(cached
        ? [
            '--cache',
            '--cache-strategy',
            'content',
            '--cache-location',
            pending,
          ]
        : extra),
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status === 0 && cached) {
    try {
      renameSync(pending, cache);
    } catch {
      console.warn('Formatting passed but the cache could not be updated.');
    }
  }
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(pending, { force: true });
}
