import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EQUAL_BIN_Q64 as Q64, equalBinWindowTarget, resolveEqualExecutionTarget, assertEqualExecutionTarget, markedBinValueScaled, planEqualBinFunding,
  buildEqualBinWeights, assessEqualBinValues, assertEqualBinValues, planAffineAskProfile, encodeAffineAskProfile } from '../src/equal-bin-plan.mjs';
import { EDGE_BIN_WIDTHS, centeredEdgeRange, centeredEdgeRangeForSource, isCenteredEdgeRange } from '../src/edge-range.mjs';
const ids = (lower, count) => Array.from({ length: count }, (_, index) => lower + index);
const base = { activeBin: 10, minBinId: 0, maxBinId: 19, xRaw: 9500n, yRaw: 21000n,
  activePriceQ64: 2n * Q64, activeBinXRaw: 100n, activeBinYRaw: 200n };

test('outer twenty-percent entry recenters the full window and inner fees reuse its exact bounds', () => {
  const up = equalBinWindowTarget({ activeBin: 16, fundedBinIds: ids(0, 20), width: 20 });
  assert.equal(up.action, 'recenter'); assert.equal(up.minBinId, 7); assert.equal(up.maxBinId, 26);
  assert.deepEqual(up.fundedBinIds, ids(7, 20)); assert.equal(isCenteredEdgeRange(up), true);
  const down = equalBinWindowTarget({ activeBin: 3, fundedBinIds: ids(0, 20), width: 20 });
  assert.equal(down.action, 'recenter'); assert.equal(down.minBinId, -7); assert.equal(down.maxBinId, 12);
  assert.equal(isCenteredEdgeRange(down), true);
  for (const activeBin of [4, 10, 15]) {
    const hold = equalBinWindowTarget({ activeBin, fundedBinIds: ids(0, 20), width: 20 });
    assert.equal(hold.action, 'hold'); assert.equal(hold.rebalance, false);
    const compound = equalBinWindowTarget({ activeBin, fundedBinIds: ids(0, 20), width: 20, compoundFees: true });
    assert.equal(compound.action, 'compound_equal'); assert.equal(compound.rebalance, true); assert.deepEqual(compound.fundedBinIds, ids(0, 20));
  }
  const jump = equalBinWindowTarget({ activeBin: 30, fundedBinIds: ids(0, 20), width: 20 });
  assert.equal(jump.action, 'recenter'); assert.equal(jump.minBinId, 21); assert.equal(jump.maxBinId, 40);
  assert.equal(equalBinWindowTarget({ activeBin: 30, fundedBinIds: jump.fundedBinIds, width: 20 }).action, 'hold');
  const resized = equalBinWindowTarget({ activeBin: 100, fundedBinIds: [99, 100], width: 15 });
  assert.equal(resized.action, 'resize'); assert.deepEqual(resized.fundedBinIds, ids(93, 15));
  assert.throws(() => equalBinWindowTarget({ activeBin: 1, fundedBinIds: [1, 1], width: 5 }), /layout/);
});

test('supported edge boundaries recenter once with unchanged width, equal side counts and no immediate churn', () => {
  for (const width of [5, 10, 30, 100]) {
    const fundedBinIds = ids(-100, width), edge = Math.ceil(width / 5), min = fundedBinIds[0], max = fundedBinIds.at(-1);
    for (const activeBin of [min + edge, max - edge]) {
      const target = equalBinWindowTarget({ activeBin, fundedBinIds, width });
      assert.equal(target.action, 'hold'); assert.equal(target.rebalance, false); assert.deepEqual(target.fundedBinIds, fundedBinIds);
    }
    for (const activeBin of [min + edge - 1, max - edge + 1, min - 100000, max + 100000]) {
      const target = equalBinWindowTarget({ activeBin, fundedBinIds, width });
      assert.equal(target.action, 'recenter'); assert.equal(target.rebalance, true);
      assert.deepEqual(target.fundedBinIds, centeredEdgeRangeForSource({ activeBin, width, sourceMinBinId: min, sourceMaxBinId: max }).fundedBinIds);
      assert.equal(target.fundedBinIds.length, width); assert.equal(target.maxBinId - target.minBinId + 1, width);
      const lower = BigInt(activeBin) * 2n < BigInt(min) + BigInt(max);
      const below = Math.floor((width - 1) / 2) + (width % 2 === 0 && lower ? 1 : 0);
      assert.equal(target.activeBin - target.minBinId, below);
      assert.equal(target.maxBinId - target.activeBin, width - 1 - below);
      assert.equal(target.removeBinId, undefined); assert.equal(target.addBinId, undefined); assert.equal(target.remainingShiftsToInner, undefined);
      const again = equalBinWindowTarget({ activeBin, fundedBinIds: target.fundedBinIds, width });
      assert.equal(again.action, 'hold'); assert.equal(again.rebalance, false);
      const withFees = equalBinWindowTarget({ activeBin, fundedBinIds, width, compoundFees: true });
      assert.equal(withFees.action, 'recenter'); assert.deepEqual(withFees.fundedBinIds, target.fundedBinIds);
    }
  }
});

test('resize uses actual funded source bounds while empty layouts keep the default center', () => {
  const lower = equalBinWindowTarget({ activeBin: 2, fundedBinIds: ids(0, 20), width: 10 });
  assert.equal(lower.action, 'resize'); assert.deepEqual([lower.minBinId, lower.maxBinId], [-3, 6]);
  assert.equal(isCenteredEdgeRange({ ...lower, activeBin: 1 }), true);
  const upper = equalBinWindowTarget({ activeBin: 18, fundedBinIds: ids(0, 20), width: 10 });
  assert.equal(upper.action, 'resize'); assert.deepEqual([upper.minBinId, upper.maxBinId], [14, 23]);
  assert.equal(isCenteredEdgeRange({ ...upper, activeBin: 19 }), true);
  const sparse = equalBinWindowTarget({ activeBin: 2, fundedBinIds: [19, 0, 5], width: 10 });
  assert.deepEqual(sparse.fundedBinIds, lower.fundedBinIds, 'funded extremes are sorted before orientation');
  const empty = equalBinWindowTarget({ activeBin: 2, fundedBinIds: [], width: 10 });
  assert.equal(empty.action, 'resize'); assert.deepEqual(empty.fundedBinIds, centeredEdgeRange({ activeBin: 2, width: 10 }).fundedBinIds);
});

test('odd and even execution targets center the actual quoted price without changing the authorized edge action', () => {
  for (const width of [5, 10, 30]) {
    const oldIds = ids(0, width), sourceTarget = equalBinWindowTarget({ activeBin: 0, fundedBinIds: oldIds, width });
    const sourceBefore = JSON.stringify(sourceTarget);
    for (const expectedActiveBin of [-20, -1, 0, 1, 20]) {
      const target = resolveEqualExecutionTarget({ sourceTarget, expectedActiveBin,
        sourceFundedMinBinId: oldIds[0], sourceFundedMaxBinId: oldIds.at(-1) });
      assert.equal(target.action, 'recenter'); assert.equal(target.reason, sourceTarget.reason); assert.equal(target.rebalance, true);
      assert.equal(target.width, width); assert.equal(target.fundedBinIds.length, width);
      assert.equal(target.activeBin, expectedActiveBin); assert.equal(isCenteredEdgeRange(target), true);
      assert.deepEqual(target.fundedBinIds, centeredEdgeRangeForSource({ activeBin: expectedActiveBin, width,
        sourceMinBinId: oldIds[0], sourceMaxBinId: oldIds.at(-1) }).fundedBinIds);
      if (width === 5) assert.equal(target.activeBin - target.minBinId, 2, 'an odd range has exactly one post-swap middle bin');
    }
    assert.equal(JSON.stringify(sourceTarget), sourceBefore, 'quote resolution never mutates the initial trigger authorization');
  }
  const resize = equalBinWindowTarget({ activeBin: 5, fundedBinIds: ids(0, 19), width: 5 });
  const moved = resolveEqualExecutionTarget({ sourceTarget: resize, expectedActiveBin: 4, sourceFundedMinBinId: 0, sourceFundedMaxBinId: 18 });
  assert.equal(moved.action, 'resize'); assert.deepEqual(moved.fundedBinIds, ids(2, 5));
});

test('fee-only equality keeps the exact source window while the quoted price remains inside it', () => {
  const sourceTarget = equalBinWindowTarget({ activeBin: 2, fundedBinIds: ids(0, 5), width: 5, compoundFees: true });
  assert.equal(sourceTarget.action, 'compound_equal');
  for (const expectedActiveBin of [0, 1, 2, 3, 4]) {
    const target = resolveEqualExecutionTarget({ sourceTarget, expectedActiveBin });
    assert.deepEqual(target.fundedBinIds, ids(0, 5)); assert.equal(target.activeBin, expectedActiveBin);
  }
  for (const expectedActiveBin of [-1, 5]) assert.throws(() => resolveEqualExecutionTarget({ sourceTarget, expectedActiveBin }), { code: 'EQUAL_WAIT' });
});

test('execution target validation rejects unbound widths, actions, malformed IDs and changed fee windows', () => {
  const sourceTarget = { ...equalBinWindowTarget({ activeBin: 0, fundedBinIds: ids(0, 5), width: 5 }), targetPolicy: 'post-swap-center' };
  const input = { sourceTarget, expectedActiveBin: -1, sourceFundedMinBinId: 0, sourceFundedMaxBinId: 4 };
  const valid = resolveEqualExecutionTarget(input);
  assert.equal(valid.targetPolicy, sourceTarget.targetPolicy);
  for (const patch of [{ width: 10 }, { action: 'compound_equal' }, { reason: 'invented' }, { rebalance: false },
    { targetPolicy: 'source-center' }, { activeBin: 0 }, { fundedBinIds: valid.fundedBinIds.slice().reverse() },
    { minBinId: valid.minBinId - 1, maxBinId: valid.maxBinId - 1, fundedBinIds: ids(valid.minBinId - 1, 5) }]) {
    assert.throws(() => assertEqualExecutionTarget({ sourceTarget, target: { ...valid, ...patch }, expectedActiveBin: -1 }));
  }
  for (const patch of [{ expectedActiveBin: NaN }, { sourceFundedMinBinId: undefined }, { sourceFundedMaxBinId: -1 },
    { sourceTarget: { ...sourceTarget, width: 6 } }, { sourceTarget: { ...sourceTarget, rebalance: false } }]) {
    assert.throws(() => resolveEqualExecutionTarget({ ...input, ...patch }));
  }
  const fee = equalBinWindowTarget({ activeBin: 2, fundedBinIds: ids(0, 5), width: 5, compoundFees: true });
  assert.throws(() => assertEqualExecutionTarget({ sourceTarget: fee,
    target: { ...fee, activeBin: 3, minBinId: 1, maxBinId: 5, fundedBinIds: ids(1, 5) }, expectedActiveBin: 3 }), { code: 'EQUAL_WAIT' });
});

test('equal current-marked values imply constant raw amounts per inactive asset side, not equal asset totals', () => {
  const plan = planEqualBinFunding(base);
  assert.equal(plan.totalValueScaled, 40000n * Q64); assert.equal(plan.canFundWithoutSwap, true); assert.equal(plan.surplusSide, null);
  assert.equal(plan.requiredXRaw, 9500n); assert.equal(plan.requiredYRaw, 21000n); assert.equal(plan.imbalanceNumerator, 0n);
  for (const bin of plan.bins) {
    assert.equal(bin.valueScaled, 2000n * Q64);
    assert.deepEqual([bin.xRaw, bin.yRaw], bin.binId > 10 ? [1000n, 0n] : bin.binId < 10 ? [0n, 2000n] : [500n, 1000n]);
  }
  assert.equal(plan.targetXValueNumerator * 40n, plan.targetValueDenominator * 19n);
});

test('centered edge target recomputes surplus and asset ratio across the rebuilt window', () => {
  const target = equalBinWindowTarget({ activeBin: 16, fundedBinIds: ids(0, 20), width: 20 });
  const plan = planEqualBinFunding({ ...base, ...target });
  assert.equal(plan.belowCount, 9); assert.equal(plan.aboveCount, 10); assert.equal(plan.surplusSide, 'Y');
  assert.equal(plan.noFeeSwapInputRaw, 2000n); assert.equal(plan.requiredXRaw, 10500n); assert.equal(plan.requiredYRaw, 19000n);
  assert.equal(plan.canFundWithoutSwap, false); assert.equal(plan.shortfallXRaw, 1000n);
  const balanced = planEqualBinFunding({ ...base, ...target, xRaw: 10500n, yRaw: 19000n });
  assert.equal(balanced.surplusSide, null); assert.equal(balanced.canFundWithoutSwap, true);
  const opposite = planEqualBinFunding({ ...base, ...target, xRaw: 15000n, yRaw: 10000n });
  assert.equal(opposite.surplusSide, 'X'); assert.equal(opposite.noFeeSwapInputRaw, 4500n);
});

test('after-swap price, fees and active composition change the objective and must be quoted again', () => {
  const before = planEqualBinFunding({ ...base, xRaw: 15000n, yRaw: 10000n });
  const after = planEqualBinFunding({ ...base, xRaw: 9500n, yRaw: 20000n, activePriceQ64: 3n * Q64,
    activeBinXRaw: 50n, activeBinYRaw: 400n });
  assert.notEqual(after.totalValueScaled, before.totalValueScaled); assert.notEqual(after.targetXValueNumerator, before.targetXValueNumerator);
  assert.notEqual(after.imbalanceNumerator, 0n, 'a frozen-price input estimate is not a guaranteed swap amount');
  assert.equal(before.totalValueScaled, 40000n * Q64); assert.equal(after.totalValueScaled, 48500n * Q64);
});

test('empty active composition and out-of-range windows have explicit exact rational policies', () => {
  const empty = planEqualBinFunding({ activeBin: 0, width: 5, xRaw: 25000n, yRaw: 25000n, activePriceQ64: Q64 });
  assert.equal(empty.activeCompositionSource, 'empty_equal_value'); assert.equal(empty.requiredXRaw, 25000n); assert.equal(empty.requiredYRaw, 25000n);
  assert.ok(empty.bins.every(bin => bin.valueScaled === 10000n * Q64));
  const y = planEqualBinFunding({ ...base, activeBin: 100, xRaw: 10000n, yRaw: 10000n });
  assert.equal(y.includesActive, false); assert.equal(y.surplusSide, 'X'); assert.equal(y.noFeeSwapInputRaw, 10000n);
  assert.equal(y.requiredXRaw, 0n); assert.equal(y.requiredYRaw, 30000n);
  const x = planEqualBinFunding({ ...base, activeBin: -100, xRaw: 10000n, yRaw: 10000n });
  assert.equal(x.surplusSide, 'Y'); assert.equal(x.noFeeSwapInputRaw, 10000n); assert.equal(x.requiredXRaw, 15000n); assert.equal(x.requiredYRaw, 0n);
});

test('every supported width has exact dense targets and BigInt-only budgets with bounded raw rounding', () => {
  for (const width of EDGE_BIN_WIDTHS) {
    const plan = planEqualBinFunding({ activeBin: -100, width, xRaw: 1n << 200n, yRaw: 1n << 180n, activePriceQ64: 3n * Q64,
      activeBinXRaw: 10000n, activeBinYRaw: 12000n });
    assert.equal(plan.bins.length, width); assert.equal(new Set(plan.bins.map(bin => bin.binId)).size, width);
    assert.equal(plan.requiredXRaw, plan.bins.reduce((sum, bin) => sum + bin.xRaw, 0n));
    assert.equal(plan.requiredYRaw, plan.bins.reduce((sum, bin) => sum + bin.yRaw, 0n));
    for (const bin of plan.bins) {
      const gap = plan.totalValueScaled - bin.valueScaled * BigInt(width);
      assert.ok(gap >= 0n); assert.ok(gap < BigInt(width) * 4n * Q64, 'each ideal bin loses less than one raw unit per asset to flooring');
    }
  }
  assert.throws(() => planEqualBinFunding({ ...base, xRaw: 1n, yRaw: 0n }), { code: 'INSUFFICIENT_BIN_FUNDING' });
  for (const patch of [{ xRaw: 1 }, { activePriceQ64: 0n }, { minBinId: 0, maxBinId: 20 }, { activeBinXRaw: -1n }]) assert.throws(() => planEqualBinFunding({ ...base, ...patch }));
});

test('weight2 quote weights compensate each ask price instead of using flat Spot weights', () => {
  const input = { activeBin: 0, activePriceQ64: 2n * Q64, binPrices: [-2, -1, 0, 1, 2].map((binId, index) => ({ binId, priceQ64: BigInt([1, 1, 2, 4, 6][index]) * Q64 })) };
  const plan = buildEqualBinWeights(input);
  assert.deepEqual(plan.weights.map(bin => bin.weight), [8191, 8191, 8191, 16383, 24575]);
  assert.ok(plan.totalWeight <= 65535); assert.equal(plan.maxWeightRoundingBps, 2);
  const firstXMarked = BigInt(plan.weights[3].weight) * 2n * Q64 / 4n, secondXMarked = BigInt(plan.weights[4].weight) * 2n * Q64 / 6n;
  assert.ok(firstXMarked - secondXMarked < Q64, 'own-price weighting leaves equal current value despite different bin prices');
  assert.throws(() => buildEqualBinWeights({ ...input, binPrices: input.binPrices.map(bin => bin.binId === 0 ? { ...bin, priceQ64: Q64 } : bin) }), /stale/);
  assert.throws(() => buildEqualBinWeights({ ...input, binPrices: input.binPrices.map(bin => bin.binId === 2 ? { ...bin, binId: 3 } : bin) }), /contiguous/);
});

test('post-SVM equality proof binds exact funded IDs and common price with one-percent material tolerance', () => {
  const expectedBinIds = ids(0, 20), bins = expectedBinIds.map(binId => ({ binId, xRaw: binId > 10 ? 10000n : binId === 10 ? 5000n : 0n,
    yRaw: binId < 10 ? 20000n : binId === 10 ? 10000n : 0n }));
  const input = { bins, expectedBinIds, activeBin: 10, activePriceQ64: 2n * Q64 };
  const proof = assertEqualBinValues(input); assert.equal(proof.valid, true); assert.equal(proof.maximumDeviationBpsCeil, 0n);
  assert.equal(proof.precisionLimited, false); bins.at(-1).xRaw += 10n;
  assert.equal(assessEqualBinValues(input).valid, true);
  bins.at(-1).xRaw += 200n; assert.equal(assessEqualBinValues(input).valid, false);
  assert.throws(() => assertEqualBinValues(input), { code: 'EQUAL_BIN_VALUE_MISMATCH' });
  assert.throws(() => assessEqualBinValues({ ...input, bins: bins.slice(1) }), /count/);
  assert.throws(() => assessEqualBinValues({ ...input, expectedBinIds: [...ids(0, 19), 20] }), /exact target/);
  assert.throws(() => assessEqualBinValues({ ...input, maxDeviationBps: 101 }), /one percent/);
});

test('raw-unit rounding cannot disguise visibly unequal tiny positions', () => {
  const bins = ids(-2, 5).map(binId => ({ binId, xRaw: binId >= 0 ? 1n : 0n, yRaw: binId < 0 ? 1n : 0n }));
  const input = { bins, expectedBinIds: ids(-2, 5), activeBin: 0, activePriceQ64: Q64 };
  assert.equal(assessEqualBinValues(input).valid, true); assert.equal(assessEqualBinValues(input).precisionLimited, true);
  bins.at(-1).xRaw = 2n;
  const proof = assessEqualBinValues(input); assert.equal(proof.deviations.every(bin => bin.withinTolerance), true);
  assert.equal(proof.valid, false, 'one raw unit is too large to count as harmless rounding here');
  assert.throws(() => assertEqualBinValues(input), /precision/);
  const expensiveRawToken = ids(-2, 5).map(binId => ({ binId, xRaw: binId >= 0 ? 2n : 0n, yRaw: binId < 0 ? 2000000n : 0n }));
  expensiveRawToken[0].yRaw += 1n;
  const bounded = assessEqualBinValues({ bins: expensiveRawToken, expectedBinIds: ids(-2, 5), activeBin: 0, activePriceQ64: 1000000n * Q64 });
  assert.equal(bounded.precisionLimited, true); assert.equal(bounded.valid, true, 'ordinary deviations already inside one percent do not need a raw-rounding exception');
  assert.equal(markedBinValueScaled({ xRaw: 1n << 200n, yRaw: 1n, activePriceQ64: Q64 }), ((1n << 200n) + 1n) * Q64);
});

test('minimal native affine pieces bound the common-dollar X profile across all sliding positions', () => {
  const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
  for (const [binStep, maximumBinsPerPiece] of [[4, 100], [125, 29], [400, 10], [1000, 5]]) {
    const bins = ids(1, 80).map(binId => ({ binId, priceQ64: BigInt(sdk.getQPriceFromId(new BN(binId), new BN(binStep)).toString()),
      inversePriceQ64: BigInt(sdk.getQPriceFromId(new BN(-binId), new BN(binStep)).toString()) }));
    const profile = planAffineAskProfile({ bins });
    assert.equal(profile.segments.length, Math.ceil(80 / maximumBinsPerPiece));
    for (let count = 1; count <= 80; count++) assert.equal(profile.minimumPieceCountsByPrefix[count - 1], Math.ceil(count / maximumBinsPerPiece), `step ${binStep}, ask count ${count}`);
    const encoded = encodeAffineAskProfile({ profile, activeBin: 0, perBinXRaw: 1000000000n });
    assert.equal(encoded.withinTolerance, true); assert.ok(encoded.maximumDeviationBpsCeil <= 100n);
    assert.equal(encoded.amounts.length, 80); assert.equal(encoded.budgetXRaw, 80000000000n);
    assert.ok(encoded.depositedXRaw <= encoded.budgetXRaw); assert.equal(encoded.depositedXRaw + encoded.residualXRaw, encoded.budgetXRaw);
    assert.deepEqual(encoded.amounts.map(bin => bin.binId), ids(1, 80));
    assert.ok(profile.segments.every(segment => segment.maximumDeviationBpsCeil <= 100n));
  }
});

test('affine integer quantization and native coefficient limits stay explicit', () => {
  const bins = ids(0, 5).map(binId => ({ binId, priceQ64: Q64, inversePriceQ64: Q64 }));
  const profile = planAffineAskProfile({ bins, maxDeviationBps: 0 });
  assert.equal(profile.segments.length, 1);
  const encoded = encodeAffineAskProfile({ profile, activeBin: 0, perBinXRaw: 1n });
  assert.equal(encoded.depositedXRaw, 5n); assert.equal(encoded.maximumDeviationBpsCeil, 0n);
  assert.throws(() => encodeAffineAskProfile({ profile, activeBin: 0, perBinXRaw: 1n << 64n }), /u64/);
  assert.throws(() => planAffineAskProfile({ bins: [bins[0], bins[0]] }), /contiguous/);
});
