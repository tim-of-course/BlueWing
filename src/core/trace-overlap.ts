import type { Geometry, Point } from './types';

interface Span {
  from: number;
  to: number;
  id: string;
  proposed: boolean;
}
const coordinate = (p: Point) => String(p.x) + ',' + String(p.y);

function areaKey(points: Point[]) {
  const vertices = points.map(coordinate);
  if (vertices.length > 1 && vertices.at(-1) === vertices[0]) vertices.pop();
  // The author may have started at another corner or drawn clockwise.
  const start = vertices.reduce(
    (first, p, i) => (p < (vertices[first] ?? p) ? i : first),
    0,
  );
  const ring = [...vertices.slice(start), ...vertices.slice(0, start)];
  const reverse = [ring[0], ...ring.slice(1).reverse()];
  return [ring.join(' '), reverse.join(' ')].sort()[0];
}

/** Flag potential double counts across different traces, including coincident
 * portions of a run. Only index lines, counts and outlines touched by this
 * proposal. Units are printed-page coordinates. Shared endpoints are fine. */
export function traceOverlaps(
  existing: Record<string, Geometry>,
  proposals: Geometry[],
  replaced: Set<string>,
  limit = 20,
) {
  const matches = new Map<string, string>();
  const record = (id: string, other: string) => {
    if (id !== other && !matches.has(id) && matches.size < limit)
      matches.set(id, other);
  };
  const points = new Map<string, string>();
  const lines = new Map<string, Span[]>();
  const sheets = new Set(
    proposals.map((g) => JSON.stringify([g.sheetId, g.kind])),
  );
  const visit = (geometry: Geometry, proposed: boolean) => {
    const { id, sheetId, kind, points: vertices } = geometry;
    const prefix = JSON.stringify([sheetId, kind]);
    if (!sheets.has(prefix)) return;
    if (kind !== 'path') {
      const inspect = (value: string) => {
        const key = prefix + value;
        const previous = points.get(key);
        if (previous !== undefined) {
          if (proposed) record(id, previous);
          else record(previous, id);
        } else if (proposed) points.set(key, id);
      };
      if (kind === 'area') inspect(areaKey(vertices) ?? '');
      else for (const point of vertices) inspect(coordinate(point));
      return;
    }
    for (let i = 1; i < vertices.length; i++) {
      const a = vertices[i - 1],
        b = vertices[i];
      if (!a || !b) continue;
      const dx = b.x - a.x,
        dy = b.y - a.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 1e-6) continue;
      const horizontal = Math.abs(dx) >= Math.abs(dy);
      const slope = horizontal ? dy / dx : dx / dy;
      const offset = horizontal ? a.y - a.x * slope : a.x - a.y * slope;
      // Quantize only the lookup key to absorb roundoff when a line is
      // broken into pieces. Never adjust the stored geometry.
      const key =
        prefix +
        (horizontal ? 'x' : 'y') +
        String(Math.round(slope * 1e8)) +
        '/' +
        String(Math.round(offset * 1e6));
      let bucket = lines.get(key);
      if (!bucket) {
        if (!proposed) continue;
        bucket = [];
        lines.set(key, bucket);
      }
      const p = horizontal ? a.x : a.y,
        q = horizontal ? b.x : b.y;
      bucket.push({ id, proposed, from: Math.min(p, q), to: Math.max(p, q) });
    }
  };
  for (const g of proposals) visit(g, true);
  for (const g of Object.values(existing))
    if (!replaced.has(g.id)) visit(g, false);
  for (const spans of lines.values()) {
    if (spans.length < 2) continue;
    spans.sort((a, b) => a.from - b.from || b.to - a.to);
    let prior: Span | undefined, pending: Span | undefined;
    for (const item of spans) {
      if (item.proposed && prior && prior.to > item.from + 1e-6)
        record(item.id, prior.id);
      if (!item.proposed && pending && pending.to > item.from + 1e-6)
        record(pending.id, item.id);
      if (!prior || item.to > prior.to) prior = item;
      if (item.proposed && (!pending || item.to > pending.to)) pending = item;
    }
    if (matches.size >= limit) break;
  }
  return [...matches].map(([id, other]) => ({ id, other }));
}
