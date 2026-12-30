import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { Models } from '../renderer/src/models.ts';
import { ProjectSession, trustedProject } from '../../src/core/session.ts';
import { createProject } from '../../src/core/geometry.ts';
import { createLibrary } from '../../src/core/assemblies.ts';
import { calculateProject } from '../../src/core/calculations.ts';
import {
  changedTakeoffs,
  takeoffProject,
  untouchedTakeoffs,
} from '../../src/core/takeoffs.ts';
import { packRevision } from '../../src/core/membership-delta.ts';
import { packOwnership } from '../../src/cloud/ownership-delta.ts';

const { assemblies } = createLibrary();
const plain = (value) => JSON.parse(JSON.stringify(value));
const path = (id, x, y, length = 80, sheetId = 'plan') => ({
  id,
  name: 'Wall ' + id,
  sheetId,
  kind: 'path',
  points: [
    { x, y },
    { x: x + length, y },
  ],
});
const area = (id, x, y) => ({
  ...path(id, x, y),
  kind: 'area',
  points: [
    { x, y },
    { x: x + 120, y },
    { x: x + 120, y: y + 90 },
    { x, y: y + 90 },
  ],
});
/** A source project whose edits reach a renderer only as journal entries. */
class Source {
  constructor(project) {
    this.session = new ProjectSession(plain(project));
  }
  get project() {
    return this.session.accepted;
  }
  get revision() {
    return this.project.revision;
  }
  async edit(name, payload, takeoffId) {
    await this.session.dispatchWithoutProject({
      ...this.session.observation,
      name,
      payload,
      origin: 'cli',
      ...(takeoffId ? { takeoffId } : {}),
    });
  }
  /** Step a renderer from an earlier state to this one. */
  open(models, model, held, takeoffId = 'main') {
    const { revision } = held;
    const changes = plain(
      this.session
        .changesSince(revision)
        .map((change) => packOwnership(packRevision(change))),
    );
    const from = { revision: this.revision, held: [held], changes };
    return models.open({
      kind: 'calculate',
      model,
      project: '',
      takeoffId,
      from,
    }).session;
  }
  /** Every takeoff, against a calculation that never saw another state. */
  check(session, what) {
    const project = plain(this.project);
    for (const id of Object.keys(project.takeoffs))
      assert.equal(
        JSON.stringify(session.calculationFor(id)),
        JSON.stringify(calculateProject(takeoffProject(project, id))),
        `${what}, takeoff ${id}`,
      );
  }
}
/** Main, a phase and a change order to Main, with walls, a ceiling, openings and levels. */
async function building() {
  const project = createProject('Job', 'job');
  for (const id of ['plan', 'upper'])
    project.sheets[id] = {
      id,
      name: id,
      assetId: 'asset',
      pageIndex: 0,
      width: 2000,
      height: 1500,
      calibration: { feetPerUnit: 0.1 },
    };
  const source = new Source(project);
  for (const [index, id] of ['main', 'one', 'two'].entries()) {
    if (index)
      await source.edit('takeoff.create', {
        id,
        name: id,
        kind: id === 'one' ? 'phase' : 'change-order',
      });
    const at = index ? id : undefined;
    for (const kind of ['steel-framing', 'ceiling-grid-2x4'])
      await source.edit(
        'recipe.put',
        { ...assemblies[kind], id: `${id}-${kind}` },
        at,
      );
    for (let i = 0; i < 4; i++) {
      const geometryId = `${id}-${i}`;
      await source.edit(
        'geometry.put',
        path(geometryId, 20 + i * 90, 50 + index * 200),
        at,
      );
      await source.edit(
        'wall.fromAssembly',
        {
          assemblyId: id + '-steel-framing',
          geometryId,
          id: 'wall-' + geometryId,
          height: 9,
        },
        at,
      );
    }
    await source.edit(
      'geometry.put',
      area(id + '-room', 900, 50 + index * 200),
      at,
    );
    await source.edit(
      'ceiling.fromAssembly',
      {
        assemblyId: id + '-ceiling-grid-2x4',
        geometryId: id + '-room',
        id: id + '-ceiling',
      },
      at,
    );
    const wallId = wallsOf(source.project, id)[0];
    for (const [i, distance] of [1, 4].entries())
      await source.edit(
        'opening.put',
        opening(`${id}-door-${i}`, wallId, distance),
        at,
      );
  }
  // Start as a renderer would, with nothing calculated.
  return new Source(source.project);
}
const wallsOf = (project, id) => [
  ...new Set(
    calculateProject(takeoffProject(project, id)).model.pieces.flatMap(
      ({ wallId }) => wallId ?? [],
    ),
  ),
];
const opening = (id, wallId, distance) => ({
  id,
  wallId,
  distance,
  width: 2,
  sill: 0,
  height: 6,
  jambCount: 1,
});
const takeoffs = ['main', 'one', 'two'];
/** Hold a project with every takeoff calculated. */
function hold(models, source, model = 'base') {
  const project = JSON.stringify(source.project);
  const work = { kind: 'calculate', model, project };
  let entry;
  for (const takeoffId of takeoffs) entry = models.open({ ...work, takeoffId });
  return { model, revision: source.revision, session: entry.session };
}
/** The takeoffs whose results were kept. Each must also see the very same
 * records in the same order, so nothing a calculation reads can differ. */
const keptOf = (before, after) => {
  const finished = new Set(after.finishedCalculations);
  const kept = takeoffs.filter((id) => finished.has(before.calculationFor(id)));
  for (const id of kept) {
    const [a, b] = [before, after].map(({ accepted }) =>
      takeoffProject(accepted, id),
    );
    for (const key of ['geometries', 'groups', 'recipes', 'assignments']) {
      assert.deepEqual(
        Object.keys(a[key]),
        Object.keys(b[key]),
        `${id} ${key}`,
      );
      for (const one of Object.keys(a[key]))
        assert.ok(a[key][one] === b[key][one], `${id} ${one}`);
    }
    for (const key of ['sheets', 'standardSizes', 'allowSpecialOrderStuds'])
      assert.ok(a[key] === b[key], `${id} ${key}`);
    assert.equal(
      JSON.stringify(a.construction),
      JSON.stringify(b.construction),
      `${id} construction`,
    );
  }
  return kept;
};

test('an edit keeps the quantities of the takeoffs it does not touch', async () => {
  const cases = [
    [
      takeoffs,
      'annotation.add',
      { sheetId: 'plan', kind: 'text', points: [{ x: 5, y: 5 }], text: 'x' },
    ],
    [takeoffs, 'notes.write', { markdown: 'Checked' }],
    [takeoffs, 'project.rename', { name: 'Other' }],
    [['one', 'two'], 'geometry.put', path('main-1', 20, 60, 95)],
    [['main', 'two'], 'geometry.put', path('one-1', 20, 260, 95), 'one'],
    [['main', 'two'], 'opening.delete', { id: 'one-door-0' }, 'one'],
    [['one', 'two'], 'opening.delete', { id: 'main-door-0' }],
    [['main', 'two'], 'takeoff.rename', { id: 'one', name: 'First' }],
    [['main', 'two'], 'geometry.put', path('new', 20, 260), 'one'],
    [['main', 'two'], 'geometry.delete', { id: 'one-1' }, 'one'],
    [['main', 'one'], 'geometry.put', path('new', 20, 460), 'two'],
    [['main', 'one'], 'geometry.delete', { id: 'two-1' }, 'two'],
    [['one', 'two'], 'geometry.put', path('new', 20, 60)],
    [['one', 'two'], 'geometry.delete', { id: 'main-1' }],
    [['one', 'two'], 'level.put', { id: 'up', name: 'Up', elevation: 12 }],
    [
      ['main', 'one'],
      'takeoff.copyItems',
      { sourceTakeoffId: 'main', geometryIds: ['main-1'] },
      'two',
    ],
    // Anything shared, or a new takeoff, keeps nothing.
    [
      [],
      'sheet.calibrate',
      {
        id: 'upper',
        start: { x: 0, y: 0 },
        end: { x: 100, y: 0 },
        distance: { value: 12, unit: 'ft' },
      },
    ],
    [[], 'project.specialOrderStuds.put', { enabled: false }],
    [[], 'takeoff.create', { id: 'three', name: 'Three', kind: 'phase' }],
  ];
  const start = await building();
  for (const [expected, name, payload, takeoffId] of cases) {
    const source = new Source(start.project);
    const models = new Models();
    const held = hold(models, source);
    await source.edit(name, payload, takeoffId);
    const session = source.open(models, 'next', held, takeoffId);
    assert.deepEqual(
      keptOf(held.session, session).filter((id) => id !== takeoffId),
      expected,
      name,
    );
    source.check(session, name);
  }
});

test('an added or deleted record counts for its owner, and any doubt for Main', async () => {
  const { project } = await building();
  const { geometries, takeoffs: all } = project;
  const own = (id, list) => ({
    ...all[id],
    owned: { ...all[id].owned, geometries: list },
  });
  const listed = (id) => all[id].owned.geometries;
  const without = (one) =>
    Object.fromEntries(Object.entries(geometries).filter(([id]) => id !== one));
  const first = listed('one')[0];
  const added = { ...geometries, new: path('new', 5, 5) };
  const reused = { ...geometries, [first]: path(first, 7, 7) };
  const more = { ...all, one: own('one', [...listed('one'), 'new']) };
  const less = { ...all, one: own('one', listed('one').slice(1)) };
  const moved = { ...less, two: own('two', [...listed('two'), first]) };
  const cases = {
    'added to a phase': [
      { geometries: added, takeoffs: more },
      ['main', 'two'],
    ],
    'deleted from a phase': [
      { geometries: without(first), takeoffs: less },
      ['main', 'two'],
    ],
    'added and listed nowhere': [{ geometries: added }, ['one', 'two']],
    'deleted from Main': [{ geometries: without('main-0') }, ['one', 'two']],
    // The same record changes hands, or its ID is used again elsewhere.
    'moved to another takeoff': [{ takeoffs: moved }, []],
    'moved to Main': [{ takeoffs: less }, ['two']],
    'reused by another takeoff': [{ geometries: reused, takeoffs: moved }, []],
    'reused by Main': [{ geometries: reused, takeoffs: less }, ['two']],
  };
  for (const [what, [change, expected]] of Object.entries(cases))
    assert.deepEqual(
      untouchedTakeoffs({ ...project, ...change }, project),
      expected,
      what,
    );
  // Validation still checks Main for any added or deleted record.
  for (const what of ['added to a phase', 'deleted from a phase'])
    assert.deepEqual(
      changedTakeoffs({ ...project, ...cases[what][0] }, project),
      new Set(['one', 'main']),
    );
});

test('an edit and its undo are calculated again', async () => {
  const start = await building();
  // The restored records are equal copies, in another order.
  for (const [expected, name, payload] of [
    [['one', 'two'], 'opening.delete', { id: 'main-door-0' }],
    [['one', 'two'], 'geometry.delete', { id: 'main-1' }],
    [
      [],
      'sheet.calibrate',
      {
        id: 'upper',
        start: { x: 0, y: 0 },
        end: { x: 100, y: 0 },
        distance: { value: 12, unit: 'ft' },
      },
    ],
  ]) {
    const source = new Source(start.project);
    const models = new Models();
    const held = hold(models, source);
    await source.edit(name, payload);
    await source.edit('history.undo', {});
    const session = source.open(models, 'next', held);
    source.check(session, name);
    assert.deepEqual(keptOf(held.session, session), expected, name);
  }
});

test('a calculation reads only its own takeoff and what every edit compares', async () => {
  const { project } = await building();
  const read = new Set();
  const watch = (target, prefix) =>
    new Proxy(target, {
      get(from, key) {
        if (typeof key === 'string') read.add(prefix + key);
        return key === 'takeoffs' && !prefix
          ? watch(from[key], 'takeoffs.')
          : from[key];
      },
    });
  for (const id of takeoffs) {
    read.clear();
    const view = takeoffProject(plain(project), id);
    calculateProject(watch(view, ''));
    const allowed = [
      'takeoffs',
      'takeoffs.' + id,
      'takeoffId',
      'id',
      'sheets',
      'geometries',
      'groups',
      'recipes',
      'assignments',
      'construction',
      'standardSizes',
      'allowSpecialOrderStuds',
    ];
    assert.ok(read.has('construction') && read.has('geometries'));
    assert.deepEqual(
      [...read].filter((key) => !allowed.includes(key)),
      [],
      'compare a new input in untouchedTakeoffs before reading it here',
    );
  }
});

test('a shared result counts once, and one that does not fit is left behind', async () => {
  const source = await building();
  const models = new Models();
  let held = hold(models, source);
  const { bytes } = models;
  for (let i = 0; i < 12; i++) {
    await source.edit('notes.write', { markdown: 'Note ' + i });
    const model = 'note-' + i;
    const session = source.open(models, model, held);
    held = { model, revision: source.revision, session };
  }
  assert.equal(models.ids.length, 8);
  const pieces = held.session.finishedCalculations.reduce(
    (sum, { model }) => sum + model.pieces.length,
    0,
  );
  assert.ok(models.bytes < bytes + 1100 * pieces, 'states share the results');
  const { session } = held;
  const sizes = [];
  const next = new ProjectSession(plain(source.project));
  next.keepCalculations(session, () => assert.fail('a copy shares nothing'));
  const { project } = models.open({ model: 'note-11', takeoffId: 'main' });
  const later = new ProjectSession(
    project,
    undefined,
    undefined,
    trustedProject,
  );
  later.keepCalculations(session, (result) => {
    sizes.push(result.model.pieces.length);
    return sizes.length === 2;
  });
  assert.equal(sizes.length, 3);
  assert.equal(later.finishedCalculations.length, 1);
});

test('a state over the budget on its own keeps nothing', async () => {
  const { project } = await building();
  const source = new Source({ ...project, notes: 'x'.repeat(29_000_000) });
  const models = new Models();
  const held = hold(models, source);
  await source.edit('project.rename', { name: 'Other' });
  const session = source.open(models, 'next', held);
  assert.deepEqual(keptOf(held.session, session), []);
  source.check(session, 'large');
});

/** A small seeded generator, so a failure can be repeated. */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
for (const seed of [1, 2, 3])
  test(`random edits keep only what a fresh calculation repeats (seed ${seed})`, async () => {
    const next = random(seed);
    const int = (n) => Math.floor(next() * n);
    const pick = (list) => list[int(list.length)];
    const done = {};
    let serial = 0;
    let kept = 0;
    /** Times Main's result was kept over an add or delete elsewhere. */
    const across = { added: 0, deleted: 0 };
    const freed = new Set();
    let last;
    /** One plausible edit of one takeoff, or of what they all share. */
    const command = (project, takeoffId) => {
      const view = takeoffProject(project, takeoffId);
      const keys = (key) => Object.keys(view[key]);
      const paths = keys('geometries').filter(
        (id) => view.geometries[id].kind === 'path',
      );
      const id = 'n' + serial++;
      const geometryId = pick(paths);
      const assignment = view.assignments[pick(keys('assignments'))];
      const openings = Object.values(view.construction?.openings ?? {});
      const recipe = view.recipes[pick(keys('recipes'))];
      const detail = (wall) => ({
        ...assignment,
        geometryDetails: Object.fromEntries(
          Object.entries(assignment.geometryDetails ?? {}).map(
            ([key, value]) => [
              key,
              value.wall
                ? { ...value, wall: { ...value.wall, ...wall } }
                : value,
            ],
          ),
        ),
      });
      const copy = () => {
        const sourceTakeoffId = pick(
          takeoffs.filter((other) => other !== takeoffId),
        );
        const { geometries } = takeoffProject(project, sourceTakeoffId);
        const direction = pick(['add', 'deduct']);
        const geometryIds = [pick(Object.keys(geometries))];
        return [
          'takeoff.copyItems',
          { sourceTakeoffId, geometryIds, direction },
        ];
      };
      const add = (name) => [
        'geometry.put',
        path(name, int(1500), int(1300), 40 + int(200)),
      ];
      const reuse = () =>
        add(pick([...freed].filter((one) => !project.geometries[one])));
      return pick([
        () => add(id),
        () => add(id),
        () => add(id),
        () => reuse(),
        () => reuse(),
        () => ['geometry.delete', { id: geometryId }],
        () => ['geometry.delete', { id: geometryId }],
        () => [
          'geometry.put',
          path(
            id,
            int(1500),
            int(1300),
            40 + int(200),
            pick(['plan', 'upper']),
          ),
        ],
        () => [
          'geometry.put',
          { ...view.geometries[geometryId], name: 'Name ' + id },
        ],
        () => [
          'geometry.move',
          { ids: [geometryId], dx: 1 + int(9), dy: int(9) },
        ],
        () => ['geometry.delete', { id: geometryId }],
        () => [
          'group.updateMembers',
          { id: assignment.groupId, add: [geometryId] },
        ],
        () => {
          const group = view.groups[assignment.groupId];
          return [
            'group.put',
            {
              ...group,
              geometryIds: [...group.geometryIds].reverse(),
              name: id,
            },
          ];
        },
        () => [
          'wall.fromAssembly',
          {
            assemblyId: takeoffId + '-steel-framing',
            geometryId,
            id,
            height: 8 + int(4),
          },
        ],
        () => [
          'recipe.put',
          {
            ...recipe,
            ...(recipe.wallTemplate
              ? {
                  wallTemplate: {
                    ...recipe.wallTemplate,
                    studSpacing: 1 + int(3),
                  },
                }
              : { name: 'Recipe ' + id }),
          },
        ],
        () => [
          'assignment.put',
          { ...assignment, direction: pick(['add', 'deduct']) },
        ],
        () => ['assignment.put', detail({ height: 8 + int(6) })],
        () => ['assignment.put', detail({ levelId: 'up' })],
        () => ['assignment.delete', { id: assignment.id }],
        () => [
          'opening.put',
          opening(id, pick(wallsOf(project, takeoffId)), 1 + int(5)),
        ],
        () => ['opening.put', { ...pick(openings), distance: 1 + int(5) }],
        () => ['opening.delete', { id: pick(openings).id }],
        () => ['level.put', { id: 'up', name: 'Up', elevation: 8 + int(6) }],
        () => ['level.put', { id: 'up', name: 'Up', elevation: 8 + int(6) }],
        () => copy(),
        () => copy(),
        () => copy(),
        () => ['takeoff.rename', { id: takeoffId, name: 'T ' + id }],
        () => [
          'sheet.calibrate',
          {
            id: pick(['plan', 'upper']),
            start: { x: 0, y: 0 },
            end: { x: 100, y: 0 },
            distance: { value: 8 + int(6), unit: 'ft' },
          },
        ],
        () => ['project.specialOrderStuds.put', { enabled: next() < 0.5 }],
        () => ['project.rename', { name: 'Job ' + id }],
        () => ['notes.write', { markdown: id }],
        () => [
          'annotation.add',
          { sheetId: 'plan', kind: 'text', points: [{ x: 5, y: 5 }], text: id },
        ],
        () => ['history.undo', {}],
        () => ['history.undo', {}],
        () => ['history.undo', {}],
        () => ['history.redo', {}],
        () => ['history.redo', {}],
        () => ['history.redo', {}],
      ])();
    };
    /** Apply a few edits, then step from the last state shown. */
    const advance = async (source, models, held, session, model) => {
      // Often only the others change, as when agents work on separate phases.
      const edited = pick([takeoffs, ['one', 'two'], ['one'], ['two']]);
      for (let i = 1 + int(4); i > 0; i--) {
        const takeoffId = pick(edited);
        try {
          const [name, payload] =
            last === 'history.undo' && next() < 0.5
              ? ['history.redo', {}]
              : command(source.project, takeoffId);
          last = name;
          if (name === 'geometry.delete') freed.add(payload.id);
          const before = source.revision;
          await source.edit(
            name,
            payload,
            takeoffId === 'main' || name.startsWith('history')
              ? undefined
              : takeoffId,
          );
          if (source.revision > before) done[name] = (done[name] ?? 0) + 1;
        } catch {
          // Not possible in this state.
        }
      }
      if (source.revision === held.revision) return { held, session };
      const after = source.open(models, model, held, pick(takeoffs));
      const same = keptOf(session, after);
      kept += same.length;
      const [a, b] = [session, after].map((s) => s.accepted.geometries);
      if (same.includes('main')) {
        if (Object.keys(b).some((id) => !a[id])) across.added++;
        if (Object.keys(a).some((id) => !b[id])) across.deleted++;
      }
      source.check(after, `${model} ${JSON.stringify(done)}`);
      return { held: { model, revision: source.revision }, session: after };
    };
    const base = await building();
    for (let round = 0; round < 8; round++) {
      const source = new Source(base.project);
      const models = new Models();
      const first = hold(models, source);
      let live = { held: first, session: first.session };
      for (let i = 0; i < 12; i++)
        live = await advance(
          source,
          models,
          live.held,
          live.session,
          `live-${round}-${i}`,
        );
      // A draft counts its edits from zero at the live state it began with.
      const draft = new Source({ ...source.project, revision: 0 });
      let work = {
        held: { model: live.held.model, revision: 0 },
        session: live.session,
      };
      for (let i = 0; i < 6; i++)
        work = await advance(
          draft,
          models,
          work.held,
          work.session,
          `draft-${round}-${i}`,
        );
      source.check(live.session, 'the live state after its drafts');
    }
    for (const name of [
      'geometry.put',
      'geometry.delete',
      'group.put',
      'recipe.put',
      'assignment.put',
      'opening.put',
      'opening.delete',
      'level.put',
      'takeoff.copyItems',
      'sheet.calibrate',
      'annotation.add',
      'history.undo',
      'history.redo',
    ])
      assert.ok(done[name], `${name} never ran: ${JSON.stringify(done)}`);
    assert.ok(
      kept > 120 && across.added > 10 && across.deleted > 5,
      `kept ${kept}, over ${JSON.stringify(across)}`,
    );
  }, 60_000);
