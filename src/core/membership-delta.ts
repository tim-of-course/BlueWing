import type { RevisionChange } from './session';
import type { Group, Project } from './types';

/** A revision already names its exact predecessor. Shared group prefixes
 * and suffixes are present in both versions. Store only the two different
 * middles, preserving order and making replay reversible for undo/redo. */
interface PackedChange {
  format: 'members/1';
  revision: number;
  entry: RevisionChange;
  spans: [row: number, prefix: number, suffix: number][];
  expandedLength: number;
}
export type JournalChange = RevisionChange | PackedChange;

export function packRevision(
  change: RevisionChange,
  length?: number,
): JournalChange {
  const spans: PackedChange['spans'] = [];
  const records = change.changes.records.map((record, index) => {
    if (record.collection !== 'groups' || !record.before || !record.after)
      return record;
    const before = record.before as Group,
      after = record.after as Group;
    const a = before.geometryIds,
      b = after.geometryIds;
    const n = Math.min(a.length, b.length);
    if (n < 32) return record;
    let prefix = 0,
      suffix = 0;
    while (prefix < n && a[prefix] === b[prefix]) prefix++;
    while (
      suffix < n - prefix &&
      a[a.length - suffix - 1] === b[b.length - suffix - 1]
    )
      suffix++;
    if (prefix + suffix < 32) return record;
    spans.push([index, prefix, suffix]);
    return {
      ...record,
      before: { ...before, geometryIds: a.slice(prefix, a.length - suffix) },
      after: { ...after, geometryIds: b.slice(prefix, b.length - suffix) },
    };
  });
  if (!spans.length) return change;
  return {
    format: 'members/1',
    revision: change.revision,
    spans,
    entry: { ...change, changes: { ...change.changes, records } },
    expandedLength: length ?? JSON.stringify(change).length,
  };
}

export function unpackRevision(
  input: JournalChange,
  groups: Project['groups'],
  reverse = false,
): RevisionChange {
  if (!('format' in input)) return input;
  const { entry, spans } = input;
  // The persisted journal can outlive the deployment that wrote it.
  const format: unknown = input.format;
  if (format !== 'members/1' || entry.revision !== input.revision)
    throw new Error('Unexpected membership revision');
  const records = entry.changes.records.slice();
  const useAfter = (entry.direction === 'after') === reverse;
  for (const [index, prefix, suffix] of spans) {
    const row = records[index];
    if (row?.collection !== 'groups' || !row.before || !row.after)
      throw new Error('Missing group change');
    const before = row.before as Group,
      after = row.after as Group;
    const ids = groups[row.id]?.geometryIds;
    const middle = (useAfter ? after : before).geometryIds;
    if (
      !ids ||
      !Number.isSafeInteger(prefix) ||
      !Number.isSafeInteger(suffix) ||
      prefix < 0 ||
      suffix < 0 ||
      prefix + suffix + middle.length !== ids.length ||
      middle.some((id, i) => id !== ids[prefix + i])
    )
      throw new Error('Group delta does not match its revision');
    const expand = (group: Group) => ({
      ...group,
      geometryIds: ids
        .slice(0, prefix)
        .concat(group.geometryIds, ids.slice(ids.length - suffix)),
    });
    records[index] = { ...row, before: expand(before), after: expand(after) };
  }
  return { ...entry, changes: { ...entry.changes, records } };
}

/** Walk just the membership lists back from a saved head. Even full records
 * and deletions affect the base of an earlier compact entry. */
export function previousRevision(
  input: JournalChange,
  groups: Project['groups'],
) {
  const change = unpackRevision(input, groups, true);
  for (const record of change.changes.records) {
    if (record.collection !== 'groups') continue;
    const previous =
      change.direction === 'after' ? record.before : record.after;
    if (previous) groups[record.id] = previous as Group;
    else Reflect.deleteProperty(groups, record.id);
  }
  return change;
}
