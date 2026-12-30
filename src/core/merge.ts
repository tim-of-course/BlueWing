import type { Project } from './types';

/** A field both sides changed to different values since their shared base. */
export interface MergeConflict {
  path: string[];
  base: unknown;
  incoming: unknown;
  live: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Absent and undefined fields are the same in saved JSON. */
function keys(value: Record<string, unknown>) {
  return Object.keys(value).filter((key) => value[key] !== undefined);
}
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isRecord(a) || !isRecord(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    return a.every((item, index) => sameValue(item, b[index]));
  }
  const left = keys(a);
  return (
    left.length === keys(b).length &&
    left.every((key) => sameValue(a[key], b[key]))
  );
}
function idList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string') &&
    new Set(value).size === value.length
  );
}

/**
 * Three-way merge of JSON values. A side that left a value unchanged takes the
 * other side's value. Objects merge key by key and string ID lists merge as
 * additions and removals, so most concurrent edits to one record combine.
 */
function mergeValue(
  base: unknown,
  incoming: unknown,
  live: unknown,
  path: string[],
  conflicts: MergeConflict[],
  preferIncoming: boolean,
): unknown {
  if (sameValue(incoming, live)) return live;
  if (sameValue(base, incoming)) return live;
  if (sameValue(base, live)) return incoming;
  // Both sides adding the same container, such as construction, merge inside it.
  if (
    (base === undefined || isRecord(base)) &&
    isRecord(incoming) &&
    isRecord(live)
  ) {
    const before = base ?? {};
    const merged: Record<string, unknown> = {};
    for (const key of new Set([
      ...keys(live),
      ...keys(incoming),
      ...keys(before),
    ])) {
      const value = mergeValue(
        before[key],
        incoming[key],
        live[key],
        [...path, key],
        conflicts,
        preferIncoming,
      );
      // Record IDs come from saved data; never let one reach a prototype.
      if (value !== undefined)
        Object.defineProperty(merged, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
    return merged;
  }
  if (
    idList(incoming) &&
    idList(live) &&
    (base === undefined || idList(base))
  ) {
    const before = new Set(base ?? []);
    const after = new Set(incoming);
    const result = live.filter((id) => !before.has(id) || after.has(id));
    const retained = new Set(result);
    for (const id of incoming)
      if (!before.has(id) && !retained.has(id)) result.push(id);
    return result;
  }
  conflicts.push({ path, base, incoming, live });
  return preferIncoming ? incoming : live;
}

/**
 * Combine the changes from base to incoming with the changes from base to live.
 * Conflicting fields keep the live value unless preferIncoming is set. The
 * result keeps live's revision and must still pass project validation.
 */
export function mergeProjects(
  base: Project,
  incoming: Project,
  live: Project,
  preferIncoming = false,
  /** Let the result reuse records of the inputs. */
  share = false,
): { project: Project; conflicts: MergeConflict[] } {
  const conflicts: MergeConflict[] = [];
  const strip = (project: Project) => {
    const fields: Record<string, unknown> = { ...project };
    delete fields.revision;
    delete fields.takeoffId;
    return fields;
  };
  const merged = mergeValue(
    strip(base),
    strip(incoming),
    strip(live),
    [],
    conflicts,
    preferIncoming,
  ) as Omit<Project, 'revision'>;
  const project = { ...merged, revision: live.revision };
  return {
    project: share ? project : structuredClone(project),
    conflicts: structuredClone(conflicts),
  };
}

/** Sets or, for undefined, removes the value at a merge conflict path. */
export function setPath(
  target: object,
  path: readonly string[],
  value: unknown,
): void {
  let parent = target as Record<string, unknown>;
  for (const key of path.slice(0, -1)) {
    const next = Object.hasOwn(parent, key) ? parent[key] : undefined;
    if (!isRecord(next)) return;
    parent = next;
  }
  const key = path.at(-1);
  if (key === undefined) return;
  if (value === undefined) Reflect.deleteProperty(parent, key);
  else
    Object.defineProperty(parent, key, {
      value: structuredClone(value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
}

const recordCollections = new Set([
  'takeoffs',
  'sheets',
  'annotations',
  'geometries',
  'groups',
  'recipes',
  'assignments',
]);
const nestedCollections = new Set(['construction', 'review']);

/** Changed records (or project fields) from before to after, for summaries. */
export function changedPaths(before: Project, after: Project) {
  const changes: {
    path: string[];
    change: 'added' | 'removed' | 'modified';
  }[] = [];
  const walk = (a: unknown, b: unknown, path: string[], depth: number) => {
    if (sameValue(a, b)) return;
    if (depth > 0 && isRecord(a) && isRecord(b)) {
      for (const key of new Set([...keys(a), ...keys(b)]))
        walk(a[key], b[key], [...path, key], depth - 1);
      return;
    }
    changes.push({
      path,
      change:
        a === undefined ? 'added' : b === undefined ? 'removed' : 'modified',
    });
  };
  const a = before as unknown as Record<string, unknown>;
  const b = after as unknown as Record<string, unknown>;
  for (const key of new Set([...keys(a), ...keys(b)])) {
    if (key === 'revision' || key === 'takeoffId') continue;
    const depth = recordCollections.has(key)
      ? 1
      : nestedCollections.has(key)
        ? 2
        : 0;
    walk(a[key], b[key], [key], depth);
  }
  return changes;
}
