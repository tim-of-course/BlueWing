import type { Geometry, Point } from '../../core/types';
import { paintTakeoff } from './paint';

// Below this many corners and markers on a sheet, a full draw keeps 60 frames a
// second on a slow computer, so the canvas never leaves that path.
const LAYERED_POINTS = 1500;

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
const bounds = new WeakMap<Geometry, Bounds>();

// Accepted records are immutable. An edited vertex creates a new record.
function overlaps(
  item: Geometry,
  left: number,
  top: number,
  right: number,
  bottom: number,
  padding: number,
) {
  let box = bounds.get(item);
  if (!box) {
    box = {
      left: Infinity,
      top: Infinity,
      right: -Infinity,
      bottom: -Infinity,
    };
    for (const point of item.points) {
      box.left = Math.min(box.left, point.x);
      box.top = Math.min(box.top, point.y);
      box.right = Math.max(box.right, point.x);
      box.bottom = Math.max(box.bottom, point.y);
    }
    bounds.set(item, box);
  }
  return (
    left - box.right <= padding &&
    box.left - right <= padding &&
    top - box.bottom <= padding &&
    box.top - bottom <= padding
  );
}

export function nearTrace(item: Geometry, point: Point, radius: number) {
  return overlaps(item, point.x, point.y, point.x, point.y, radius);
}

export function needsLayers(items: Geometry[]) {
  let points = 0;
  return items.some((item) => (points += item.points.length) >= LAYERED_POINTS);
}

interface Camera extends Point {
  zoom: number;
}
interface Size {
  width: number;
  height: number;
  dpr: number;
}
interface Scene {
  items: Geometry[];
  selected: ReadonlySet<string>;
  colors: Record<string, string[]>;
  deductionIds: string[];
  layered: boolean;
}
/** Geometries are the records as they were when the drag began. */
export type Drag =
  | { kind: 'point'; geometry: Geometry }
  | { kind: 'move'; geometries: Geometry[]; dx: number; dy: number };

/** Stays the same for the whole of one drag. */
export const dragTarget = (drag: Drag | null | undefined) =>
  drag?.kind === 'move' ? drag.geometries : drag?.geometry.id;

export function draggedItems(drag: Drag): Geometry[] {
  if (drag.kind === 'point') return [drag.geometry];
  return drag.geometries.map((item) => ({
    ...item,
    points: item.points.map((p) => ({ x: p.x + drag.dx, y: p.y + drag.dy })),
  }));
}

function inView(items: Geometry[], scene: Scene, camera: Camera, size: Size) {
  if (!scene.layered) return items;
  const pixel = 1 / camera.zoom;
  const left = -camera.x * pixel,
    top = -camera.y * pixel;
  const right = left + size.width * pixel,
    bottom = top + size.height * pixel;
  return items.filter((item) => {
    // Outer count ring + selection, or a 2.5px stripe offset per extra
    // category amplified by offsetStroke's bounded miter (sqrt(8)).
    const extra = Math.max(0, (scene.colors[item.id]?.length ?? 0) - 1);
    return overlaps(item, left, top, right, bottom, (11 + 8 * extra) * pixel);
  });
}

function drawHandles(
  ctx: CanvasRenderingContext2D,
  items: Geometry[],
  selected: ReadonlySet<string>,
  pixel: number,
) {
  for (const geometry of items) {
    if (!selected.has(geometry.id)) continue;
    for (const point of geometry.points) {
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = pixel;
      ctx.fillRect(
        point.x - 3 * pixel,
        point.y - 3 * pixel,
        6 * pixel,
        6 * pixel,
      );
      ctx.strokeRect(
        point.x - 3 * pixel,
        point.y - 3 * pixel,
        6 * pixel,
        6 * pixel,
      );
    }
  }
}

/** Selection handles sit above every trace, so `handles` may name more items. */
export function drawTraces(
  ctx: CanvasRenderingContext2D,
  items: Geometry[],
  scene: Scene,
  camera: Camera,
  size: Size,
  handles = items,
  presentation?: () => void,
) {
  const pixel = 1 / camera.zoom;
  const visible = inView(items, scene, camera, size);
  paintTakeoff(ctx, visible, {
    selectedIds: scene.selected,
    categoryColors: scene.colors,
    deductionIds: scene.deductionIds,
    unitsPerPixel: pixel,
  });
  presentation?.();
  drawHandles(
    ctx,
    handles === items ? visible : inView(handles, scene, camera, size),
    scene.selected,
    pixel,
  );
}

type Paint = (
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  size: Size,
) => void;

// Limit each transparent image to 16 MiB RGBA, reducing resolution on
// large/high-DPI screens.
class TraceLayer {
  private held?: {
    canvas: HTMLCanvasElement;
    camera: Camera;
    width: number;
    height: number;
  };

  release() {
    if (this.held) this.held.canvas.width = 0;
    delete this.held;
  }

  draw(
    ctx: CanvasRenderingContext2D,
    camera: Camera,
    size: Size,
    paint: Paint,
  ) {
    ctx.save();
    ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    ctx.imageSmoothingQuality = 'low';
    if (this.held) {
      const held = this.held;
      const scale = camera.zoom / held.camera.zoom;
      const x = camera.x - held.camera.x * scale,
        y = camera.y - held.camera.y * scale;
      const width = held.width * scale,
        height = held.height * scale;
      if (
        scale <= 8 &&
        x <= 0 &&
        y <= 0 &&
        x + width >= size.width &&
        y + height >= size.height
      ) {
        ctx.drawImage(held.canvas, x, y, width, height);
        ctx.restore();
        return;
      }
    }
    const x = size.width / 4,
      y = size.height / 4;
    const width = size.width + 2 * x,
      height = size.height + 2 * y;
    const dpr = Math.min(
      size.dpr,
      Math.sqrt(4194304 / (width * height)),
      4096 / width,
      4096 / height,
    );
    const canvas = this.held?.canvas ?? document.createElement('canvas');
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    const layer = canvas.getContext('2d');
    if (!layer) {
      this.release();
      ctx.translate(camera.x, camera.y);
      ctx.scale(camera.zoom, camera.zoom);
      paint(ctx, camera, size);
      ctx.restore();
      return;
    }
    const origin = { x: camera.x + x, y: camera.y + y, zoom: camera.zoom };
    layer.scale(canvas.width / width, canvas.height / height);
    layer.translate(origin.x, origin.y);
    layer.scale(camera.zoom, camera.zoom);
    paint(layer, origin, { width, height, dpr });
    this.held = { canvas, camera: origin, width, height };
    ctx.drawImage(canvas, -x, -y, width, height);
    ctx.restore();
  }
}

/** Document order around the drag. Items between dragged ones stay below. */
function splitAtDrag({ items, selected }: Scene, drag: Drag | null) {
  const originals =
    drag?.kind === 'move' ? drag.geometries : drag ? [drag.geometry] : [];
  const present = new Set(items.map((item) => item.id));
  const dragged = originals.filter((item) => present.has(item.id));
  const ids = new Set(dragged.map((item) => item.id));
  let top = items.length - 1;
  while (top >= 0 && !ids.has(items[top]?.id ?? '')) top--;
  const isFixed = (item: Geometry) => !ids.has(item.id);
  const fixed = items.filter(isFixed);
  const above = items.slice(top + 1);
  return {
    ids,
    dragged,
    fixed,
    below: items.slice(0, top + 1).filter(isFixed),
    above,
    upper: above.length > 0 || fixed.some((item) => selected.has(item.id)),
    heavy: drag?.kind === 'move' && needsLayers(dragged),
  };
}

/** Traces of one moving view or drag. At most two images exist at a time. */
export class MovingTraces {
  private lower = new TraceLayer();
  private upper = new TraceLayer();
  private order?: ReturnType<typeof splitAtDrag>;

  release() {
    this.lower.release();
    this.upper.release();
    delete this.order;
  }

  draw(
    ctx: CanvasRenderingContext2D,
    scene: Scene,
    drag: Drag | null,
    camera: Camera,
    size: Size,
  ) {
    const order = (this.order ??= splitAtDrag(scene, drag));
    const { fixed, below, above, dragged, ids } = order;
    if (!drag || order.heavy) {
      if (fixed.length)
        this.lower.draw(ctx, camera, size, (target, view, area) => {
          drawTraces(target, fixed, scene, view, area);
        });
      if (drag?.kind !== 'move') return;
      // Too many dragged items to redraw: they move as one image, on top.
      const shifted = {
        x: camera.x + drag.dx * camera.zoom,
        y: camera.y + drag.dy * camera.zoom,
        zoom: camera.zoom,
      };
      this.upper.draw(ctx, shifted, size, (target, view, area) => {
        drawTraces(target, dragged, scene, view, area);
      });
      return;
    }
    if (below.length)
      this.lower.draw(ctx, camera, size, (target, view, area) => {
        drawTraces(target, below, scene, view, area, []);
      });
    const current = draggedItems(drag).filter((item) => ids.has(item.id));
    drawTraces(ctx, current, scene, camera, size, []);
    if (order.upper)
      this.upper.draw(ctx, camera, size, (target, view, area) => {
        drawTraces(target, above, scene, view, area, fixed);
      });
    drawTraces(ctx, [], scene, camera, size, current);
  }
}
