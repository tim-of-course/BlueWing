import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catchUp,
  expandOwnership,
  packOwnership,
  type WireChange,
} from '../../src/cloud/ownership-delta';
import { createLibrary } from '../../src/core/assemblies';
import { commandRegistry } from '../../src/core/commands';
import {
  packRevision,
  type JournalChange,
} from '../../src/core/membership-delta';
import { changesBetween, ProjectSession } from '../../src/core/session';
import { mainId, takeoffProject } from '../../src/core/takeoffs';
import type { Project } from '../../src/core/types';
import { fixture } from '../fixtures/quantity-project';

/** Raise this for a long run. Every seed starts another project. */
const seeds = Number(process.env.BLUEWING_CATCH_UP_SEEDS ?? 3);
const library = createLibrary();

class Replica extends ProjectSession {
  expand(updates: WireChange[]) {
    return expandOwnership(updates, () => this.workspaceView());
  }
  receive(updates: JournalChange[]) {
    this.synchronize(updates);
  }
}
const deeplyFrozen = (value: unknown): boolean =>
  typeof value !== 'object' ||
  value === null ||
  (Object.isFrozen(value) && Object.values(value).every(deeplyFrozen));

function source(): Project {
  const project = fixture();
  const row = (prefix: string) =>
    Array.from({ length: 36 }, (_, index) => {
      const id = prefix + String(index);
      project.geometries[id] = {
        id,
        name: id,
        sheetId: 's',
        kind: 'path',
        points: [
          { x: 0, y: index },
          { x: 20, y: index },
        ],
      };
      return id;
    });
  // Long enough for the wire to leave out the unchanged part of each list.
  project.groups.long = { id: 'long', name: 'Long', geometryIds: row('m') };
  const geometries = row('p');
  project.groups.phase = { id: 'phase', name: 'P', geometryIds: geometries };
  project.geometries.room = {
    id: 'room',
    name: 'Room',
    sheetId: 's',
    kind: 'area',
    points: [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 16 },
      { x: 0, y: 16 },
    ],
  };
  for (const id of ['steel-wall', 'ceiling-grid-2x4', 'steel-box-header'])
    Object.assign(project.recipes, { [id]: library.assemblies[id] });
  project.takeoffs.ph = {
    id: 'ph',
    name: 'Phase',
    kind: 'phase',
    mainTakeoffId: mainId(project),
    owned: { geometries, groups: ['phase'], recipes: [], assignments: [] },
  };
  return project;
}

/** These depend on earlier edits, so they need more attempts. */
const often = [
  'history.undo',
  'opening.put',
  'opening.delete',
  'sheet.delete',
  'wall.fromAssembly',
  'wall.reset',
  'ceiling.reset',
  'placement.put',
  'placement.delete',
  'construction.alignment.match',
];
type Call = [name: string, payload: Record<string, unknown> | undefined];
/** One random edit for the takeoff in view, often an unusable one. A small
 * pool of IDs makes edits meet: replaced, deleted and then added again. */
function randomCall(
  view: Project,
  names: string[],
  rnd: (n: number) => number,
): Call {
  const pick = <T>(items: T[]) => items[rnd(items.length)] as T;
  const one = (ids: string[]) => (ids.length ? pick(ids) : 'none');
  // Whole numbers sort before other keys, whenever they were added.
  const fresh = () => pick(['7', '3', 'n1', 'n2', 'n3', 'n4']);
  const any = (records: object | undefined) => one(Object.keys(records ?? {}));
  const name = rnd(5) ? pick(names) : pick(often);
  const sheetId = any(view.sheets);
  const geometryId = any(view.geometries);
  const groupId = any(view.groups);
  const nested = view.construction;
  const walls = Object.values(view.assignments).flatMap((a) =>
    Object.values(a.geometryDetails ?? {}).flatMap(({ id }) => id ?? []),
  );
  const example = commandRegistry.find((one) => one.name === name)?.examples[0]
    ?.payload as Record<string, unknown>;
  const make: Record<string, () => Record<string, unknown> | undefined> = {
    'construction.alignment.put': () => ({
      sheetId,
      offset: { x: rnd(9), y: 0 },
      rotation: 0,
    }),
    'construction.alignment.delete': () => ({ sheetId }),
    'construction.alignment.match': () => ({
      ...example,
      sheetId: 's',
      referenceSheetId: sheetId,
      referencePoints: [{ x: rnd(50), y: 10 }],
    }),
    'project.specialOrderStuds.put': () => ({ enabled: rnd(2) === 0 }),
    'annotation.add': () => ({ ...example, sheetId, text: fresh() }),
    'annotation.update': () => ({ id: any(view.annotations), text: fresh() }),
    'annotation.delete': () => ({ id: any(view.annotations) }),
    'project.category.put': () => ({
      name: fresh(),
      color: pick(['#8A36D1', '#112233']),
    }),
    'project.sizes.put': () => ({
      sizes: {
        ...(example.sizes as object),
        trackLengths: [10, 12 + rnd(9)],
      },
    }),
    'notes.write': () => ({ markdown: fresh() }),
    'project.rename': () => ({ name: fresh() }),
    'sheet.put': () => ({ ...view.sheets.s, id: fresh(), name: fresh() }),
    'sheet.naming.apply': () => ({ sheets: [{ id: sheetId, name: fresh() }] }),
    'sheet.scale': () => ({ ...example, id: sheetId }),
    'sheet.calibrate': () => ({
      ...example,
      id: sheetId,
      distance: { value: 20 + rnd(9), unit: 'ft' },
    }),
    'sheet.delete': () => ({ id: pick(['7', '3', 'n1', 'n2']) }),
    'geometry.put': () => ({
      id: rnd(3) ? fresh() : geometryId,
      name: 'Trace',
      sheetId: 's',
      kind: 'path',
      points: [
        { x: rnd(50), y: 0 },
        { x: 90, y: rnd(50) },
      ],
    }),
    'geometry.move': () => ({ ids: [geometryId], dx: 1 + rnd(5), dy: 0 }),
    'geometry.copy': () => ({ id: geometryId, newId: fresh(), dx: 1 }),
    'geometry.delete': () => ({ id: geometryId }),
    'group.put': () => ({
      id: rnd(2) ? fresh() : groupId,
      name: fresh(),
      geometryIds: [geometryId],
    }),
    'group.members': () => ({ id: groupId, geometryIds: [geometryId] }),
    'group.updateMembers': () =>
      rnd(2)
        ? { id: groupId, add: [geometryId] }
        : { id: groupId, remove: [geometryId] },
    'group.copy': () => ({ id: groupId, name: fresh() }),
    'group.delete': () => ({ id: groupId }),
    'recipe.delete': () => ({ id: any(view.recipes) }),
    'assignment.put': () => ({
      id: fresh(),
      groupId,
      recipeId: any(view.recipes),
      inputs: {},
      allowances: {},
    }),
    'assignment.delete': () => ({ id: any(view.assignments) }),
    'header.fromAssembly': () => ({ ...example, id: fresh() }),
    'wall.fromAssembly': () => ({ ...example, geometryId, id: fresh() }),
    'ceiling.fromAssembly': () => ({
      ...example,
      geometryId: pick(['room', geometryId]),
      id: fresh(),
    }),
    'wall.put': () => ({
      ...example,
      id: pick([...walls, fresh()]),
      geometryId,
      height: 8 + rnd(5),
    }),
    'opening.put': () => ({
      id: fresh(),
      wallId: one(walls),
      distance: 1 + rnd(3),
      width: 3,
      sill: 0,
      height: 7,
      jambCount: 1,
    }),
    'opening.delete': () => ({ id: any(nested?.openings) }),
    'header.put': () => ({ ...example, id: fresh(), name: fresh() }),
    'header.delete': () => ({ id: any(nested?.headers) }),
    'level.put': () => ({ id: fresh(), name: 'Level', elevation: rnd(20) }),
    'level.delete': () => ({ id: any(nested?.levels) }),
    'placement.put': () => ({ ...example, id: fresh(), sheetId }),
    'placement.delete': () => ({ id: any(nested?.placements) }),
    'ceiling.put': () => ({
      ...example,
      id: pick([...walls, fresh()]),
      geometryId: pick(['room', geometryId]),
      elevation: 8 + rnd(5),
    }),
    'snippet.put': () => ({
      ...example,
      id: fresh(),
      sheetId: 's',
      bounds: { x: 0, y: 0, width: 50, height: 20 + rnd(9) },
      sources: [{ kind: 'geometry', id: geometryId }],
      geometryIds: [geometryId],
    }),
    'snippet.delete': () => ({ id: any(view.review?.snippets) }),
    'review.mark': () => ({
      id: fresh(),
      target: { kind: 'geometry', id: geometryId },
      status: pick(['question', 'reviewed', 'needs-review']),
      note: fresh(),
    }),
    'takeoff.create': () => ({
      id: pick(['t1', 't2', '5']),
      name: 'Takeoff ' + String(rnd(999)),
      kind: pick(['phase', 'change-order']),
    }),
    'takeoff.rename': () => ({
      id: any(view.takeoffs),
      name: 'Takeoff ' + String(rnd(999)),
    }),
    'takeoff.delete': () => ({ id: any(view.takeoffs) }),
    'takeoff.copyItems': () => ({
      sourceTakeoffId: any(view.takeoffs),
      geometryIds: [pick(['g', 'm1', 'm2', 'p1', geometryId])],
      ...(rnd(2) ? { direction: 'deduct' } : {}),
    }),
    'history.undo': () => ({}),
    'history.redo': () => ({}),
  };
  for (const kind of ['recipe', 'assembly'])
    make[kind + '.put'] = () => ({
      ...pick([
        view.recipes.tee,
        library.assemblies['steel-wall'],
        library.assemblies['ceiling-grid-2x4'],
      ]),
      id: fresh(),
      name: fresh(),
    });
  make['assembly.delete'] = () => ({ id: any(view.recipes) });
  for (const kind of ['wall', 'ceiling'])
    for (const action of ['reset', 'delete'])
      make[kind + '.' + action] = () => ({ id: one(walls) });
  const build = make[name];
  assert.ok(build, 'No random payload for ' + name);
  return [name, build()];
}

void test(
  'any run of edits equals applying each to a private copy, and never writes to the previous project',
  { timeout: 300_000 },
  async () => {
    const names = commandRegistry
      .filter(({ name, mutates }) => mutates && !/^(batch|branch\.)/.test(name))
      .map(({ name }) => name);
    const accepted = new Set<string>();
    let nested = 0;
    let batches = 0;
    const missing = () => names.filter((name) => !accepted.has(name));
    // Go on a little when chance left out a command.
    let seed = 0;
    while (++seed <= seeds || (missing().length && seed <= seeds * 4)) {
      let state = seed * 7919;
      const rnd = (n: number) => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return (state >> 8) % n;
      };
      const head = new ProjectSession(source());
      const replica = new Replica(head.project);
      const wire: WireChange[] = [];
      let sent = 0;
      const record = (name: string, revision: number) => {
        if (head.observation.expectedRevision === revision) return;
        const change = head.lastChange;
        assert.ok(change);
        accepted.add(name);
        if (change.changes.records.some((row) => row.nested)) nested++;
        wire.push(
          JSON.parse(
            JSON.stringify(packOwnership(packRevision(change))),
          ) as WireChange,
        );
      };
      for (let round = 0; round < 25; round++) {
        // Batches of none, one and many, some repeating edits already applied.
        for (let left = rnd(16); left > 0; left--) {
          const project = head.accepted as Project;
          const revision = project.revision;
          const takeoffId = Object.keys(project.takeoffs)[
            rnd(Object.keys(project.takeoffs).length)
          ] as string;
          const view = takeoffProject(project, takeoffId);
          const call = () => {
            const [name, payload] = randomCall(view, names, rnd);
            return { name, payload };
          };
          const kind = rnd(12);
          const undone = head.canRedo && rnd(3) === 0;
          const edit = undone
            ? { name: 'history.redo' }
            : kind > 1
              ? call()
              : { name: 'batch', payload: { commands: [call(), call()] } };
          const request = { ...head.observation, takeoffId, ...edit };
          try {
            if (kind === 2) {
              // An agent's finished workspace, saved as one edit.
              const work = new ProjectSession(head.project);
              await work.dispatchWithoutProject(request);
              await head.mergeChanges(
                changesBetween(project, work.project),
                'agent',
              );
            } else await head.dispatchWithoutProject(request);
          } catch {
            continue; // Refused, as many random edits are.
          }
          record(edit.name, revision);
        }
        const previous = replica.accepted as Project;
        const view = replica.workspaceView();
        const before = JSON.stringify(previous);
        const viewBefore = JSON.stringify(view);
        const batch = wire.slice(Math.max(0, sent - rnd(3)));
        const added = wire.length - sent;
        if (added > 1) {
          // The last edit lacks its predecessor. None before it may be kept.
          const broken = [...replica.expand(batch)];
          broken.splice(-2, 1);
          assert.throws(() => {
            replica.receive(broken);
          }, /Missing project revision/);
          assert.equal(replica.accepted, previous);
          assert.equal(JSON.stringify(previous), before);
        }
        const expected = structuredClone(previous);
        catchUp(expected, structuredClone(wire.slice(sent)));
        replica.receive(replica.expand(batch));
        sent = wire.length;
        const at = `seed ${String(seed)}, round ${String(round)}`;
        assert.equal(replica.serializeProject(), JSON.stringify(expected), at);
        assert.equal(JSON.stringify(previous), before, at);
        assert.equal(JSON.stringify(view), viewBefore, at);
        if (added) batches++;
        else assert.equal(replica.accepted, previous);
        assert.ok(deeplyFrozen(replica.accepted), at);
      }
      assert.deepEqual(
        JSON.parse(replica.serializeProject()),
        JSON.parse(head.serializeProject()),
      );
    }
    assert.deepEqual(missing(), []);
    assert.ok(accepted.has('batch'));
    assert.ok(nested > seeds * 5 && batches > seeds * 15);
  },
);

void test('a run of edits keeps every record it did not touch', async () => {
  const head = new ProjectSession(source());
  const replica = new Replica(head.project);
  const before = replica.workspaceView();
  const wire: JournalChange[] = [];
  for (const [name, payload] of [
    ['geometry.move', { ids: ['m1'], dx: 1, dy: 0 }],
    ['geometry.move', { ids: ['m1'], dx: 1, dy: 0 }],
    ['project.rename', { name: 'Later' }],
  ] as const) {
    await head.dispatchWithoutProject({ ...head.observation, name, payload });
    assert.ok(head.lastChange);
    wire.push(head.lastChange);
  }
  replica.receive(wire);
  const after = replica.workspaceView();
  assert.equal(after.name, 'Later');
  assert.deepEqual(after.geometries.m1?.points[0], { x: 2, y: 1 });
  assert.deepEqual(before.geometries.m1?.points[0], { x: 0, y: 1 });
  assert.equal(after.geometries.m2, before.geometries.m2);
  assert.equal(after.sheets, before.sheets);
  assert.equal(after.recipes.tee, before.recipes.tee);
});
