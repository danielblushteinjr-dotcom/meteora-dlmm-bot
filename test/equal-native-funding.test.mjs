import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildEqualNativeFunding, fitEqualNativeFundingWithRounding } from '../src/equal-native-funding.mjs';
import { EQUAL_BIN_Q64 as Q64 } from '../src/equal-bin-plan.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const price = (activeBin, binStep) => BigInt(sdk.getQPriceFromId(new BN(activeBin), new BN(binStep)).toString());
function input(change = {}) {
  const activeBin = change.activeBin ?? 0, binStep = change.binStep ?? 4;
  return { activeBin, minBinId: -9, maxBinId: 10, binStep, activePriceQ64: price(activeBin, binStep),
    activeBinState: { amountX: 1000000000000n, amountY: 1000000000000n, liquiditySupply: 2000000000000n * Q64 },
    feeRateRaw: 0n, xBudgetRaw: 500000000n, yBudgetRaw: 500000000n, ...change };
}
function assertNativeCoverage(plan) {
  const actual = plan.adds.flatMap(add => Array.from({ length: add.maxBinId - add.minBinId + 1 }, (_, index) => add.minBinId + index));
  assert.deepEqual(actual, plan.fundedBinIds); assert.equal(new Set(actual).size, actual.length);
  assert.equal(plan.equalityPrediction.valid, true); assert.ok(plan.equalityPrediction.maximumDeviationBpsCeil <= 101n);
  assert.ok(plan.totalInputValueScaled <= plan.totalOwnedValueScaled);
  for (const add of plan.adds) assert.equal(add.deltaY, 0n);
}

test('Active normal widths one through four retain native exact coverage and marked-value equality', () => {
  for (const width of [1, 2, 3, 4]) {
    const minBinId = -Math.floor((width - 1) / 2), maxBinId = minBinId + width - 1;
    const below = -minBinId, above = maxBinId;
    const plan = buildEqualNativeFunding(input({ minBinId, maxBinId,
      xBudgetRaw: BigInt(above * 2 + 1) * 500_000_000n, yBudgetRaw: BigInt(below * 2 + 1) * 500_000_000n }));
    assertNativeCoverage(plan); assert.equal(plan.fundedBinIds.length, width);
  }
});

test('native helper merges cheap active Y composition and constant bids with an affine X add', () => {
  const source = input(), plan = buildEqualNativeFunding(source);
  assertNativeCoverage(plan); assert.equal(plan.activeInputAsset, 'Y'); assert.equal(plan.mergedActiveY, true);
  assert.equal(plan.adds.length, 1); assert.equal(plan.adds[0].favorXInActiveBin, false);
  assert.equal(plan.canFundWithoutSwap, true); assert.ok(plan.depositedXRaw <= source.xBudgetRaw); assert.ok(plan.depositedYRaw <= source.yBudgetRaw);
  assert.equal(plan.netDepositedXRaw, plan.predictedBins.reduce((sum, bin) => sum + bin.xRaw, 0n));
  const amounts = plan.adds.flatMap(add => sdk.toAmountIntoBins(new BN(source.activeBin), new BN(add.minDeltaId), new BN(add.maxDeltaId),
    new BN(String(add.deltaX)), new BN(String(add.deltaY)), new BN(String(add.x0)), new BN(String(add.y0)), new BN(source.binStep), add.favorXInActiveBin));
  assert.equal(plan.depositedXRaw, amounts.reduce((sum, bin) => sum + BigInt(bin.amountX.toString()), 0n));
  assert.equal(plan.depositedYRaw, amounts.reduce((sum, bin) => sum + BigInt(bin.amountY.toString()), 0n));
  assert.equal(source.activeBinState.amountX, 1000000000000n, 'actual pool state is never mutated');
});

test('higher active composition fees receive a compensated separate active input and change gross funding ratio', () => {
  const plan = buildEqualNativeFunding(input({ feeRateRaw: 30000000n }));
  assertNativeCoverage(plan); assert.equal(plan.activeInputAsset, 'Y'); assert.equal(plan.mergedActiveY, false);
  assert.equal(plan.adds.length, 2, 'the active-Y correction shares an add with the first X profile');
  assert.ok(plan.activeInputRaw * Q64 >= plan.targetPerBinValueScaled);
  assert.ok(plan.activePrediction.feeYRaw > 0n); assert.equal(plan.surplusSide, 'X'); assert.equal(plan.canFundWithoutSwap, false);
  assert.ok(plan.shortfallYRaw > 0n); assert.ok(plan.targetFundingXValueNumerator < plan.targetFundingValueDenominator / 2n);
  assert.ok(plan.depositedYRaw > plan.netDepositedYRaw, 'gross native Y consumed differs from post-composition LP Y');
});

test('post-quote budgets expose both surplus directions and never borrow unrelated wallet assets', () => {
  for (const [xBudgetRaw, yBudgetRaw, surplusSide] of [[900000000n, 100000000n, 'X'], [100000000n, 900000000n, 'Y'], [1000000000n, 0n, 'X'], [0n, 1000000000n, 'Y']]) {
    const plan = buildEqualNativeFunding(input({ xBudgetRaw, yBudgetRaw })); assertNativeCoverage(plan);
    assert.equal(plan.surplusSide, surplusSide); assert.equal(plan.canFundWithoutSwap, false);
    assert.equal(plan.totalOwnedValueScaled, 1000000000n * Q64);
  }
});

test('active X input is encoded in quote units rather than raw X units', () => {
  const source = input({ activeBin: 100, minBinId: 100, maxBinId: 104, xBudgetRaw: 1000000000n, yBudgetRaw: 0n });
  const plan = buildEqualNativeFunding(source); assertNativeCoverage(plan); assert.equal(plan.activeInputAsset, 'X');
  const activeAdd = plan.adds.find(add => add.minBinId === 100 && add.maxBinId === 100);
  const inverse = price(-100, 4);
  assert.equal(activeAdd.x0 * inverse / Q64, plan.activeInputRaw); assert.notEqual(activeAdd.x0, plan.activeInputRaw);
  assert.equal(plan.depositedYRaw, 0n); assert.equal(plan.canFundWithoutSwap, true);
});

test('wide and slid ranges use bounded affine pieces with complete nonoverlapping coverage', () => {
  for (const [binStep, activeBin, minBinId, maxBinId] of [[4, 20, 0, 99], [125, 20, 0, 99], [400, 20, 0, 99], [1000, 20, 0, 99]]) {
    const plan = buildEqualNativeFunding(input({ binStep, activeBin, minBinId, maxBinId, xBudgetRaw: 100000000000n, yBudgetRaw: 100000000000n }));
    assertNativeCoverage(plan); assert.equal(plan.predictedBins.length, 100); assert.ok(plan.affine.segments.length >= 1);
  }
});

test('empty and out-of-range active bins, malformed inputs and unrepresentable capital fail explicitly', () => {
  const empty = buildEqualNativeFunding(input({ activeBinState: { amountX: 0n, amountY: 0n, liquiditySupply: 0n } })); assertNativeCoverage(empty);
  const below = buildEqualNativeFunding(input({ activeBin: 100, minBinId: 0, maxBinId: 19, activeBinState: null }));
  assertNativeCoverage(below); assert.equal(below.activeInputAsset, null); assert.equal(below.depositedXRaw, 0n); assert.equal(below.adds.length, 1);
  for (const change of [{ xBudgetRaw: 1 }, { xBudgetRaw: 1n << 64n }, { activePriceQ64: 1n }, { activeBinState: null }, { feeRateRaw: 1000000000n },
    { minBinId: 0, maxBinId: 5 }, { xBudgetRaw: 0n, yBudgetRaw: 0n }, { xBudgetRaw: 1n, yBudgetRaw: 1n }]) assert.throws(() => buildEqualNativeFunding(input(change)));
});

test('bounded rounding repair fits tiny prefix shortfalls without weakening input caps or equal-bin values', () => {
  const seedArgs = input({ minBinId: -7, maxBinId: 7, xBudgetRaw: 466666666n, yBudgetRaw: 533333334n });
  const seed = buildEqualNativeFunding(seedArgs), total = 1000000000n;
  for (const [side, shortfall] of [['X', 1n], ['X', 2n], ['Y', 1n], ['Y', 2n]]) {
    const xBudgetRaw = side === 'X' ? seed.requiredXRaw - shortfall : total - (seed.requiredYRaw - shortfall),
      yBudgetRaw = total - xBudgetRaw, source = { ...seedArgs, xBudgetRaw, yBudgetRaw };
    const before = buildEqualNativeFunding(source); assert.equal(before.canFundWithoutSwap, false);
    const fit = fitEqualNativeFundingWithRounding(source); assertNativeCoverage(fit);
    assert.equal(fit.roundingHeadroomApplied, true); assert.equal(fit.canFundWithoutSwap, true);
    assert.ok(fit.requiredXRaw <= xBudgetRaw); assert.ok(fit.requiredYRaw <= yBudgetRaw);
    assert.ok(fit.valueBudgetReductionScaled > 0n); assert.ok(fit.valueBudgetReductionScaled <= fit.maxRoundingReductionScaled);
    assert.equal(fit.totalOwnedValueScaled, total * Q64, 'the ownership budget is unchanged');
    assert.equal(fit.targetValueBudgetScaled + fit.valueBudgetReductionScaled, fit.totalOwnedValueScaled);
    assert.ok(fit.totalInputValueScaled * 10000n >= fit.totalOwnedValueScaled * 9999n, 'at least99.99% of deployable capital remains allocated');
    assert.equal(fit.requiredXRaw + fit.residualXRaw, xBudgetRaw); assert.equal(fit.requiredYRaw + fit.residualYRaw, yBudgetRaw);
    assert.equal(fit.imbalanceNumerator, xBudgetRaw * fit.requiredYRaw - yBudgetRaw * fit.requiredXRaw, 'surplus still uses actual credits');
  }
});

test('rounding headroom cannot conceal material imbalance or claim a broader capital allowance', () => {
  const source = input({ minBinId: -7, maxBinId: 7, xBudgetRaw: 100000000n, yBudgetRaw: 900000000n });
  assert.throws(() => fitEqualNativeFundingWithRounding(source), { code: 'INSUFFICIENT_BIN_FUNDING' });
  const base = buildEqualNativeFunding(input());
  assert.throws(() => buildEqualNativeFunding({ ...input(), valueBudgetReductionScaled: base.maxRoundingReductionScaled + 1n }), /headroom/);
  assert.throws(() => buildEqualNativeFunding({ ...input(), valueBudgetReductionScaled: -1n }), /nonnegative/);
  const fit = fitEqualNativeFundingWithRounding(input()); assert.equal(fit.roundingHeadroomApplied, false); assert.equal(fit.valueBudgetReductionScaled, 0n);
});
