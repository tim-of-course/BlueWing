import type { RevisionChange } from '../core/session';
import type { JournalChange } from '../core/membership-delta';
import { ownedCollections } from '../core/takeoffs';
import type { Takeoff } from '../core/types';

type Owned = (typeof ownedCollections)[number];
/** The newest delta a reader accepts. True is the original group-only form. */
export type DeltaVersion = boolean | 2;
/** Sent only to readers advertising version 2 and never saved. The journal
 * keeps its own format, so any earlier release can still open a project. */
interface OwnershipDelta {
  format: 'members/2';
  revision: number;
  change: JournalChange;
  spans: [
    row: number,
    key: Owned,
    prefix: number,
    suffix: number,
    check: number,
  ][];
}
export type WireChange = JournalChange | OwnershipDelta;

const body = (change: JournalChange): RevisionChange =>
  'format' in change ? change.entry : change;
function replaceRecords(
  change: JournalChange,
  records: RevisionChange['changes']['records'],
): JournalChange {
  const source = body(change);
  const entry = { ...source, changes: { ...source.changes, records } };
  return 'format' in change ? { ...change, entry } : entry;
}
// Catches a reader whose list differs from the server's at the same length.
function checksum(ids: string[]) {
  let hash = 2166136261;
  for (const id of ids) {
    for (let i = 0; i < id.length; i++)
      hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
    hash = Math.imul(hash ^ 0xffff, 16777619);
  }
  return hash >>> 0;
}

/** Keep only the differing middles of each takeoff's ownership lists. */
export function packOwnership(change: JournalChange): WireChange {
  const { changes, direction } = body(change);
  const spans: OwnershipDelta['spans'] = [];
  const records = changes.records.map((record, row) => {
    if (record.collection !== 'takeoffs' || !record.before || !record.after)
      return record;
    const before = record.before as Takeoff,
      after = record.after as Takeoff;
    const left = { ...before.owned },
      right = { ...after.owned };
    for (const key of ownedCollections) {
      const a = left[key],
        b = right[key];
      if (!a || !b) continue;
      const n = Math.min(a.length, b.length);
      let prefix = 0,
        suffix = 0;
      while (prefix < n && a[prefix] === b[prefix]) prefix++;
      while (
        suffix < n - prefix &&
        a[a.length - suffix - 1] === b[b.length - suffix - 1]
      )
        suffix++;
      if (prefix + suffix < 32) continue;
      left[key] = a.slice(prefix, a.length - suffix);
      right[key] = b.slice(prefix, b.length - suffix);
      const target = direction === 'after' ? b : a;
      spans.push([row, key, prefix, suffix, checksum(target)]);
    }
    return {
      ...record,
      before: { ...before, owned: left },
      after: { ...after, owned: right },
    };
  });
  if (!spans.length) return change;
  return {
    format: 'members/2',
    revision: change.revision,
    change: replaceRecords(change, records),
    spans,
  };
}

/** Restore ordinary journal changes on top of the reader's own revision. */
export function expandOwnership(
  updates: WireChange[],
  base: () => { revision: number; takeoffs: Record<string, Takeoff> },
): JournalChange[] {
  if (!updates.some((u) => 'format' in u && u.format === 'members/2'))
    return updates as JournalChange[];
  const { revision, takeoffs } = base();
  const current = new Map(Object.entries(takeoffs));
  return updates
    .filter((update) => update.revision > revision)
    .map((update) => {
      const change = expand(update, current);
      const { changes, direction } = body(change);
      for (const record of changes.records) {
        if (record.collection !== 'takeoffs') continue;
        const next = record[direction] as Takeoff | undefined;
        if (next) current.set(record.id, next);
        else current.delete(record.id);
      }
      return change;
    });
}
function expand(
  update: WireChange,
  current: Map<string, Takeoff>,
): JournalChange {
  if (!('format' in update) || update.format !== 'members/2') return update;
  const { change, spans } = update;
  const { changes, direction } = body(change);
  const records = changes.records.slice();
  for (const [row, key, prefix, suffix, check] of spans) {
    const record = records[row];
    const before = record?.before as Takeoff | undefined,
      after = record?.after as Takeoff | undefined;
    const ids = record && current.get(record.id)?.owned[key];
    const a = before?.owned[key],
      b = after?.owned[key];
    const middle = direction === 'after' ? a : b;
    if (
      !record ||
      !before ||
      !after ||
      !ids ||
      !a ||
      !b ||
      !middle ||
      prefix + middle.length + suffix !== ids.length ||
      middle.some((id, i) => id !== ids[prefix + i])
    )
      throw new Error('Ownership delta does not match its revision');
    const start = ids.slice(0, prefix),
      end = ids.slice(ids.length - suffix);
    const left = start.concat(a, end),
      right = start.concat(b, end);
    if (checksum(direction === 'after' ? right : left) !== check)
      throw new Error('Ownership delta does not match its revision');
    records[row] = {
      ...record,
      before: { ...before, owned: { ...before.owned, [key]: left } },
      after: { ...after, owned: { ...after.owned, [key]: right } },
    };
  }
  return replaceRecords(change, records);
}
