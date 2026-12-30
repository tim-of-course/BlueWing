import {
  type Box,
  type Job,
  type ModelBase,
  type ModelReference,
  type ModelUpdate,
  type ConstructionOptions,
  frame,
  overlayReader,
} from '../../src/cloud/jobs';
import type { SharedPlan } from '../../src/cloud/protocol';
import { survey } from '../../src/cloud/survey';
import type { ProjectSession } from '../../src/core/session';
import { measureGeometry } from '../../src/core/geometry';
import { titleBlockRegion } from '../../src/pdf/page-text';
import { required } from '../../src/core/takeoffs';
import type { Sheet, Project, Point, CommandCall } from '../../src/core/types';
import { fields, integer, requireThat, str, type Fields } from './common';
import { command, type Ledger } from './ledger';
import type { Work } from './work';

export const collections = [
  'sheets',
  'geometries',
  'annotations',
  'groups',
  'recipes',
  'assignments',
  'openings',
  'headers',
  'levels',
  'placements',
  'snippets',
  'marks',
] as const;
export const modelCommands = [
  'totals',
  'outputs',
  'pieces',
  'surfaces',
  'purchases',
  'surfacePurchases',
  'diagnostics',
  'coverage',
  'preview',
] as const;
export const readCommands = [
  'annotation.inspect',
  'notes.read',
  'notes.search',
  'project.sizes.inspect',
  'review.inspect',
];

export function sheetBounds(input: unknown, sheet: Sheet): Box {
  if (input === undefined)
    return { x: 0, y: 0, width: sheet.width, height: sheet.height };
  const { x, y, width, height } = fields(input);
  requireThat(
    typeof x === 'number' &&
      typeof y === 'number' &&
      typeof width === 'number' &&
      typeof height === 'number' &&
      x >= 0 &&
      y >= 0 &&
      width > 0 &&
      height > 0 &&
      x + width > x &&
      y + height > y &&
      Number.isFinite(4096 / Math.max(width, height)) &&
      x + width <= sheet.width &&
      y + height <= sheet.height,
    400,
    'Bounds must fit the sheet in page units, 72 per inch',
  );
  return { x, y, width, height };
}
function intersects(points: Point[], bounds: Box) {
  return !(
    points.every((p) => p.x < bounds.x) ||
    points.every((p) => p.x > bounds.x + bounds.width) ||
    points.every((p) => p.y < bounds.y) ||
    points.every((p) => p.y > bounds.y + bounds.height)
  );
}
function context(session: ProjectSession, args: Fields) {
  const takeoffId =
    args.takeoffId === undefined
      ? session.mainTakeoffId
      : str(args.takeoffId, 'takeoffId');
  requireThat(session.hasTakeoff(takeoffId), 404, 'Takeoff not found');
  const { projectId, expectedRevision: revision } = session.observation;
  if (args.revision !== undefined)
    requireThat(
      args.revision === revision,
      409,
      `Requested snapshot is stale. Current revision is ${String(revision)}.`,
    );
  return { projectId, takeoffId, revision };
}
function page(args: Fields) {
  const offset = integer(args.offset ?? 0, 'offset');
  const limit = integer(args.limit ?? 50, 'limit', 1, 150);
  return { offset, limit };
}
function sheetFor(session: ProjectSession, args: Fields) {
  const sheet = session.sheetInfo(str(args.sheetId, 'sheetId'));
  requireThat(sheet, 404, 'Sheet not found');
  return sheet;
}
function orderedSheets(session: ProjectSession) {
  return session
    .sheetIndex()
    .sort(
      (a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}
function records(view: Project, collection: string): { id: string }[] {
  const data: Record<string, Record<string, { id: string }>> = {
    sheets: view.sheets,
    geometries: view.geometries,
    annotations: view.annotations,
    groups: view.groups,
    recipes: view.recipes,
    assignments: view.assignments,
    openings: {},
    headers: {},
    levels: {},
    placements: {},
    snippets: {},
    marks: {},
    ...view.construction,
    ...view.review,
  };
  requireThat(
    Object.hasOwn(data, collection),
    400,
    'Unknown or empty record type',
  );
  return Object.values(data[collection] ?? {});
}
export async function query(ledger: Ledger, args: Fields): Promise<unknown> {
  const session = ledger.session;
  const info = context(session, args);
  if (args.name) {
    const name = str(args.name, 'read command');
    requireThat(readCommands.includes(name), 400, 'Unsupported read command');
    const result = await command(() =>
      session.dispatchWithoutProject({
        ...session.observation,
        name,
        payload: args.payload,
        takeoffId: info.takeoffId,
      }),
    );
    return { ...info, data: result.data };
  }
  const view = ledger.readTakeoff(info.takeoffId);
  const { offset, limit } = page(args);
  if (!args.collection) {
    const sheets = orderedSheets(session);
    const counts = Object.fromEntries(
      collections.map((k) => [k, records(view, k).length]),
    );
    return {
      ...info,
      name: view.name,
      takeoffs: Object.values(view.takeoffs).map(({ id, name, kind }) => ({
        id,
        name,
        kind,
      })),
      counts,
      sheets: sheets
        .slice(offset, offset + limit)
        .map(({ id }) => required(view.sheets[id]))
        .map(({ id, name, width, height, calibration }) => ({
          id,
          name,
          width,
          height,
          calibration,
        })),
      units:
        'Top-left page coordinates, y down, 72 units per printed inch. Real lengths in decimal feet.',
      next: offset + limit < sheets.length ? offset + limit : null,
    };
  }
  const collection = str(args.collection, 'collection');
  const list = records(view, collection);
  const groupId =
    args.groupId === undefined ? undefined : str(args.groupId, 'groupId');
  const group =
    groupId && Object.hasOwn(view.groups, groupId)
      ? view.groups[groupId]
      : undefined;
  if (groupId) {
    requireThat(
      collection === 'geometries',
      400,
      'Use groupId with the geometries collection.',
    );
    requireThat(group, 404, 'Group not found');
  }
  const members = group ? new Set(group.geometryIds) : undefined;
  const filter = args.search
    ? str(args.search, 'search').toLowerCase()
    : undefined;
  const sheet = args.sheetId ? sheetFor(session, args) : undefined;
  requireThat(!args.bounds || sheet, 400, 'Pass sheetId with bounds');
  const bounds =
    sheet && args.bounds ? sheetBounds(args.bounds, sheet) : undefined;
  const ids = args.ids;
  requireThat(
    ids === undefined || (Array.isArray(ids) && ids.length <= 150),
    400,
    'Pass up to 150 IDs',
  );
  const selected = list.filter((record) => {
    if (ids && !ids.includes(record.id)) return false;
    if (members && !members.has(record.id)) return false;
    if (
      sheet &&
      (collection === 'sheets'
        ? record.id !== sheet.id
        : !('sheetId' in record) || record.sheetId !== sheet.id)
    )
      return false;
    if (
      bounds &&
      (!('points' in record) ||
        !Array.isArray(record.points) ||
        !intersects(record.points as Point[], bounds))
    )
      return false;
    return !filter || JSON.stringify(record).toLowerCase().includes(filter);
  });
  // Bound the actual payload, even if a single framing group references
  // thousands of traces. Pagination is by delivered records.
  const output: unknown[] = [];
  let size = 0;
  for (const row of selected.slice(offset, offset + limit)) {
    let entry: unknown = row;
    if (collection === 'groups') {
      const item = view.groups[row.id];
      if (item) {
        const { geometryIds, ...description } = item;
        entry =
          geometryIds.length > 64
            ? {
                ...description,
                geometryCount: geometryIds.length,
                members: { collection: 'geometries', groupId: item.id },
              }
            : { ...item, geometryCount: geometryIds.length };
      }
    } else if (collection === 'geometries') {
      const geometry = view.geometries[row.id];
      if (geometry) {
        const { points, ...description } = geometry;
        const pointOffset = integer(args.pointOffset ?? 0, 'pointOffset');
        const page = points.slice(pointOffset, pointOffset + 500);
        entry = {
          ...description,
          measurement: measureGeometry(view, geometry),
          pointCount: points.length,
          points: page,
          ...(pointOffset + page.length < points.length
            ? { nextPointOffset: pointOffset + page.length }
            : {}),
        };
      }
    }
    size += JSON.stringify(entry).length;
    if (size > 92_000 && output.length) break;
    output.push(entry);
  }
  const next = offset + output.length;
  return {
    ...info,
    collection,
    total: selected.length,
    records: output,
    next: next < selected.length ? next : null,
  };
}
export function planView(session: ProjectSession, args: Fields): SharedPlan {
  const info = context(session, args);
  const sheet = sheetFor(session, args);
  const bounds = sheetBounds(args.bounds, sheet);
  const { width, height } = frame(
    bounds,
    integer(args.maxDimension ?? 1536, 'maxDimension', 64, 4096),
  );
  const mode = args.mode ?? 'plan';
  requireThat(
    mode === 'plan' || mode === 'combined' || mode === 'takeoff',
    400,
    'Use plan, combined or takeoff',
  );
  const highlightIds = args.highlightIds as string[] | undefined;
  const categories = args.categories as (string | null)[] | undefined;
  return {
    ...info,
    frame: { width, height },
    view: {
      kind: 'plan',
      sheetId: sheet.id,
      bounds,
      mode,
      ...(highlightIds ? { highlightIds } : {}),
      ...(categories ? { categories } : {}),
    },
    annotations: [],
    ...(args.caption ? { caption: str(args.caption, 'caption', 240) } : {}),
  };
}
function modelRequest(
  session: ProjectSession,
  args: Fields,
): Omit<ModelUpdate, 'from' | 'changes'> {
  const info = context(session, args);
  const name = str(args.name, 'calculation');
  if (name === 'construction.render') {
    const render = args.render as ConstructionOptions;
    if (render.sheetIds)
      requireThat(
        render.sheetIds.every((id) => session.sheetInfo(id)),
        404,
        'Sheet not found',
      );
    return {
      ...info,
      task: {
        kind: 'calculate',
        takeoffId: info.takeoffId,
        command: { name },
        offset: 0,
        limit: 1,
        render,
      },
    };
  }
  requireThat(
    modelCommands.some((v) => v === name),
    400,
    'Unknown calculation',
  );
  const call: CommandCall = { name };
  if (name === 'preview') {
    requireThat(
      !args.filter && !args.detail,
      400,
      'Preview returns all changes and diagnostics. Use offset to read more.',
    );
    requireThat(
      Array.isArray(args.commands) &&
        args.commands.length > 0 &&
        args.commands.length <= 300,
      400,
      'Provide 1 to 300 commands for preview',
    );
    call.payload = { commands: args.commands };
  }
  if (args.detail)
    requireThat(
      args.revision !== undefined,
      400,
      'Pin revision when reading an indexed detail.',
    );
  return {
    ...info,
    task: {
      kind: 'calculate',
      takeoffId: info.takeoffId,
      command: call,
      ...page(args),
      ...(args.detail
        ? { detail: args.detail as { index: number; field: string } }
        : {}),
      ...(args.filter ? { filter: args.filter as Record<string, string> } : {}),
    },
  };
}

// Drop the category index with its detached takeoff view. No cached pixels
// or query results are shared between callers.
const overlays = new WeakMap<Project, ReturnType<typeof overlayReader>>();
function overlayFor(view: Project) {
  let read = overlays.get(view);
  if (!read) {
    read = overlayReader(view);
    overlays.set(view, read);
  }
  return read;
}

/** One bounded context for estimating a detail. The takeoff records stay
 * separate from the cacheable PDF text and vector data. */
function inspectRegion(ledger: Ledger, args: Fields): Job[] {
  const job = prepareOne(ledger, { ...args, kind: 'lines' });
  const { task, takeoffId } = job;
  requireThat(task.kind === 'lines', 400, 'Invalid detail');
  task.includeText = true;
  const { sheet, bounds } = task;
  const view = ledger.readTakeoff(takeoffId);
  const matches = Object.values(view.geometries).filter(
    (g) => g.sheetId === sheet.id && intersects(g.points, bounds),
  );
  const traces = matches.slice(0, 16).map((g) => ({
    id: g.id,
    name: g.name.slice(0, 160),
    kind: g.kind,
    pointCount: g.points.length,
    points: g.points.slice(0, 8),
    measurement: measureGeometry(view, g),
  }));
  const ids = new Set(traces.map((g) => g.id));
  const groups = Object.values(view.groups).filter((g) =>
    g.geometryIds.some((id) => ids.has(id)),
  );
  const visibleGroups = groups.slice(0, 16).map((g) => ({
    id: g.id,
    name: g.name.slice(0, 160),
    traces: g.geometryIds.filter((id) => ids.has(id)),
  }));
  const groupIds = new Set(visibleGroups.map((g) => g.id));
  const uses = Object.values(view.assignments).filter((a) =>
    groupIds.has(a.groupId),
  );
  job.inspection = {
    sheetName: sheet.name,
    width: sheet.width,
    height: sheet.height,
    bounds,
    calibration: sheet.calibration ?? null,
    traces,
    traceCount: matches.length,
    groups: visibleGroups,
    groupCount: groups.length,
    assignments: uses.slice(0, 24).map((a) => ({
      id: a.id,
      groupId: a.groupId,
      recipeId: a.recipeId,
      recipe: view.recipes[a.recipeId]?.name.slice(0, 160),
      direction: a.direction ?? 'add',
    })),
    more:
      matches.length > traces.length ||
      groups.length > visibleGroups.length ||
      uses.length > 24 ||
      traces.some((g) => g.pointCount > g.points.length),
    coordinates:
      'Page units from top left, y down. project_read takes this sheetId and bounds for complete traces.',
  };
  const jobs = [job];
  if (args.maxDimension !== undefined || args.maxImageBytes !== undefined) {
    const readers = new Map<string, ReturnType<typeof overlayReader>>();
    if (args.mode !== 'plan' || args.highlightIds || args.showSheetAnnotations)
      readers.set(takeoffId, overlayFor(view));
    jobs.push(
      prepareOne(
        ledger,
        { ...args, kind: 'image', mode: args.mode ?? 'combined' },
        readers,
      ),
    );
  }
  return jobs;
}

function imageEncoding(args: Fields) {
  if (args.maxImageBytes !== undefined)
    return {
      jpegQuality: integer(args.jpegQuality ?? 82, 'jpegQuality', 50, 95),
      maxImageBytes: integer(
        args.maxImageBytes,
        'maxImageBytes',
        16384,
        8000000,
      ),
    };
  return args.jpegQuality === undefined
    ? {}
    : { jpegQuality: integer(args.jpegQuality, 'jpegQuality', 50, 95) };
}

/** A fan-out often starts with a plan inspection in every untouched draft.
 * Prepare the job from the already open project only while it is still the
 * exact base. No mutable session or full project crosses the room boundary. */
export function initialPlan(ledger: Ledger, work: Work, args: Fields) {
  if (
    ledger.revision !== work.baseRevision ||
    args.kind === 'calculate' ||
    (args.revision !== undefined && args.revision !== 0) ||
    !ledger.canShareView
  )
    return;
  const jobs = prepare(ledger, {
    ...args,
    takeoffId: work.takeoffId,
    revision: work.baseRevision,
  });
  if (!Array.isArray(jobs)) return;
  // These fresh job packets belong to the caller's draft. Its first
  // revision is zero regardless of the revision number in the live room.
  for (const job of jobs) job.revision = 0;
  return jobs;
}

/** Page through an estimate the renderer may still have open. */
export async function estimateReference(
  ledger: Ledger,
  args: Fields,
): Promise<ModelReference | undefined> {
  if (
    args.kind !== 'calculate' ||
    args.compute !== 'cloud' ||
    args.name === 'preview' ||
    args.name === 'construction.render'
  )
    return;
  const job = modelRequest(ledger.session, args);
  const model = await ledger.estimateModel(job.revision, job.takeoffId);
  return model ? { ...job, model } : undefined;
}

/** Resolve the whole batch against one observation. Renders can outlive a later commit. */
export function prepare(
  ledger: Ledger,
  args: Fields,
  from?: ModelBase,
  work?: Work,
): Job[] | ModelUpdate | { reference: ModelReference } {
  const session = ledger.session;
  if (args.kind === 'inspect') return inspectRegion(ledger, args);
  if (args.kind === 'survey') {
    const info = context(session, args);
    requireThat(
      Array.isArray(args.regions) &&
        args.regions.length >= 2 &&
        args.regions.length <= 16,
      400,
      'Choose 2 to 16 regions from one PDF.',
    );
    const regions = args.regions.map((row: unknown) => {
      const item = fields(row);
      const sheet = sheetFor(session, item);
      requireThat(
        !args.titleBlocks || item.bounds === undefined,
        400,
        'Choose titleBlocks or individual bounds.',
      );
      return {
        sheet,
        bounds: args.titleBlocks
          ? titleBlockRegion(sheet)
          : sheetBounds(item.bounds, sheet),
      };
    });
    const grid = survey(
      regions,
      integer(args.maxDimension ?? 1800, 'maxDimension', 512, 3072),
      args.columns === undefined
        ? undefined
        : integer(args.columns, 'columns', 1, regions.length),
    );
    const first = grid.tiles[0];
    requireThat(
      first && regions.every((r) => r.sheet.assetId === first.sheet.assetId),
      400,
      'Choose regions from one PDF. Group sheets by assetId.',
    );
    return [
      {
        ...info,
        task: {
          kind: 'image',
          mode: 'plan',
          sheet: first.sheet,
          bounds: first.bounds,
          dimension: first.dimension,
          survey: grid,
          ...imageEncoding(args),
        },
      },
    ];
  }
  if (args.kind === 'calculate') {
    const job = modelRequest(session, args);
    if (from) {
      const after =
        from.workId === (work?.id ?? '')
          ? from.revision
          : work && !from.workId && work.baseRevision === from.revision
            ? 0
            : undefined;
      if (after !== undefined) {
        const changes = ledger.modelChanges(after, from.compact);
        if (changes)
          return {
            ...job,
            from,
            changes,
            ...(ledger.server ? { large: true as const } : {}),
          };
      }
    }
    if (ledger.server) return { reference: ledger.server.pin(job) };
    if (args.compute === 'cloud')
      ledger.sentEstimate(job.revision, job.takeoffId);
    return [{ ...job, task: { ...job.task, project: session.project } }];
  }
  if (args.kind === 'search') {
    const sheets = orderedSheets(session);
    const offset = integer(args.offset ?? 0, 'offset');
    const limit = integer(args.limit ?? 12, 'limit', 1, 32);
    requireThat(
      offset < sheets.length,
      400,
      sheets.length ? 'Offset is past the last sheet.' : 'No sheets to search.',
    );
    return sheets.slice(offset, offset + limit).map(({ id }, i) => ({
      ...prepareOne(ledger, { ...args, kind: 'text', sheetId: id }),
      ...(i === 0 ? { searchPage: { offset, total: sheets.length } } : {}),
    }));
  }
  const readers = new Map<string, ReturnType<typeof overlayReader>>();
  if (Array.isArray(args.regions))
    return args.regions.map((region: unknown) =>
      prepareOne(ledger, { ...args, ...fields(region) }, readers),
    );
  if (Array.isArray(args.sheetIds))
    return args.sheetIds.map((sheetId: unknown) =>
      prepareOne(ledger, { ...args, sheetId }),
    );
  return [prepareOne(ledger, args)];
}
function prepareOne(
  ledger: Ledger,
  args: Fields,
  readers?: Map<string, ReturnType<typeof overlayReader>>,
): Job {
  const session = ledger.session;
  const info = context(session, args);
  const sheet = sheetFor(session, args);
  const bounds = args.titleBlock
    ? titleBlockRegion(sheet)
    : sheetBounds(args.bounds, sheet);
  if (args.kind === 'lines') {
    const near = args.near as Point | undefined;
    const axis = args.axis ?? 'any';
    requireThat(
      axis === 'horizontal' || axis === 'vertical' || axis === 'any',
      400,
      'Choose a line orientation.',
    );
    if (near)
      requireThat(
        near.x >= 0 &&
          near.y >= 0 &&
          near.x <= sheet.width &&
          near.y <= sheet.height,
        400,
        'The point must lie on the sheet.',
      );
    return {
      ...info,
      task: {
        kind: 'lines',
        sheet,
        bounds,
        dimension: 0,
        mode: 'plan',
        probe: {
          ...(near ? { near } : {}),
          bounds,
          axis,
          minLength: Number(args.minLength ?? 1),
          limit: integer(args.limit ?? 35, 'limit', 1, 100),
        },
      },
    };
  }
  const dimension = integer(
    args.maxDimension ?? 1536,
    'maxDimension',
    64,
    4096,
  );
  const mode = args.mode ?? 'plan';
  requireThat(
    mode === 'plan' || mode === 'combined' || mode === 'takeoff',
    400,
    'Use plan, combined or takeoff',
  );
  const highlightIds = args.highlightIds ?? [];
  const categories = args.categories;
  requireThat(
    Array.isArray(highlightIds) &&
      highlightIds.length <= 500 &&
      highlightIds.every((v) => typeof v === 'string'),
    400,
    'Invalid highlights',
  );
  requireThat(
    categories === undefined ||
      (Array.isArray(categories) &&
        categories.every((v) => typeof v === 'string' || v === null)),
    400,
    'Invalid categories',
  );
  const showSheetAnnotations = args.showSheetAnnotations === true;
  const job: Job = {
    ...info,
    task: {
      kind: args.kind === 'text' ? 'text' : 'image',
      sheet,
      bounds,
      dimension,
      mode,
    },
  };
  if (job.task.kind === 'text' && args.needle !== undefined)
    job.task.needle = str(args.needle, 'search string');
  if (job.task.kind === 'text' && args.titleBlock) job.task.titleBlock = true;
  if (job.task.kind === 'image') Object.assign(job.task, imageEncoding(args));
  if (
    job.task.kind === 'image' &&
    (mode !== 'plan' || showSheetAnnotations || highlightIds.length)
  ) {
    let read = readers?.get(info.takeoffId);
    if (!read) {
      read = overlayFor(ledger.readTakeoff(info.takeoffId));
      readers?.set(info.takeoffId, read);
    }
    job.task.overlay = read(
      {
        sheetId: sheet.id,
        mode,
        showSheetAnnotations,
        ...(categories ? { categories: categories as (string | null)[] } : {}),
        highlightIds,
      },
      bounds,
      dimension,
    );
  }
  return job;
}
