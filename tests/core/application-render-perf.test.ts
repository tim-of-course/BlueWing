import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Application } from '../../src/app/application';
import { ProjectSession } from '../../src/core/session';
import type { ConstructionScene } from '../../src/three/scene';
import { importFixture } from '../fixtures/quantity-project';

const hadDocument = Object.hasOwn(globalThis, 'document');
const previousDocument: unknown = Reflect.get(globalThis, 'document');

beforeEach(() => {
  // Canvas, PNG encoding and the browser download link are not under test.
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      createElement: () => ({
        width: 1600,
        height: 1000,
        getContext: () => null,
        toBlob: (done: (blob: Blob) => void) => {
          done(new Blob([new Uint8Array([137, 80, 78, 71])]));
        },
        click() {},
      }),
    },
  });
});
afterEach(() => {
  if (hadDocument)
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: previousDocument,
    });
  else Reflect.deleteProperty(globalThis, 'document');
});

function fixture() {
  const project = importFixture();
  project.construction = {
    openings: {},
    placements: {},
    headers: {},
    levels: { ground: { id: 'ground', name: 'Ground floor', elevation: 0 } },
  };
  const app = new Application(false);
  app.session = new ProjectSession(project, { save: () => Promise.resolve() });
  const scenes: ConstructionScene[] = [];
  let disposed = 0;
  // Stand in for the shared WebGL snapshot, which compares scenes by identity.
  const attachRenderer = () =>
    Reflect.set(app, 'constructionRenderer', {
      render: (_canvas: unknown, scene: ConstructionScene) => {
        scenes.push(scene);
      },
      dispose: () => {
        disposed++;
      },
    });
  attachRenderer();
  const render = async (payload: object = {}, envelope: object = {}) => {
    await app.dispatch({
      name: 'construction.render',
      payload: { path: 'model.png', ...payload },
      origin: 'ui',
      ...envelope,
    });
    const scene = scenes.at(-1);
    assert.ok(scene);
    return scene;
  };
  return { app, render, attachRenderer, disposed: () => disposed };
}

void test('camera, size and display changes reuse the prepared 3D scene', async () => {
  const { render } = fixture();
  const scene = await render();
  for (const payload of [
    { view: 'top' },
    { view: 'front', displayMode: 'xray' },
    { azimuth: 0.4, elevation: -0.2, displayMode: 'framing' },
    { zoom: 3, target: { x: 1, y: 2, z: 3 }, span: 12 },
    { width: 640, height: 480 },
  ])
    assert.equal(await render(payload), scene, JSON.stringify(payload));
});

void test('each scene filter alone prepares a fresh scene and repeats reuse it', async () => {
  const { render } = fixture();
  for (const payload of [
    { sheetIds: ['s'] },
    { sheetIds: [] },
    { alignment: 'none' },
    { categories: [null] },
    { categories: [] },
    { categories: ['Acoustical ceilings'] },
    { levelId: 'ground' },
    { geometryIds: ['g'] },
    { materialId: 'tee' },
    { role: 'tee' },
  ]) {
    const unfiltered = await render();
    const scene = await render(payload);
    assert.notEqual(scene, unfiltered, JSON.stringify(payload));
    assert.equal(
      await render({ ...payload, view: 'left' }),
      scene,
      JSON.stringify(payload),
    );
  }
});

void test('revisions, takeoffs and branches never share a cached scene', async () => {
  const { app, render } = fixture();
  const live = await render();
  await app.dispatch({
    name: 'project.rename',
    payload: { name: 'Renamed' },
    ...app.observe(),
  });
  const renamed = await render();
  assert.notEqual(renamed, live);
  assert.equal(await render({ view: 'top' }), renamed);

  await app.dispatch({
    name: 'takeoff.create',
    payload: { id: 'co', name: 'Change order', kind: 'change-order' },
    ...app.observe(),
  });
  const main = await render();
  const changeOrder = await render({}, { takeoffId: 'co' });
  assert.notEqual(changeOrder, main);
  assert.notEqual(await render(), changeOrder);

  const { projectId } = app.observe();
  await app.dispatch({
    name: 'branch.start',
    payload: { name: 'agent-1' },
    ...app.observe(),
  });
  const liveAgain = await render();
  const branch = await render({}, { branch: 'agent-1', projectId });
  assert.notEqual(branch, liveAgain);
  assert.equal(
    await render({ view: 'back' }, { branch: 'agent-1', projectId }),
    branch,
  );
  assert.notEqual(await render(), branch);
});

void test('closing the viewer or project releases the cached scene', async () => {
  const { app, render, attachRenderer, disposed } = fixture();
  const scene = await render();
  app.disposeConstructionRenderer();
  assert.equal(disposed(), 1);
  assert.equal(Reflect.get(app, 'constructionScene'), null);

  attachRenderer();
  const rebuilt = await render();
  assert.notEqual(rebuilt, scene);
  assert.equal(await render({ view: 'top' }), rebuilt);
  Object.assign(app.storage, { close: () => Promise.resolve() });
  await app.dispatch({ name: 'project.close', ...app.observe() });
  assert.equal(app.session, null);
  assert.equal(disposed(), 2);
  assert.equal(Reflect.get(app, 'constructionScene'), null);
});
