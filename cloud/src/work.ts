import { sameValue } from '../../src/core/merge';
import { changesBetween, type Changes } from '../../src/core/session';
import type { Project, Geometry, Sheet } from '../../src/core/types';
import { takeoffProject } from '../../src/core/takeoffs';
import { now, requireThat, str, uid, type Actor, type Fields } from './common';
import type { Ledger } from './ledger';

export interface Work {
  id: string;
  owner: string;
  agent: string;
  takeoffId: string;
  sheetId?: string;
  scope: string;
  baseRevision: number;
  created: number;
}
export interface Address {
  projectId: string;
  workId: string;
}
export interface Submission {
  address: Address;
  operationId: string;
  revision: number;
  expectedLiveRevision?: number;
  rejectDuplicates?: boolean;
  patch: Changes;
  sources: Record<
    string,
    Pick<
      Sheet,
      | 'assetId'
      | 'pageIndex'
      | 'width'
      | 'height'
      | 'calibration'
      | 'rotation'
      | 'pdfToPage'
    >
  >;
  recipes: Project['recipes'];
  groups: Project['groups'];
  traces: Project['geometries'];
}
export interface Submitted {
  workId: string;
  merged: boolean;
  revision: number;
  changedRecords: number;
  warnings: string[];
}
export function active(ledger: Ledger) {
  return Array.from(
    ledger.kv.list<Work>({ prefix: 'work:' }),
    ([, value]) => value,
  );
}
export function requireWork(
  ledger: Ledger,
  actor: Actor,
  workId: string,
  allowOwner = false,
) {
  const work = ledger.kv.get<Work>('work:' + workId);
  requireThat(
    work,
    404,
    'Unknown or closed workspace. Check active work and recent edits.',
  );
  requireThat(
    work.owner === actor.id || (allowOwner && actor.role === 'owner'),
    403,
    'Workspace belongs to another editor',
  );
  return work;
}
export function allocate(
  ledger: Ledger,
  actor: Actor,
  input: Fields,
  existing: Work[],
): Work {
  const session = ledger.session;
  const takeoffId = str(input.takeoffId, 'takeoffId');
  requireThat(session.hasTakeoff(takeoffId), 404, 'Takeoff not found');
  const sheetId =
    input.sheetId === undefined ? undefined : str(input.sheetId, 'sheetId');
  if (sheetId) requireThat(session.sheetInfo(sheetId), 404, 'Sheet not found');
  const scope = str(input.scope, 'scope', 120).replace(/\s+/g, ' ');
  const overlap = existing.find(
    (w) =>
      w.takeoffId === takeoffId &&
      (!sheetId || !w.sheetId || w.sheetId === sheetId) &&
      (scope === '*' ||
        w.scope === '*' ||
        scope.toLowerCase() === w.scope.toLowerCase()),
  );
  requireThat(
    !overlap,
    409,
    `Scope is already claimed by ${overlap?.agent ?? 'another agent'}.`,
  );
  return {
    id: uid(),
    owner: actor.id,
    agent: str(input.agent, 'agent', 80),
    takeoffId,
    ...(sheetId ? { sheetId } : {}),
    scope,
    baseRevision: session.observation.expectedRevision,
    created: now(),
  };
}
function source({
  assetId,
  pageIndex,
  width,
  height,
  rotation,
  pdfToPage,
  calibration,
}: Sheet) {
  return {
    assetId,
    pageIndex,
    width,
    height,
    ...(rotation !== undefined ? { rotation } : {}),
    ...(pdfToPage ? { pdfToPage } : {}),
    ...(calibration ? { calibration } : {}),
  };
}
export function submission(
  address: Address,
  work: Work,
  operationId: string,
  base: Project,
  head: Project,
): Submission {
  const patch = changesBetween(base, head);
  const sheets = new Set<string>();
  const recipes = new Set<string>();
  if (work.sheetId) sheets.add(work.sheetId);
  const changedTraces = new Set<string>();
  const changedGroups = new Set<string>();
  const assignedGroups = new Set<string>();
  const relatedTraces = new Set<string>();
  const changedRecipes = new Set<string>();
  for (const { collection, id, before, after } of patch.records) {
    if (collection === 'geometries') changedTraces.add(id);
    if (collection === 'recipes') changedRecipes.add(id);
    if (collection === 'groups') {
      changedGroups.add(id);
      const old = new Set(base.groups[id]?.geometryIds ?? []);
      const current = new Set(head.groups[id]?.geometryIds ?? []);
      for (const trace of old)
        if (!current.has(trace)) relatedTraces.add(trace);
      for (const trace of current)
        if (!old.has(trace)) relatedTraces.add(trace);
    }
    if (collection === 'sheets') sheets.add(id);
    for (const row of [before, after]) {
      if (row && 'sheetId' in row) sheets.add(row.sheetId);
      if (row && 'recipeId' in row) recipes.add(row.recipeId);
      if (row && 'groupId' in row && typeof row.groupId === 'string')
        assignedGroups.add(row.groupId);
    }
  }
  for (const project of [base, head]) {
    for (const group of Object.values(project.groups)) {
      if (group.geometryIds.some((g) => changedTraces.has(g)))
        changedGroups.add(group.id);
    }
    for (const assignment of Object.values(project.assignments)) {
      if (changedGroups.has(assignment.groupId))
        recipes.add(assignment.recipeId);
      if (changedRecipes.has(assignment.recipeId))
        assignedGroups.add(assignment.groupId);
    }
  }
  // Applying an assembly to an existing group depends on its current traces
  // even if this agent never directly modified those traces.
  for (const project of [base, head]) {
    for (const group of assignedGroups)
      for (const trace of project.groups[group]?.geometryIds ?? [])
        relatedTraces.add(trace);
  }
  for (const trace of relatedTraces) {
    const sheet =
      base.geometries[trace]?.sheetId ?? head.geometries[trace]?.sheetId;
    if (sheet) sheets.add(sheet);
  }
  if (work.sheetId)
    requireThat(
      [...sheets].every((id) => id === work.sheetId),
      409,
      'Work changes records outside its claimed sheet',
    );
  return {
    address,
    operationId,
    revision: head.revision,
    patch,
    groups: Object.fromEntries(
      Object.entries(base.groups).filter(([id]) => assignedGroups.has(id)),
    ),
    traces: Object.fromEntries(
      Object.entries(base.geometries).filter(
        ([id]) => relatedTraces.has(id) && !changedTraces.has(id),
      ),
    ),
    sources: Object.fromEntries(
      Object.values(base.sheets)
        .filter((s) => sheets.has(s.id))
        .map((s) => [s.id, source(s)]),
    ),
    recipes: Object.fromEntries(
      Object.entries(base.recipes).filter(([id]) => recipes.has(id)),
    ),
  };
}
function fingerprint(g: Geometry) {
  // Drawing the same wall in the opposite direction is still a duplicate.
  const points = g.points.map((p) => String(p.x) + ',' + String(p.y));
  return JSON.stringify([
    g.sheetId,
    g.kind,
    [points.join(' '), points.reverse().join(' ')].sort()[0],
  ]);
}
export function reviewPatch(live: Project, work: Work, proposal: Submission) {
  requireThat(
    Object.hasOwn(live.takeoffs, work.takeoffId),
    409,
    'This takeoff was deleted',
  );
  requireThat(
    proposal.expectedLiveRevision === undefined ||
      proposal.expectedLiveRevision === live.revision,
    409,
    'The live project changed since review. Review again.',
  );
  for (const [id, group] of Object.entries(proposal.groups)) {
    requireThat(
      sameValue(live.groups[id], group),
      409,
      `Group ${id} changed. Check its membership before applying the assignment.`,
    );
  }
  for (const [id, trace] of Object.entries(proposal.traces)) {
    requireThat(
      sameValue(live.geometries[id], trace),
      409,
      `Trace ${id} changed. Check the new dimensions before applying this work.`,
    );
  }
  for (const [id, previous] of Object.entries(proposal.sources)) {
    const sheet = live.sheets[id];
    requireThat(
      sheet && sameValue(previous, source(sheet)),
      409,
      `Sheet ${id} or its calibration changed. Review the current sheet before resubmitting.`,
    );
  }
  for (const [id, recipe] of Object.entries(proposal.recipes)) {
    requireThat(
      sameValue(live.recipes[id], recipe),
      409,
      `Recipe ${id} changed. Check the new definition before resubmitting.`,
    );
  }
  const added = proposal.patch.records.filter(
    (r) => r.collection === 'geometries' && !r.before && r.after,
  );
  const warnings: string[] = [];
  if (added.length) {
    const traces = new Map(
      Object.values(takeoffProject(live, work.takeoffId).geometries).map(
        (g) => [fingerprint(g), g.id],
      ),
    );
    for (const row of added) {
      const key = fingerprint(row.after as Geometry);
      const existing = traces.get(key);
      if (existing && existing !== row.id && warnings.length < 20)
        warnings.push(
          `Trace ${row.id} coincides with ${existing}. Review for double counting.`,
        );
      traces.set(key, row.id);
    }
  }
  requireThat(
    !proposal.rejectDuplicates || !warnings.length,
    409,
    'Possible duplicate traces. Review this workspace.',
    { warnings },
  );
  return warnings;
}
