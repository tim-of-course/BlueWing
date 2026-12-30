import { resolveApplications } from './applied-assemblies';
import type { ReviewMark, SourceReference } from './review';
import type { Changes } from './session';
import { ownedCollections, takeoffProject } from './takeoffs';
import type { Assignment, CommandCall, Project, Takeoff } from './types';

type Owned = (typeof ownedCollections)[number];
type Ids = Record<Owned, Set<string>>;
type Lists = Takeoff['owned'];
const each = <T>(make: (key: Owned) => T) =>
  Object.fromEntries(ownedCollections.map((key) => [key, make(key)])) as Record<
    Owned,
    T
  >;
const read = <T>(records: Record<string, T> | undefined, id: string) =>
  records && Object.hasOwn(records, id) ? records[id] : undefined;

/** The existing records that an edit names. */
export interface Touched {
  /** It can replace or remove these. */
  changed: Ids;
  /** It only refers to these. */
  used: Ids;
  /** Applied walls it refers to. */
  walls: Set<string>;
  /** Assignments it saves, including any that a later command replaces. */
  puts: Pick<Assignment, 'id' | 'geometryDetails'>[];
  /** Applied IDs are read between its commands, not only at the end. */
  resolves: boolean;
}
const touched = (): Touched => ({
  changed: each(() => new Set()),
  used: each(() => new Set()),
  walls: new Set(),
  puts: [],
  resolves: false,
});

const wallSettings = (entry: Partial<Assignment>) => [
  entry.wallOverrides,
  ...Object.values(entry.geometryDetails ?? {}).map(({ wall }) => wall),
];
/** Applied walls that own a member which this assignment's walls share. */
function* owners(entry: Partial<Assignment>) {
  for (const settings of wallSettings(entry))
    for (const { ownerWallId } of settings?.conditions ?? [])
      if (ownerWallId) yield ownerWallId;
}
/** Applied IDs, including those a kind mismatch leaves unused. */
function* applied(
  project: Project,
  { id, groupId, geometryDetails }: Assignment,
) {
  for (const member of read(project.groups, groupId)?.geometryIds ?? [])
    yield geometryDetails?.[member]?.id ?? `${id}/${member}`;
}

const contextOf = (project: Project, id: string) => {
  const takeoff = read(project.takeoffs, id);
  return takeoff?.kind === 'main' ? project : takeoff;
};

/** What a request touches, or undefined for one that can reach other records.
 * This is an allow list, so a new command starts on the whole project. */
export function touchedByCalls(
  project: Project,
  takeoffId: string,
  calls: CommandCall[],
): Touched | undefined {
  const result = touched();
  const { changed, used, walls } = result;
  const openings = contextOf(project, takeoffId)?.construction?.openings;
  let removes = false,
    prunes = false;
  for (const { name, payload } of calls) {
    const p = (payload ?? {}) as Record<string, unknown>;
    const { id } = p;
    const ids = (key: Owned, value: unknown) => {
      if (Array.isArray(value))
        for (const one of value) used[key].add(String(one));
    };
    const [kind, verb] = name.split('.') as [string, string];
    if (name === 'geometry.move') {
      if (!Array.isArray(p.ids)) return;
      for (const one of p.ids) changed.geometries.add(String(one));
      continue;
    }
    if (typeof id !== 'string') return;
    let records: Record<string, unknown> | undefined;
    switch (name) {
      case 'geometry.put':
      case 'geometry.delete':
        changed.geometries.add(id);
        records = project.geometries;
        break;
      case 'group.put':
      case 'group.members':
      case 'group.updateMembers':
      case 'group.delete':
        changed.groups.add(id);
        ids('geometries', p.geometryIds);
        ids('geometries', p.add);
        ids('geometries', p.remove);
        records = project.groups;
        break;
      case 'recipe.put':
      case 'recipe.delete':
      case 'assembly.put':
      case 'assembly.delete':
        changed.recipes.add(id);
        records = project.recipes;
        break;
      case 'assignment.put':
      case 'assignment.delete':
        changed.assignments.add(id);
        if (verb === 'put') {
          used.groups.add(String(p.groupId));
          used.recipes.add(String(p.recipeId));
          // Not validated yet. Bad settings end on the whole project.
          try {
            for (const wall of owners(p)) walls.add(wall);
          } catch {
            return;
          }
          result.puts.push(p as unknown as Assignment);
        }
        records = project.assignments;
        break;
      case 'opening.put':
      case 'opening.delete': {
        const wallId = read(openings, id)?.wallId;
        if (wallId !== undefined) walls.add(wallId);
        if (verb === 'put') walls.add(String(p.wallId));
        records = openings;
        break;
      }
      default:
        return;
    }
    // A record that returns after a removal moves to the end of its map. A
    // list of changes cannot say that.
    if (verb === 'put' && records && Object.hasOwn(records, id))
      if (removes || (prunes && kind === 'opening')) return;
    if (verb === 'delete') removes = true;
    if (kind !== 'opening' && name !== 'geometry.put') prunes = true;
    if (prunes || removes) result.resolves = true;
  }
  return result;
}

/** A proposal's records, with its ownership lists still complete. */
export function touchedByPatch(
  project: Project,
  patch: Changes,
): Touched | undefined {
  if (
    patch.beforeName !== patch.afterName ||
    patch.allowSpecialOrderStuds ||
    patch.standardSizes ||
    patch.categoryColors ||
    patch.notes
  )
    return;
  const result = touched();
  const { changed, used, walls } = result;
  const nested = (
    { construction, review }: Pick<Changes, 'construction' | 'review'>,
    openings: Record<string, { wallId: string }> | undefined,
  ) => {
    if (review) return false;
    for (const { collection, id, before, after } of construction?.records ??
      []) {
      if (collection !== 'openings') return false;
      for (const row of [before, after, read(openings, id)])
        if (row) walls.add((row as unknown as { wallId: string }).wallId);
    }
    return true;
  };
  if (!nested(patch, project.construction?.openings)) return;
  for (const { collection, id, before, after, ...row } of patch.records) {
    if (collection === 'sheets' || collection === 'annotations') return;
    if (collection === 'takeoffs') {
      if (!before || !after || !Object.hasOwn(project.takeoffs, id)) return;
      if (
        row.nested &&
        !nested(row.nested, project.takeoffs[id]?.construction?.openings)
      )
        return;
      for (const key of ownedCollections) {
        const [a, b] = [before, after].map(
          (value) => (value as Takeoff).owned[key] ?? [],
        ) as [string[], string[]];
        const change = listChange(a, b);
        if (!change) return;
        for (const one of [...change.removed, ...change.added])
          changed[key].add(one);
      }
      continue;
    }
    changed[collection].add(id);
    for (const value of [before, after]) {
      if (!value) continue;
      if ('geometryIds' in value)
        for (const one of value.geometryIds) used.geometries.add(one);
      if (collection === 'assignments') {
        const entry = value as Assignment;
        used.groups.add(entry.groupId);
        used.recipes.add(entry.recipeId);
        for (const wall of owners(entry)) walls.add(wall);
      }
    }
  }
  return result;
}

/** Removed and appended IDs. Undefined when kept ones changed places. */
function listChange(before: string[], after: string[]) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  const now = new Set(after.slice(start));
  const old = before.slice(start);
  const kept = old.filter((id) => now.has(id));
  const appended = after.slice(start + kept.length);
  if (kept.some((id, index) => after[start + index] !== id)) return;
  return { removed: old.filter((id) => !now.has(id)), added: appended };
}

/** Frozen ownership lists that follow the order of their records. A record can
 * only move by leaving its takeoff, which replaces the list. */
const ordered = new WeakSet<string[]>();
/** An edit appends to the records and to these lists alike. */
export function keepsOrder(project: Project, { records }: Changes) {
  for (const { collection, id } of records)
    if (collection === 'takeoffs')
      for (const list of Object.values(project.takeoffs[id]?.owned ?? {}))
        ordered.add(list);
}
export interface Slice {
  project: Project;
  ids: Ids;
  touched: Touched;
}

/** The text before each slash. */
function prefixes(id: string) {
  const all: string[] = [];
  for (let at = id.indexOf('/'); at >= 0; at = id.indexOf('/', at + 1))
    all.push(id.slice(0, at));
  return all;
}
/** Assignments that apply these IDs. */
function findApplied(project: Project, ids: Iterable<string>) {
  const wanted = new Set(ids);
  const found = new Set<string>();
  if (!wanted.size) return found;
  // The default form is the assignment ID, a slash and the trace ID.
  for (const id of wanted)
    for (const owner of prefixes(id))
      if (Object.hasOwn(project.assignments, owner)) found.add(owner);
  for (const entry of Object.values(project.assignments)) {
    const details = entry.geometryDetails;
    for (const key in details) {
      const id = details[key]?.id;
      if (id !== undefined && wanted.has(id)) found.add(entry.id);
    }
  }
  return found;
}

/** A small valid project with every record that an edit can read or affect.
 * What it leaves out was valid and stays as it is, so the ordinary commands
 * and checks give the same answer here. Undefined when that is not certain. */
export function sliceProject(
  project: Project,
  edit: Touched,
  /** Takeoffs whose ownership lists the edit rewrites in project order. */
  rewritten: string[],
): Slice | undefined {
  const { changed, used, walls } = edit;
  const { geometries, groups, assignments, takeoffs } = project;
  const main = Object.values(takeoffs).find(({ kind }) => kind === 'main');
  // An import can list Main's records until its first ordinary edit.
  if (!main || ownedCollections.some((key) => main.owned[key]?.length)) return;
  const ids = each((key) => new Set([...changed[key], ...used[key]]));
  // Changing a trace affects every group and application that uses it.
  const affected = new Set(changed.groups);
  const traces = [...changed.geometries].filter((id) =>
    Object.hasOwn(geometries, id),
  );
  if (traces.length)
    for (const group of Object.values(groups))
      if (group.geometryIds.some((id) => changed.geometries.has(id)))
        affected.add(group.id);
  const picked = new Set<string>();
  const existing = (key: Owned) =>
    [...changed[key]].some((id) => Object.hasOwn(project[key], id));
  if (affected.size || existing('recipes') || existing('assignments'))
    for (const { id, groupId, recipeId } of Object.values(assignments))
      if (
        affected.has(groupId) ||
        changed.recipes.has(recipeId) ||
        changed.assignments.has(id)
      )
        picked.add(id);
  // A wall can share a member that another wall owns, in either direction.
  const names = new Set<string>();
  for (const id of picked)
    for (const name of applied(project, assignments[id] as Assignment))
      names.add(name);
  if (names.size)
    for (const entry of Object.values(assignments))
      if (!picked.has(entry.id))
        for (const owner of owners(entry))
          if (names.has(owner)) picked.add(entry.id);
  let missing = new Set(walls);
  const checked = new Set<string>();
  // Each round adds the owners that the last one refers to.
  for (let round = 0; ; round++) {
    for (const id of picked) {
      if (checked.has(id)) continue;
      checked.add(id);
      const entry = assignments[id] as Assignment;
      for (const name of applied(project, entry)) names.add(name);
      for (const owner of owners(entry)) missing.add(owner);
    }
    missing = new Set([...missing].filter((id) => !names.has(id)));
    if (!missing.size) break;
    // A long chain of walls is as quick to check whole.
    if (round === 8) return;
    const size = picked.size;
    for (const id of findApplied(project, missing)) picked.add(id);
    // The edit names a wall that does not exist. Let the commands refuse it.
    if (picked.size === size) break;
  }
  for (const id of affected) ids.groups.add(id);
  for (const id of picked) {
    const { groupId, recipeId } = assignments[id] as Assignment;
    ids.assignments.add(id);
    ids.groups.add(groupId);
    ids.recipes.add(recipeId);
  }
  for (const id of ids.groups)
    for (const member of read(groups, id)?.geometryIds ?? [])
      ids.geometries.add(member);

  // Keep the project's order, which decides the order of every result.
  const records = each((key) => {
    const some: Record<string, unknown> = {};
    const all: Record<string, unknown> = project[key];
    const own = rewritten
      .filter((id) => id !== main.id)
      .map((id) => takeoffs[id]?.owned[key] ?? []);
    const lists = own
      .filter((list) => !ordered.has(list))
      .map((list) => ({ list, at: 0 }));
    const present = [...ids[key]].filter((id) => Object.hasOwn(all, id));
    if (!lists.some(({ list }) => list.length)) {
      // One takeoff's list is shorter than the project.
      const short =
        present.length < 2 ? present : own[0]?.filter((id) => ids[key].has(id));
      if (short?.length === present.length) {
        for (const id of short) some[id] = all[id];
        return some;
      }
    }
    for (const id in all) {
      for (const order of lists) if (order.list[order.at] === id) order.at++;
      if (ids[key].has(id)) some[id] = all[id];
    }
    // The whole path would also sort this list.
    if (lists.some(({ list, at }) => at < list.length)) return;
    for (const { list } of lists) ordered.add(list);
    return some;
  });
  if (ownedCollections.some((key) => !records[key])) return;
  const slice = {
    ...project,
    ...(records as unknown as Pick<Project, Owned>),
    takeoffs: Object.fromEntries(
      Object.entries(takeoffs).map(([id, takeoff]) => [
        id,
        { ...takeoff, owned: narrowLists(takeoff.owned, ids) },
      ]),
    ),
  };
  for (const id of Object.keys(takeoffs)) {
    const target = contextOf(slice, id);
    if (target && !narrowContext(slice, id, target)) return;
  }
  return { project: slice, ids, touched: edit };
}
function narrowLists(lists: Lists, ids: Ids): Lists {
  return Object.fromEntries(
    Object.entries(lists).map(([key, list]) => [
      key,
      list.filter((id) => ids[key as Owned].has(id)),
    ]),
  );
}
/** Keep the openings and marks of the walls, traces and assemblies in the
 * slice. The others refer to records that this edit cannot reach. */
function narrowContext(slice: Project, id: string, target: Project | Takeoff) {
  const { construction, review } = target;
  const openings = Object.values(construction?.openings ?? {});
  const marks = Object.values(review?.marks ?? {});
  const snippets = Object.values(review?.snippets ?? {});
  if (!openings.length && !marks.length && !snippets.length) return true;
  // The view does not need the context, which is long.
  const bare = <T extends Project | Takeoff>(value: T): T => {
    const copy = { ...value };
    delete copy.construction;
    delete copy.review;
    return copy;
  };
  const view = takeoffProject(
    {
      ...bare(slice),
      takeoffs: Object.fromEntries(
        Object.values(slice.takeoffs).map((one) => [one.id, bare(one)]),
      ),
    },
    id,
  );
  let model: ReturnType<typeof resolveApplications>;
  try {
    model = resolveApplications(view);
  } catch {
    return false;
  }
  const kept = Object.fromEntries(
    openings
      .filter(({ wallId }) => Object.hasOwn(model.walls, wallId))
      .map((opening) => [opening.id, opening]),
  );
  const reaches = ({ kind, id: source }: SourceReference) => {
    switch (kind) {
      case 'geometry':
        return Object.hasOwn(view.geometries, source);
      case 'assembly':
        return Object.hasOwn(view.recipes, source);
      case 'wall':
        return Object.hasOwn(model.walls, source);
      case 'ceiling':
        return Object.hasOwn(model.ceilings, source);
      case 'opening':
        return Object.hasOwn(kept, source);
      case 'header':
        return false;
    }
  };
  // A snippet can highlight a whole room, so it needs the whole project.
  if (
    snippets.some(
      ({ geometryIds, sources }) =>
        sources.some(reaches) ||
        geometryIds.some((one) => Object.hasOwn(view.geometries, one)),
    )
  )
    return false;
  if (construction) target.construction = { ...construction, openings: kept };
  if (review)
    target.review = {
      snippets: {},
      marks: Object.fromEntries(
        marks
          .filter((mark: ReviewMark) => reaches(mark.target))
          .map((mark) => [mark.id, mark]),
      ),
    };
  return true;
}

/** Only the records that the review dependencies of these targets read. A
 * target of another kind can reach any record, so it gets the project. */
export function dependencyProject(
  project: Project,
  takeoffId: string,
  targets: SourceReference[],
): Project {
  const openings = contextOf(project, takeoffId)?.construction?.openings;
  const traces = new Set<string>();
  let walls = new Set<string>();
  for (const { kind, id } of targets) {
    if (kind === 'geometry') traces.add(id);
    else if (kind === 'wall') walls.add(id);
    else if (kind === 'opening') {
      const wallId = read(openings, id)?.wallId;
      if (wallId !== undefined) walls.add(wallId);
    } else if (kind !== 'header') return project;
  }
  const groups = new Set<string>();
  const picked = new Set<string>();
  for (let round = 0; ; round++) {
    // A long chain of walls is as quick to read whole.
    if (round === 8) return project;
    for (const id of findApplied(project, walls)) {
      const entry = project.assignments[id];
      for (const trace of read(project.groups, entry?.groupId ?? '')
        ?.geometryIds ?? [])
        if (walls.has(entry?.geometryDetails?.[trace]?.id ?? `${id}/${trace}`))
          traces.add(trace);
    }
    const before = picked.size;
    for (const { id, geometryIds } of Object.values(project.groups))
      if (geometryIds.some((one) => traces.has(one))) groups.add(id);
    walls = new Set();
    for (const entry of Object.values(project.assignments))
      if (groups.has(entry.groupId) && !picked.has(entry.id)) {
        picked.add(entry.id);
        for (const owner of owners(entry)) walls.add(owner);
      }
    if (!walls.size || picked.size === before) break;
  }
  const recipes = new Set(
    [...picked].map((id) => project.assignments[id]?.recipeId ?? ''),
  );
  return {
    ...project,
    geometries: pickRecords(project.geometries, (id) => traces.has(id)),
    groups: pickRecords(project.groups, (id) => groups.has(id)),
    recipes: pickRecords(project.recipes, (id) => recipes.has(id)),
    assignments: pickRecords(project.assignments, (id) => picked.has(id)),
  };
}
/** Some records, in the order of the project. */
export function pickRecords<T>(
  records: Record<string, T>,
  keep: (id: string) => boolean,
): Record<string, T> {
  const some: Record<string, T> = {};
  for (const id in records) if (keep(id)) some[id] = records[id] as T;
  return some;
}

/** The same proposal for a slice, with only the slice's IDs in its lists. */
export function narrowPatch(project: Project, { ids }: Slice, patch: Changes) {
  /** Takeoffs that changed since the draft began. The whole path merges
   * those, although the slice can miss that they changed. */
  const later = new Set<string>();
  const records = patch.records.map((row) => {
    if (row.collection !== 'takeoffs' || !row.before || !row.after) return row;
    const before = row.before as Takeoff,
      after = row.after as Takeoff;
    const live = project.takeoffs[row.id]?.owned ?? {};
    if (
      ownedCollections.some((key) => {
        const [a, b] = [before.owned[key], live[key]];
        return a?.length !== b?.length || a?.some((id, at) => id !== b?.[at]);
      })
    )
      later.add(row.id);
    return {
      ...row,
      before: { ...before, owned: narrowLists(before.owned, ids) },
      after: { ...after, owned: narrowLists(after.owned, ids) },
    };
  });
  return { patch: { ...patch, records }, later };
}

/** Whether an edit that is valid in its slice is also valid in the project.
 * If so, return its changes with complete ownership lists. */
export function widenChanges<T extends Changes>(
  project: Project,
  slice: Slice,
  result: Project,
  changes: T,
): T | undefined {
  let applications = false;
  const records: Changes['records'] = [];
  for (const row of changes.records) {
    const { collection, id, before, after } = row;
    if (collection === 'sheets' || collection === 'annotations') return;
    if (collection !== 'takeoffs') {
      // JavaScript puts a number before the other keys, wherever it is added.
      if (
        !before &&
        (/^\d+$/.test(id) || Object.hasOwn(project[collection], id))
      )
        return;
      applications ||=
        collection !== 'geometries' ||
        (!!before &&
          !!after &&
          (before as { kind: string }).kind !==
            (after as { kind: string }).kind);
      records.push(row);
      continue;
    }
    const full = project.takeoffs[id]?.owned;
    if (!before || !after || !full) return;
    const owned: Lists = {};
    const lists = (after as Takeoff).owned;
    for (const key of Object.keys(lists) as Owned[]) {
      const change = listChange(
        (before as Takeoff).owned[key] ?? [],
        lists[key] ?? [],
      );
      if (!change) return;
      const { removed, added } = change;
      const gone = new Set(removed);
      const list = full[key] ?? [];
      owned[key] = (
        gone.size ? list.filter((one) => !gone.has(one)) : list
      ).concat(added);
    }
    records.push({
      ...row,
      before: { ...(before as Takeoff), owned: full },
      after: { ...(after as Takeoff), owned },
    });
  }
  if (
    (applications || slice.touched.resolves) &&
    sharesApplied(project, slice, result)
  )
    return;
  return { ...changes, records };
}
/** Applied IDs are unique in a takeoff, and the slice cannot see the others.
 * A batch can also use one for a moment, so count every ID that its records
 * could have, whatever their trace, kind or takeoff. */
function sharesApplied(project: Project, slice: Slice, result: Project) {
  const entries = [
    ...Object.values(slice.project.assignments),
    ...slice.touched.puts,
    ...Object.values(result.assignments),
  ];
  if (!entries.length) return false;
  const owners = new Set(entries.map(({ id }) => id));
  const ids = new Set<string>();
  for (const { geometryDetails } of entries)
    for (const detail of Object.values(geometryDetails ?? {}))
      if (detail.id !== undefined) ids.add(detail.id);
  const outside = (id: string) =>
    Object.hasOwn(project.assignments, id) &&
    !Object.hasOwn(slice.project.assignments, id);
  // The default form is the assignment ID, a slash and the trace ID.
  if ([...ids, ...owners].some((id) => prefixes(id).some(outside))) return true;
  const inside = (id: string) =>
    id.includes('/') && prefixes(id).some((one) => owners.has(one));
  for (const entry of Object.values(project.assignments)) {
    if (Object.hasOwn(slice.project.assignments, entry.id)) continue;
    if (inside(entry.id)) return true;
    const details = entry.geometryDetails;
    for (const key in details) {
      const id = details[key]?.id;
      if (id !== undefined && (ids.has(id) || inside(id))) return true;
    }
  }
  return false;
}
