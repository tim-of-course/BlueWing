import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import {
  sliceProject,
  touchedByCalls,
  touchedByPatch,
} from '../../src/core/affected';
import {
  commandFields,
  knownFields,
  recordFields,
} from '../../src/core/affected-fields';
import { commandRegistry, type PayloadSchema } from '../../src/core/commands';
import {
  changesBetween,
  draftProject,
  ProjectSession,
  trustedProject,
} from '../../src/core/session';
import type {
  CommandCall,
  CommandRequest,
  Project,
  Takeoff,
} from '../../src/core/types';
import { command, random, sample } from './affected-model';

// A draft and a review first try the records that an edit can affect. Other
// sessions always check the whole project. Both must agree on every reply,
// refusal, change, undo stack, estimate and project, in key order.
const seeds = Number(process.env.AFFECTED_SEEDS ?? 4);
const first = Number(process.env.AFFECTED_FIRST ?? 1);
const steps = Number(process.env.AFFECTED_STEPS ?? 120);
// Groups in each takeoff. The sample needs 3 to be a valid project.
const size = Number(process.env.AFFECTED_SIZE ?? 7);
const text = (session: ProjectSession) => JSON.stringify(session.accepted);
let serial = 0;
async function outcome(run: () => unknown, ids: number) {
  // Copies make IDs and marks take the time: the same on both sides.
  serial = ids;
  const made = mock.method(
    crypto,
    'randomUUID',
    () => `00000000-0000-4000-8000-${String(serial++).padStart(12, '0')}`,
  );
  const clock = mock.method(
    Date.prototype,
    'toISOString',
    () => '2026-01-01T00:00:00.000Z',
  );
  try {
    return JSON.stringify(await run());
  } catch (error) {
    const { name, message } = error as Error;
    const { conflicts } = error as { conflicts?: unknown };
    return JSON.stringify({ name, message, conflicts });
  } finally {
    made.mock.restore();
    clock.mock.restore();
  }
}
interface Pair {
  whole: ProjectSession;
  slices: ProjectSession;
}
const pair = (
  project: Project,
  kind: typeof draftProject | typeof trustedProject = draftProject,
): Pair => ({
  whole: new ProjectSession(project),
  slices: new ProjectSession(
    structuredClone(project),
    undefined,
    undefined,
    kind,
  ),
});
async function same(
  { whole, slices }: Pair,
  run: (session: ProjectSession) => unknown,
  about: string,
) {
  const frozen = slices.accepted;
  const before = text(slices);
  const ids = serial;
  const expected = await outcome(() => run(whole), ids);
  assert.equal(
    await outcome(() => run(slices), ids),
    expected,
    `${about}: reply`,
  );
  assert.equal(
    JSON.stringify(slices.lastChange),
    JSON.stringify(whole.lastChange),
    `${about}: change`,
  );
  assert.equal(text(slices), text(whole), `${about}: project`);
  assert.deepEqual(slices.history, whole.history);
  // Estimates, drafts and checkpoints can still hold the earlier revision.
  assert.ok(JSON.stringify(frozen) === before, `${about}: earlier revision`);
  return expected;
}

for (let seed = first; seed < first + seeds; seed++)
  void test(`slices edit like the whole project, seed ${String(seed)}`, async () => {
    const source = random(seed * 7919);
    const { chance, int, pick } = source;
    const live = pair(sample(source, size), trustedProject);
    let count = 0;
    const fresh = () => `n${String(count++)}`;
    const drafts: { takeoffId: string; start: Project; pair: Pair }[] = [];
    for (let step = 0; step < steps; step++) {
      const at = `seed ${String(seed)} step ${String(step)}`;
      const takeoffs = Object.keys(live.whole.accepted.takeoffs);
      if (drafts.length < 4 && chance(0.3)) {
        const start = { ...live.whole.project, revision: 0 };
        const pairs = pair(start);
        drafts.push({ takeoffId: pick(takeoffs), start, pair: pairs });
      }
      const draft = chance(0.85) && drafts.length ? pick(drafts) : undefined;
      const target = draft?.pair ?? live;
      const { observation, project } = target.whole;
      if (draft && chance(0.12)) {
        const patch = changesBetween(draft.start, project);
        await same(
          live,
          (s) => s.previewChanges(patch, s === live.slices),
          at + ' review',
        );
        if (chance(0.7)) {
          await same(
            live,
            (s) => s.mergeChanges(patch, 'agent'),
            at + ' merge',
          );
          drafts.splice(drafts.indexOf(draft), 1);
        }
        continue;
      }
      if (chance(0.06)) {
        const name = pick(['history.undo', 'history.undo', 'history.redo']);
        await same(
          target,
          (s) => s.dispatchWithoutProject({ ...observation, name }),
          `${at} ${name}`,
        );
        continue;
      }
      const takeoffId = draft?.takeoffId ?? pick(takeoffs);
      const calls = Array.from({ length: chance(0.5) ? 1 : 1 + int(4) }, () =>
        command(project, takeoffId, source, fresh, chance(0.4)),
      );
      const request: CommandRequest = {
        ...observation,
        ...(calls.length === 1
          ? (calls[0] as CommandCall)
          : { name: 'batch', payload: { commands: calls } }),
        takeoffId,
      };
      if (!draft && request.expectedRevision && chance(0.1))
        request.expectedRevision -= 1;
      await same(
        target,
        (s) => s.dispatchWithoutProject(request),
        `${at} ${JSON.stringify(calls).slice(0, 600)}`,
      );
      // An estimate must not keep results from before a narrow edit.
      if (chance(0.2))
        await same(
          target,
          (s) => s.hasTakeoff(takeoffId) && s.calculationFor(takeoffId),
          `${at} estimate`,
        );
    }
    // Everything saved must also pass every check from the start.
    new ProjectSession(live.slices.project);
  });

/** A main takeoff with one wall on each trace, and the given IDs. */
function walls(
  uses: { id: string; trace: string; applied?: string; kind?: 'area' }[],
) {
  const model = sample(random(5));
  const recipe = Object.values(model.recipes).find((r) => r.wallTemplate);
  assert.ok(recipe);
  const project: Project = {
    ...model,
    geometries: {},
    groups: {},
    recipes: { [recipe.id]: recipe },
    assignments: {},
    takeoffs: { main: { id: 'main', name: 'Main', kind: 'main', owned: {} } },
  };
  delete project.construction;
  delete project.review;
  for (const { id, trace, applied, kind = 'path' } of uses) {
    project.geometries[trace] = shape(trace, kind);
    project.groups[`g-${trace}`] = {
      id: `g-${trace}`,
      name: 'G',
      geometryIds: [trace],
    };
    project.assignments[id] = {
      id,
      groupId: `g-${trace}`,
      recipeId: recipe.id,
      inputs: {},
      allowances: {},
      ...(applied ? { geometryDetails: { [trace]: { id: applied } } } : {}),
    };
  }
  return { project, recipeId: recipe.id };
}
const shape = (id: string, kind: 'path' | 'area') => ({
  id,
  name: 'T',
  sheetId: 's0',
  kind,
  points: [
    { x: 1, y: 1 },
    { x: 90, y: 1 },
    { x: 90, y: 90 },
  ],
});
const send = (name: string, payload: unknown) => (session: ProjectSession) =>
  session.dispatchWithoutProject({ ...session.observation, name, payload });

void test('a new trace kind cannot reuse the wall ID of another assignment', async () => {
  // The area leaves its wall ID unused until it becomes a path.
  const { project } = walls([
    { id: 'u1', trace: 't1', applied: 'same' },
    { id: 'u2', trace: 't2', applied: 'same', kind: 'area' },
  ]);
  const reply = await same(
    pair(project),
    send('geometry.put', shape('t2', 'path')),
    'kind',
  );
  assert.match(reply, /Duplicate applied wall id: same/);
  // In a draft this is one record, and the review must find it too.
  const base = { ...project, revision: 0 };
  const head = structuredClone(base);
  head.geometries.t2 = shape('t2', 'path');
  const reviewed = await same(
    pair(project),
    (session) => session.previewChanges(changesBetween(base, head), true),
    'reviewed kind',
  );
  assert.match(reviewed, /Duplicate applied wall id: same/);
});

void test('default wall IDs cannot collide through a slash', async () => {
  for (const [existing, added] of [
    [
      { id: 'a', trace: 'b/c' },
      { id: 'a/b', trace: 'c' },
    ],
    [
      { id: 'a/b', trace: 'c' },
      { id: 'a', trace: 'b/c' },
    ],
    [
      { id: 'a', trace: 'b', applied: 'x/y' },
      { id: 'x', trace: 'y' },
    ],
    [
      { id: 'x', trace: 'y' },
      { id: 'a', trace: 'b', applied: 'x/y' },
    ],
  ] as const) {
    const { project } = walls([existing, added]);
    const assignment = project.assignments[added.id];
    Reflect.deleteProperty(project.assignments, added.id);
    const reply = await same(
      pair(project),
      send('assignment.put', assignment),
      `${existing.id} ${added.id}`,
    );
    assert.match(reply, /Duplicate applied wall id/);
  }
});

void test('the first edit of Main removes and records its empty lists', async () => {
  const { project } = walls([{ id: 'u', trace: 't' }]);
  const main = project.takeoffs.main as Takeoff;
  main.owned = { geometries: [], groups: [], recipes: [], assignments: [] };
  for (const others of [{}, { p: { ...main, id: 'p', kind: 'phase' } }]) {
    Object.assign(project.takeoffs, others);
    const target = pair(project);
    await same(
      target,
      send('group.put', { id: 'g', name: 'G', geometryIds: ['t'] }),
      'empty lists',
    );
    assert.deepEqual(target.slices.accepted.takeoffs.main?.owned, {});
    const [row] = target.slices.lastChange?.changes.records ?? [];
    assert.deepEqual((row?.before as Takeoff).owned, main.owned);
  }
});

void test('an edit reads the contents of only the records it can affect', async () => {
  const project = structuredClone(sample(random(5)));
  const read = new Set<string>();
  // IDs and links find the records. Everything else counts as reading one.
  for (const [key, field] of [
    ['geometries', 'points'],
    ['groups', 'name'],
    ['recipes', 'inputs'],
    ['assignments', 'allowances'],
    ['sheets', 'calibration'],
  ] as const)
    for (const [id, record] of Object.entries(project[key])) {
      const value: unknown = Reflect.get(record, field);
      Object.defineProperty(record, field, {
        enumerable: true,
        get: () => {
          if (key !== 'sheets') read.add(id);
          return value;
        },
      });
    }
  const session = new ProjectSession(
    project,
    undefined,
    undefined,
    trustedProject,
  );
  const draft = new ProjectSession(
    { ...session.accepted, revision: 0 },
    undefined,
    undefined,
    draftProject,
  );
  /** Groups of records it read, other than the one it is about. */
  const others = async (action: () => unknown) => {
    read.clear();
    await action();
    const groups = [...read].map((id) => id.replace(/-\w+$/, ''));
    return [...new Set(groups)].filter((id) => id !== 'p1-2');
  };
  const run = (name: string, payload: unknown) => () =>
    draft.dispatchWithoutProject({
      ...draft.observation,
      takeoffId: 'p1',
      name,
      payload,
    });
  const trace = {
    name: 'New',
    kind: 'path',
    sheetId: 's0',
    points: [
      { x: 1, y: 1 },
      { x: 90, y: 1 },
    ],
  };
  assert.deepEqual(
    await others(run('geometry.put', { ...trace, id: 'new' })),
    [],
  );
  assert.deepEqual(
    await others(
      run('batch', {
        commands: [
          {
            name: 'group.put',
            payload: { id: 'g', name: 'G', geometryIds: ['new'] },
          },
          {
            name: 'assignment.put',
            payload: {
              id: 'u',
              groupId: 'g',
              recipeId: 'p1-2-r',
              inputs: {},
              allowances: {},
            },
          },
        ],
      }),
    ),
    [],
  );
  assert.deepEqual(
    await others(run('geometry.move', { ids: ['p1-2-t0'], dx: 1, dy: 0 })),
    [],
  );
  const base = { ...session.accepted, revision: 0 } as Project;
  let patch: ReturnType<typeof changesBetween> | undefined;
  assert.deepEqual(
    await others(
      () => (patch = changesBetween(base, draft.accepted as Project)),
    ),
    [],
  );
  assert.ok(patch);
  const proposal = patch;
  assert.deepEqual(
    await others(() => session.previewChanges(proposal, true)),
    [],
  );
  await session.mergeChanges(proposal, 'agent');
  assert.equal(session.accepted.revision, 1);
  // The whole path does read them, so the counts above mean something.
  const scale = run('sheet.scale', {
    id: 's1',
    paper: { value: 1, unit: 'in' },
    real: { value: 8, unit: 'ft' },
  });
  assert.ok((await others(scale)).length > 10);
});

void test('a merge checks the whole takeoff, whatever the review found', async () => {
  const project = structuredClone(sample(random(5)));
  const head = structuredClone(project);
  head.geometries['p1-2-t0'] = shape('p1-2-t0', 'path');
  // A fault that no accepted edit leaves, far from what the proposal reaches.
  project.groups['p1-4-g']?.geometryIds.push('gone');
  head.groups['p1-4-g']?.geometryIds.push('gone');
  const live = new ProjectSession(
    project,
    undefined,
    undefined,
    trustedProject,
  );
  const patch = changesBetween(project, head);
  assert.equal(live.previewChanges(patch, true), true);
  await assert.rejects(live.mergeChanges(patch, 'agent'), /gone/);
  assert.equal(live.accepted.revision, 0);
  // So does an edit made directly on the live project.
  const edit = {
    ...live.observation,
    takeoffId: 'p1',
    name: 'geometry.put',
    payload: shape('p1-2-t0', 'path'),
  };
  await assert.rejects(live.dispatchWithoutProject(edit), /gone/);
});

// Commands that always get the whole check, after a look at what they reach.
const wholeCommands = [
  'annotation.add annotation.delete annotation.update batch',
  'branch.discard branch.merge branch.rebase ceiling.delete',
  'ceiling.fromAssembly ceiling.put ceiling.reset construction.alignment.delete',
  'construction.alignment.match construction.alignment.put geometry.copy',
  'group.copy header.delete header.fromAssembly header.put history.redo',
  'history.undo level.delete level.put notes.write placement.delete',
  'placement.put project.category.put project.rename project.sizes.put',
  'project.specialOrderStuds.put review.mark sheet.calibrate sheet.delete',
  'sheet.naming.apply sheet.put sheet.scale snippet.delete snippet.put',
  'takeoff.copyItems takeoff.create takeoff.delete takeoff.rename wall.delete',
  'wall.fromAssembly wall.put wall.reset',
].flatMap((line) => line.split(' '));

void test('every command and field is listed as narrow or whole', () => {
  // If this fails for a new command, decide which records it can reach. Leave
  // it in the list above unless touchedByCalls finds every one of them.
  const edits = commandRegistry.filter(({ mutates }) => mutates);
  assert.deepEqual(
    edits.map(({ name }) => name).sort(),
    [...Object.keys(commandFields), ...wholeCommands].sort(),
  );
  /** A value with every field that a schema allows. */
  const full = (schema: PayloadSchema, depth = 0): unknown => {
    if (depth > 12) return 0;
    const inner = (one: PayloadSchema) => full(one, depth + 1);
    if (schema.anyOf) return schema.anyOf.map(inner);
    if (schema.type === 'array')
      return schema.items ? [inner(schema.items)] : [];
    if (schema.type !== 'object') return 0;
    if (typeof schema.additionalProperties === 'object')
      return { any: inner(schema.additionalProperties) };
    return Object.fromEntries(
      Object.entries(schema.properties ?? {}).map(([key, one]) => [
        key,
        inner(one),
      ]),
    );
  };
  for (const { name, schema } of edits) {
    const fields = commandFields[name];
    if (!fields) continue;
    assert.deepEqual(
      Object.keys(schema.properties ?? {}).sort(),
      Object.keys(fields).sort(),
      name,
    );
    assert.ok(knownFields(full(schema), fields), name);
  }
});

void test('anything unlisted is checked on the whole project', () => {
  const project = sample(random(5));
  const trace = { ...shape('p1-2-t0', 'path') };
  const touch = (name: string, payload: unknown) =>
    touchedByCalls(project, 'p1', [{ name, payload }]);
  assert.ok(touch('geometry.put', trace));
  assert.equal(touch('geometry.join', trace), undefined);
  assert.equal(touch('geometry.put', { ...trace, linkId: 'x' }), undefined);
  const point = { x: 1, y: 1, snapId: 'x' };
  assert.equal(touch('geometry.put', { ...trace, points: [point] }), undefined);
  // The same for what the edit meets in the project.
  const edit = touch('geometry.put', trace);
  assert.ok(edit);
  const slice = (extra: object) =>
    sliceProject({ ...project, ...extra }, edit, ['p1']);
  assert.ok(slice({}));
  assert.equal(slice({ loops: {} }), undefined);
  assert.equal(slice({ construction: { ramps: {} } }), undefined);
  const { takeoffs, groups } = project;
  const p1 = { ...takeoffs.p1, linked: [] };
  assert.equal(slice({ takeoffs: { ...takeoffs, p1 } }), undefined);
  const group = { ...groups['p1-2-g'], parentId: 'p1-3-g' };
  assert.equal(slice({ groups: { ...groups, 'p1-2-g': group } }), undefined);
  // And for what a proposal changes.
  const head = structuredClone(project);
  head.geometries[trace.id] = trace;
  const patch = changesBetween(project, head);
  assert.ok(touchedByPatch(project, patch));
  const loops = { ...patch, loops: { before: {}, after: {} } };
  assert.equal(touchedByPatch(project, loops), undefined);
  const [row] = patch.records;
  assert.ok(row);
  const records = [{ ...row, collection: 'loops' as 'geometries' }];
  assert.equal(touchedByPatch(project, { ...patch, records }), undefined);
  assert.ok(knownFields(trace, recordFields.geometries));
});
