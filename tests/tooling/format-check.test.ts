import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

void test(
  'a cached file with a parse error fails every format check until repaired',
  { timeout: 30_000 },
  (t) => {
    mkdirSync('tmp', { recursive: true });
    const cwd = mkdtempSync(resolve('tmp', 'format-check-'));
    t.after(() => {
      rmSync(cwd, { recursive: true, force: true });
    });
    const file = join(cwd, 'example.json');
    const check = (status: number) => {
      const result = spawnSync(
        process.execPath,
        [resolve('scripts/format-check.ts')],
        {
          cwd,
          encoding: 'utf8',
        },
      );
      if (result.error) throw result.error;
      const output = result.stdout + result.stderr;
      assert.equal(result.status, status, output);
      if (status !== 0) assert.match(output, /example\.json/);
    };

    const clean = '{ "valid": true }\n';
    writeFileSync(file, clean);
    check(0);
    assert.ok(existsSync(join(cwd, 'tmp', 'prettier-checked.cache')));
    writeFileSync(file, '{ "valid": ??? }\n');
    check(2);
    check(2);
    writeFileSync(file, clean);
    check(0);
  },
);
