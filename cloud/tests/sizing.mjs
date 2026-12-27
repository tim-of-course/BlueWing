// Run with Bun through the repository resource guard. Pass the tag of a
// locally built Bluewing renderer. Only the fixture enters the container.
import { spawnSync } from 'node:child_process';
import { URL, fileURLToPath } from 'node:url';
import process from 'node:process';
import { createProject } from '../../src/core/geometry.ts';
import { createLibrary } from '../../src/core/assemblies.ts';
import { studioPdf } from './studio-plan.mjs';
import { populate } from './wall-model.mjs';

const project = createProject('Sizing');
const walls = Number(process.env.BLUEWING_WALLS ?? 3000);
const memory = Number(process.env.BLUEWING_SIZING_MIB ?? 2560);
if (![3000, 3500].includes(walls) || ![2048, 2560, 4096].includes(memory))
  throw new Error('Use 3000 or 3500 walls and 2048, 2560 or 4096 MiB.');
populate(project, 'source', createLibrary(), walls, 484);
const probe = fileURLToPath(new URL('../renderer/sizing.mjs', import.meta.url));
const tag = process.argv[2] ?? 'bluewing-render-check';
if (!/^[a-z0-9][a-z0-9.:_-]*$/.test(tag))
  throw new Error('Pass the local Docker image tag');
const result = spawnSync(
  'docker',
  [
    'run',
    '--pull=never',
    '--rm',
    '--init',
    '--network=none',
    '--cap-drop=ALL',
    '--read-only',
    '--cpus=1',
    '--memory=' + memory + 'm',
    '--memory-swap=' + memory + 'm',
    '--mount',
    'type=bind,source=' + probe + ',target=/app/probe.mjs,readonly',
    '-i',
    tag,
    'node',
    'probe.mjs',
  ],
  {
    input: JSON.stringify({ project, pdf: studioPdf().toString('base64') }),
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
  },
);
if (result.error) throw result.error;
if (result.status !== 0)
  throw new Error('Renderer memory check failed (' + result.status + ')');
