import { createLibrary } from '../../src/core/assemblies';
import type { Opening } from '../../src/core/construction-types';
import { createProject } from '../../src/core/geometry';
import type { ReviewMark } from '../../src/core/review';
import type {
  Assignment,
  CommandCall,
  Project,
  Recipe,
  Takeoff,
} from '../../src/core/types';

const library = createLibrary().assemblies;
const wall = Object.values(library).find((r) => r.wallTemplate);
const surface = Object.values(library).find(
  (r) => r.materialTemplate?.kind === 'path-surface',
);
const ceiling = Object.values(library).find((r) => r.ceilingTemplate);
const formula = Object.values(library).find(
  (r) => r.outputs.length && r.geometryKinds.includes('path'),
);
if (!wall || !surface || !ceiling || !formula) throw new Error('No assemblies');
const recipes: Recipe[] = [wall, wall, surface, ceiling, formula];

export function random(seed: number) {
  let state = seed;
  const next = () =>
    (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const int = (n: number) => Math.floor(next() * n);
  return {
    chance: (p: number) => next() < p,
    int,
    pick: <T>(items: T[]) => items[int(items.length)] as T,
  };
}
export type Random = ReturnType<typeof random>;
const condition = (id: string, ownerWallId?: string) => ({
  id,
  distance: 0,
  kind: 'corner' as const,
  count: 2,
  ...(ownerWallId ? { ownerWallId } : {}),
});
const opening = (id: string, wallId: string, slot: number): Opening => ({
  id,
  wallId,
  distance: slot * 3,
  width: 2,
  sill: 0,
  height: 7,
  jambCount: 1,
});

/** Small, but with everything that ties one record to another. */
export function sample({ chance, int }: Random): Project {
  const project: Project = { ...createProject('Job', 'job'), recipes: {} };
  for (let i = 0; i < 3; i++)
    project.sheets[`s${String(i)}`] = {
      id: `s${String(i)}`,
      name: `A${String(i)}`,
      assetId: 'asset',
      pageIndex: i,
      width: 1000,
      height: 1000,
      calibration: { feetPerUnit: 1 / 4 },
    };
  const main = Object.keys(project.takeoffs)[0] as string;
  const legacy = chance(0.2);
  const empty = chance(0.3);
  if (chance(0.3)) project.notes = 'Notes';
  if (chance(0.3)) project.categoryColors = { Walls: '#112233' };
  for (const id of chance(0.3) ? [main] : [main, 'p1', 'p2', 'co']) {
    const owned = {
      geometries: [] as string[],
      groups: [] as string[],
      recipes: [] as string[],
      assignments: [] as string[],
    };
    const openings: Record<string, Opening> = {};
    const marks: Record<string, ReviewMark> = {};
    const walls: string[] = [];
    for (let g = 0; g < 7; g++) {
      const key = `${id}-${String(g)}`;
      const recipe = recipes[g % recipes.length] as Recipe;
      const kind = recipe === ceiling ? 'area' : 'path';
      const geometryIds = Array.from({ length: 1 + int(3) }, (_, i) => {
        const trace = `${key}-t${String(i)}`;
        const [x, y] = [int(20) * 20, int(20) * 20];
        project.geometries[trace] = {
          id: trace,
          name: 'T',
          sheetId: `s${String(int(3))}`,
          kind,
          points: [
            { x, y },
            { x: x + 80, y },
            ...(kind === 'area' ? [{ x, y: y + 80 }] : []),
          ],
        };
        owned.geometries.push(trace);
        return trace;
      });
      project.groups[`${key}-g`] = { id: `${key}-g`, name: 'G', geometryIds };
      project.recipes[`${key}-r`] = { ...recipe, id: `${key}-r` };
      const details: NonNullable<Assignment['geometryDetails']> = {};
      for (const trace of geometryIds) {
        const applied = `${trace}-a`;
        const shared = walls.at(-1);
        // Some applications keep their default ID.
        if (chance(0.3)) {
          if (recipe === wall) walls.push(`${key}-u/${trace}`);
          continue;
        }
        details[trace] = {
          id: applied,
          ...(recipe === wall
            ? {
                wall: {
                  conditions: [
                    condition(applied),
                    ...(shared?.endsWith('-a') && chance(0.5)
                      ? [{ ...condition(shared, shared), distance: 5 }]
                      : []),
                  ],
                },
              }
            : {}),
        };
        if (recipe === wall) walls.push(applied);
      }
      project.assignments[`${key}-u`] = {
        id: `${key}-u`,
        groupId: `${key}-g`,
        recipeId: `${key}-r`,
        inputs: {},
        allowances: {},
        geometryDetails: details,
      };
      owned.groups.push(`${key}-g`);
      owned.recipes.push(`${key}-r`);
      owned.assignments.push(`${key}-u`);
    }
    for (const [i, wallId] of walls.entries()) {
      if (chance(0.6))
        openings[`${id}-o${String(i)}`] = opening(
          `${id}-o${String(i)}`,
          wallId,
          int(3),
        );
      if (chance(0.4))
        marks[`${id}-m${String(i)}`] = {
          id: `${id}-m${String(i)}`,
          target: { kind: 'wall', id: wallId },
          status: 'question',
          note: '',
        };
    }
    for (const [i, target] of [
      { kind: 'geometry' as const, id: `${id}-0-t0` },
      { kind: 'assembly' as const, id: `${id}-1-r` },
      ...Object.keys(openings)
        .slice(0, 1)
        .map((one) => ({ kind: 'opening' as const, id: one })),
    ].entries())
      marks[`${id}-n${String(i)}`] = {
        id: `${id}-n${String(i)}`,
        target,
        status: 'needs-review',
        note: '',
      };
    const construction = chance(0.8)
      ? {
          openings,
          headers: {},
          levels: { l: { id: 'l', name: 'L1', elevation: 0 } },
          placements: {},
        }
      : undefined;
    const review =
      construction && chance(0.7)
        ? {
            marks,
            snippets: chance(0.4)
              ? {
                  one: {
                    id: 'one',
                    name: 'Detail',
                    sheetId: project.geometries[`${id}-1-t0`]?.sheetId ?? 's0',
                    bounds: { x: 0, y: 0, width: 50, height: 50 },
                    sources: [{ kind: 'assembly' as const, id: `${id}-2-r` }],
                    geometryIds: [`${id}-1-t0`],
                    annotations: [],
                    note: '',
                  },
                }
              : {},
          }
        : undefined;
    const extensions = {
      ...(construction ? { construction } : {}),
      ...(review ? { review } : {}),
    };
    if (id === main) {
      Object.assign(project, extensions);
      if (legacy) Object.assign(project.takeoffs[main] as Takeoff, { owned });
      else if (empty)
        Object.assign(project.takeoffs[main] as Takeoff, {
          owned: { geometries: [], groups: [], recipes: [], assignments: [] },
        });
      continue;
    }
    project.takeoffs[id] = {
      id,
      name: id,
      kind: id === 'co' ? 'change-order' : 'phase',
      ...(id === 'co' ? { mainTakeoffId: main } : {}),
      owned,
      ...(chance(0.3)
        ? { copies: [{ sourceTakeoffId: main, sourceRevision: 0, ids: {} }] }
        : {}),
      ...extensions,
    };
  }
  return project;
}

type Collection = 'geometries' | 'groups' | 'recipes' | 'assignments';
/** A command on one takeoff. Some are wrong on purpose. */
export function command(
  project: Project,
  takeoffId: string,
  { chance, int, pick }: Random,
  fresh: () => string,
): CommandCall {
  const takeoff = project.takeoffs[takeoffId] as Takeoff;
  const context = takeoff.kind === 'main' ? project : takeoff;
  const mine = (key: Collection) => {
    const own = new Set(takeoff.owned[key]);
    const others = new Set(
      Object.values(project.takeoffs).flatMap((t) =>
        t === takeoff ? [] : (t.owned[key] ?? []),
      ),
    );
    const all = Object.keys(project[key]);
    const list = chance(0.04)
      ? all
      : all.filter((id) =>
          takeoff.kind === 'main' ? !others.has(id) : own.has(id),
        );
    return list.length ? pick(list) : 'none';
  };
  const some = (key: Collection, count: number) => [
    ...new Set(Array.from({ length: count }, () => mine(key))),
  ];
  const id = (prefix: string) => {
    if (chance(0.03)) return String(int(40));
    // A slash also separates the parts of a default application ID.
    if (chance(0.05))
      return `${mine('assignments')}/${prefix}${String(int(3))}`;
    return prefix + fresh();
  };
  const applied = Object.values(project.assignments).flatMap((entry) =>
    (project.groups[entry.groupId]?.geometryIds ?? []).map(
      (one) => entry.geometryDetails?.[one]?.id ?? `${entry.id}/${one}`,
    ),
  );
  const openings = Object.keys(context.construction?.openings ?? {});
  switch (int(22)) {
    case 0:
    case 1:
    case 2:
    case 3: {
      const kind = chance(0.8) ? 'path' : pick(['area', 'count']);
      const [x, y] = [int(30) * 10, int(30) * 10];
      return {
        name: 'geometry.put',
        payload: {
          id: chance(0.6) ? id('t') : mine('geometries'),
          name: `T${String(int(9))}`,
          sheetId: chance(0.03) ? 'none' : `s${String(int(3))}`,
          kind,
          points: [
            { x, y },
            { x: x + 40, y },
            { x, y: y + 40 },
          ].slice(0, chance(0.03) ? 1 : kind === 'area' ? 3 : 2),
        },
      };
    }
    case 4:
    case 5:
      return {
        name: 'geometry.move',
        payload: {
          ids: some('geometries', 1 + int(3)),
          dx: int(5),
          dy: int(5),
        },
      };
    case 6:
    case 7:
      return { name: 'geometry.delete', payload: { id: mine('geometries') } };
    case 8:
      return {
        name: 'group.put',
        payload: {
          id: chance(0.6) ? id('g') : mine('groups'),
          name: 'G',
          geometryIds: some('geometries', int(4)),
        },
      };
    case 9:
    case 10:
      return {
        name: 'group.updateMembers',
        payload: {
          id: mine('groups'),
          ...(chance(0.7) ? { add: some('geometries', 1 + int(2)) } : {}),
          ...(chance(0.5) ? { remove: some('geometries', 2) } : {}),
        },
      };
    case 11:
      return {
        name: 'group.members',
        payload: {
          id: mine('groups'),
          geometryIds: some('geometries', int(4)),
        },
      };
    case 12:
    case 13: {
      const recipe = pick(recipes);
      return {
        name: chance(0.5) ? 'assembly.put' : 'recipe.put',
        payload: {
          ...recipe,
          id: chance(0.5) ? id('r') : mine('recipes'),
          name: `A${String(int(9))}`,
        },
      };
    }
    case 14:
    case 15: {
      const groupId = mine('groups');
      const trace = project.groups[groupId]?.geometryIds[0];
      const current = mine('assignments');
      return {
        name: 'assignment.put',
        payload: {
          ...(chance(0.3) ? structuredClone(project.assignments[current]) : {}),
          id: chance(0.5) ? id('u') : current,
          groupId,
          recipeId: mine('recipes'),
          inputs: {},
          allowances: {},
          ...(trace && chance(0.6)
            ? {
                geometryDetails: {
                  [trace]: {
                    id: chance(0.3) && applied.length ? pick(applied) : id('a'),
                    ...(chance(0.3) && applied.length
                      ? {
                          wall: {
                            conditions: [
                              condition(pick(applied), pick(applied)),
                            ],
                          },
                        }
                      : {}),
                  },
                },
              }
            : {}),
        },
      };
    }
    case 16:
      return {
        name: pick(['assignment.delete', 'assignment.delete', 'group.delete']),
        payload: { id: mine(chance(0.5) ? 'assignments' : 'groups') },
      };
    case 17:
      return { name: 'assembly.delete', payload: { id: mine('recipes') } };
    case 18:
    case 19:
      return {
        name: 'opening.put',
        payload: opening(
          openings.length && chance(0.5) ? pick(openings) : id('o'),
          applied.length && chance(0.95) ? pick(applied) : 'none',
          int(4),
        ),
      };
    case 20:
      return {
        name: 'opening.delete',
        payload: { id: openings.length ? pick(openings) : 'none' },
      };
    default:
      return pick<CommandCall>([
        { name: 'project.rename', payload: { name: `N${String(int(9))}` } },
        {
          name: 'sheet.scale',
          payload: {
            id: 's1',
            paper: { value: 1, unit: 'in' },
            real: { value: 8, unit: 'ft' },
          },
        },
        {
          name: 'geometry.copy',
          payload: { id: mine('geometries'), newId: fresh(), dx: 1, dy: 1 },
        },
        {
          name: 'review.mark',
          payload: {
            id: fresh(),
            target: { kind: 'geometry', id: mine('geometries') },
            status: 'question',
            note: '',
          },
        },
        {
          name: 'level.put',
          payload: { id: 'l', name: 'L', elevation: int(3) },
        },
      ]);
  }
}
