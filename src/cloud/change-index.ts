import type { Changes, RevisionChange } from '../core/session';

interface Entry {
  collection: string;
  id: string;
  action: 'add' | 'change' | 'delete';
  /** For nested records owned by a change order or alternate. */
  takeoffId?: string;
}

/** The review and the journal must describe the same patch, including
 * changes to a wall's openings which leave its drawing untouched. */
export function indexChanges(
  edit: Changes,
  direction: RevisionChange['direction'] = 'after',
  offset = 0,
  limit = Infinity,
) {
  const previous = direction === 'after' ? 'before' : 'after';
  let total = 0;
  const records: Entry[] = [];
  function add(
    row: { collection: string; id: string; before: unknown; after: unknown },
    takeoffId?: string,
  ) {
    if (total++ < offset || records.length >= limit) return;
    records.push({
      collection: row.collection,
      id: row.id,
      action:
        row[previous] === undefined
          ? 'add'
          : row[direction] === undefined
            ? 'delete'
            : 'change',
      ...(takeoffId ? { takeoffId } : {}),
    });
  }
  const nested = ['construction', 'review'] as const;
  for (const row of edit.records) {
    add(row);
    if (row.nested)
      for (const key of nested)
        for (const child of row.nested[key]?.records ?? []) add(child, row.id);
  }
  for (const key of nested)
    for (const row of edit[key]?.records ?? []) add(row);
  for (const key of [
    'standardSizes',
    'allowSpecialOrderStuds',
    'notes',
    'categoryColors',
    'name',
  ] as const) {
    if (key === 'name' ? edit.beforeName !== edit.afterName : edit[key]) {
      if (total++ >= offset && records.length < limit)
        records.push({ collection: 'project', id: key, action: 'change' });
    }
  }
  return { total, records };
}
