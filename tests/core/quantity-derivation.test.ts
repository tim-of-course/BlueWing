import assert from 'node:assert/strict';
import test from 'node:test';
import { formatQuantityDerivation } from '../../src/components/quantity-label';

const area = {
  unit: 'ft2',
  baseAmount: 384,
  wastePercent: 10,
  adjustedAmount: 422.4,
  purchasedAmount: 448,
  packageCount: 14,
  packageKind: 'sheets',
} as const;

void test('quantity derivation shows the calculated base, waste and packaged quantity', () => {
  assert.equal(
    formatQuantityDerivation(area),
    '384 ft² base + 10% waste = 422.4 ft² → 14 sheets (448 ft²)',
  );
  assert.equal(
    formatQuantityDerivation({
      ...area,
      packageCount: null,
      purchasedAmount: area.adjustedAmount,
    }),
    '384 ft² base + 10% waste = 422.4 ft²',
  );
});

void test('quantity derivation shows cuts, packed and ordered sticks', () => {
  assert.equal(
    formatQuantityDerivation({
      unit: 'ea',
      baseAmount: 37,
      packedCount: 19,
      wastePercent: 5,
      adjustedAmount: 19.95,
      purchasedAmount: 20,
      packageCount: null,
      stockLength: { value: 10, unit: 'ft' },
    }),
    "37 cuts → 19 sticks + 5% waste → 20 sticks × 10'",
  );
});

void test('quantity derivation distinguishes no allowance from an opening ordered through', () => {
  const noWaste = {
    ...area,
    wastePercent: 0,
    adjustedAmount: 384,
    purchasedAmount: 384,
    packageCount: null,
  };
  assert.equal(
    formatQuantityDerivation(noWaste),
    'Base quantity · no waste or rounding',
  );
  assert.equal(
    formatQuantityDerivation({
      ...noWaste,
      orderArea: 400,
      adjustedAmount: 400,
      purchasedAmount: 400,
    }),
    '384 ft² base → 400 ft² order area',
  );
});
