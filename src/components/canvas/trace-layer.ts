import type { Geometry, Point } from '../../core/types';
import { paintTakeoff } from './paint';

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

interface Camera extends Point {
  zoom: number;
}
interface Size {
  width: number;
  height: number;
  dpr: number;
}
interface Style {
  selected: ReadonlySet<string>;
  colors: Record<string, string[]>;
  deductionIds: string[];
}

export function drawTraces(
  ctx: CanvasRenderingContext2D,
  items: Geometry[],
  style: Style,
  camera: Camera,
  size: Size,
  presentation?: () => void,
) {
  const pixel = 1 / camera.zoom;
  const left = -camera.x * pixel,
    top = -camera.y * pixel;
  const right = left + size.width * pixel,
    bottom = top + size.height * pixel;
  const visible = items.filter((item) => {
    // Outer count ring + selection, or a 2.5px stripe offset per extra
    // category amplified by offsetStroke's bounded miter (sqrt(8)).
    const extra = Math.max(0, (style.colors[item.id]?.length ?? 0) - 1);
    return overlaps(item, left, top, right, bottom, (11 + 8 * extra) * pixel);
  });
  paintTakeoff(ctx, visible, {
    selectedIds: style.selected,
    categoryColors: style.colors,
    deductionIds: style.deductionIds,
    unitsPerPixel: pixel,
  });
  presentation?.();
  for (const geometry of visible) {
    if (!style.selected.has(geometry.id)) continue;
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

// Only used during motion. Limit each transparent preview to 16 MiB RGBA,
// reducing resolution on large/high-DPI screens. Settled paint is always native.
export class TraceLayer {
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
    items: Geometry[],
    style: Style,
    camera: Camera,
    size: Size,
  ) {
    if (!items.length) return;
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
      drawTraces(ctx, items, style, camera, size);
      ctx.restore();
      return;
    }
    const origin = { x: camera.x + x, y: camera.y + y, zoom: camera.zoom };
    layer.scale(canvas.width / width, canvas.height / height);
    layer.translate(origin.x, origin.y);
    layer.scale(camera.zoom, camera.zoom);
    drawTraces(layer, items, style, origin, { width, height, dpr });
    this.held = { canvas, camera: origin, width, height };
    ctx.drawImage(canvas, -x, -y, width, height);
    ctx.restore();
  }
}
