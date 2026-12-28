import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import DrawingCanvas from '../../src/components/canvas/DrawingCanvas';
import { paintTakeoff } from '../../src/components/canvas/paint';
import { Application } from '../../src/app/application';
import type { WorkspaceController } from '../../src/app/contracts';
import { createWorkspace } from '../../src/app/controller';
import { prepareCanvasCapture } from '../../src/platform/canvas-capture';
import { categoryColor, matchesCategories } from '../../src/core/categories';
import { deductionGeometryIds } from '../../src/core/takeoffs';
import type { CommandCall, Geometry, Point } from '../../src/core/types';

/** The held drag, tracked from the pointer events this harness sends. */
type Held =
  | { kind: 'move'; geometries: Geometry[]; start: Point; end: Point }
  | {
      kind: 'point';
      geometry: Geometry;
      index: number;
      start: Point;
      end: Point;
    };

const app = new Application(false);
let controller!: WorkspaceController;
let dirty = false;
let held: Held | null = null;
// A refused save leaves the edit on screen after its gesture has ended.
let gripped = false;
let random = () => 0;
const [active, setActive] = createSignal(true);
const [size, setSize] = createSignal({ width: 480, height: 400 });

// A plain page image keeps PDF timing out of the comparison.
const paper = new OffscreenCanvas(64, 64);
const ink = paper.getContext('2d');
if (ink) {
  ink.fillStyle = '#f4efe2';
  ink.fillRect(0, 0, 64, 64);
}
const source = await createImageBitmap(paper);
const lease = () => ({ source, width: 64, height: 64, release: () => {} });

function Harness() {
  controller = {
    ...createWorkspace(app),
    acquireSheet: () => Promise.resolve(lease()),
    cachedSheetImage: lease,
    cachedSheetPreview: () => null,
    renderRegion: () => new Promise(() => {}),
  };
  const style = () => ({
    display: 'flex',
    width: `${String(size().width)}px`,
    height: `${String(size().height)}px`,
  });
  return (
    <>
      <div id="editor" style={style()}>
        <DrawingCanvas
          controller={controller}
          tool="select"
          active={active()}
          onError={() => {}}
          onDraftChange={(value) => {
            dirty = value;
          }}
        />
      </div>
      <div id="review" style={style()}>
        <DrawingCanvas
          controller={controller}
          tool="select"
          reviewing
          onError={() => {}}
        />
      </div>
    </>
  );
}
const root = document.getElementById('root');
if (root) render(Harness, root);

const present = <T,>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Error('Expected value');
  return value;
};
const surface = (id: 'editor' | 'review') =>
  present(document.querySelector<HTMLCanvasElement>(`#${id} canvas`));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nativeFrame = window.requestAnimationFrame.bind(window);
// Input reaches the canvas in a microtask, so its paint is the second frame.
const frames = async () => {
  for (let i = 0; i < 2; i++)
    await new Promise((resolve) => nativeFrame(resolve));
};

// A hidden tab runs no animation frames, but its timers still fire.
let hidden = false;
const waiting: (() => void)[] = [];
window.requestAnimationFrame = (callback) =>
  nativeFrame((time) => {
    if (hidden)
      waiting.push(() => {
        callback(time);
      });
    else callback(time);
  });
function showTab() {
  hidden = false;
  for (const callback of waiting.splice(0)) callback();
}

// Track every offscreen image the drawing canvases copy from.
const images = new Set<HTMLCanvasElement>();
let copies = 0;
let peak = 0;
const bytes = () =>
  [...images].reduce((sum, item) => sum + item.width * item.height * 4, 0);
const nativeDraw = Object.getOwnPropertyDescriptor(
  CanvasRenderingContext2D.prototype,
  'drawImage',
)?.value as (...args: unknown[]) => void;
CanvasRenderingContext2D.prototype.drawImage = function (
  this: CanvasRenderingContext2D,
  ...args: unknown[]
) {
  if (this.canvas.isConnected && args[0] instanceof HTMLCanvasElement) {
    images.add(args[0]);
    copies++;
    peak = Math.max(peak, bytes());
  }
  Reflect.apply(nativeDraw, this, args);
};

const view = (canvas: HTMLCanvasElement) => ({
  x: Number(canvas.dataset.cameraX),
  y: Number(canvas.dataset.cameraY),
  zoom: Number(canvas.dataset.cameraZoom),
});

/** The complete draw as it was before traces were ever kept between frames. */
function fullDraw(id: 'editor' | 'review') {
  const canvas = surface(id);
  const box = canvas.getBoundingClientRect();
  const target = document.createElement('canvas');
  target.width = canvas.width;
  target.height = canvas.height;
  const ctx = present(target.getContext('2d'));
  const dpr = window.devicePixelRatio;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0f1218';
  ctx.fillRect(0, 0, box.width, box.height);
  const project = controller.project();
  const sheet = project?.sheets[controller.activeSheetId() ?? ''];
  if (!project || !sheet) return target;
  const camera = view(canvas);
  ctx.translate(camera.x, camera.y);
  ctx.scale(camera.zoom, camera.zoom);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, sheet.width, sheet.height);
  const pixel = 1 / camera.zoom;
  const visible = controller.visibleGeometryIds();
  let items = Object.values(project.geometries).filter(
    (item) => item.sheetId === sheet.id && visible.has(item.id),
  );
  if (id === 'editor' && held && dirty) {
    const drag = held;
    const dx = drag.end.x - drag.start.x,
      dy = drag.end.y - drag.start.y;
    const moved = new Map(
      drag.kind === 'move'
        ? drag.geometries.map((item) => [
            item.id,
            {
              ...item,
              points: item.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
            },
          ])
        : [
            [
              drag.geometry.id,
              {
                ...drag.geometry,
                points: drag.geometry.points.map((p, i) =>
                  i === drag.index ? drag.end : p,
                ),
              },
            ],
          ],
    );
    items = items.map((item) => moved.get(item.id) ?? item);
  }
  const selected = new Set(controller.selection());
  const tags = controller.visibleCategoryTags();
  paintTakeoff(ctx, items, {
    selectedIds: selected,
    categoryColors: Object.fromEntries(
      Object.keys(project.geometries).map((key) => [
        key,
        (tags[key] ?? [])
          .filter((name) =>
            matchesCategories(name, controller.categoryFilter()),
          )
          .map((name) => categoryColor(project, name)),
      ]),
    ),
    deductionIds: deductionGeometryIds(project),
    unitsPerPixel: pixel,
  });
  for (const item of items) {
    if (!selected.has(item.id)) continue;
    for (const point of item.points) {
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = pixel;
      const box = [point.x - 3 * pixel, point.y - 3 * pixel] as const;
      ctx.fillRect(...box, 6 * pixel, 6 * pixel);
      ctx.strokeRect(...box, 6 * pixel, 6 * pixel);
    }
  }
  return target;
}

/** Largest channel difference from the complete draw. Zero is identical. */
function difference(id: 'editor' | 'review') {
  // Read through copies: reading a canvas directly can change how it is drawn.
  const read = (from: HTMLCanvasElement) => {
    const copy = new OffscreenCanvas(from.width, from.height);
    const ctx = present(copy.getContext('2d', { willReadFrequently: true }));
    ctx.drawImage(from, 0, 0);
    return ctx.getImageData(0, 0, from.width, from.height).data;
  };
  const actual = read(surface(id)),
    expected = read(fullDraw(id));
  let worst = 0;
  for (let i = 0; i < actual.length; i++)
    worst = Math.max(worst, Math.abs((actual[i] ?? 0) - (expected[i] ?? 0)));
  return worst;
}

function pointer(
  id: 'editor' | 'review',
  type: string,
  at: Point,
  options: PointerEventInit = {},
) {
  const box = surface(id).getBoundingClientRect();
  surface(id).dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      // Unsnapped, so the harness knows exactly where the drag is.
      shiftKey: type === 'pointermove',
      clientX: box.left + at.x,
      clientY: box.top + at.y,
      ...options,
    }),
  );
}
function wheel(id: 'editor' | 'review', deltaY: number, at: Point) {
  const box = surface(id).getBoundingClientRect();
  surface(id).dispatchEvent(
    new WheelEvent('wheel', {
      deltaY,
      clientX: box.left + at.x,
      clientY: box.top + at.y,
      bubbles: true,
      cancelable: true,
    }),
  );
}
const toPage = (at: Point): Point => {
  const camera = view(surface('editor'));
  return {
    x: (at.x - camera.x) / camera.zoom,
    y: (at.y - camera.y) / camera.zoom,
  };
};
const toScreen = (at: Point): Point => {
  const camera = view(surface('editor'));
  return { x: at.x * camera.zoom + camera.x, y: at.y * camera.zoom + camera.y };
};
const between = (low: number, high: number) => low + random() * (high - low);
const pick = <T,>(items: readonly T[]) =>
  items[Math.floor(random() * items.length)];
const somewhere = () => ({
  x: between(20, size().width - 20),
  y: between(20, size().height - 20),
});
const sheets = () =>
  Object.values(controller.project()?.sheets ?? {}).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
const shownItems = () => {
  const visible = controller.visibleGeometryIds();
  return Object.values(controller.project()?.geometries ?? {}).filter(
    (item) =>
      item.sheetId === controller.activeSheetId() && visible.has(item.id),
  );
};
const send = (commands: CommandCall[]) =>
  app.dispatch({ name: 'batch', payload: { commands }, ...app.observe() });

function items(
  sheet: { id: string; width: number; height: number },
  n: number,
) {
  return Array.from({ length: n }, (_, i): Geometry => {
    const x = between(30, sheet.width - 90),
      y = between(30, sheet.height - 90);
    const kind = pick(['path', 'path', 'area', 'count'] as const) ?? 'path';
    return {
      id: `${sheet.id}-${String(i)}`,
      name: `Item ${String(i)}`,
      sheetId: sheet.id,
      kind,
      points: Array.from({ length: kind === 'path' ? 3 : 5 }, (_, j) => ({
        x: x + 30 + 30 * Math.cos(j * 1.3),
        y: y + 30 + 30 * Math.sin(j * 1.3),
      })),
    };
  });
}

async function createProject(name: string, count: number) {
  if (controller.project()) await controller.closeProject();
  await controller.createProject(name);
  await controller.importPdfFiles([
    {
      name: 'plan.pdf',
      read: async () => ({
        name: 'plan.pdf',
        data: new Uint8Array(
          await (
            await fetch('/tests/fixtures/assessment-plan.pdf')
          ).arrayBuffer(),
        ),
      }),
    },
  ]);
  const first = present(sheets()[0]);
  await controller.duplicateSheet(first.id);
  const commands: CommandCall[] = [];
  const categories = ['Drywall hang/finish', 'Insulation'];
  for (const [index, category] of categories.entries())
    commands.push({
      name: 'recipe.put',
      payload: {
        id: `r${String(index)}`,
        name: category,
        category,
        geometryKinds: ['path', 'area', 'count'],
        inputs: [],
        outputs: [
          {
            id: 'n',
            name: 'Count',
            materialId: `m${String(index)}`,
            unit: 'ea',
            formula: '1',
            allowance: { wastePercent: 0 },
          },
        ],
      },
    });
  for (const [s, sheet] of sheets().slice(0, 2).entries()) {
    const list = items(sheet, count);
    commands.push(
      ...list.map((payload) => ({
        name: 'geometry.put',
        payload: { ...payload },
      })),
    );
    // A third of the items have no category and a third have both.
    for (const index of [0, 1]) {
      const id = `g${String(s)}${String(index)}`;
      commands.push(
        {
          name: 'group.put',
          payload: {
            id,
            name: id,
            geometryIds: list
              .filter((_, i) => i % 3 === 2 || i % 3 === index)
              .filter((_, i) => index === 0 || i % 2)
              .map((item) => item.id),
          },
        },
        {
          name: 'assignment.put',
          payload: {
            id: `a${id}`,
            groupId: id,
            recipeId: `r${String(index)}`,
            inputs: {},
            allowances: {},
          },
        },
      );
    }
  }
  await send(commands);
  // Reopening clears the history, so undo never removes these items.
  await controller.closeProject();
  const saved = controller.recentProjects().find((item) => item.name === name);
  await controller.openRecentProject(present(saved).path);
}

async function hold(kind: Held['kind']) {
  if (held || dirty) await letGo('Escape');
  const target = pick(
    shownItems().filter((item) => {
      const at = toScreen(present(item.points[0]));
      return (
        at.x > 0 && at.y > 0 && at.x < size().width && at.y < size().height
      );
    }),
  );
  if (!target) return;
  if (kind === 'move' && random() < 0.6) controller.setSelection([]);
  else
    controller.setSelection([
      target.id,
      ...shownItems()
        .filter(() => random() < 0.05)
        .map((item) => item.id),
    ]);
  await Promise.resolve();
  const corner = present(target.points[0]),
    next = present(target.points[1] ?? target.points[0]);
  const at = toScreen(
    kind === 'point' || target.kind === 'count'
      ? corner
      : { x: (corner.x + next.x) / 2, y: (corner.y + next.y) / 2 },
  );
  const start = toPage(at);
  const before = new Set(controller.selection());
  const grabbed = shownItems()
    .filter((item) => before.has(item.id))
    .map((geometry) => ({
      geometry,
      index: geometry.points.findIndex(
        (p) =>
          Math.hypot(p.x - start.x, p.y - start.y) <=
          7 / view(surface('editor')).zoom,
      ),
    }))
    .find((entry) => entry.index !== -1);
  pointer('editor', 'pointerdown', at, { buttons: 1 });
  await Promise.resolve();
  await Promise.resolve();
  const ids = new Set(controller.selection());
  if (grabbed) held = { kind: 'point', ...grabbed, start, end: start };
  else if (ids.size)
    held = {
      kind: 'move',
      geometries: shownItems().filter((item) => ids.has(item.id)),
      start,
      end: start,
    };
  else pointer('editor', 'pointerup', at);
  gripped = held !== null;
}
async function drag() {
  if (!held || !gripped) return;
  for (let i = 0; i < 3; i++) {
    const at = somewhere();
    held.end = toPage(at);
    pointer('editor', 'pointermove', at, { buttons: 1 });
    if (random() < 0.7) await frames();
  }
}
async function letGo(how: 'up' | 'Escape' | 'pointercancel' | 'lost') {
  gripped = false;
  if (how === 'up' && held) pointer('editor', 'pointerup', toScreen(held.end));
  else if (how === 'lost')
    surface('editor').dispatchEvent(
      new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }),
    );
  else if (how === 'pointercancel')
    pointer('editor', 'pointercancel', { x: 0, y: 0 });
  // An unsaved edit stays on screen after a conflict until it is cancelled.
  if (how === 'Escape')
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }),
    );
  for (let i = 0; i < 100 && controller.busy(); i++) await pause(5);
  await pause(0);
  if (!dirty) held = null;
}
async function pan(id: 'editor' | 'review') {
  if (id === 'editor' && (held || dirty)) return;
  const button = id === 'editor' ? { button: 1, buttons: 4 } : { buttons: 1 };
  let at = somewhere();
  pointer(id, 'pointerdown', at, button);
  for (let i = 0; i < 4; i++) {
    at = { x: at.x + between(-60, 60), y: at.y + between(-60, 60) };
    pointer(id, 'pointermove', at, button);
    await frames();
  }
  const end = random();
  if (end < 0.2)
    surface(id).dispatchEvent(
      new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }),
    );
  pointer(id, 'pointerup', at, button);
}

const actions: Record<string, () => unknown> = {
  wheel: async () => {
    const at = somewhere(),
      delta = between(-400, 400);
    for (let i = 0; i < 3; i++) {
      wheel(pick(['editor', 'review'] as const) ?? 'editor', delta, at);
      if (random() < 0.7) await frames();
    }
  },
  fit: () =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '0',
        ctrlKey: true,
        cancelable: true,
      }),
    ),
  pan: () => pan('editor'),
  panReview: () => pan('review'),
  pinch: async () => {
    const touch = { pointerType: 'touch', buttons: 1 };
    const a = somewhere(),
      b = somewhere();
    pointer('review', 'pointerdown', a, { ...touch, pointerId: 11 });
    pointer('review', 'pointerdown', b, { ...touch, pointerId: 12 });
    for (let i = 0; i < 4; i++) {
      b.x += between(-30, 30);
      b.y += between(-30, 30);
      pointer('review', 'pointermove', b, { ...touch, pointerId: 12 });
      await frames();
    }
    pointer('review', 'pointerup', b, { ...touch, pointerId: 12 });
    pointer(
      'review',
      'pointerup',
      { x: a.x + 9, y: a.y },
      { ...touch, pointerId: 11 },
    );
  },
  corner: async () => {
    await hold('point');
    await drag();
  },
  item: async () => {
    await hold('move');
    await drag();
  },
  drag,
  drop: () => letGo('up'),
  escape: () => letGo('Escape'),
  cancel: () => letGo('pointercancel'),
  lostCapture: () => letGo('lost'),
  sheet: async () => {
    const list = sheets().slice(0, 2);
    for (let i = 0; i < 3; i++) {
      controller.setActiveSheetId(pick(list)?.id ?? null);
      if (random() < 0.5) await frames();
    }
  },
  select: () => {
    controller.setSelection(
      shownItems()
        .filter(() => random() < 0.2)
        .map((item) => item.id),
    );
  },
  hideGroup: () => {
    const sheetId = controller.activeSheetId();
    const group = pick(Object.keys(controller.project()?.groups ?? {}));
    if (sheetId && group)
      controller.setGroupVisible(
        group,
        sheetId,
        !controller.isGroupVisible(group, sheetId),
      );
  },
  hideSheet: () => {
    const id = controller.activeSheetId();
    if (id) controller.setSheetVisible(id, !controller.isSheetVisible(id));
  },
  category: () => {
    controller.setCategoryFilter(pick([undefined, ['Insulation'], [null]]));
  },
  undo: async () => {
    if (controller.canUndo()) await controller.undo().catch(() => {});
  },
  redo: async () => {
    if (controller.canRedo()) await controller.redo().catch(() => {});
  },
  agent: async () => {
    const targets = shownItems().filter(() => random() < 0.02);
    const [first, ...rest] = targets;
    if (!first) return;
    await send([
      { name: 'geometry.delete', payload: { id: first.id } },
      ...rest.map((item) => ({
        name: 'geometry.put',
        payload: {
          ...item,
          points: item.points.map((p) => ({ x: p.x + 5, y: p.y * 0.95 })),
        },
      })),
    ]);
  },
  agentWhilePanning: () => Promise.all([pan('editor'), actions.agent?.()]),
  calibrate: () =>
    send([
      {
        name: 'sheet.scale',
        payload: {
          id: controller.activeSheetId(),
          paper: { value: between(0.1, 1), unit: 'in' },
          real: { value: 1, unit: 'ft' },
        },
      },
    ]),
  align: () =>
    send([
      {
        name: 'construction.alignment.put',
        payload: {
          sheetId: controller.activeSheetId(),
          offset: { x: between(-9, 9), y: between(-9, 9) },
          rotation: random(),
        },
      },
    ]),
  project: async () => {
    const other = controller
      .recentProjects()
      .find((item) => item.name !== controller.project()?.name);
    if (other && !dirty) await controller.openRecentProject(other.path);
  },
  // Whole output pixels at every ratio: a fractional edge column keeps some of
  // the previous frame in any full draw.
  resize: () => {
    setSize({
      width: 4 * Math.round(between(95, 155)),
      height: 4 * Math.round(between(75, 115)),
    });
  },
  // Moving a window between screens reports the ratio along with a new size.
  pixelRatio: () => {
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      value: pick([1, 1.25, 2]),
    });
    setSize((old) => ({ width: old.width + 4, height: old.height }));
  },
  hide: async () => {
    setActive(false);
    await frames();
    setActive(true);
  },
  hiddenTab: async () => {
    hidden = true;
    wheel('editor', 90, somewhere());
    await pause(random() < 0.5 ? 0 : 150);
    wheel('editor', -50, somewhere());
    showTab();
  },
  capture: () => {
    wheel('editor', 70, somewhere());
    prepareCanvasCapture(surface('editor'));
  },
};

// Hidden items add up over a long run and would leave no crowded sheet.
function showEverything() {
  controller.setCategoryFilter(undefined);
  for (const sheet of sheets()) {
    controller.setSheetVisible(sheet.id, true);
    for (const group of Object.keys(controller.project()?.groups ?? {}))
      controller.setGroupVisible(group, sheet.id, true);
  }
}

async function setup(count: number, seed: number) {
  let state = seed;
  random = () =>
    (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 2 ** 32;
  localStorage.clear();
  await createProject('One', count);
  await createProject('Two', count);
  for (const id of ['editor', 'review'] as const) {
    surface(id).setPointerCapture = () => {};
    surface(id).hasPointerCapture = () => false;
  }
  await pause(200);
  await frames();
}

Object.assign(window, {
  /** Run mixed actions and compare after each pause, or after every action. */
  async traceSequences(
    count: number,
    seed: number,
    steps: number,
    moving: boolean,
  ) {
    await setup(count, seed);
    const failures: string[] = [];
    const ran: Record<string, number> = {};
    let compared = 0;
    let dragging = 0;
    let unreleased = 0;
    const names = Object.keys(actions);
    for (let step = 0; step < steps; step++) {
      const chosen = Array.from(
        { length: moving ? 1 : 1 + Math.floor(random() * 4) },
        () => pick(names) ?? 'wheel',
      );
      if (random() < 0.7) showEverything();
      for (const name of chosen) {
        await actions[name]?.();
        ran[name] = (ran[name] ?? 0) + 1;
      }
      for (let i = 0; i < 100 && controller.busy(); i++) await pause(5);
      await pause(0);
      if (!dirty && held) {
        // The gesture may be armed without having moved yet.
        pointer('editor', 'pointercancel', { x: 0, y: 0 });
        held = null;
      }
      if (!moving) await pause(250);
      await frames();
      if (held) dragging++;
      if (!moving && bytes()) unreleased++;
      for (const id of ['editor', 'review'] as const) {
        compared++;
        const worst = difference(id);
        if (worst)
          failures.push(
            `${String(step)} ${id} ${chosen.join('+')} differs by ${String(worst)}`,
          );
      }
    }
    return { failures, ran, compared, dragging, unreleased, copies, peak };
  },
  /** Wheel, then leave the sheet while its moving images are still held. */
  async traceSwitches(count: number, switches: number) {
    await setup(count, 5);
    const [a, b] = sheets();
    for (let i = 0; i < switches; i++) {
      wheel('editor', i % 4 < 2 ? 40 : -40, { x: 200, y: 200 });
      wheel('review', i % 4 < 2 ? 40 : -40, { x: 200, y: 200 });
      await frames();
      controller.setActiveSheetId((i % 2 ? a : b)?.id ?? null);
      await frames();
    }
    const created = images.size;
    // A large, sharp screen reaches the size limit of each image.
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      value: 2,
    });
    setSize({ width: 1200, height: 900 });
    await frames();
    for (let i = 0; i < 4; i++) {
      wheel('editor', 40, { x: 200, y: 200 });
      wheel('review', 40, { x: 200, y: 200 });
      await frames();
    }
    await pause(200);
    await frames();
    return { created, copies, peak, left: bytes() };
  },
  /** Compare during the drag itself, at native resolution. */
  async traceDrags(count: number, drags: number) {
    await setup(count, 9);
    let worst = 0;
    let tried = 0;
    for (let i = 0; i < drags; i++) {
      controller.setSelection([]);
      await frames();
      const target = present(shownItems()[i * 7]);
      // The other selected item must keep its handles above the dragged one.
      controller.setSelection([target.id, present(shownItems()[i * 5 + 1]).id]);
      await frames();
      const at = toScreen(present(target.points[0]));
      held = {
        kind: 'point',
        geometry: target,
        index: 0,
        start: toPage(at),
        end: toPage(at),
      };
      pointer('editor', 'pointerdown', at, { buttons: 1 });
      for (let move = 1; move < 4; move++) {
        const next = { x: at.x + move * 9, y: at.y + move * 6 };
        held.end = toPage(next);
        pointer('editor', 'pointermove', next, { buttons: 1 });
        await frames();
      }
      await Promise.resolve();
      tried++;
      worst = Math.max(worst, difference('editor'));
      await letGo('Escape');
    }
    return { worst, tried, copies, created: images.size };
  },
});
document.body.dataset.ready = 'true';
