import { formatLength } from '../core/length';
import type { CalculationOutput } from '../core/types';

const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

export function quantityLabel(value: number, unit: string): string {
  if (unit === 'ft' || unit === 'LF') return formatLength(value);
  if (unit === 'in') return formatLength(value / 12);
  if (unit === 'ft2' || unit === 'SF') return numbers.format(value) + ' ft²';
  return numbers.format(value) + ' ' + (unit === 'count' ? 'ea' : unit);
}

export function formatQuantityDerivation({
  unit,
  baseAmount,
  orderArea,
  packedCount,
  wastePercent,
  adjustedAmount,
  purchasedAmount,
  packageCount,
  packageKind,
  stockLength,
}: Pick<
  CalculationOutput,
  | 'unit'
  | 'baseAmount'
  | 'orderArea'
  | 'packedCount'
  | 'wastePercent'
  | 'adjustedAmount'
  | 'purchasedAmount'
  | 'packageCount'
  | 'packageKind'
  | 'stockLength'
>): string {
  const amount = (value: number) => quantityLabel(value, unit);
  const waste = wastePercent ? ` + ${numbers.format(wastePercent)}% waste` : '';
  if (packedCount !== undefined && stockLength) {
    const packed = packedCount === 1 ? 'stick' : 'sticks';
    const ordered = purchasedAmount === 1 ? 'stick' : 'sticks';
    const cuts = baseAmount === 1 ? 'cut' : 'cuts';
    return `${numbers.format(baseAmount)} ${cuts} → ${numbers.format(packedCount)} ${packed}${waste} → ${numbers.format(purchasedAmount)} ${ordered} × ${quantityLabel(stockLength.value, stockLength.unit)}`;
  }
  const basis = orderArea ?? baseAmount;
  let text = `${amount(baseAmount)} base`;
  if (basis !== baseAmount) text += ` → ${amount(basis)} order area`;
  if (waste) text += `${waste} = ${amount(adjustedAmount)}`;
  if (packageCount !== null) {
    const packages = packageKind ?? 'packages';
    const label = packageCount === 1 ? packages.replace(/s$/, '') : packages;
    return `${text} → ${numbers.format(packageCount)} ${label} (${amount(purchasedAmount)})`;
  }
  if (adjustedAmount !== purchasedAmount)
    return `${text} → ${amount(purchasedAmount)}`;
  return basis !== baseAmount || waste
    ? text
    : 'Base quantity · no waste or rounding';
}

/** A review mark's effective status, or `unreviewed` when an item has no mark. */
export type ReviewDisplayStatus =
  | 'changed'
  | 'question'
  | 'needs-review'
  | 'unreviewed'
  | 'reviewed'
  | 'missing';

/** Most urgent first. Review lists and chips use this order. */
export const reviewStatusOrder: readonly ReviewDisplayStatus[] = [
  'changed',
  'question',
  'needs-review',
  'unreviewed',
  'reviewed',
  'missing',
];

const reviewLabels: Record<ReviewDisplayStatus, [long: string, short: string]> =
  {
    changed: ['Changed since reviewed', 'Changed'],
    question: ['Needs clarification', 'Needs clarification'],
    'needs-review': ['Flagged for review', 'Flagged'],
    unreviewed: ['Not reviewed', 'Not reviewed'],
    reviewed: ['Reviewed', 'Reviewed'],
    missing: ['Source deleted', 'Source deleted'],
  };

/** Glossary label for a review status. `short` suits badges and chips. */
export function reviewStatusLabel(
  status: ReviewDisplayStatus | undefined,
  options: { short?: boolean } = {},
): string {
  return reviewLabels[status ?? 'unreviewed'][options.short ? 1 : 0];
}

export function reviewAttentionLabel(
  status: Exclude<ReviewDisplayStatus, 'reviewed'>,
  count: number,
): string {
  const phrase = {
    changed: 'changed since reviewed',
    question: count === 1 ? 'needs clarification' : 'need clarification',
    'needs-review': 'flagged for review',
    unreviewed: 'not reviewed',
    missing: 'with deleted source',
  }[status];
  return `${String(count)} ${phrase}`;
}
