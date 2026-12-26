import { ShapeUtils, Vector2, Vector3 } from 'three';
import type { Point3, SceneFace } from './scene';
const vector = (p: Point3) => new Vector3(p.x, p.y, p.z);

/** Triangulate in the face's own plane, preserving concave boundaries and original IDs. */
export function triangulateFace(face: SceneFace): number[][] {
  const points = face.points;
  const origin = points[0];
  if (!origin || points.length < 3) return [];
  const normal = new Vector3();
  for (let i = 1; i + 1 < points.length; i++) {
    const a = points[i],
      b = points[i + 1];
    if (!a || !b) continue;
    normal.add(
      new Vector3().crossVectors(
        vector(a).sub(vector(origin)),
        vector(b).sub(vector(origin)),
      ),
    );
  }
  if (normal.lengthSq() < 1.16e-18) return [];
  normal.normalize();
  const reference =
    Math.abs(normal.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
  const u = reference.cross(normal).normalize();
  const v = new Vector3().crossVectors(normal, u);
  return ShapeUtils.triangulateShape(
    points.map((p) => {
      const delta = vector(p).sub(vector(origin));
      return new Vector2(delta.dot(u), delta.dot(v));
    }),
    [],
  );
}
