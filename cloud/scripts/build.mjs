import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';
import {
  readFileSync,
  writeFileSync,
  copyFileSync,
  cpSync,
  readdirSync,
  unlinkSync,
  existsSync,
} from 'node:fs';
import { zipSync } from 'fflate';

const root = resolve(import.meta.dirname, '../..');
const target = resolve(root, 'cloud/build/site');
const staged = resolve(root, 'cloud/build/staged');
const renderer = resolve(root, 'cloud/renderer');
execFileSync(process.execPath, ['build.mjs'], {
  cwd: renderer,
  stdio: 'inherit',
});
execFileSync('bun', ['run', 'build', '--outDir', 'cloud/build/staged'], {
  cwd: root,
  env: { ...process.env, VITE_BLUEWING_CLOUD: '1' },
  stdio: 'inherit',
});
const contents = {};
for (const name of [
  'package.json',
  'package-lock.json',
  'build/engine.mjs',
  'build/device.mjs',
  'README.md',
]) {
  contents[name] = new Uint8Array(readFileSync(resolve(renderer, name)));
}
writeFileSync(resolve(staged, 'bluewing-device.zip'), zipSync(contents));
execFileSync(process.execPath, [resolve(root, 'cloud/cli/pdf.mjs'), staged], {
  stdio: 'inherit',
});
copyFileSync(
  resolve(root, 'cloud/cli/bluewing-cloud.mjs'),
  resolve(staged, 'bluewing-cloud.mjs'),
);
execFileSync(
  'bun',
  [
    'build',
    'cloud/client/upload.ts',
    '--target=node',
    '--minify',
    '--outfile=' + resolve(staged, 'bluewing-upload.mjs'),
  ],
  { cwd: root, stdio: 'inherit' },
);
copyFileSync(resolve(root, 'cloud/headers'), resolve(staged, '_headers'));
// Vite clears its output first. Keep the directory being watched by local
// Wrangler intact on Windows, then retire obsolete hashed asset files.
cpSync(staged, target, { recursive: true });
for (const entry of readdirSync(resolve(target, 'assets'), {
  withFileTypes: true,
})) {
  if (entry.isFile() && !existsSync(resolve(staged, 'assets', entry.name)))
    unlinkSync(resolve(target, 'assets', entry.name));
}
if (process.argv.includes('--test')) {
  const origin = process.env.BLUEWING_URL ?? 'http://127.0.0.1:8797';
  const html = readFileSync(resolve(target, 'index.html'), 'utf8');
  for (let i = 0; i < 30; i++) {
    const reply = await fetch(origin, { cache: 'no-store' }).catch(() => null);
    if (reply?.ok && (await reply.text()).trim() === html.trim()) break;
    if (i === 29)
      throw new Error(
        'Start or restart Wrangler after this build, then run bun run test:cloud.',
      );
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  execFileSync('bun', ['run', 'test:cloud'], { cwd: root, stdio: 'inherit' });
}
