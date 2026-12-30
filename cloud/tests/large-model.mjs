import { Buffer } from 'node:buffer';
import { randomUUID as uuid } from 'node:crypto';
import { height, width } from './studio-plan.mjs';

const phases = 7;
/** Made-up data with the proportions of a real school job: a main takeoff that
 * holds about half the records, seven phases, a few traces to a group, and most
 * of the size in per-trace layer details. About 25 MB at 30,000 traces. */
export function largeProject(base, assetId, library, traces) {
  const project = {
    ...base,
    sheets: {},
    geometries: {},
    groups: {},
    recipes: {},
    assignments: {},
    takeoffs: {},
  };
  for (let i = 0; i < 40; i++)
    project.sheets['sheet-' + i] = {
      id: 'sheet-' + i,
      name: 'A2.' + i,
      assetId,
      pageIndex: i % 2,
      width,
      height,
      calibration: { feetPerUnit: 1 / 18 },
    };
  const wall = library.assemblies['steel-framing'];
  const finish = Object.values(library.assemblies).find(
    (recipe) => recipe.materialTemplate?.kind === 'path-surface',
  );
  const fill = (takeoffId, count) => {
    const owned = {
      geometries: [],
      groups: [],
      recipes: [],
      assignments: [],
    };
    const add = (collection, record) => {
      const id = uuid();
      project[collection][id] = { ...record, id };
      owned[collection].push(id);
      return id;
    };
    for (let i = 0; i < count; i += 4) {
      const geometryIds = [0, 1, 2, 3].map((k) => {
        const n = i + k;
        const x = 20 + (n % 50) * 50;
        const y = 20 + (Math.floor(n / 50) % 60) * 28;
        return add('geometries', {
          name: 'Wall ' + n + ' · corridor partition',
          sheetId: 'sheet-' + (Math.floor(n / 3000) % 40),
          kind: 'path',
          points: [
            { x, y },
            { x: x + 36, y },
          ],
        });
      });
      const groupId = add('groups', { name: 'Type ' + i, geometryIds });
      const framing = i % 8 === 0;
      const recipeId = add('recipes', {
        ...(framing ? wall : finish),
        name: 'Assembly ' + i,
      });
      const detail = framing
        ? { wall: { height: 10 } }
        : {
            material: {
              ...finish.materialTemplate,
              materialId: '5/8 in moisture-resistant gypsum | 4 x 12 ft',
              kind: undefined,
              elevation: 0,
              height: 10,
              wastePercent: 0,
            },
          };
      add('assignments', {
        groupId,
        recipeId,
        inputs: {},
        allowances: {},
        geometryDetails: Object.fromEntries(
          geometryIds.map((id) => [id, { id: uuid(), ...detail }]),
        ),
      });
    }
    project.takeoffs[takeoffId] = {
      id: takeoffId,
      name: takeoffId === 'main' ? 'Main' : 'Phase ' + takeoffId.slice(6),
      kind: takeoffId === 'main' ? 'main' : 'phase',
      owned,
    };
  };
  fill('main', Math.floor(traces / 2));
  for (let i = 1; i <= phases; i++)
    fill('phase-' + i, Math.floor(traces / 2 / phases));
  return project;
}
/** The line format a browser uploads, with 400 rows to a line. */
export function upload(project) {
  const lines = [];
  for (const [key, value] of Object.entries(project)) {
    const rows = ['sheets', 'geometries', 'groups', 'recipes', 'assignments'];
    if (!rows.includes(key)) {
      lines.push(JSON.stringify({ [key]: value }));
      continue;
    }
    const entries = Object.entries(value);
    for (let i = 0; i < entries.length; i += 400)
      lines.push(
        JSON.stringify({
          [key]: Object.fromEntries(entries.slice(i, i + 400)),
        }),
      );
  }
  return Buffer.from(lines.join('\n') + '\n');
}
