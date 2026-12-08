import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateProject } from '../../src/core/commands';
import { ProjectSession } from '../../src/core/session';
import { required, takeoffProject } from '../../src/core/takeoffs';
import type { PersistencePort, Project } from '../../src/core/types';
import { NativeStorage } from '../../src/platform/storage';
import { checkSave } from '../../src/platform/storage-model';
import { fixture } from '../fixtures/quantity-project';

function withPhase() {
  const project = fixture();
  project.takeoffs.phase = {
    id: 'phase',
    name: 'Phase',
    kind: 'phase',
    owned: {},
  };
  return project;
}

function rejectsProject(project: Project, expected: RegExp, view = false) {
  assert.throws(() => {
    validateProject(project, view);
  }, expected);
}

void test('root validation checks shared sheet shape once and direct views still check record shapes', () => {
  const project = withPhase();
  const sheet = project.sheets.s;
  assert.ok(sheet);
  let reads = 0;
  Object.defineProperty(sheet, 'assetId', {
    get() {
      reads++;
      return 'pdf';
    },
    enumerable: true,
  });
  validateProject(project);
  assert.equal(reads, 1);
  const view = takeoffProject(project, 'phase');
  validateProject(view, true);
  assert.equal(reads, 2);
  Reflect.set(sheet, 'pageIndex', 'wrong type');
  rejectsProject(project, /project.sheets.s.pageIndex/);
  rejectsProject(view, /project.sheets.s.pageIndex/, true);
  Reflect.deleteProperty(project, 'sheets');
  rejectsProject(project, /project.sheets is required/);
});

void test('project and direct view validation retain record id and domain checks', () => {
  const invalid: [string, (project: Project) => void, RegExp][] = [
    [
      'record id',
      (p) => {
        p.sheets.other = required(p.sheets.s);
      },
      /Invalid sheets record id/,
    ],
    [
      'geometry',
      (p) => {
        required(p.geometries.g).kind = 'path';
      },
      /path requires at least/,
    ],
    [
      'group',
      (p) => {
        required(p.groups.group).geometryIds.push('g');
      },
      /membership must be unique/,
    ],
    [
      'recipe',
      (p) => {
        required(p.recipes.tee).name = ' ';
      },
      /Assembly needs an id and name/,
    ],
    [
      'assignment',
      (p) => {
        required(p.assignments.a).inputs.unknown = 1;
      },
      /Invalid assignment input/,
    ],
    [
      'sheet',
      (p) => {
        required(p.sheets.s).pageIndex = 0.5;
      },
      /pageIndex must be an integer/,
    ],
    [
      'category',
      (p) => {
        p.categoryColors = { walls: '#112233', Walls: '#334455' };
      },
      /two colors/,
    ],
    [
      'annotation',
      (p) => {
        p.annotations.a = {
          id: 'a',
          sheetId: 's',
          author: 'user',
          createdAt: 'yesterday',
          kind: 'text',
          text: 'mark',
          points: [{ x: 1, y: 1 }],
        };
      },
      /creation time must be UTC/,
    ],
  ];
  for (const key of ['', '__proto__', 'constructor', 'prototype']) {
    invalid.push([
      'sheet key ' + key,
      (p) => {
        Object.defineProperty(p.sheets, key, {
          enumerable: true,
          value: { ...p.sheets.s, id: key },
        });
      },
      /Invalid sheets record id/,
    ]);
  }
  for (const [label, corrupt, expected] of invalid) {
    const project = withPhase();
    corrupt(project);
    assert.throws(
      () => {
        validateProject(project);
      },
      expected,
      label,
    );
    const view = takeoffProject(project, 'main');
    rejectsProject(view, expected, true);
  }
});

void test('phase construction, review and ownership are validated after projection', () => {
  const project = withPhase();
  const phase = required(project.takeoffs.phase);
  phase.construction = {
    levels: { level: { id: 'other', elevation: 0, name: 'Ground' } },
    headers: {},
    placements: {},
    openings: {},
  };
  rejectsProject(project, /record key must match id/);
  delete phase.construction;
  phase.review = {
    snippets: {},
    marks: {
      m: {
        id: 'm',
        target: { kind: 'geometry', id: 'g' },
        status: 'question',
        note: '',
      },
    },
  };
  rejectsProject(project, /Review source not found/);
  delete phase.review;
  for (const ids of [['missing'], ['constructor'], ['g', 'g']]) {
    phase.owned.geometries = ids;
    // The main group must not reference geometry moved to the phase.
    required(project.groups.group).geometryIds = [];
    rejectsProject(project, /Invalid takeoff ownership/);
  }
});

void test('a trusted save consumes validation once and always enforces identity and revision', async () => {
  const initial = fixture();
  let saves = 0;
  const persistence: PersistencePort = {
    save(previous, next) {
      saves++;
      let reads = 0;
      Object.defineProperty(next.sheets.s, 'assetId', {
        enumerable: true,
        get() {
          reads++;
          return 'pdf';
        },
      });
      if (saves === 1) {
        checkSave(previous, next, this);
        assert.equal(reads, 0);
        checkSave(previous, next, this);
        assert.equal(reads, 1);
      } else {
        const wrong =
          saves === 2 ? { id: 'other' } : { revision: next.revision };
        assert.throws(() => {
          checkSave({ ...previous, ...wrong }, next, this);
        }, /retain project identity and advance revision/);
        assert.equal(reads, 0);
      }
      Reflect.set(next, 'revision', 'invalid');
      assert.throws(() => {
        checkSave(previous, next, this);
      }, /project.revision/);
      return Promise.resolve();
    },
  };
  const session = new ProjectSession(initial, persistence);
  const edit = { name: 'project.rename', payload: { name: 'New name' } };
  for (const call of [edit, { name: 'history.undo' }, { name: 'history.redo' }])
    await session.dispatchWithoutProject({ ...session.observation, ...call });
  assert.equal(saves, 3);
  assert.equal(session.observation.expectedRevision, 3);
  const next = { ...initial, revision: initial.revision + 1 };
  required(next.groups.group).geometryIds.push('missing');
  assert.throws(() => {
    checkSave(initial, next);
  }, /Geometry not found/);
});

void test('a scoped edit reports its invalid group before a cross-takeoff id collision', async () => {
  const session = new ProjectSession(withPhase(), {
    save: () => Promise.reject(new Error('Unexpected save')),
  });
  const put = (geometryIds: string[]) =>
    session.dispatchWithoutProject({
      ...session.observation,
      takeoffId: 'phase',
      name: 'group.put',
      payload: { id: 'group', name: 'Phase group', geometryIds },
    });
  await assert.rejects(put(['missing']), /Geometry not found: missing/);
  await assert.rejects(put([]), /Entity belongs to another takeoff/);
  assert.equal(session.observation.expectedRevision, 0);
  assert.equal(session.project.groups.group?.name, 'Ceiling');
});

void test('storage validates a copy altered by a forwarding adapter before writing', async () => {
  let writes = 0;
  const storage = new NativeStorage(() => {
    writes++;
    throw new Error('Unexpected database write');
  });
  const session = new ProjectSession(fixture(), {
    save(previous, next) {
      Reflect.deleteProperty(next, 'standardSizes');
      return storage.save(previous, next);
    },
  });
  await assert.rejects(
    session.dispatchWithoutProject({
      ...session.observation,
      name: 'project.rename',
      payload: { name: 'Invalid copy' },
    }),
    /project.standardSizes is required/,
  );
  assert.equal(writes, 0);
  assert.equal(session.observation.expectedRevision, 0);
});
