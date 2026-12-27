import { type ProjectSession } from '../core/session';
import { takeoffProject } from '../core/takeoffs';
import { triangulateFace } from '../three/faces';
import {
  cameraAxes,
  constructionSceneContext,
  fitCamera,
  memberFaces,
  prepareConstructionScene,
  surfaceFaces,
  viewPresets,
  type Point3,
  type SceneFace,
  type SceneSource,
} from '../three/scene';
import type { ModelTask, ConstructionOptions } from './jobs';
import { packModelImage } from './model-packet';

type Encoder = (
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
) => Promise<Uint8Array>;
type ScreenPoint = Point3;
const square = [
  [0, 1, 2],
  [0, 2, 3],
];

/** All source coordinates, transforms and filters come from the editor's
 * construction scene. This small depth buffer needs no GPU or browser. */
export function drawModel(
  task: ModelTask,
  session: ProjectSession,
  options: ConstructionOptions,
) {
  const report = session.calculationFor(task.takeoffId);
  const view = takeoffProject(task.project, task.takeoffId);
  const prepared = prepareConstructionScene(
    constructionSceneContext(view),
    report.model,
    options,
  );
  const { scene } = prepared;
  const { width, height, selectedPieceId } = options;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 128 ||
    height < 128 ||
    width > 2048 ||
    height > 2048
  )
    throw new Error('Model frame must be 128 through 2048 pixels on each axis');
  const surfaces = options.displayMode === 'framing' ? [] : scene.surfaces;
  if (!scene.members.length && !surfaces.length)
    throw new Error(
      'No modeled objects in this view. Check geometry IDs, filters and construction diagnostics.',
    );
  if (scene.members.length + surfaces.length > 30_000)
    throw new Error(
      'Narrow this view to 30,000 modeled objects with sheetIds, geometryIds, materialId or role.',
    );
  const focus = new Set(options.focusIds);
  if (selectedPieceId && !scene.members.some((m) => m.id === selectedPieceId))
    throw new Error('Selected piece is outside the visible model.');
  if (
    focus.size &&
    ![...scene.members, ...surfaces].some((s) => focus.has(s.geometryId))
  )
    throw new Error('No focused traces in this view.');
  const preset = viewPresets[options.preset];
  const orientation = {
    yaw: options.yaw ?? preset.yaw,
    pitch: options.pitch ?? preset.pitch,
    zoom: 1,
  };
  const camera = {
    ...fitCamera(scene, orientation, options.focusIds, selectedPieceId),
    zoom: options.zoom ?? 1,
  };
  const { direction, right, up } = cameraAxes(camera);
  const scale = (Math.min(width, height) * camera.zoom) / camera.span;
  const project = (p: Point3): ScreenPoint => {
    const x = p.x - camera.target.x,
      y = p.y - camera.target.y,
      z = p.z - camera.target.z;
    return {
      x: width / 2 + scale * (x * right.x + y * right.y + z * right.z),
      y: height / 2 - scale * (x * up.x + y * up.y + z * up.z),
      z: x * direction.x + y * direction.y + z * direction.z,
    };
  };
  const pixels = new Uint8ClampedArray(width * height * 4);
  const depth = new Float32Array(width * height).fill(-Infinity);
  const owner = new Int32Array(width * height);
  const sources: SceneSource[] = [];
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 237;
    pixels[i + 1] = 241;
    pixels[i + 2] = 245;
    pixels[i + 3] = 255;
  }
  let budget = 60_000_000;
  // Scan-convert between edges at pixel centers and interpolate camera depth.
  // This avoids visiting an entire bounding box for long diagonal tracks.
  function triangle(
    a: ScreenPoint,
    b: ScreenPoint,
    c: ScreenPoint,
    shade: number,
    hatched: boolean,
  ) {
    if (a.y > b.y) [a, b] = [b, a];
    if (b.y > c.y) [b, c] = [c, b];
    if (a.y > b.y) [a, b] = [b, a];
    const y0 = Math.max(0, Math.ceil(a.y - 0.5)),
      y1 = Math.min(height, Math.ceil(c.y - 0.5));
    const r = (shade >> 16) & 255,
      g = (shade >> 8) & 255,
      blue = shade & 255;
    budget -= Math.max(0, y1 - y0);
    for (let y = y0; y < y1; y++) {
      const py = y + 0.5;
      const p = py < b.y ? a : b,
        q = py < b.y ? b : c;
      const t = (py - a.y) / (c.y - a.y),
        u = (py - p.y) / (q.y - p.y);
      let left = a.x + (c.x - a.x) * t,
        rightEdge = p.x + (q.x - p.x) * u;
      let near = a.z + (c.z - a.z) * t,
        far = p.z + (q.z - p.z) * u;
      if (left > rightEdge) {
        [left, rightEdge] = [rightEdge, left];
        [near, far] = [far, near];
      }
      const first = Math.max(0, Math.ceil(left - 0.5)),
        end = Math.min(width, Math.ceil(rightEdge - 0.5));
      if (first >= end) continue;
      budget -= end - first;
      if (budget < 0)
        throw new Error(
          'Model view too dense. Reduce resolution or restrict the visible objects.',
        );
      const dz = (far - near) / (rightEdge - left);
      let z = near + (first + 0.5 - left) * dz;
      for (let x = first; x < end; x++, z += dz) {
        const index = y * width + x;
        if (
          z < (depth[index] ?? -Infinity) ||
          (hatched && (x + height - y) % 10 > 5)
        )
          continue;
        depth[index] = z;
        owner[index] = sources.length;
        const i = index * 4;
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = blue;
      }
    }
  }
  function paint(face: SceneFace) {
    const projected = face.points.map(project);
    const color =
      face.source.id === selectedPieceId
        ? '#ffbd66'
        : focus.has(face.source.geometryId)
          ? '#69a9e7'
          : (face.source.color ?? '#71889a');
    const rgb = Number.parseInt(color.slice(1), 16);
    for (const [i, j, k] of face.surface ? triangulateFace(face) : square) {
      if (i === undefined || j === undefined || k === undefined) continue;
      const a = projected[i],
        b = projected[j],
        c = projected[k];
      if (!a || !b || !c) continue;
      const dx = b.x - a.x,
        dy = b.y - a.y,
        dz = (b.z - a.z) * scale;
      const ex = c.x - a.x,
        ey = c.y - a.y,
        ez = (c.z - a.z) * scale;
      const nx = dy * ez - dz * ey,
        ny = dz * ex - dx * ez,
        nz = dx * ey - dy * ex;
      if (Math.abs(nz) < 1e-7) continue;
      const light =
        0.58 +
        (0.52 * Math.abs(-0.38 * nx - 0.76 * ny + 0.52 * nz)) /
          Math.hypot(nx, ny, nz);
      const channel = (n: number) =>
        Math.min(255, Math.round(12 + ((rgb >> n) & 255) * light));
      triangle(
        a,
        b,
        c,
        (channel(16) << 16) | (channel(8) << 8) | channel(0),
        face.source.direction === 'deduct',
      );
    }
  }
  for (const member of scene.members) {
    sources.push(member);
    for (const face of memberFaces(member)) paint(face);
  }
  for (const surface of surfaces) {
    sources.push(surface);
    for (const face of surfaceFaces(surface)) paint(face);
  }
  // Mark real object boundaries, not triangulation edges. Capture visible
  // source extents for follow-up calls without exposing the full model.
  const boxes = new Map<
    string,
    {
      geometryId: string;
      left: number;
      top: number;
      right: number;
      bottom: number;
    }
  >();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const tag = owner[index];
      if (!tag) continue;
      if (
        (x > 0 && tag !== owner[index - 1]) ||
        (y > 0 && tag !== owner[index - width])
      ) {
        for (let n = index * 4; n < index * 4 + 3; n++)
          pixels[n] = (pixels[n] ?? 0) * 0.68;
      }
      const id = sources[tag - 1]?.geometryId;
      if (!id) continue;
      const box = boxes.get(id);
      if (box) {
        box.left = Math.min(box.left, x);
        box.top = Math.min(box.top, y);
        box.right = Math.max(box.right, x);
        box.bottom = Math.max(box.bottom, y);
      } else
        boxes.set(id, { geometryId: id, left: x, top: y, right: x, bottom: y });
    }
  const metadata = {
    width,
    height,
    camera,
    modelUnits: 'ft',
    pixelsPerFoot: scale,
    axes: { right, up, towardCamera: direction },
    sheetIds: prepared.sheetIds.slice(0, 100),
    sheetCount: prepared.sheetIds.length,
    alignment: prepared.alignment,
    displayMode: options.displayMode ?? 'solid',
    members: scene.members.length,
    surfaces: surfaces.length,
    complete: report.model.complete,
    diagnosticCount: report.model.diagnostics.length,
    visibleTraces: boxes.size,
    visiblePixelBounds: [...boxes.values()].slice(0, 50),
  };
  return { metadata, pixels };
}

export async function renderModel(
  task: ModelTask,
  session: ProjectSession,
  options: ConstructionOptions,
  encode: Encoder,
) {
  const { metadata, pixels } = drawModel(task, session, options);
  const png = await encode(pixels, metadata.width, metadata.height);
  return packModelImage(metadata, png);
}
