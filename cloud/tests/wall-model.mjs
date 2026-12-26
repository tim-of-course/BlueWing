import { width, height } from './studio-plan.mjs';
import { randomUUID as uuid } from 'node:crypto';

export function populate(project, assetId, library, walls, length) {
  project.sheets.sheet = {
    id: 'sheet',
    name: 'Synthetic model',
    assetId,
    pageIndex: 0,
    width,
    height,
    calibration: { feetPerUnit: 1 / 18 },
  };
  const steel = library.assemblies['steel-wall'];
  project.recipes.steel = {
    ...steel,
    id: 'steel',
    name: 'Load test wall',
    wallTemplate: { ...steel.wallTemplate, height: 10 },
  };
  const group = { id: 'partitions', name: 'Framing', geometryIds: [] };
  for (let i = 0; i < walls; i++) {
    const id = uuid(),
      x = 10 + (i % 60) * Math.min(40, Math.floor((width - length - 10) / 60)),
      y = 10 + Math.floor(i / 60) * 24;
    project.geometries[id] = {
      id,
      name: 'Cross wall ' + String(i),
      kind: 'path',
      sheetId: 'sheet',
      points: [
        { x, y },
        { x: x + length, y },
      ],
    };
    group.geometryIds.push(id);
  }
  project.groups.partitions = group;
  project.assignments.framing = {
    id: 'framing',
    groupId: 'partitions',
    recipeId: 'steel',
    inputs: {},
    allowances: {},
  };
  return group;
}
