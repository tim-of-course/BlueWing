import { orderGroups } from './material-orders';
import { convertQuantity } from './geometry';
import type { CalculationSnapshot } from './calculation-state';
import type { LengthUnit, Project, Quantity } from './types';
import { assemblyOutputs } from './systems';
import { takeoffProject, takeoffContext } from './takeoffs';
import type { Takeoff } from './types';

type Output = CalculationSnapshot['outputs'][number];
export interface PhysicalLength {
  value: number;
  unit: LengthUnit;
}
export interface QuantitySourceIdentity {
  groupId: string | null;
  groupLabel: string | null;
  assignmentId: string | null;
  recipeId: string | null;
  outputId: string | null;
  materialId: string | null;
}
export interface QuantitySourceRef {
  outputId?: string;
  assignmentId?: string | null;
  groupId?: string | null;
  recipeId?: string | null;
  geometryId: string | null;
  sheetId: string | null;
  pieceId: string | null;
  surfaceId: string | null;
}
export interface OrderRow {
  specialOrder?: true;
  direction: 'add' | 'deduct';
  grossQuantity: number;
  lineId: string;
  baseDescription: string;
  description: string;
  quantity: number;
  unit: 'LF' | 'SF' | 'count';
  category: string;
  source: QuantitySourceIdentity;
  pieceCount?: number;
  pieceLength?: PhysicalLength;
  cutSchedule?: { count: number; length: PhysicalLength }[];
  provenance: {
    basis: 'purchased';
    grossArea?: number;
    openingArea?: number;
    openingWastePercent?: number;
    packedCount?: number;
    wastePercent?: number;
    wasteAmount?: number;
    packageSize?: number;
    packageCount?: number | null;
    originalAmount: number | null;
    originalUnit: Output['unit'];
    physicalLengthSource?: 'stock' | 'cut';
    sourceRefs: QuantitySourceRef[];
    modelingStatus: Output['modeling'];
  };
}
export interface TakeoffRow extends OrderRow {
  orderId: string;
  orderQuantity: number;
  subItem: { kind: 'group' | 'rounding'; label: string };
  packageQuantity?: number;
}
/** Producer issues for Bluewing's UI; these never become imported placeholder items. */
export interface QuantityIssue {
  direction: 'add' | 'deduct';
  lineId: string | null;
  baseDescription: string;
  description: string;
  category: string;
  provenance: {
    basis: 'purchased';
    originalAmount: number | null;
    originalUnit: Output['unit'] | null;
    modelingStatus: Output['modeling'];
  };
  source: QuantitySourceIdentity;
  sourceRefs: QuantitySourceRef[];
  code:
    | 'incomplete'
    | 'unresolved'
    | 'invalid-quantity'
    | 'invalid-stock-length'
    | 'missing-physical-length'
    | 'unsupported-unit'
    | 'missing-line-identity';
  reason: string;
  diagnostics: string[];
}
export interface TakeoffEnvelope {
  kind: 'bluewing.takeoff';
  version: 3;
  takeoff: Pick<Takeoff, 'id' | 'name' | 'kind'>;
  project: { id: string; name: string; revision: string };
  exportedAt: string;
  calculationComplete: boolean;
  coverage: {
    modeledOutputs: number;
    estimateOutputs: number;
    unresolvedOutputs: number;
    complete: boolean;
  };
  rows: TakeoffRow[];
}

export function lengthInFeet(length: Quantity): number | undefined {
  if (
    (length.unit !== 'ft' && length.unit !== 'in') ||
    !Number.isFinite(length.value) ||
    length.value <= 0
  )
    return undefined;
  return convertQuantity(length, 'ft').value;
}
const number = (value: number) => String(Number(value.toPrecision(12)));

/** UI labels always read current project metadata, even when its calculation is cached. */
export function quantityLabel(project: Project, output: Output) {
  const recipe = project.recipes[output.recipeId];
  const definition = recipe
    ? assemblyOutputs(recipe).find(
        ({ output: entry }) => entry.id === output.outputId,
      )
    : undefined;
  return {
    inputDefinitions:
      definition?.component?.assembly.inputs ?? recipe?.inputs ?? [],
    description:
      output.specialOrder || output.orderDetail
        ? output.name
        : (definition?.output.name ??
          (output.modeling === 'modeled'
            ? `${output.materialId.replaceAll(/[-_]/g, ' ')}${output.role ? ` · ${output.role.replaceAll(/[-_]/g, ' ')}` : ''}`
            : output.name)),
    category:
      output.category ??
      definition?.component?.assembly.category ??
      recipe?.category ??
      '',
  };
}

interface PresentedQuantity extends ReturnType<typeof quantityLabel> {
  output: Output;
  missing?: 'input' | 'calibration' | 'piece-length';
  row: OrderRow | null;
  subItems: TakeoffRow[];
  issue: QuantityIssue | null;
}

/** One projection per existing engine bucket: never reapply waste, round, or split purchases. */
export function presentQuantities(
  project: Project,
  result: CalculationSnapshot,
): PresentedQuantity[] {
  project = takeoffProject(project);
  const takeoff = takeoffContext(project);
  if (result.context && result.context.takeoffId !== takeoff.id)
    throw new Error('Calculation belongs to another takeoff');
  return result.outputs.map((output) => {
    const direction = output.direction ?? 'add';
    const label = quantityLabel(project, output);
    const source: QuantitySourceIdentity = {
      groupId: output.groupId || null,
      groupLabel: project.groups[output.groupId]?.name ?? null,
      assignmentId: output.assignmentId || null,
      recipeId: output.recipeId || null,
      outputId: output.modeling === 'estimate' ? output.outputId || null : null,
      materialId:
        output.modeling === 'unresolved' ? null : output.materialId || null,
    };
    const sourceRefs = output.sources.map((entry): QuantitySourceRef => ({
      ...(entry.outputId ? { outputId: entry.outputId } : {}),
      groupId: entry.groupId ?? (output.groupId || null),
      assignmentId: entry.assignmentId ?? (output.assignmentId || null),
      recipeId: entry.recipeId ?? (output.recipeId || null),
      geometryId: entry.geometryId || null,
      sheetId: project.geometries[entry.geometryId]?.sheetId ?? null,
      pieceId: entry.pieceId ?? null,
      surfaceId: entry.surfaceId ?? null,
    }));
    const lineId = output.quantityKey
      ? `bwq3:${encodeURIComponent(takeoff.id)}:${encodeURIComponent(output.quantityKey)}`
      : null;
    const skip = (code: QuantityIssue['code'], reason: string) => ({
      output,
      ...label,
      row: null,
      subItems: [] as TakeoffRow[],
      issue: {
        direction,
        lineId,
        baseDescription: label.description,
        description: label.description,
        category: label.category,
        provenance: {
          basis: 'purchased',
          originalAmount:
            output.modeling !== 'unresolved' &&
            Number.isFinite(output.purchasedAmount) &&
            (output.complete ||
              output.sources.some(
                (source) =>
                  source.value !== null && Number.isFinite(source.value),
              ))
              ? output.purchasedAmount
              : null,
          originalUnit: output.modeling === 'unresolved' ? null : output.unit,
          modelingStatus: output.modeling,
        },
        source,
        sourceRefs,
        code,
        reason,
        diagnostics: [...output.diagnostics],
      } satisfies QuantityIssue,
    });
    if (output.modeling === 'unresolved')
      return skip(
        'unresolved',
        'Resolve this assembly or drawing source before exporting.',
      );
    if (!lineId)
      return skip(
        'missing-line-identity',
        'Recalculate this output to obtain its semantic purchase bucket identity.',
      );
    const recipe = project.recipes[output.recipeId];
    const definition = recipe
      ? assemblyOutputs(recipe).find(
          ({ output: item }) => item.id === output.outputId,
        )
      : undefined;
    const dimensionedPiece =
      output.unit === 'ea' &&
      (definition?.output.piece !== undefined ||
        output.modeling === 'modeled' ||
        output.role !== undefined ||
        output.stockLength != null ||
        output.cutLength != null);
    const missingInput =
      !output.complete &&
      output.sources.some((entry) =>
        label.inputDefinitions.some(
          (input) =>
            input.type === 'number' &&
            (input.unit === 'ft' ||
              input.unit === 'in' ||
              input.unit === 'ft2') &&
            entry.inputs[input.name] === undefined &&
            input.default === undefined,
        ),
      );
    const missingCalibration =
      !output.complete &&
      output.unit !== 'scalar' &&
      (output.unit !== 'ea' || dimensionedPiece) &&
      output.sources.some((entry) => {
        const geometry = project.geometries[entry.geometryId];
        return (
          geometry &&
          geometry.kind !== 'count' &&
          !project.sheets[geometry.sheetId]?.calibration
        );
      });
    const missingPieceLength =
      dimensionedPiece &&
      output.complete &&
      output.stockLength == null &&
      output.cutLength == null;
    const missing = missingInput
      ? 'input'
      : missingCalibration
        ? 'calibration'
        : missingPieceLength
          ? 'piece-length'
          : undefined;
    // A known material with missing dimensions is deliberately import-ready at zero.
    // EstiMaker receives descriptions and numbers, not a second validity workflow.
    if (output.unit !== 'scalar' && missing) {
      const unit: TakeoffRow['unit'] =
        output.unit === 'ft2'
          ? 'SF'
          : output.unit === 'ea' && !dimensionedPiece
            ? 'count'
            : 'LF';
      const row: OrderRow = {
        direction,
        grossQuantity: 0,
        lineId,
        baseDescription: label.description,
        description: `${label.description} (missing quantity)`,
        quantity: 0,
        unit,
        category: label.category,
        source,
        provenance: {
          basis: 'purchased',
          originalAmount: null,
          originalUnit: output.unit,
          sourceRefs,
          modelingStatus: output.modeling,
        },
      };
      return {
        output,
        ...label,
        missing,
        row,
        subItems: orderLines(project, output, row),
        issue: null,
      };
    }
    if (
      !output.complete ||
      output.sources.some((entry) => entry.value === null || entry.diagnostic)
    )
      return skip(
        'incomplete',
        'Correct the calculation diagnostics on this assignment or drawing source.',
      );
    if (!Number.isFinite(output.purchasedAmount) || output.purchasedAmount < 0)
      return skip(
        'invalid-quantity',
        'Purchased quantity must be finite and nonnegative.',
      );
    let quantity: number;
    let unit: TakeoffRow['unit'];
    let pieces: Pick<TakeoffRow, 'pieceCount' | 'pieceLength' | 'cutSchedule'> =
      {};
    let physicalLengthSource: 'stock' | 'cut' | undefined;
    let description = label.description;
    if (output.unit === 'ea' && !dimensionedPiece) {
      quantity = output.purchasedAmount;
      unit = 'count';
      description = `${label.description} (count)`;
    } else if (output.unit === 'ea') {
      // Missing stock permits a cut; supplied invalid stock never selects cut instead.
      const hasStock = output.stockLength != null;
      const length = hasStock ? output.stockLength : output.cutLength;
      const feet = length ? lengthInFeet(length) : undefined;
      if (!length || feet === undefined)
        return skip(
          hasStock ? 'invalid-stock-length' : 'missing-physical-length',
          'Enter a positive physical stock length, or a cut length when no stock is supplied.',
        );
      physicalLengthSource = hasStock ? 'stock' : 'cut';
      quantity = output.purchasedAmount * feet;
      description = output.specialOrder
        ? label.description
        : `${label.description} · ${number(feet)}ft (${number(output.purchasedAmount)}pc)`;
      unit = 'LF';
      const schedule = new Map<
        string,
        { count: number; length: PhysicalLength }
      >();
      for (const entry of output.sources) {
        if (
          !entry.cutLength ||
          lengthInFeet(entry.cutLength) === undefined ||
          entry.value === null
        )
          continue;
        const key = JSON.stringify(entry.cutLength);
        const cut = schedule.get(key) ?? {
          count: 0,
          length: {
            value: entry.cutLength.value,
            unit: entry.cutLength.unit as LengthUnit,
          },
        };
        cut.count += entry.value;
        schedule.set(key, cut);
      }
      pieces = {
        pieceCount: output.purchasedAmount,
        pieceLength: { value: length.value, unit: length.unit as LengthUnit },
        cutSchedule: [...schedule.values()],
      };
    } else if (output.unit === 'ft' || output.unit === 'in') {
      quantity = convertQuantity(
        { value: output.purchasedAmount, unit: output.unit },
        'ft',
      ).value;
      unit = 'LF';
    } else if (output.unit === 'ft2') {
      quantity = output.purchasedAmount;
      unit = 'SF';
    } else
      return skip(
        'unsupported-unit',
        'This output has no physical LF/SF dimension. Use a length, area, or dimensioned piece output.',
      );
    if (!Number.isFinite(quantity))
      return skip(
        'invalid-quantity',
        'Converted purchased quantity is not finite.',
      );
    const row: OrderRow = {
      ...(output.specialOrder ? { specialOrder: true } : {}),
      ...(output.packageCount !== null && !dimensionedPiece
        ? { pieceCount: output.packageCount }
        : {}),
      direction,
      grossQuantity: quantity,
      lineId,
      baseDescription: label.description,
      description,
      quantity:
        quantity === 0 ? 0 : quantity * (direction === 'deduct' ? -1 : 1),
      unit,
      category: label.category,
      source,
      ...pieces,
      provenance: {
        basis: 'purchased',
        originalAmount: output.purchasedAmount,
        ...(output.grossArea === undefined
          ? {}
          : {
              grossArea: output.grossArea,
              openingArea: output.openingArea ?? 0,
              openingWastePercent: output.grossArea
                ? ((output.openingArea ?? 0) * 100) / output.grossArea
                : 0,
            }),
        ...(output.packedCount === undefined
          ? {}
          : {
              packedCount: output.packedCount,
              ...(output.packageSize === undefined
                ? {}
                : { packageSize: output.packageSize }),
              wastePercent: output.wastePercent,
              wasteAmount: output.wasteAmount,
              packageCount: output.packageCount,
            }),
        ...(output.packageSize === undefined
          ? {}
          : {
              packageSize: output.packageSize,
              packageCount: output.packageCount,
            }),
        originalUnit: output.unit,
        ...(physicalLengthSource ? { physicalLengthSource } : {}),
        sourceRefs,
        modelingStatus: output.modeling,
      },
    };
    return {
      output,
      ...label,
      row,
      subItems: orderLines(project, output, row),
      issue: null,
    };
  });
}

function orderLines(
  project: Project,
  output: Output,
  row: OrderRow,
): TakeoffRow[] {
  const factor = row.pieceLength
    ? (lengthInFeet(row.pieceLength) ?? 0)
    : output.unit === 'in'
      ? 1 / 12
      : 1;
  const refsByGroup = new Map<string, QuantitySourceRef[]>();
  for (const ref of row.provenance.sourceRefs) {
    const group = ref.groupId ?? output.groupId;
    const refs = refsByGroup.get(group) ?? [];
    refs.push(ref);
    refsByGroup.set(group, refs);
  }
  const line = (
    kind: 'group' | 'rounding',
    groupId: string | null,
    label: string,
    grossQuantity: number,
  ): TakeoffRow => {
    const refs = groupId === null ? [] : (refsByGroup.get(groupId) ?? []);
    const common = (key: 'assignmentId' | 'recipeId') =>
      refs.length
        ? refs.every((r) => r[key] === refs[0]?.[key])
          ? (refs[0]?.[key] ?? null)
          : null
        : kind === 'group'
          ? row.source[key]
          : null;
    return {
      ...row,
      orderId: row.lineId,
      orderQuantity: row.grossQuantity,
      lineId:
        row.lineId + ':' + encodeURIComponent(JSON.stringify([kind, groupId])),
      subItem: { kind, label },
      grossQuantity,
      quantity:
        row.direction === 'deduct' && grossQuantity !== 0
          ? -grossQuantity
          : grossQuantity,
      ...(output.packageSize && !output.role
        ? { packageQuantity: grossQuantity / (output.packageSize * factor) }
        : {}),
      source: {
        ...row.source,
        groupId,
        groupLabel: kind === 'group' ? label : null,
        assignmentId: common('assignmentId'),
        recipeId: common('recipeId'),
      },
      provenance: { ...row.provenance, sourceRefs: refs },
    };
  };
  const groups = orderGroups(output);
  const rows = groups.map((g) =>
    line(
      'group',
      g.groupId || null,
      project.groups[g.groupId]?.name ?? g.groupId,
      row.provenance.originalAmount === null ? 0 : g.amount * factor,
    ),
  );
  if (
    row.provenance.originalAmount !== null &&
    (output.packageSize !== undefined || !!output.role)
  ) {
    const delta =
      row.grossQuantity - rows.reduce((n, r) => n + r.grossQuantity, 0);
    const rounding =
      Math.abs(delta) <= Number.EPSILON * Math.max(1, row.grossQuantity) * 32
        ? 0
        : delta;
    rows.push(
      line(
        'rounding',
        null,
        output.stockLength ? 'Offcuts, waste and rounding' : 'Rounding',
        rounding,
      ),
    );
  }
  return rows;
}

export function estiMakerTakeoff(
  project: Project,
  result: CalculationSnapshot,
  exportedAt = new Date().toISOString(),
): TakeoffEnvelope {
  const entries = presentQuantities(project, result);
  const takeoff = takeoffContext(project);
  if (!project.id.trim())
    throw new Error('EstiMaker export requires a project identity.');
  const issues = entries.flatMap((entry) => (entry.issue ? [entry.issue] : []));
  if (issues.length)
    throw new Error(
      `Cannot export to EstiMaker: ${issues.map((issue) => `${issue.description}: ${issue.reason}`).join('; ')}`,
    );
  const rows = entries.flatMap((entry) => entry.subItems);
  if (new Set(rows.map((row) => row.lineId)).size !== rows.length)
    throw new Error('EstiMaker export contains duplicate line identities.');
  return {
    kind: 'bluewing.takeoff',
    version: 3,
    takeoff: { id: takeoff.id, name: takeoff.name, kind: takeoff.kind },
    project: {
      id: project.id,
      name: project.name,
      revision: String(project.revision),
    },
    exportedAt,
    calculationComplete: result.complete,
    coverage: {
      ...result.coverage,
      unresolvedOutputs: result.outputs.filter(
        (output) => output.modeling === 'unresolved',
      ).length,
    },
    rows,
  };
}
