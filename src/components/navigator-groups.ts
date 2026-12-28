import { formatLength } from '../core/length';
import { convertQuantity, measureGeometry } from '../core/geometry';
import type {
  Assignment,
  Geometry,
  GeometryKind,
  Group,
  Project,
  Sheet,
} from '../core/types';

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const groupMetrics = [
  { kind: 'path', key: 'length', unit: 'ft', label: 'ft', name: 'Length' },
  { kind: 'area', key: 'area', unit: 'ft2', label: 'ft²', name: 'Area' },
  { kind: 'count', key: 'count', unit: 'ea', label: 'ea', name: 'Count' },
] as const;

function groupTotals(
  project: Project,
  sheet: Sheet | undefined,
  members: Geometry[],
) {
  const measured = members.map((geometry) => ({
    kind: geometry.kind,
    value: measureGeometry(project, geometry),
  }));
  return groupMetrics.flatMap((metric) => {
    const values = measured.filter((item) => item.kind === metric.kind);
    if (!values.length) return [];
    const unavailable = values.some((item) => !item.value[metric.key]);
    const total = values.reduce((sum, item) => {
      const quantity = item.value[metric.key];
      return (
        sum + (quantity ? convertQuantity(quantity, metric.unit).value : 0)
      );
    }, 0);
    const text = unavailable
      ? `— ${metric.label}`
      : metric.unit === 'ft'
        ? formatLength(total)
        : `${number.format(total)} ${metric.label}`;
    return [
      {
        text,
        title: unavailable
          ? metric.kind !== 'count' && !sheet?.calibration
            ? `${metric.name} needs a scale. Set this sheet's scale.`
            : `${metric.name} unavailable: ${[...new Set(values.flatMap((item) => (item.value.diagnostic ? [item.value.diagnostic] : [])))].join('; ')}`
          : `${metric.name}: ${text}`,
      },
    ];
  });
}

export interface NavigatorGroup {
  group: Group;
  sheet: Sheet | undefined;
  members: Geometry[];
  assemblies: number;
  kinds: GeometryKind[];
  totals: ReturnType<typeof groupTotals>;
}

type GroupIndex = Record<string, NavigatorGroup[]>;

export function navigatorGroups(
  project: Project | null,
  previous?: GroupIndex,
): GroupIndex {
  const result: GroupIndex = {};
  if (!project) return result;
  const assignments = new Map<string, Assignment[]>();
  for (const assignment of Object.values(project.assignments)) {
    const list = assignments.get(assignment.groupId);
    if (list) list.push(assignment);
    else assignments.set(assignment.groupId, [assignment]);
  }
  for (const group of Object.values(project.groups)) {
    const uses = assignments.get(group.id) ?? [];
    const bySheet = new Map<string, Geometry[]>();
    for (const id of group.geometryIds) {
      const item = project.geometries[id];
      if (!item) continue;
      const members = bySheet.get(item.sheetId);
      if (members) members.push(item);
      else bySheet.set(item.sheetId, [item]);
    }
    // Empty groups appear below the sheets and get their icons from recipes.
    if (!group.geometryIds.length) bySheet.set('', []);
    for (const [sheetId, members] of bySheet) {
      const sheet = project.sheets[sheetId];
      const rows = (result[sheetId] ??= []);
      const old = previous?.[sheetId]?.[rows.length];
      const kinds = [
        ...new Set(
          members.length
            ? members.map((item) => item.kind)
            : uses.flatMap(
                (use) => project.recipes[use.recipeId]?.geometryKinds ?? [],
              ),
        ),
      ];
      // Accepted records are immutable. A replaced record or a changed order
      // just recomputes the row. Empty groups also depend on recipe edits.
      if (
        old?.group === group &&
        old.sheet === sheet &&
        old.assemblies === uses.length &&
        old.members.length === members.length &&
        members.every((item, i) => item === old.members[i]) &&
        old.kinds.length === kinds.length &&
        kinds.every((kind, i) => kind === old.kinds[i])
      ) {
        rows.push(old);
        continue;
      }
      rows.push({
        group,
        sheet,
        members,
        assemblies: uses.length,
        kinds,
        totals: groupTotals(project, sheet, members),
      });
    }
  }
  for (const [id, rows] of Object.entries(result)) {
    const old = previous?.[id];
    if (old?.length === rows.length && rows.every((row, i) => row === old[i]))
      result[id] = old;
  }
  // Edits elsewhere in the project must not wake the sheet list.
  const ids = Object.keys(result);
  return previous &&
    ids.length === Object.keys(previous).length &&
    ids.every((id) => result[id] === previous[id])
    ? previous
    : result;
}
