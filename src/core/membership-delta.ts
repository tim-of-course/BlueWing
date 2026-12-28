import type { RevisionChange } from './session';
import type { Group, Project, Takeoff } from './types';
import { ownedCollections } from './takeoffs';

type Base = Pick<Project, 'groups' | 'takeoffs'>;
type Owned = (typeof ownedCollections)[number];
type Span = [row: number, prefix: number, suffix: number, owned?: Owned];
/** true is the original group-only capability, including on sleeping sockets. */
export type MembershipVersion = boolean | 2;
type PackedChange = {
  revision: number;
  entry: RevisionChange;
  spans: Span[];
  expandedLength: number;
} & ({ format: 'members/1' } | { format: 'members/2'; checksum: number });
export type JournalChange = RevisionChange | PackedChange;

// Detect damaged middles and wrong same-length prefixes/suffixes on replay.
// Check the entire expanded entry, including list order and edit direction.
function checksum(text: string) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++)
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

export function packRevision(
  change: RevisionChange,
  version: MembershipVersion = 2,
  serialized?: string,
): JournalChange {
  if (!version) return change;
  const spans: Span[] = [];
  function trim(index: number, a: string[], b: string[], key?: Owned) {
    const n = Math.min(a.length, b.length);
    if (n < 32) return;
    let prefix = 0,
      suffix = 0;
    while (prefix < n && a[prefix] === b[prefix]) prefix++;
    while (
      suffix < n - prefix &&
      a[a.length - suffix - 1] === b[b.length - suffix - 1]
    )
      suffix++;
    if (prefix + suffix < 32) return;
    spans.push(key ? [index, prefix, suffix, key] : [index, prefix, suffix]);
    return [
      a.slice(prefix, a.length - suffix),
      b.slice(prefix, b.length - suffix),
    ] as const;
  }
  const records = change.changes.records.map((record, index) => {
    if (!record.before || !record.after) return record;
    if (record.collection === 'groups') {
      const before = record.before as Group,
        after = record.after as Group;
      const pair = trim(index, before.geometryIds, after.geometryIds);
      if (pair)
        return {
          ...record,
          before: { ...before, geometryIds: pair[0] },
          after: { ...after, geometryIds: pair[1] },
        };
    }
    if (version === 2 && record.collection === 'takeoffs') {
      const before = record.before as Takeoff,
        after = record.after as Takeoff;
      const left = { ...before.owned },
        right = { ...after.owned };
      for (const key of ownedCollections) {
        const a = left[key],
          b = right[key];
        if (!a || !b) continue;
        const pair = trim(index, a, b, key);
        if (!pair) continue;
        [left[key], right[key]] = pair;
      }
      return {
        ...record,
        before: { ...before, owned: left },
        after: { ...after, owned: right },
      };
    }
    return record;
  });
  if (!spans.length) return change;
  const text = serialized ?? JSON.stringify(change);
  return {
    ...(spans.some((span) => span.length === 4)
      ? { format: 'members/2' as const, checksum: checksum(text) }
      : { format: 'members/1' as const }),
    revision: change.revision,
    spans,
    entry: { ...change, changes: { ...change.changes, records } },
    expandedLength: text.length,
  };
}

export function unpackRevision(
  input: JournalChange,
  base: Base,
  reverse = false,
): RevisionChange {
  if (!('format' in input)) return input;
  const { entry, spans } = input;
  const format: unknown = input.format;
  if (
    (format !== 'members/1' && format !== 'members/2') ||
    entry.revision !== input.revision
  )
    throw new Error('Unexpected membership revision');
  const records = entry.changes.records.slice();
  const useAfter = (entry.direction === 'after') === reverse;
  for (const [index, prefix, suffix, key] of spans) {
    const row = records[index];
    if (!row?.before || !row.after)
      throw new Error('Missing membership change');
    function expand(
      ids: string[] | undefined,
      a: string[] | undefined,
      b: string[] | undefined,
    ) {
      const middle = useAfter ? b : a;
      if (
        !ids ||
        !a ||
        !b ||
        !middle ||
        !Number.isSafeInteger(prefix) ||
        !Number.isSafeInteger(suffix) ||
        prefix < 0 ||
        suffix < 0 ||
        prefix + suffix + middle.length !== ids.length ||
        middle.some((id, i) => id !== ids[prefix + i])
      )
        throw new Error('Membership delta does not match its revision');
      const start = ids.slice(0, prefix),
        end = ids.slice(ids.length - suffix);
      return [start.concat(a, end), start.concat(b, end)] as const;
    }
    if (row.collection === 'groups' && key === undefined) {
      const before = row.before as Group,
        after = row.after as Group;
      const [a, b] = expand(
        base.groups[row.id]?.geometryIds,
        before.geometryIds,
        after.geometryIds,
      );
      records[index] = {
        ...row,
        before: { ...before, geometryIds: a },
        after: { ...after, geometryIds: b },
      };
    } else if (
      input.format === 'members/2' &&
      row.collection === 'takeoffs' &&
      key &&
      ownedCollections.includes(key)
    ) {
      const before = row.before as Takeoff,
        after = row.after as Takeoff;
      const [a, b] = expand(
        base.takeoffs[row.id]?.owned[key],
        before.owned[key],
        after.owned[key],
      );
      records[index] = {
        ...row,
        before: { ...before, owned: { ...before.owned, [key]: a } },
        after: { ...after, owned: { ...after.owned, [key]: b } },
      };
    } else throw new Error('Unexpected membership span');
  }
  const result = { ...entry, changes: { ...entry.changes, records } };
  if (input.format === 'members/2') {
    const text = JSON.stringify(result);
    if (
      text.length !== input.expandedLength ||
      checksum(text) !== input.checksum
    )
      throw new Error('Membership delta does not match its revision');
  }
  return result;
}

/** Walk both maps back from a saved head, including full changes and deletions. */
export function previousRevision(input: JournalChange, base: Base) {
  const change = unpackRevision(input, base, true);
  for (const record of change.changes.records) {
    if (record.collection !== 'groups' && record.collection !== 'takeoffs')
      continue;
    const previous =
      change.direction === 'after' ? record.before : record.after;
    const map = base[record.collection];
    if (previous) Object.assign(map, { [record.id]: previous });
    else Reflect.deleteProperty(map, record.id);
  }
  return change;
}
