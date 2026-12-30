import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateProject } from '../../src/core/commands';
import { createProject } from '../../src/core/geometry';
import { ProjectSession } from '../../src/core/session';
import { starterAssemblies } from '../../src/core/assemblies';
import type { Assignment, Project } from '../../src/core/types';

const takeoffs = ['main', 'p1', 'p2', 'co'];
/** Main lists nothing, so whatever the others do not list belongs to it. */
async function source() {
  const project = createProject('Checks', 'checks');
  project.sheets.s = {
    id: 's',
    assetId: 'pdf',
    name: 'A1',
    pageIndex: 0,
    width: 600,
    height: 400,
    rotation: 0,
    pdfToPage: [1, 0, 0, -1, 0, 400],
    calibration: { feetPerUnit: 0.1 },
  };
  const session = new ProjectSession(project);
  const run = (name: string, payload: unknown, takeoffId?: string) =>
    session.dispatch({
      ...session.observation,
      name,
      payload,
      ...(takeoffId ? { takeoffId } : {}),
    });
  for (const [id, kind] of [
    ['p1', 'phase'],
    ['p2', 'phase'],
    ['co', 'change-order'],
  ])
    await run('takeoff.create', { id, name: id, kind });
  const starters = Object.values(starterAssemblies());
  const wall = starters.find((recipe) => recipe.wallTemplate);
  const finish = starters.find(
    (recipe) => recipe.materialTemplate?.kind === 'path-surface',
  );
  assert.ok(wall && finish);
  for (const id of takeoffs) {
    for (const n of [1, 2])
      await run(
        'geometry.put',
        {
          id: `${id}-g${String(n)}`,
          name: 'Wall',
          sheetId: 's',
          kind: 'path',
          points: [
            { x: 10, y: 10 * n },
            { x: 110, y: 10 * n },
          ],
        },
        id,
      );
    await run('recipe.put', { ...wall, id: id + '-r' }, id);
    await run('recipe.put', { ...finish, id: id + '-f' }, id);
    await run(
      'group.put',
      { id: id + '-w', name: 'W', geometryIds: [id + '-g1', id + '-g2'] },
      id,
    );
    await run('level.put', { id: id + '-l', name: 'L', elevation: 0 }, id);
    for (const [use, extra] of [
      ['r', {}],
      ['f', { materialOverrides: { levelId: id + '-l' } }],
    ] as const)
      await run(
        'assignment.put',
        {
          id: id + (use === 'r' ? '-a' : '-b'),
          groupId: id + '-w',
          recipeId: id + '-' + use,
          inputs: {},
          allowances: {},
          ...extra,
        },
        id,
      );
  }
  // Records that name each other. Conditions are in two takeoffs, openings and
  // marks in the others, so one cannot hide a missed check of the other.
  const linked = structuredClone(session.accepted) as Project;
  for (const id of takeoffs) {
    const wallId = (n: number) => `${id}-a/${id}-g${String(n)}`;
    const condition = {
      id: 'c',
      distance: 0,
      kind: 'corner' as const,
      count: 1,
      memberOffsets: [{ along: 0, face: 0 }],
    };
    if (id === 'main' || id === 'p1') {
      (linked.assignments[id + '-a'] as Assignment).geometryDetails = {
        [id + '-g1']: { wall: { conditions: [condition] } },
        [id + '-g2']: {
          wall: { conditions: [{ ...condition, ownerWallId: wallId(1) }] },
        },
      };
      continue;
    }
    const target = linked.takeoffs[id];
    assert.ok(target?.construction);
    target.construction.openings.o = {
      id: 'o',
      wallId: wallId(2),
      distance: 2,
      width: 3,
      sill: 0,
      height: 7,
      jambCount: 1,
    };
    target.review = {
      snippets: {},
      marks: {
        m: {
          id: 'm',
          target: { kind: 'wall', id: wallId(1) },
          status: 'question',
          note: '',
        },
      },
    };
  }
  return new ProjectSession(linked);
}
const outcome = (check: () => void) => {
  try {
    check();
    return 'valid';
  } catch (error) {
    return (error as Error).message;
  }
};

void test('checking only what changed agrees with checking everything', async () => {
  const session = await source();
  const accepted = session.accepted as Project;
  const other = (id: string) => (id === 'main' ? 'p1' : 'main');
  // Each edit breaks, or could break, a rule that spans records.
  const edits: Record<string, (project: Project, id: string) => void> = {
    nothing: () => undefined,
    name: (p) => (p.name = 'New'),
    'bad name': (p) => (p.name = 4 as never),
    'rename the first trace': (p, id) =>
      Object.assign(p.geometries[id + '-g1'] ?? {}, { name: 'New' }),
    'rename the second trace': (p, id) =>
      Object.assign(p.geometries[id + '-g2'] ?? {}, { name: 'New' }),
    'remove a trace in a group': (p, id) =>
      Reflect.deleteProperty(p.geometries, id + '-g1'),
    'remove a group in use': (p, id) =>
      Reflect.deleteProperty(p.groups, id + '-w'),
    'remove an assembly in use': (p, id) =>
      Reflect.deleteProperty(p.recipes, id + '-r'),
    'use another takeoff’s trace': (p, id) =>
      p.groups[id + '-w']?.geometryIds.push(other(id) + '-g1'),
    'use another takeoff’s group': (p, id) =>
      ((p.assignments[id + '-a'] as Assignment).groupId = other(id) + '-w'),
    'repeat a member': (p, id) =>
      p.groups[id + '-w']?.geometryIds.push(id + '-g1'),
    'stop listing a trace': (p, id) => p.takeoffs[id]?.owned.geometries?.pop(),
    'stop listing an assembly': (p, id) => p.takeoffs[id]?.owned.recipes?.pop(),
    'list a trace of another takeoff': (p, id) => {
      const { owned } = p.takeoffs[id] ?? {};
      if (owned)
        owned.geometries = [...(owned.geometries ?? []), other(id) + '-g1'];
    },
    'list a missing trace': (p, id) => {
      const { owned } = p.takeoffs[id] ?? {};
      if (owned) owned.geometries = [...(owned.geometries ?? []), 'missing'];
    },
    'swap a kind': (p, id) => {
      const takeoff = p.takeoffs[id];
      if (takeoff) takeoff.kind = takeoff.kind === 'phase' ? 'main' : 'phase';
    },
    deduct: (p, id) =>
      ((p.assignments[id + '-a'] as Assignment).direction = 'deduct'),
    'bad points': (p, id) =>
      (p.geometries[id + '-g2'] = {
        ...p.geometries[id + '-g2'],
        points: [],
      } as never),
    'unknown field': (p, id) =>
      Object.assign(p.recipes[id + '-r'] ?? {}, { extra: 1 }),
    'wrong record ID': (p, id) =>
      Object.assign(p.recipes[id + '-r'] ?? {}, { id: 'else' }),
    'remove the sheet': (p) => delete p.sheets.s,
    'bad color': (p) => (p.categoryColors = { A: 'red' }),
    'remove a level': (p, id) => {
      const target = id === 'main' ? p : p.takeoffs[id];
      if (target?.construction) target.construction.levels = {};
    },
    'use a missing level': (p, id) =>
      ((p.assignments[id + '-a'] as Assignment).wallOverrides = {
        baseLevelId: 'missing',
      } as never),
    'remove a takeoff but keep its records': (p, id) =>
      Reflect.deleteProperty(p.takeoffs, id),
    'remove a shared condition': (p, id) =>
      delete p.assignments[id + '-a']?.geometryDetails?.[id + '-g1'],
    'rename a wall in use': (p, id) => {
      const entry = p.assignments[id + '-a'];
      if (entry)
        entry.geometryDetails = {
          ...entry.geometryDetails,
          [id + '-g2']: { id: 'renamed' },
        };
    },
    'repeat a wall ID': (p, id) => {
      const details = p.assignments[id + '-a']?.geometryDetails;
      for (const detail of Object.values(details ?? {})) detail.id = 'same';
    },
    'take a trace out of a group': (p, id) =>
      p.groups[id + '-w']?.geometryIds.pop(),
    'widen an opening': (p, id) => {
      const opening = p.takeoffs[id]?.construction?.openings.o;
      if (opening) opening.width = -1;
    },
    'mark a missing wall': (p, id) => {
      const mark = p.takeoffs[id]?.review?.marks.m;
      if (mark) mark.target.id = 'missing';
    },
    'move every record to another takeoff': (p, id) => {
      const from = p.takeoffs[id];
      const to = p.takeoffs[id === 'p1' ? 'p2' : 'p1'];
      if (!from || !to) return;
      for (const key of [
        'geometries',
        'groups',
        'recipes',
        'assignments',
      ] as const)
        to.owned[key] = [
          ...(to.owned[key] ?? []),
          ...Object.keys(p[key]).filter((one) => one.startsWith(id + '-')),
        ];
      from.owned = {};
    },
    'negative revision': (p) => (p.revision = -1),
    'extra project field': (p) => Object.assign(p, { extra: 1 }),
  };
  const results = new Set<string>();
  const names = Object.keys(edits);
  for (const [i, first] of names.entries())
    for (const second of names.slice(i))
      for (const id of takeoffs) {
        const draft = structuredClone(accepted);
        edits[first]?.(draft, id);
        edits[second]?.(draft, takeoffs[(takeoffs.indexOf(id) + 1) % 4] ?? id);
        // Share every record that is still the same, as a real draft does.
        for (const key of [
          'sheets',
          'takeoffs',
          'geometries',
          'groups',
          'recipes',
          'assignments',
        ] as const)
          for (const [record, value] of Object.entries(draft[key]))
            if (JSON.stringify(value) === JSON.stringify(accepted[key][record]))
              Object.assign(draft[key], { [record]: accepted[key][record] });
        const whole = outcome(() => {
          validateProject(draft);
        });
        const partial = outcome(() => {
          validateProject(draft, false, accepted);
        });
        // A record with two owners breaks the takeoff that loses it as well,
        // so the first message can differ. The verdict cannot.
        assert.equal(
          partial === 'valid',
          whole === 'valid',
          `${first}, then ${second} in ${id}: ${whole} / ${partial}`,
        );
        results.add(whole);
      }
  assert.ok(results.has('valid'));
  assert.ok(results.size > 15, [...results].join('\n'));
});
