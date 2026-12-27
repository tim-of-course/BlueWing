// Run through the repository resource guard. Releases are separate from
// Worker assets so native binaries never enter the Worker bundle.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const platforms = [
  'windows-x64',
  'linux-x64',
  'linux-arm64',
  'darwin-arm64',
  'darwin-x64',
];
const requested = process.argv.slice(2);
const out = fileURLToPath(new URL('../build/cli/', import.meta.url));
mkdirSync(out, { recursive: true });
for (const platform of requested.length ? requested : platforms) {
  if (!platforms.includes(platform)) throw new Error('Unknown platform');
  const name =
    'bluewing-cloud-' +
    platform +
    (platform.startsWith('windows') ? '.exe' : '');
  const target =
    'bun-' +
    platform +
    (platform.endsWith('x64') && !platform.startsWith('darwin')
      ? '-baseline'
      : '');
  execFileSync(
    'bun',
    [
      'build',
      '--compile',
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      '--minify',
      '--target=' + target,
      fileURLToPath(new URL('bluewing-cloud.mjs', import.meta.url)),
      '--outfile=' + out + name,
    ],
    { stdio: 'inherit' },
  );
  writeFileSync(
    out + name + '.sha256',
    createHash('sha256')
      .update(readFileSync(out + name))
      .digest('hex') +
      '  ' +
      name +
      '\n',
  );
}
