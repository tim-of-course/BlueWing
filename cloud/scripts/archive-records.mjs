// Run with Bun from archive.py. Use the exact same schema, validation and
// record ordering as desktop save and the browser's .bluewing download.
import { readFileSync } from 'node:fs';
import { validateProject } from '../../src/core/commands.ts';
import {
  projectSchemaSql,
  recordChanges,
} from '../../src/platform/storage-model.ts';
const project = JSON.parse(readFileSync(0, 'utf8'));
validateProject(project);
const records = recordChanges(undefined, project)
  .filter((row) => row.value !== undefined)
  .map(({ collection, id, value }) => [collection, id, JSON.stringify(value)]);
process.stdout.write(
  JSON.stringify({
    schema: projectSchemaSql,
    records,
    header: [project.id, project.name, project.revision, project.formatVersion],
    assets: [...new Set(Object.values(project.sheets).map((s) => s.assetId))],
  }),
);
