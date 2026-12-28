import type { Assignment, Point, Project } from './types';
import { resolveConstruction } from './applied-assemblies';
import type { ConstructionData, Wall } from './construction-types';
import type { WallSheet } from './face-ordering';
import type { StandardSizes } from './standard-sizes';

export interface SourceReference {
  kind: 'geometry' | 'wall' | 'opening' | 'assembly' | 'header' | 'ceiling';
  id: string;
}
export interface PlanSnippet {
  id: string;
  name: string;
  sheetId: string;
  bounds: { x: number; y: number; width: number; height: number };
  sources: SourceReference[];
  geometryIds: string[];
  annotations: { points: Point[]; label: string; color: string }[];
  note: string;
}
export interface ReviewMark {
  id: string;
  target: SourceReference;
  status: 'needs-review' | 'question' | 'reviewed';
  note: string;
  fingerprint?: string;
}
export interface ReviewData {
  snippets: Record<string, PlanSnippet>;
  marks: Record<string, ReviewMark>;
}
export const emptyReview = (): ReviewData => ({ snippets: {}, marks: {} });

export function sourceEntity(
  project: Project,
  source: SourceReference,
  construction?: ConstructionData,
): unknown {
  switch (source.kind) {
    case 'geometry':
      return project.geometries[source.id];
    case 'assembly':
      return project.recipes[source.id];
    case 'wall':
      return (construction ?? resolveConstruction(project)).walls[source.id];
    case 'opening':
      return (construction ?? resolveConstruction(project)).openings[source.id];
    case 'header':
      return (construction ?? resolveConstruction(project)).headers[source.id];
    case 'ceiling':
      return (construction ?? resolveConstruction(project)).ceilings[source.id];
  }
}

/**
 * Canonical text makes review invalidation exact and independent of object key
 * order. Many targets share assemblies, assignments and settings, so one reader
 * writes each object once. Use a reader only while its project cannot change.
 */
function canonicalReader() {
  const texts = new Map<object, string>();
  const seen = new Set<object>();
  const orders: { keys: string[]; sorted: { key: string; label: string }[] }[] =
    [];
  // Records have few distinct shapes, so sort the keys of each shape once.
  const orderedKeys = (value: object) => {
    const keys = Object.keys(value);
    let order = orders.find(
      (known) =>
        known.keys.length === keys.length &&
        known.keys.every((key, index) => key === keys[index]),
    );
    if (!order) {
      order = {
        keys,
        sorted: [...keys]
          .sort((a, b) => a.localeCompare(b))
          .map((key, index) => ({
            key,
            label: `${index ? ',' : ''}${JSON.stringify(key)}:`,
          })),
      };
      // Records keyed by authored names could have any number of shapes.
      if (orders.length < 50) orders.push(order);
    }
    return order.sorted;
  };
  const write = (value: unknown): string => {
    if (!value || typeof value !== 'object')
      return value === undefined ? 'null' : JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(write).join(',')}]`;
    let result = '{';
    for (const { key, label } of orderedKeys(value))
      result += label + write(Reflect.get(value, key));
    return result + '}';
  };
  const text = (value: unknown): string => {
    if (!value || typeof value !== 'object') return write(value);
    let result = texts.get(value);
    if (result === undefined) texts.set(value, (result = write(value)));
    return result;
  };
  const list = (items: unknown[]) => `[${items.map(text).join(',')}]`;
  /** Same as `list(items) === saved`, without building a text per target. */
  const matches = (items: unknown[], saved: string | undefined): boolean => {
    if (saved === undefined) return false;
    let at = 0;
    const next = (part: string) => {
      // V8 compares slices in bulk, but startsWith one character at a time.
      const start = at;
      at += part.length;
      return saved.slice(start, at) === part;
    };
    const nextItem = (item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        return next(text(item));
      // Only records that several targets use are worth a text of their own.
      if (seen.has(item)) return next(text(item));
      seen.add(item);
      if (!next('{')) return false;
      for (const { key, label } of orderedKeys(item))
        if (!next(label) || !next(text(Reflect.get(item, key)))) return false;
      return next('}');
    };
    if (!next('[')) return false;
    let from = at;
    for (const [index, item] of items.entries()) {
      if (index && !next(',')) return false;
      // A reviewed wall is listed as the target and again as a dependency.
      if (index && item === items[index - 1]) {
        if (!next(saved.slice(from, at - 1))) return false;
      } else {
        from = at;
        if (!nextItem(item)) return false;
      }
    }
    return next(']') && at === saved.length;
  };
  return { list, matches };
}
const byId = <T extends { id: string }>(
  records: Record<string, T> | undefined,
): T[] => Object.values(records ?? {}).sort((a, b) => a.id.localeCompare(b.id));

function byReference<T>(items: T[], reference: (item: T) => string) {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const key = reference(item);
    const bucket = result.get(key) ?? [];
    bucket.push(item);
    result.set(key, bucket);
  }
  return result;
}

const sourceKey = (source: SourceReference) => `${source.kind}:${source.id}`;

function indexSnippets(snippets: PlanSnippet[]) {
  if (!snippets.length) return () => [];
  const positions = new Map<string, number[]>();
  for (const [position, snippet] of snippets.entries())
    for (const source of snippet.sources) {
      const key = sourceKey(source);
      const bucket = positions.get(key) ?? [];
      bucket.push(position);
      positions.set(key, bucket);
    }
  return (sources: SourceReference[]) => {
    // A snippet can match several dependencies. Emit it once in global byId order.
    const matches = new Set<number>();
    for (const key of new Set(sources.map(sourceKey)))
      for (const position of positions.get(key) ?? []) matches.add(position);
    return [...matches].sort((a, b) => a - b).map((i) => snippets[i]);
  };
}

function prepareReview(project: Project, construction: ConstructionData) {
  let evidence: ReturnType<typeof indexSnippets> | undefined;
  let studLengths: number[] | undefined;
  const sheets = new Map<string, StandardSizes['sheets']>();
  const assignments = new Map<string, Assignment[]>();
  for (const assignment of byId(project.assignments))
    for (const id of new Set(
      project.groups[assignment.groupId]?.geometryIds ?? [],
    )) {
      const bucket = assignments.get(id) ?? [];
      bucket.push(assignment);
      assignments.set(id, bucket);
    }
  const placements = new Map<string, ConstructionData['placements'][string]>();
  for (const placement of Object.values(construction.placements))
    if (!placements.has(placement.sheetId))
      placements.set(placement.sheetId, placement);
  return {
    assignments,
    placements,
    openings: byReference(
      byId(construction.openings),
      (opening) => opening.wallId,
    ),
    walls: byReference(
      Object.values(construction.walls),
      (wall) => wall.geometryId,
    ),
    ceilings: byReference(
      Object.values(construction.ceilings),
      (ceiling) => ceiling.geometryId,
    ),
    // Positions keep global material order in the canonical dependency text.
    materials: byReference(
      [...Object.values(construction.materials ?? {}).entries()],
      ([, material]) => material.geometryId,
    ),
    canonical: canonicalReader(),
    studLengths: () =>
      (studLengths ??= [...project.standardSizes.studLengths].sort(
        (a, b) => a - b,
      )),
    sheetsFor(board: WallSheet) {
      const width = board.width ?? 4;
      const length =
        board.hangDirection === 'horizontal' ? (board.length ?? 12) : undefined;
      const key = `${String(width)}x${String(length)}`;
      let found = sheets.get(key);
      if (!found) {
        found = project.standardSizes.sheets.filter(
          (sheet) =>
            sheet.width === width &&
            (length === undefined || sheet.length === length),
        );
        sheets.set(key, found);
      }
      return found;
    },
    snippetsFor(sources: SourceReference[]) {
      evidence ??= indexSnippets(byId(project.review?.snippets));
      return evidence(sources);
    },
  };
}

/** Use the same dependency graph for many targets at one fixed revision. */
export function reviewDependencies(
  project: Project,
  construction = resolveConstruction(project, 'read'),
) {
  const prepared = prepareReview(project, construction);
  return (target: SourceReference) =>
    sourceEntity(project, target, construction)
      ? prepared.canonical.list(
          dependencies(project, target, construction, prepared),
        )
      : null;
}

export function reviewFingerprint(
  project: Project,
  target: SourceReference,
  construction: ConstructionData = resolveConstruction(project, 'read'),
): string {
  const prepared = prepareReview(project, construction);
  return prepared.canonical.list(
    dependencies(project, target, construction, prepared),
  );
}

/** Everything a review depends on, in the order of its saved fingerprint. */
function dependencies(
  project: Project,
  target: SourceReference,
  construction: ConstructionData,
  prepared: ReturnType<typeof prepareReview>,
): unknown[] {
  const entity = sourceEntity(project, target, construction);
  if (!entity) throw new Error('Review source no longer exists');
  const geometryIds = new Set<string>();
  const sources: SourceReference[] = [target];
  const levels = new Set<string>();
  const related: unknown[] = [entity];
  const sizes = project.standardSizes;
  const includeWallStock = (wall: Wall): void => {
    if (wall.stud.stockLength === undefined)
      related.push(project.allowSpecialOrderStuds, sizes.specialOrderMinimum);
    if (
      wall.stud.stockLength === undefined ||
      (wall.kickers?.enabled &&
        wall.kickers.cutLength !== undefined &&
        wall.kickers.member.stockLength === undefined)
    )
      related.push(prepared.studLengths());
    if (wall.track.stockLength === undefined)
      related.push(Math.min(...sizes.trackLengths));
    for (const finish of wall.finishes ?? []) {
      const board = finish.board;
      if (board) related.push(prepared.sheetsFor(board));
      if (finish.battProduct !== undefined)
        related.push(
          sizes.batts.find((batt) => batt.name === finish.battProduct)
            ?.coverage ?? finish.packageSize,
        );
    }
  };
  const includeCeilingStock = (
    ceiling: ConstructionData['ceilings'][string],
  ): void => {
    const board = ceiling.board;
    if (board && !ceiling.grid)
      related.push(
        sizes.sheets.some(
          (sheet) =>
            sheet.width === (board.width ?? 4) &&
            sheet.length === (board.length ?? 12),
        ),
      );
  };
  const includedWalls = new Set<string>();
  const includedOpeningTraces = new Set<string>();
  const includeWall = (id: string): void => {
    if (includedWalls.has(id)) return;
    const wall = construction.walls[id];
    if (!wall) return;
    includedWalls.add(id);
    related.push(wall);
    sources.push({ kind: 'wall', id });
    if (wall.levelId) levels.add(wall.levelId);
    for (const condition of wall.conditions ?? [])
      if (condition.ownerWallId && condition.ownerWallId !== id)
        includeWall(condition.ownerWallId);
    geometryIds.add(wall.geometryId);
    for (const opening of prepared.openings.get(id) ?? []) {
      related.push(opening);
      sources.push({ kind: 'opening', id: opening.id });
      if (opening.headerId) {
        related.push(construction.headers[opening.headerId]);
        sources.push({ kind: 'header', id: opening.headerId });
      }
    }
    // Finishes subtract openings from all wall applications on the trace.
    if (wall.finishes?.length && !includedOpeningTraces.has(wall.geometryId)) {
      includedOpeningTraces.add(wall.geometryId);
      for (const other of prepared.walls.get(wall.geometryId) ?? [])
        if (prepared.openings.has(other.id)) includeWall(other.id);
    }
  };
  const includeReviewedWall = (id: string): void => {
    includeWall(id);
    const wall = construction.walls[id];
    if (wall) includeWallStock(wall);
  };
  if (target.kind === 'wall') includeReviewedWall(target.id);
  if (target.kind === 'opening') {
    const opening = construction.openings[target.id];
    if (opening) includeReviewedWall(opening.wallId);
  }
  if (target.kind === 'geometry') {
    geometryIds.add(target.id);
    for (const wall of prepared.walls.get(target.id) ?? [])
      includeReviewedWall(wall.id);
    for (const ceiling of prepared.ceilings.get(target.id) ?? []) {
      related.push(ceiling);
      includeCeilingStock(ceiling);
    }
  }
  if (target.kind === 'ceiling') {
    const ceiling = construction.ceilings[target.id];
    if (ceiling) {
      geometryIds.add(ceiling.geometryId);
      includeCeilingStock(ceiling);
    }
  }
  for (const id of geometryIds)
    for (const ceiling of prepared.ceilings.get(id) ?? [])
      if (ceiling.levelId) levels.add(ceiling.levelId);
  for (const [, material] of [...geometryIds]
    .flatMap((id) => prepared.materials.get(id) ?? [])
    .sort(([a], [b]) => a - b)) {
    related.push(material);
    if (material.levelId) levels.add(material.levelId);
  }
  for (const geometryId of [...geometryIds].sort()) {
    sources.push({ kind: 'geometry', id: geometryId });
    const geometry = project.geometries[geometryId];
    related.push(geometry);
    if (geometry) {
      const sheet = project.sheets[geometry.sheetId];
      related.push(
        sheet?.calibration,
        prepared.placements.get(geometry.sheetId),
      );
    }
    for (const assignment of prepared.assignments.get(geometryId) ?? []) {
      related.push(
        {
          ...assignment,
          geometryInputs: assignment.geometryInputs?.[geometryId],
          geometryDetails: assignment.geometryDetails?.[geometryId],
        },
        project.recipes[assignment.recipeId],
      );
      sources.push({ kind: 'assembly', id: assignment.recipeId });
    }
  }
  // Elevations affect member position even when wall dimensions are unchanged.
  for (const id of [...levels].sort()) related.push(construction.levels[id]);
  related.push(...prepared.snippetsFor(sources));
  return related;
}

export function reviewStatus(
  project: Project,
  mark: ReviewMark,
  construction: ConstructionData = resolveConstruction(project),
): ReviewMark['status'] | 'changed' | 'missing' {
  return status(project, mark, construction);
}

function status(
  project: Project,
  mark: ReviewMark,
  construction: ConstructionData,
  prepared = prepareReview(project, construction),
): ReviewMark['status'] | 'changed' | 'missing' {
  if (!sourceEntity(project, mark.target, construction)) return 'missing';
  if (mark.status !== 'reviewed') return mark.status;
  return prepared.canonical.matches(
    dependencies(project, mark.target, construction, prepared),
    mark.fingerprint,
  )
    ? 'reviewed'
    : 'changed';
}

export function inspectReview(project: Project) {
  const construction = resolveConstruction(project, 'read');
  const prepared = prepareReview(project, construction);
  const marks = Object.values(project.review?.marks ?? {}).map((mark) => ({
    ...mark,
    effectiveStatus: status(project, mark, construction, prepared),
  }));
  const targets: SourceReference[] = [
    ...Object.keys(construction.walls).map((id) => ({
      kind: 'wall' as const,
      id,
    })),
    ...Object.keys(construction.openings).map((id) => ({
      kind: 'opening' as const,
      id,
    })),
    ...Object.keys(construction.ceilings).map((id) => ({
      kind: 'ceiling' as const,
      id,
    })),
    ...Object.keys(project.geometries)
      .filter((id) => !prepared.walls.has(id) && !prepared.ceilings.has(id))
      .map((id) => ({ kind: 'geometry' as const, id })),
  ];
  const marked = new Set(
    marks.map((mark) => `${mark.target.kind}:${mark.target.id}`),
  );
  const unreviewed = targets.filter(
    (target) => !marked.has(`${target.kind}:${target.id}`),
  );
  return {
    marks,
    unreviewed,
    snippets: Object.values(project.review?.snippets ?? {}),
    complete:
      !unreviewed.length &&
      marks.every((mark) => mark.effectiveStatus === 'reviewed'),
  };
}

export function validateReview(
  project: Project,
  review: ReviewData,
  construction = resolveConstruction(project, 'read'),
): void {
  for (const [id, snippet] of Object.entries(review.snippets)) {
    if (id !== snippet.id || !snippet.name.trim())
      throw new Error('Snippet needs an id and name');
    const sheet = project.sheets[snippet.sheetId];
    const b = snippet.bounds;
    if (
      !sheet ||
      b.x < 0 ||
      b.y < 0 ||
      b.width <= 0 ||
      b.height <= 0 ||
      b.x + b.width > sheet.width + 1e-8 ||
      b.y + b.height > sheet.height + 1e-8
    )
      throw new Error('Snippet bounds must fit its sheet');
    for (const geometryId of snippet.geometryIds)
      if (project.geometries[geometryId]?.sheetId !== snippet.sheetId)
        throw new Error('Snippet highlights must belong to its sheet');
    for (const annotation of snippet.annotations) {
      if (!/^#[0-9a-f]{6}$/i.test(annotation.color))
        throw new Error('Annotation color must be a six-digit hex color');
      if (
        !annotation.points.length ||
        annotation.points.some(
          (p) =>
            p.x < b.x ||
            p.y < b.y ||
            p.x > b.x + b.width ||
            p.y > b.y + b.height,
        )
      )
        throw new Error('Annotation points must fit the snippet');
    }
    for (const source of snippet.sources)
      if (!sourceEntity(project, source, construction))
        throw new Error('Snippet source not found');
  }
  const targets = new Set<string>();
  for (const [id, mark] of Object.entries(review.marks)) {
    if (id !== mark.id) throw new Error('Review mark id mismatch');
    const key = `${mark.target.kind}:${mark.target.id}`;
    if (targets.has(key))
      throw new Error('A source may have only one review mark');
    targets.add(key);
    if (!sourceEntity(project, mark.target, construction))
      throw new Error('Review source not found');
  }
}

/** Explicit deletes prune references in the same undoable command. */
export function pruneReview(project: Project): void {
  if (!project.review) return;
  const construction = resolveConstruction(project);
  for (const [id, snippet] of Object.entries(project.review.snippets)) {
    if (!project.sheets[snippet.sheetId]) {
      Reflect.deleteProperty(project.review.snippets, id);
      continue;
    }
    snippet.geometryIds = snippet.geometryIds.filter(
      (id) => project.geometries[id],
    );
    snippet.sources = snippet.sources.filter((source) =>
      sourceEntity(project, source, construction),
    );
  }
  for (const [id, mark] of Object.entries(project.review.marks))
    if (!sourceEntity(project, mark.target, construction))
      Reflect.deleteProperty(project.review.marks, id);
}
