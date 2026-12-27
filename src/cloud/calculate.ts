import { ProjectSession } from '../core/session';
import type { ModelTask } from './jobs';

function page(
  total: number,
  { offset, limit }: ModelTask,
  item: (i: number) => unknown,
) {
  const records: unknown[] = [];
  let length = 0;
  for (let i = offset; i < Math.min(total, offset + limit); i++) {
    const row = item(i);
    length += JSON.stringify(row).length;
    if (records.length && length > 85_000) break;
    records.push(row);
  }
  const next = offset + records.length;
  return { total, records, next: next < total ? next : null };
}
function compact(value: unknown, index: number) {
  if (!value || typeof value !== 'object') return value;
  const row: Record<string, unknown> = { ...value };
  for (const [field, list] of Object.entries(row)) {
    if (
      Array.isArray(list) &&
      (list.length > 8 || JSON.stringify(list).length > 6000)
    )
      row[field] = { count: list.length, detail: { index, field } };
  }
  return row;
}

/** Keep large construction models off the coordination isolate and the model's context. */
export async function calculate(
  task: ModelTask,
  session = new ProjectSession(task.project),
) {
  const { name } = task.command;
  if (name === 'preview' || task.impact) {
    const impact = task.impact
      ? session.previewImpact(task.impact, task.takeoffId)
      : undefined;
    const { changed, previewStatus, quantityChanges } =
      impact ??
      (await session.dispatchWithoutProject({
        ...session.observation,
        ...task.command,
        takeoffId: task.takeoffId,
        origin: 'cli',
      }));
    const changes = quantityChanges ?? [];
    const diagnostics = previewStatus?.diagnostics ?? [];
    const { records, total, next } = page(
      changes.length + diagnostics.length,
      task,
      (i) =>
        i < changes.length ? changes[i] : diagnostics[i - changes.length],
    );
    const split = Math.max(0, changes.length - task.offset);
    return {
      changed,
      ...(impact
        ? {
            beforeComplete: impact.beforeComplete,
            beforeConstructionComplete: impact.beforeConstructionComplete,
          }
        : {}),
      total,
      next,
      quantityChangeCount: changes.length,
      quantityChanges: records.slice(0, split),
      previewStatus: {
        ...previewStatus,
        diagnosticCount: diagnostics.length,
        diagnostics: records.slice(split),
      },
    };
  }
  const result = session.calculationFor(task.takeoffId);
  const { detail, filter } = task;
  const sourceCoverage = Object.fromEntries(
    Object.entries(result.sourceCoverage).map(([group, value]) => [
      group,
      value.count,
    ]),
  );
  let list: readonly unknown[] =
    name === 'pieces'
      ? result.model.pieces
      : name === 'surfaces'
        ? result.model.surfaces
        : name === 'surfacePurchases'
          ? (result.model.surfacePurchases ?? [])
          : name === 'coverage'
            ? Object.entries(result.sourceCoverage).flatMap(([issue, group]) =>
                group.items.map((item: object) => ({ issue, ...item })),
              )
            : name === 'purchases'
              ? result.model.purchases
              : name === 'outputs'
                ? result.outputs
                : name === 'diagnostics'
                  ? [
                      ...result.model.diagnostics,
                      ...result.outputs.flatMap((output) =>
                        output.diagnostics.map((message) => ({
                          outputId: output.outputId,
                          assignmentId: output.assignmentId,
                          message,
                        })),
                      ),
                    ]
                  : result.totals;
  if (filter) {
    const criteria = Object.entries(filter);
    list = list.filter((record) => {
      const row = record as Record<string, unknown>;
      return criteria.every(([field, value]) => {
        if (
          field === 'sheetId' &&
          !row.sheetId &&
          typeof row.geometryId === 'string'
        )
          return task.project.geometries[row.geometryId]?.sheetId === value;
        return row[field] === value;
      });
    });
  }
  if (detail) {
    const record = list[detail.index] as Record<string, unknown> | undefined;
    const values =
      record && Object.hasOwn(record, detail.field)
        ? record[detail.field]
        : undefined;
    if (!Array.isArray(values))
      throw new Error(
        'No detail at this index. Retain the name, revision and filters from the parent query.',
      );
    list = values;
  }
  return {
    complete: result.complete,
    constructionComplete: result.model.complete,
    coverage: result.coverage,
    sourceCoverage,
    recordType: name,
    ...(detail ? { detail } : {}),
    ...page(list.length, task, (i) => (detail ? list[i] : compact(list[i], i))),
  };
}
