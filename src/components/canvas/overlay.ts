import type { Overlay } from '../../cloud/jobs';
import { paintTakeoff } from './paint';
import { paintAnnotation } from './annotations';

/** Plan and overlay share the same page transform on all rendering hosts. */
export function paintOverlay(
  context: CanvasRenderingContext2D,
  scene: Overlay,
  scale: number,
) {
  if (scene.geometries.length)
    paintTakeoff(context, scene.geometries, {
      deductionIds: scene.deductions,
      categoryColors: scene.colors,
      unitsPerPixel: 1 / scale,
    });
  if (scene.highlights.length)
    paintTakeoff(context, scene.highlights, {
      colors: Object.fromEntries(
        scene.highlights.map((g) => [g.id, '#f59e0b']),
      ),
      deductionIds: scene.deductions,
      unitsPerPixel: 2 / scale,
    });
  for (const annotation of scene.annotations)
    paintAnnotation(context, annotation, 1 / scale);
}
