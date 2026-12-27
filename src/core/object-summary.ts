import type { CalculationSnapshot } from './calculation-state';
import { categoryColor } from './categories';
import { convertQuantity, measureGeometry } from './geometry';
import { quantityLabel } from './quantity-presentation';
import type { ReviewMark } from './review';
import type { GeometryKind, Project, SourceCoverage } from './types';

// These catalog identifiers encode fractional inches. Keep user part
// numbers verbatim, including hyphens, and leave exported data untouched.
export function starterMaterialName(id: string): string | undefined {
  switch (id) {
    case 'steel-stud-3-5-8-20eq':
      return '3-5/8″ 20EQ steel stud';
    case 'steel-kicker-3-5-8-20eq':
      return '3-5/8″ 20EQ steel kicker';
    case 'steel-track-3-5-8-unspecified':
      return '3-5/8″ steel track';
    case 'drywall-5-8-unspecified':
      return '5/8″ drywall';
  }
}

const CUT_LENGTH_EPSILON_FEET = 0.000001;

type Output = CalculationSnapshot['outputs'][number];
type CoverageReason = Exclude<
  keyof SourceCoverage,
  'assignmentsWithEmptyGroups'
>;

interface IndexedOutput {
  output: Output;
  assignmentId: string;
  recipeId: string;
  outputId: string;
  direction: 'add' | 'deduct';
  value: number | null;
  diagnostics: Set<string>;
  cutLengths: number[];
  sourceCount: number;
  modeling: Output['modeling'];
}

interface GeometryOutputs {
  outputs: Map<string, IndexedOutput>;
  coverage?: CoverageReason;
}

export type ObjectOutputIndex = Map<string, GeometryOutputs>;

export function indexOutputsByGeometry(
  snapshot: CalculationSnapshot | null,
): ObjectOutputIndex {
  const index = new Map<string, GeometryOutputs>();
  if (!snapshot) return index;
  function bucket(id: string) {
    let entry = index.get(id);
    if (!entry) {
      entry = { outputs: new Map() };
      index.set(id, entry);
    }
    return entry;
  }

  for (const output of snapshot.outputs) {
    for (const source of output.sources) {
      if (!source.geometryId) continue;
      const assignmentId = source.assignmentId ?? output.assignmentId;
      const recipeId = source.recipeId ?? output.recipeId;
      const outputId = source.outputId ?? output.outputId;
      const direction = source.direction ?? output.direction ?? 'add';
      const modeling =
        source.pieceId || source.surfaceId
          ? 'modeled'
          : source.outputId
            ? 'estimate'
            : source.value === 0
              ? 'modeled' // An opening can remove the entire modeled surface.
              : output.modeling;
      const key = JSON.stringify([
        assignmentId,
        source.outputId ?? output.quantityKey ?? outputId,
        modeling,
        direction,
        output.unit,
      ]);
      const outputs = bucket(source.geometryId).outputs;
      let entry = outputs.get(key);
      if (!entry) {
        entry = {
          output,
          assignmentId,
          recipeId,
          outputId,
          direction,
          value: 0,
          diagnostics: new Set(),
          cutLengths: [],
          sourceCount: 0,
          modeling,
        };
        outputs.set(key, entry);
      }
      const value =
        entry.value === null || source.value === null
          ? null
          : entry.value + source.value;
      entry.value = value !== null && Number.isFinite(value) ? value : null;
      if (source.diagnostic) entry.diagnostics.add(source.diagnostic);
      entry.sourceCount++;
      if (source.cutLength)
        entry.cutLengths.push(convertQuantity(source.cutLength, 'ft').value);
    }
  }

  const reasons: CoverageReason[] = [
    'ungroupedGeometry',
    'geometryInUnassignedGroups',
    'geometryWithIncompatibleRecipes',
    'geometryWithoutOutputOrDiagnostic',
  ];
  for (const reason of reasons) {
    for (const item of snapshot.sourceCoverage[reason].items)
      bucket(item.geometryId).coverage = reason;
  }
  return index;
}

export const itemKindNames: Record<GeometryKind, string> = {
  path: 'Path',
  area: 'Area',
  count: 'Count',
};

const kindPlurals: Record<GeometryKind, string> = {
  path: 'paths',
  area: 'areas',
  count: 'counts',
};

const reviewPriority = [
  'changed',
  'question',
  'needs-review',
  'reviewed',
] as const satisfies readonly ('changed' | ReviewMark['status'])[];
export type ObjectReviewStatus = (typeof reviewPriority)[number];

export function buildObjectSummary(
  project: Project,
  index: ObjectOutputIndex,
  id: string,
  review?: ReadonlyMap<string, ObjectReviewStatus>,
) {
  const geometry = project.geometries[id];
  if (!geometry) return null;
  const measurement = measureGeometry(project, geometry);
  const groups = Object.values(project.groups).filter((group) =>
    group.geometryIds.includes(id),
  );
  const groupIds = new Set(groups.map((group) => group.id));
  const indexed = index.get(id);
  const outputsByAssignment = new Map<string, IndexedOutput[]>();
  for (const output of indexed?.outputs.values() ?? []) {
    const entries = outputsByAssignment.get(output.assignmentId) ?? [];
    entries.push(output);
    outputsByAssignment.set(output.assignmentId, entries);
  }
  const kindPlural = kindPlurals[geometry.kind];
  const statuses = new Set([review?.get(`geometry:${id}`)]);
  let deduct = false;
  const assemblies = Object.values(project.assignments).flatMap(
    (assignment) => {
      if (!groupIds.has(assignment.groupId)) return [];
      if (assignment.direction === 'deduct') deduct = true;
      const recipe = project.recipes[assignment.recipeId];
      if (!recipe) return [];
      const applies = recipe.geometryKinds.includes(geometry.kind);
      if (review && applies) {
        // These are the application IDs issued by resolveConstruction.
        const detailId =
          assignment.geometryDetails?.[id]?.id ?? `${assignment.id}/${id}`;
        if (recipe.wallTemplate) statuses.add(review.get(`wall:${detailId}`));
        if (recipe.ceilingTemplate)
          statuses.add(review.get(`ceiling:${detailId}`));
      }
      const rows = (outputsByAssignment.get(assignment.id) ?? []).map(
        (entry) => {
          const label = quantityLabel(project, {
            ...entry.output,
            recipeId: entry.recipeId,
            outputId: entry.outputId,
            modeling: entry.modeling,
          });
          const firstCut = entry.cutLengths[0];
          const starter =
            entry.modeling === 'modeled' && !entry.output.specialOrder
              ? starterMaterialName(entry.output.materialId)
              : undefined;
          const role = entry.output.role;
          return {
            description: starter
              ? [
                  starter,
                  entry.output.orderDetail,
                  role && role !== 'member' && !starter.endsWith(' ' + role)
                    ? role
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : label.description,
            category: label.category,
            unit: entry.output.unit,
            value: entry.value,
            modeling: entry.modeling,
            direction: entry.direction,
            diagnostics: [...entry.diagnostics],
            cutLength:
              firstCut !== undefined &&
              entry.cutLengths.length === entry.sourceCount &&
              entry.cutLengths.every(
                (cut) => Math.abs(cut - firstCut) < CUT_LENGTH_EPSILON_FEET,
              )
                ? firstCut
                : undefined,
          };
        },
      );
      return [
        {
          name: recipe.name,
          color: categoryColor(
            project,
            recipe.category ?? rows[0]?.category ?? '',
          ),
          applies,
          rows,
        },
      ];
    },
  );
  const firstGroup = groups[0];
  const emptyReason = !firstGroup
    ? 'Add this item to a group with an assembly.'
    : !assemblies.length
      ? groups.length === 1
        ? `${firstGroup.name} has no assemblies yet.`
        : 'None of its groups have assemblies yet.'
      : assemblies.every((assembly) => !assembly.applies)
        ? `Assigned assemblies don't apply to ${kindPlural}.`
        : undefined;
  return {
    geometry,
    measurement,
    groups,
    kindPlural,
    assemblies,
    deduct,
    reviewStatus: reviewPriority.find((status) => statuses.has(status)),
    coverage: indexed?.coverage,
    emptyReason,
  };
}

export type ObjectSummary = NonNullable<ReturnType<typeof buildObjectSummary>>;
