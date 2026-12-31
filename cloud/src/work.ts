import { traceOverlaps } from '../../src/core/trace-overlap';
import { sameValue } from '../../src/core/merge';
import {
  changesBetween,
  type Changes,
  type RevisionChange,
} from '../../src/core/session';
import type { Project, Geometry, Sheet } from '../../src/core/types';
import type { Box, Job, ModelTask } from '../../src/cloud/jobs';
import { indexChanges } from '../../src/cloud/change-index';
import { sheetBounds } from './queries';
import { ownership } from '../../src/core/takeoffs';
import {
  fields,
  id as identifier,
  integer,
  now,
  requireThat,
  str,
  uid,
  type Actor,
  type Fields,
} from './common';
import { command, type Ledger, type Operation, type Accepted } from './ledger';
import type { Ticket } from './queue';
import { referencedTargets, dependencySignature } from './dependencies';
import { reviewCheck } from './review-check';

export interface Work {
  id: string;
  proposal?: boolean;
  ticket?: Ticket;
  owner: string;
  agent: string;
  takeoffId: string;
  sheetId?: string;
  bounds?: Box;
  /** Optional extra visual context. This never enlarges write authority. */
  viewBounds?: Box;
  scope: string;
  baseRevision: number;
  created: number;
}
export interface Address {
  projectId: string;
  workId: string;
}
/** What a submission was reviewed against: an exact live revision, the check
 * that work_review returned, or both. The check shares this field so a server
 * that predates it finds no matching revision and refuses to merge. */
export type Reviewed =
  number | { check: string; revision?: number | undefined };
export interface Submission {
  address: Address;
  operationId: string;
  revision: number;
  expectedLiveRevision?: Reviewed;
  rejectDuplicates?: boolean;
  patch: Changes;
  dependencies: {
    targets: ReturnType<typeof referencedTargets>;
    membershipGroups: string[];
    signature: string;
  };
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
export function workCursor(ledger: Ledger) {
  return ledger.kv.get<number>('work-cursor') ?? 0;
}

// A batch of N workers otherwise reads all N records for every pull and
// every wake of a coordinator. Rebuild on a cold start or cursor mismatch.
// Only successful transactions advance this in-memory copy.
const rosters = new WeakMap<
  Ledger,
  { cursor: number; items: Map<string, Work> }
>();
export function active(ledger: Ledger) {
  const cursor = workCursor(ledger);
  let roster = rosters.get(ledger);
  if (!roster || roster.cursor !== cursor) {
    const items = new Map<string, Work>();
    for (const [, work] of ledger.kv.list<Work>({ prefix: 'work:' }))
      items.set(work.id, work);
    roster = { cursor, items };
    rosters.set(ledger, roster);
  }
  // Preserve SQLite key order across eviction. A failed or competing pull
  // must not leave a partially updated ticket visible in this cache.
  return Array.from(roster.items.values(), (w) =>
    w.ticket ? { ...w, ticket: { ...w.ticket } } : w,
  ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function commitWork<T>(
  ledger: Ledger,
  actor: Actor,
  op: Operation,
  receipt: T,
  change: Work[] | string,
  accepted?: Accepted,
) {
  const cursor = workCursor(ledger);
  const save = () => {
    ledger.kv.put('work-cursor', cursor + 1);
    if (typeof change === 'string') ledger.kv.delete('work:' + change);
    else for (const work of change) ledger.kv.put('work:' + work.id, work);
  };
  const value = ledger.commit(actor, op, receipt, save, accepted);
  const roster = rosters.get(ledger);
  if (roster?.cursor === cursor) {
    if (typeof change === 'string') roster.items.delete(change);
    else for (const work of change) roster.items.set(work.id, work);
    roster.cursor++;
  }
  return value;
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
/** Compute common cuts once, on the same project version that will own the
 * assignments. Adjacent agents must never guess one another's boundaries. */
export function splitGrid(ledger: Ledger, grid: Fields): Fields[] {
  const sheetId = str(grid.sheetId, 'sheetId');
  const sheet = ledger.session.sheetInfo(sheetId);
  requireThat(sheet, 404, 'Sheet not found');
  const rows = integer(grid.rows, 'rows', 1, 32);
  const columns = integer(grid.columns, 'columns', 1, 32);
  requireThat(rows * columns <= 32, 400, 'Choose up to 32 grid cells.');
  const margin = grid.margin ?? 0;
  requireThat(
    typeof margin === 'number' && Number.isFinite(margin) && margin >= 0,
    400,
    'Use a nonnegative margin in page units.',
  );
  const area = sheetBounds(grid.bounds, sheet);
  const cuts = (start: number, length: number, n: number) =>
    Array.from({ length: n + 1 }, (_, i) =>
      i === n ? start + length : start + (length * i) / n,
    );
  const xs = cuts(area.x, area.width, columns);
  const ys = cuts(area.y, area.height, rows);
  const cells: Fields[] = [];
  for (const [r, y] of ys.slice(0, -1).entries()) {
    for (const [c, x] of xs.slice(0, -1).entries()) {
      const right = xs[c + 1],
        bottom = ys[r + 1];
      requireThat(
        right !== undefined && bottom !== undefined && right > x && bottom > y,
        400,
        'This area is too small for the requested grid.',
      );
      const bounds = { x, y, width: right - x, height: bottom - y };
      requireThat(
        x + bounds.width === right && y + bounds.height === bottom,
        400,
        'Use rounded page coordinates for this grid.',
      );
      const left = Math.max(0, x - margin),
        top = Math.max(0, y - margin);
      cells.push({
        sheetId,
        takeoffId: grid.takeoffId,
        scope: grid.scope,
        agent: 'Row ' + String(r + 1) + ' Column ' + String(c + 1),
        bounds,
        ...(margin
          ? {
              viewBounds: {
                x: left,
                y: top,
                width: Math.min(sheet.width, right + margin) - left,
                height: Math.min(sheet.height, bottom + margin) - top,
              },
            }
          : {}),
      });
    }
  }
  return cells;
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
  const sheet = sheetId ? session.sheetInfo(sheetId) : undefined;
  if (sheetId) requireThat(sheet, 404, 'Sheet not found');
  const scope = str(input.scope, 'scope', 120).replace(/\s+/g, ' ');
  requireThat(
    input.bounds === undefined || (sheet && scope !== '*'),
    400,
    'A region needs a sheetId and a named scope.',
  );
  const bounds =
    input.bounds !== undefined && sheet
      ? sheetBounds(input.bounds, sheet)
      : undefined;
  const overlap = existing.find(
    (w) =>
      w.takeoffId === takeoffId &&
      (!sheetId || !w.sheetId || w.sheetId === sheetId) &&
      (bounds && w.bounds
        ? intersects(w.bounds, bounds)
        : scope === '*' ||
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
    ...(actor.draftOnly ? { proposal: true } : {}),
    owner: actor.id,
    agent: str(input.agent, 'agent', 80),
    takeoffId,
    ...(sheetId ? { sheetId } : {}),
    ...(bounds ? { bounds } : {}),
    ...(input.viewBounds && sheet
      ? { viewBounds: sheetBounds(input.viewBounds, sheet) }
      : {}),
    scope,
    baseRevision: session.observation.expectedRevision,
    created: now(),
  };
}
/** Scope one or more new workspaces. The caller saves and queues them. */
export function allocateAll(
  ledger: Ledger,
  actor: Actor,
  plan: Fields[] | Fields,
  open: Work[],
): Work[] {
  const requests = Array.isArray(plan) ? plan : splitGrid(ledger, plan);
  requireThat(
    requests.length > 0 &&
      requests.length <= 32 &&
      open.length + requests.length <= 100,
    400,
    'Start 1 to 32 workspaces at once, up to 100 active in a project',
  );
  // Proposal grants cannot close their own workspaces. Keep one full
  // batch available for editors across all members and connections.
  if (actor.draftOnly)
    requireThat(
      open.filter((w) => w.proposal).length + requests.length <= 100 - 32,
      409,
      'Up to 68 proposals can be open in this project. Ask members to review drafts in Cloud → Agents before starting more.',
    );
  const taken = [...open];
  return requests.map((input) => {
    const work = allocate(ledger, actor, fields(input), taken);
    taken.push(work);
    return work;
  });
}
/** PDFs an edit attaches to a sheet for the first time. */
export function newSources({ changes, direction }: RevisionChange) {
  const ids = new Set<string>();
  for (const record of changes.records) {
    if (record.collection !== 'sheets') continue;
    const value = record[direction] as Sheet | undefined;
    const previous = record[direction === 'after' ? 'before' : 'after'] as
      Sheet | undefined;
    if (value && value.assetId !== previous?.assetId)
      ids.add(identifier(value.assetId, 'source ID'));
  }
  return [...ids];
}
interface Page {
  limit: number;
  offset: number;
}
export interface Quantities extends Page {
  /** Name the project, so a cloud renderer can reuse its estimate. */
  cloud?: boolean;
}
/** Check a draft against the live project without changing either. */
export async function reviewWork(
  ledger: Ledger,
  work: Work,
  proposal: Submission,
  quantities?: Quantities | null,
  recordPage?: Page | null,
) {
  const { session } = ledger;
  const live = session.accepted as Project;
  const warnings = await reviewPatch(live, work, proposal);
  const changed = await command(() =>
    session.previewChanges(proposal.patch, ledger.server?.sound()),
  );
  const offset = recordPage?.offset ?? 0;
  const { total, records } = indexChanges(
    proposal.patch,
    'after',
    offset,
    recordPage?.limit ?? 40,
  );
  requireThat(offset <= total, 400, 'Offset is past the last changed record.');
  const summary = {
    workId: work.id,
    agent: work.agent,
    scope: work.scope,
    ...(work.bounds ? { bounds: work.bounds } : {}),
    baseRevision: work.baseRevision,
    revision: proposal.revision,
    liveRevision: live.revision,
    changed,
    changedRecords: total,
    warnings,
    check: await reviewCheck(live, work, proposal, warnings),
    records,
    next: offset + records.length < total ? offset + records.length : null,
  };
  if (!quantities) return { summary, jobs: [] as Job[] };
  requireThat(
    !proposal.patch.records.some(
      (r) => r.collection === 'takeoffs' && r.id === work.takeoffId && !r.after,
    ),
    409,
    'Quantity impact requires the reviewed takeoff to still exist.',
  );
  const { cloud, ...page } = quantities;
  const task: Omit<ModelTask, 'project'> = {
    kind: 'calculate',
    takeoffId: work.takeoffId,
    command: { name: 'impact' },
    impact: proposal.patch,
    ...page,
  };
  if (cloud && !ledger.server)
    task.model = ledger.modelName(summary.liveRevision);
  const job = {
    projectId: proposal.address.projectId,
    revision: summary.liveRevision,
    takeoffId: work.takeoffId,
  };
  return ledger.server
    ? {
        summary,
        jobs: [] as Job[],
        reference: ledger.server.pin({ ...job, task }),
      }
    : { summary, jobs: [{ ...job, task: { ...task, project: live } }] };
}
/** Apply a draft to the live project. The caller commits the receipt. */
export async function mergeWork(
  ledger: Ledger,
  actor: Actor,
  work: Work,
  proposal: Submission,
): Promise<Submitted> {
  const { session } = ledger;
  const live = session.accepted as Project;
  const warnings = await reviewPatch(live, work, proposal);
  const reviewed = proposal.expectedLiveRevision;
  if (typeof reviewed === 'object')
    requireThat(
      reviewed.check === (await reviewCheck(live, work, proposal, warnings)),
      409,
      warnings.length
        ? 'This check no longer matches, and the draft has possible duplicate traces. Run work_review again.'
        : 'This check no longer matches. The draft or something it depends on changed. Run work_review again.',
      { warnings },
    );
  const merged = await command(() =>
    session.mergeChanges(proposal.patch, actor.id),
  );
  return {
    workId: work.id,
    merged,
    revision: session.observation.expectedRevision,
    changedRecords: indexChanges(proposal.patch, 'after', 0, 0).total,
    warnings,
  };
}
function intersects(a: Box, b: Box) {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}
// A long trace may cross a seam. Its bounding box center determines the
// responsible agent. The right and lower regions own an exact seam, and
// the last region also owns the edge of the paper.
function ownsTrace(area: Box, sheet: Sheet, geometry: Geometry) {
  if (geometry.sheetId !== sheet.id) return false;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const { x, y } of geometry.points) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const x = (left + right) / 2,
    y = (top + bottom) / 2;
  const endX = area.x + area.width,
    endY = area.y + area.height;
  return (
    x >= area.x &&
    y >= area.y &&
    (x < endX || (x === endX && endX === sheet.width)) &&
    (y < endY || (y === endY && endY === sheet.height))
  );
}
export function checkWorkArea(
  work: Work,
  sheet: Sheet | undefined,
  changes: Changes,
) {
  if (!work.bounds) return;
  requireThat(sheet, 409, 'The claimed sheet is unavailable.');
  const outside = new Set<string>();
  for (const row of changes.records) {
    requireThat(
      row.collection !== 'sheets',
      409,
      'A regional workspace cannot change a whole sheet.',
    );
    if (row.collection !== 'geometries') continue;
    for (const trace of [row.before, row.after])
      if (trace && !ownsTrace(work.bounds, sheet, trace as Geometry))
        outside.add(row.id);
  }
  // Name every trace so one retry can fix the whole batch.
  const [first] = outside;
  requireThat(
    first === undefined,
    409,
    'This trace belongs to another area. Check its bounding box center in page units.',
    {
      geometryId: first,
      geometryIds: [...outside].slice(0, 100),
      ...(outside.size > 100 ? { total: outside.size } : {}),
      sheetId: sheet.id,
      bounds: work.bounds,
    },
  );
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
export async function submission(
  address: Address,
  work: Work,
  operationId: string,
  base: Project,
  head: Project,
): Promise<Submission> {
  const patch = changesBetween(base, head);
  const areaSheet = work.sheetId ? base.sheets[work.sheetId] : undefined;
  checkWorkArea(work, areaSheet, patch);
  const sheets = new Set<string>();
  const recipes = new Set<string>();
  if (work.sheetId) sheets.add(work.sheetId);
  const changedTraces = new Set<string>();
  const changedGroups = new Set<string>();
  const membershipGroups: string[] = [];
  const assignedGroups = new Set<string>();
  const relatedTraces = new Set<string>();
  const changedRecipes = new Set<string>();
  for (const { collection, id, before, after } of patch.records) {
    if (collection === 'geometries') changedTraces.add(id);
    if (collection === 'recipes') changedRecipes.add(id);
    if (collection === 'groups') {
      changedGroups.add(id);
      membershipGroups.push(id);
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
    const geometry = base.geometries[trace] ?? head.geometries[trace];
    if (work.bounds && areaSheet && geometry)
      requireThat(
        ownsTrace(work.bounds, areaSheet, geometry),
        409,
        'This group or assignment changes traces outside the claimed area.',
        { geometryId: trace },
      );
    const sheet =
      base.geometries[trace]?.sheetId ?? head.geometries[trace]?.sheetId;
    if (sheet) sheets.add(sheet);
  }
  const targets = referencedTargets(base, head, work.takeoffId, patch, sheets);
  // An opening or a review mark can change a wall without changing the
  // trace. Apply the same center rule to its resolved parent geometry.
  if (work.bounds && areaSheet) {
    for (const { kind, id } of targets) {
      if (kind !== 'geometry' || changedTraces.has(id)) continue;
      const trace = base.geometries[id] ?? head.geometries[id];
      requireThat(
        trace && ownsTrace(work.bounds, areaSheet, trace),
        409,
        'A referenced trace belongs outside the claimed area.',
        { geometryId: id },
      );
    }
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
    dependencies: {
      targets,
      membershipGroups,
      signature: await dependencySignature(
        base,
        work.takeoffId,
        targets,
        membershipGroups,
      ),
    },
    groups: pickRecords(base.groups, (id) => assignedGroups.has(id)),
    traces: pickRecords(
      base.geometries,
      (id) => relatedTraces.has(id) && !changedTraces.has(id),
    ),
    sources: Object.fromEntries(
      Object.values(base.sheets)
        .filter((s) => sheets.has(s.id))
        .map((s) => [s.id, source(s)]),
    ),
    recipes: pickRecords(base.recipes, (id) => recipes.has(id)),
  };
}
/** Some records, in the order of the project. */
function pickRecords<T>(
  records: Record<string, T>,
  keep: (id: string) => boolean,
): Record<string, T> {
  const some: Record<string, T> = {};
  for (const id in records) if (keep(id)) some[id] = records[id] as T;
  return some;
}
/** Only traces of this takeoff on the proposed sheets can overlap. */
function sheetTraces(live: Project, takeoffId: string, proposed: Geometry[]) {
  const sheets = new Set(proposed.map((g) => g.sheetId));
  const owns = ownership(live, 'geometries', takeoffId);
  return pickRecords(
    live.geometries,
    (id) => sheets.has(live.geometries[id]?.sheetId ?? '') && owns(id),
  );
}
export async function reviewPatch(
  live: Project,
  work: Work,
  proposal: Submission,
) {
  requireThat(
    Object.hasOwn(live.takeoffs, work.takeoffId),
    409,
    'This takeoff was deleted',
  );
  const reviewed = proposal.expectedLiveRevision;
  const revision = typeof reviewed === 'object' ? reviewed.revision : reviewed;
  requireThat(
    revision === undefined || revision === live.revision,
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
  if (work.baseRevision !== live.revision) {
    const { targets, signature, membershipGroups } = proposal.dependencies;
    requireThat(
      (await dependencySignature(
        live,
        work.takeoffId,
        targets,
        membershipGroups,
      )) === signature,
      409,
      'A referenced wall, group, assembly, opening, or review source changed. Check its current dimensions and dependencies.',
    );
  }
  const proposed: Geometry[] = [];
  const replaced = new Set<string>();
  for (const row of proposal.patch.records) {
    if (row.collection !== 'geometries') continue;
    const before = row.before as Geometry | undefined,
      after = row.after as Geometry | undefined;
    if (
      before &&
      after &&
      before.sheetId === after.sheetId &&
      before.kind === after.kind &&
      sameValue(before.points, after.points)
    )
      continue;
    replaced.add(row.id);
    if (after) proposed.push(after);
  }
  const warnings = proposed.length
    ? traceOverlaps(
        sheetTraces(live, work.takeoffId, proposed),
        proposed,
        replaced,
        21,
      ).map(
        ({ id, other }) =>
          'Trace ' +
          id +
          ' overlaps ' +
          other +
          '. Review for double counting.',
      )
    : [];
  if (warnings.length > 20) {
    warnings.length = 20;
    warnings[19] =
      (warnings[19] ?? '') +
      ' Additional overlaps are not shown. Resolve these and review again.';
  }
  requireThat(
    !proposal.rejectDuplicates || !warnings.length,
    409,
    'Possible duplicate traces. Review this workspace.',
    { warnings },
  );
  return warnings;
}
