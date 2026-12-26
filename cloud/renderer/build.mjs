import { execFileSync } from 'node:child_process';
for (const file of ['engine', 'server', 'device']) {
  execFileSync(
    'bun',
    [
      'build',
      'src/' + file + '.ts',
      '--target=node',
      '--packages=external',
      '--outfile=build/' + file + '.mjs',
    ],
    { cwd: import.meta.dirname, stdio: 'inherit' },
  );
}
