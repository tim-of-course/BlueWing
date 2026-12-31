// Bundle the PDF reader that `bluewing-cloud upload` fetches from its site.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';

execFileSync(
  'bun',
  [
    'build',
    resolve(import.meta.dirname, 'pdf.ts'),
    '--target=node',
    '--minify',
    '--outfile=' + resolve(process.argv[2], 'bluewing-pdf.mjs'),
  ],
  { stdio: 'inherit' },
);
