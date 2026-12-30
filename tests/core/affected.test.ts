import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { dependencyProject } from '../../src/core/affected';
import {
  reviewDependencies,
  type SourceReference,
} from '../../src/core/review';
import {
  changesBetween,
  ProjectSession,
  trustedProject,
} from '../../src/core/session';
import { takeoffProject } from '../../src/core/takeoffs';
import type {
  CommandCall,
  CommandRequest,
  Project,
  Takeoff,
} from '../../src/core/types';
import { command, random, sample } from './affected-model';

// A session that checks its input always edits the whole project. A trusted
// one first tries the records that an edit can affect. Both must agree on
// every reply, refusal, change, undo stack and project, in key order.
const seeds = Number(process.env.AFFECTED_SEEDS ?? 4);
const first = Number(process.env.AFFECTED_FIRST ?? 1);
const steps = Number(process.env.AFFECTED_STEPS ?? 120);
const text = (session: ProjectSession) => JSON.stringify(session.accepted);
let serial = 0;
async function outcome(run: () => unknown, ids: number) {
  // Copies make IDs, which must be the same on both sides.
  serial = ids;
  const made = mock.method(
    crypto,
    'randomUUID',
    () => `00000000-0000-4000-8000-${String(serial++).padStart(12, '0')}`,
  );
  try {
    return JSON.stringify(await run());
  } catch (error) {
    const { name, message } = error as Error;
    const { conflicts } = error as { conflicts?: unknown };
    return JSON.stringify({ name, message, conflicts });
  } finally {
    made.mock.restore();
  }
}
interface Pair {
  whole: ProjectSession;
  slices: ProjectSession;
}
const pair = (project: Project): Pair => ({
  whole: new ProjectSession(project),
  slices: new ProjectSession(
    structuredClone(project),
    undefined,
    undefined,
    trustedProject,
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

/** Everything a proposal's signature can read is in its smaller project. */
function sameDependencies(
  project: Project,
  { chance, pick }: ReturnType<typeof random>,
  about: string,
) {
  for (const takeoffId of Object.keys(project.takeoffs)) {
    const view = takeoffProject(project, takeoffId);
    const openings = Object.values(view.construction?.openings ?? {});
    const all: SourceReference[] = [
      ...Object.keys(view.geometries).map((id) => ({
        kind: 'geometry' as const,
        id,
      })),
      ...openings.flatMap(({ id, wallId }) => [
        { kind: 'opening' as const, id },
        { kind: 'wall' as const, id: wallId },
      ]),
      { kind: 'geometry', id: 'none' },
    ];
    const targets = chance(0.5) ? [pick(all), pick(all)] : [pick(all)];
    const read = reviewDependencies(view);
    const narrow = reviewDependencies(
      takeoffProject(dependencyProject(project, takeoffId, targets), takeoffId),
    );
    for (const target of targets)
      assert.equal(narrow(target), read(target), `${about}: ${target.id}`);
  }
}

for (let seed = first; seed < first + seeds; seed++)
  void test(`slices edit like the whole project, seed ${String(seed)}`, async () => {
    const source = random(seed * 7919);
    const { chance, int, pick } = source;
    const live = pair(sample(source));
    let count = 0;
    const fresh = () => `n${String(count++)}`;
    const drafts: { takeoffId: string; start: Project; pair: Pair }[] = [];
    for (let step = 0; step < steps; step++) {
      const at = `seed ${String(seed)} step ${String(step)}`;
      const takeoffs = Object.keys(live.whole.accepted.takeoffs);
      if (drafts.length < 4 && chance(0.2)) {
        const start = { ...live.whole.project, revision: 0 };
        const pairs = pair(start);
        drafts.push({ takeoffId: pick(takeoffs), start, pair: pairs });
      }
      const draft = chance(0.6) && drafts.length ? pick(drafts) : undefined;
      const target = draft?.pair ?? live;
      const { observation, project } = target.whole;
      if (draft && chance(0.25)) {
        const patch = changesBetween(draft.start, project);
        await same(live, (s) => s.previewChanges(patch), at + ' review');
        sameDependencies(live.whole.accepted, source, at);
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
        command(project, takeoffId, source, fresh),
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
  // In a draft this is one record, and the merge must find it too.
  const base = { ...project, revision: 0 };
  const head = structuredClone(base);
  head.geometries.t2 = shape('t2', 'path');
  const merged = await same(
    pair(project),
    (session) => session.mergeChanges(changesBetween(base, head), 'agent'),
    'merged kind',
  );
  assert.match(merged, /Duplicate applied wall id: same/);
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
    trustedProject,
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
  assert.deepEqual(await others(() => session.previewChanges(proposal)), []);
  assert.deepEqual(
    await others(() => session.mergeChanges(proposal, 'agent')),
    [],
  );
  assert.equal(session.accepted.revision, 1);
  // The whole path does read them, so the counts above mean something.
  const scale = run('sheet.scale', {
    id: 's1',
    paper: { value: 1, unit: 'in' },
    real: { value: 8, unit: 'ft' },
  });
  assert.ok((await others(scale)).length > 10);
});
