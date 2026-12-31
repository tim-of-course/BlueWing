import { sameValue } from '../../src/core/merge';
import type { Changes } from '../../src/core/session';
import { takeoffProject } from '../../src/core/takeoffs';
import type { Group, Project, Takeoff } from '../../src/core/types';
import { hash } from './common';
import type { Submission, Work } from './work';

const own = <T>(records: Record<string, T> | undefined, id: string) =>
  records && Object.hasOwn(records, id) ? records[id] : undefined;

/** Which of the IDs this draft adds or removes are in the live list. Others
 * may add their own traces to a shared group without affecting this draft. */
function membership(
  before: string[] = [],
  after: string[] = [],
  live: string[] = [],
) {
  const old = new Set(before);
  const next = new Set(after);
  const current = new Set(live);
  return [
    ...before.filter((id) => !next.has(id)),
    ...after.filter((id) => !old.has(id)),
  ].map((id) => [id, current.has(id)]);
}
function settings(takeoff: Takeoff | undefined) {
  if (!takeoff) return;
  const rest: Partial<Takeoff> = { ...takeoff };
  delete rest.owned;
  delete rest.construction;
  delete rest.review;
  return rest;
}
/** Changes that reach only their own records. A sheet, an existing assembly,
 * a level or a project setting can also change work that others add later. */
function contained(patch: Changes, takeoffId: string) {
  const nested = ({ construction, review }: Pick<Changes, keyof Nested>) =>
    !review?.records.some(
      ({ collection }) => collection !== 'marks' && collection !== 'snippets',
    ) &&
    !construction?.records.some(({ collection }) => collection !== 'openings');
  return (
    patch.beforeName === patch.afterName &&
    !patch.allowSpecialOrderStuds &&
    !patch.standardSizes &&
    !patch.categoryColors &&
    !patch.notes &&
    nested(patch) &&
    patch.records.every((row) => {
      switch (row.collection) {
        case 'geometries':
        case 'annotations':
        case 'groups':
        case 'assignments':
          return true;
        case 'recipes':
          return !row.before;
        case 'takeoffs':
          return (
            row.id === takeoffId &&
            !!row.before &&
            !!row.after &&
            sameValue(
              settings(row.before as Takeoff),
              settings(row.after as Takeoff),
            ) &&
            (!row.nested || nested(row.nested))
          );
        case 'sheets':
          return false;
      }
    })
  );
}
type Nested = Pick<Changes, 'construction' | 'review'>;

/** The live value of every record this draft changes. */
function changedRecords(live: Project, takeoffId: string, patch: Changes) {
  const view = takeoffProject(live, takeoffId);
  const rows: Record<string, unknown> = {};
  const nested = (
    at: string,
    changes: Nested,
    target: Pick<Project, keyof Nested>,
  ) => {
    for (const key of ['construction', 'review'] as const) {
      const maps = target[key] as
        Record<string, Record<string, unknown>> | undefined;
      for (const { collection, id } of changes[key]?.records ?? [])
        rows[JSON.stringify([at, collection, id])] =
          own(maps?.[collection], id) ?? null;
    }
  };
  nested('', patch, live);
  for (const {
    collection,
    id,
    before,
    after,
    nested: inner,
  } of patch.records) {
    const value: unknown = own<unknown>(live[collection], id);
    let part = value;
    if (collection === 'groups' && before && after && value) {
      const group = value as Group;
      part = {
        ...group,
        geometryIds: membership(
          (before as Group).geometryIds,
          (after as Group).geometryIds,
          group.geometryIds,
        ),
      };
    }
    if (collection === 'takeoffs' && before && after && value) {
      const old = (before as Takeoff).owned;
      const next = (after as Takeoff).owned;
      const { owned } = value as Takeoff;
      part = [...new Set([...Object.keys(old), ...Object.keys(next)])]
        .sort()
        .map((key) => [key, membership(old[key], next[key], owned[key])]);
      if (inner) nested(id, inner, value);
    }
    rows[JSON.stringify([collection, id])] = [
      part ?? null,
      // A record can also move to another takeoff without changing.
      !!own<unknown>(view[collection], id),
    ];
  }
  return rows;
}
/** The same text for equal records, whatever order a reload left their keys. */
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );
/**
 * A digest of what a review verdict depended on, to recompute at the merge.
 * reviewPatch already refuses when a group, trace, sheet, assembly or
 * assignment that the draft uses differs from its base. This adds the rest.
 * It is neither a secret nor a permission.
 */
export function reviewCheck(
  live: Project,
  work: Work,
  { address, revision, patch }: Submission,
  warnings: string[],
) {
  const takeoff = own(live.takeoffs, work.takeoffId);
  const { construction } = takeoff?.kind === 'main' ? live : (takeoff ?? {});
  const { records, ...rest } = patch;
  const row = ({ collection, id }: { collection: string; id: string }) =>
    JSON.stringify([collection, id]);
  const byId = (rows: { collection: string; id: string }[] = []) =>
    Object.fromEntries(rows.map((value) => [row(value), value]));
  const nested = ({ construction, review }: Nested) => [
    construction && { ...construction, records: byId(construction.records) },
    review && { ...review, records: byId(review.records) },
  ];
  return hash(
    canonical([
      address.projectId,
      work.id,
      work.baseRevision,
      revision,
      // The draft itself, independent of the order its records were listed.
      { ...rest, construction: undefined, review: undefined },
      nested(patch),
      byId(
        records.map((value) => ({
          ...value,
          nested: value.nested && nested(value.nested),
        })),
      ),
      changedRecords(live, work.takeoffId, patch),
      // New traces take their stock and elevations from these.
      settings(takeoff),
      live.standardSizes,
      live.allowSpecialOrderStuds,
      construction?.levels,
      construction?.placements,
      warnings,
      // Warnings name one overlap for each trace and stop at 20, so another
      // could appear unseen. These drafts need the exact revision reviewed.
      warnings.length || !contained(patch, work.takeoffId)
        ? live.revision
        : null,
    ]),
  );
}
