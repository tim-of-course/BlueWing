import { renderImage } from '../app/render';
import { measureGeometry } from '../core/geometry';
import { formatScale } from '../core/scale';
import { formatLength } from '../core/length';
import { ProjectSession, type Changes } from '../core/session';
import { takeoffProject } from '../core/takeoffs';
import type { Project, Unit } from '../core/types';
import { execute } from './browser-compute';
import { indexChanges } from './change-index';
import type { DraftReview } from './protocol';
import type { CloudStorage } from './storage';

type Mergeable = Extract<DraftReview, { patch: Changes }>;

function describe(patch: Changes, project: Project, next: Project) {
  const nouns = {
    takeoffs: 'takeoff',
    geometries: 'trace',
    annotations: 'annotation',
    recipes: 'assembly',
    assignments: 'assignment',
    groups: 'group',
    sheets: 'sheet',
  };
  const list: string[] = [];
  const rename = (a: string, b: string) => (a === b ? a : a + ' → ' + b);
  if (patch.beforeName !== patch.afterName)
    list.push('Project · ' + rename(patch.beforeName, patch.afterName));
  for (const r of patch.records) {
    const label = (view: Project) => {
      const value = view[r.collection][r.id];
      if (!value) return '';
      const name =
        'name' in value && typeof value.name === 'string' ? value.name : r.id;
      const trace = view.geometries[r.id];
      if (r.collection === 'geometries' && trace) {
        const m = measureGeometry(view, trace);
        const amount = m.length ?? m.area ?? m.count;
        return (
          name +
          ' · ' +
          (amount
            ? quantity(amount.value, amount.unit)
            : (m.diagnostic ?? 'No measurement'))
        );
      }
      if (r.collection === 'sheets')
        return name + ' · ' + formatScale(view.sheets[r.id]?.calibration);
      if (r.collection === 'assignments') {
        const item = view.assignments[r.id];
        if (item)
          return (
            (view.groups[item.groupId]?.name ?? item.groupId) +
            ' · ' +
            (view.recipes[item.recipeId]?.name ?? item.recipeId)
          );
      }
      return name;
    };
    const action = !r.before ? 'Add' : !r.after ? 'Remove' : 'Change';
    const current = label(project),
      proposed = label(next);
    list.push(
      action +
        ' ' +
        nouns[r.collection] +
        ' · ' +
        rename(current || proposed, proposed || current),
    );
  }
  const nested = new Map([
    ['openings', 'opening'],
    ['headers', 'header'],
    ['levels', 'level'],
    ['placements', 'sheet placement'],
    ['marks', 'review mark'],
    ['snippets', 'plan snippet'],
  ]);
  for (const { id, collection, action, takeoffId } of indexChanges(patch)
    .records) {
    const noun = nested.get(collection);
    if (!noun) continue;
    const describeRow = (view: Project) => {
      const takeoff = takeoffId ? view.takeoffs[takeoffId] : undefined;
      const prefix = takeoffId ? (takeoff?.name ?? takeoffId) + ' · ' : '';
      const model = takeoffId ? takeoff?.construction : view.construction;
      const opening =
        collection === 'openings' ? model?.openings[id] : undefined;
      const size = opening
        ? ' · ' +
          formatLength(opening.width) +
          ' × ' +
          formatLength(opening.height) +
          ' · ' +
          opening.wallId +
          ' at ' +
          formatLength(opening.distance)
        : '';
      return prefix + id + size;
    };
    const label =
      action === 'change'
        ? rename(describeRow(project), describeRow(next))
        : describeRow(action === 'add' ? next : project);
    const verb =
      action === 'add' ? 'Add' : action === 'delete' ? 'Remove' : 'Change';
    list.push(verb + ' ' + noun + ' · ' + label);
  }
  if (patch.notes) list.push('Change · project notes');
  if (patch.allowSpecialOrderStuds) list.push('Change · special order studs');
  if (patch.categoryColors) list.push('Change · category colors');
  if (patch.standardSizes) list.push('Change · standard sizes');
  return list;
}
function changedViews(before: Project, after: Project, changes: Changes) {
  const selected = new Map<string, Set<string>>();
  for (const row of changes.records) {
    if (row.collection !== 'geometries' && row.collection !== 'annotations')
      continue;
    for (const value of [row.before, row.after]) {
      if (!value || !('sheetId' in value) || typeof value.sheetId !== 'string')
        continue;
      const ids = selected.get(value.sheetId) ?? new Set<string>();
      ids.add(value.id);
      selected.set(value.sheetId, ids);
    }
  }
  return Array.from(selected, ([sheetId, ids]) => {
    const sheet = after.sheets[sheetId] ?? before.sheets[sheetId];
    if (!sheet) return;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const id of ids)
      for (const view of [before, after]) {
        const row = view.geometries[id] ?? view.annotations[id];
        if (!row || row.sheetId !== sheetId) continue;
        for (const p of row.points) {
          minX = Math.min(minX, p.x);
          minY = Math.min(minY, p.y);
          maxX = Math.max(maxX, p.x);
          maxY = Math.max(maxY, p.y);
        }
      }
    if (!Number.isFinite(minX)) return;
    const pad = Math.max(55, (maxX - minX) * 0.12, (maxY - minY) * 0.12);
    const x = Math.max(0, minX - pad),
      y = Math.max(0, minY - pad);
    return {
      sheetId,
      name: sheet.name,
      bounds: {
        x,
        y,
        width: Math.min(sheet.width, maxX + pad) - x,
        height: Math.min(sheet.height, maxY + pad) - y,
      },
      highlightIds: [...ids],
    };
  }).filter((s) => !!s);
}
function quantity(amount: number, unit: Unit) {
  if (unit === 'ft' || unit === 'in')
    return formatLength(unit === 'ft' ? amount : amount / 12);
  return (
    amount.toLocaleString(undefined, { maximumFractionDigits: 2 }) +
    (unit === 'ft2' ? ' ft²' : unit === 'ea' ? ' ea' : '')
  );
}
interface Impact {
  quantityChangeCount: number;
  quantityChanges: {
    materialId: string;
    unit: Unit;
    before: number;
    after: number;
    complete: boolean;
  }[];
  previewStatus: {
    diagnosticCount: number;
    calculationComplete: boolean;
    constructionComplete: boolean;
  };
}
/** The active session stays untouched. Reuse the production merge, crop,
 * overlay and model workers, including when the agent used a cloud renderer. */
export async function draftPreview(
  cloud: CloudStorage,
  projectId: string,
  data: Mergeable,
) {
  const { project, pdf } = cloud.draftContext(projectId, data.liveRevision);
  const sandbox = new ProjectSession(project);
  await sandbox.mergeChanges(data.patch, 'review');
  const next = sandbox.project;
  const takeoff = data.work.takeoffId;
  const before = takeoffProject(project, takeoff);
  const after = Object.hasOwn(next.takeoffs, takeoff)
    ? takeoffProject(next, takeoff)
    : undefined;
  const sheets = after ? changedViews(before, after, data.patch) : [];
  return {
    changes: describe(data.patch, project, next),
    sheets,
    impact: after
      ? async (signal: AbortSignal) => {
          const result = await execute(
            pdf,
            {
              kind: 'calculate',
              project,
              command: { name: 'impact' },
              impact: data.patch,
              takeoffId: takeoff,
              offset: 0,
              limit: 60,
            },
            signal,
          );
          const impact = JSON.parse(new TextDecoder().decode(result)) as Impact;
          const status = impact.previewStatus;
          const lines = [
            String(impact.quantityChangeCount) +
              ' material changes · ' +
              String(status.diagnosticCount) +
              ' diagnostics',
          ];
          if (!status.calculationComplete || !status.constructionComplete)
            lines.push('The proposed estimate is incomplete.');
          for (const item of impact.quantityChanges)
            lines.push(
              item.materialId +
                ' · ' +
                quantity(item.before, item.unit) +
                ' → ' +
                quantity(item.after, item.unit) +
                (item.complete ? '' : ' (incomplete)'),
            );
          if (impact.quantityChangeCount > impact.quantityChanges.length)
            lines.push(
              'First 60 shown. Use work_review to read the full impact.',
            );
          return lines;
        }
      : undefined,
    async image(index: number, proposed: boolean) {
      const view = proposed ? after : before;
      const spec = sheets[index];
      if (!view || !spec || !view.sheets[spec.sheetId])
        throw new Error('Sheet unavailable in this version');
      const { bytes } = await renderImage(view, pdf, {
        ...spec,
        showSheetAnnotations: true,
        maxDimension: 1024,
      });
      return new Blob([bytes], { type: 'image/png' });
    },
  };
}
