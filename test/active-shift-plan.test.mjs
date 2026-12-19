import test from 'node:test';
import assert from 'node:assert/strict';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import { minimalActiveEqualRangeForSource, equalActiveShiftWindowTarget, resolveActiveShiftExecutionTarget,
  assertActiveShiftExecutionTarget, resolveEqualExecutionTarget, assertEqualExecutionTarget,
  equalActiveWindowTarget, equalBinWindowTarget, planEqualBinFunding, assertEqualBinValues, EQUAL_BIN_Q64 as Q64 } from '../src/equal-bin-plan.mjs';

const ids = (lower, count) => Array.from({ length: count }, (_, index) => lower + index);
const source = (activeBin, width = 5, lower = 100, changes = {}) => ({
  ...equalActiveShiftWindowTarget({ activeBin, width, fundedBinIds: ids(lower, width), ...changes }), targetPolicy: 'post-swap-edge' });
const resolve = (sourceTarget, expectedActiveBin) => resolveActiveShiftExecutionTarget({ sourceTarget, expectedActiveBin,
  sourceFundedMinBinId: sourceTarget.sourceFundedMinBinId, sourceFundedMaxBinId: sourceTarget.sourceFundedMaxBinId });

test('Active v6 holds through both end bins for every selected width and keeps the independent fee action', () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const activeBin of [100, 99 + width]) {
    const held = source(activeBin, width);
    assert.equal(held.strategyVersion, 6); assert.equal(held.action, 'hold'); assert.equal(held.rebalance, false);
    assert.deepEqual(held.fundedBinIds, ids(100, width));
    const fees = source(activeBin, width, 100, { compoundFees: true });
    assert.equal(fees.action, 'compound_equal'); assert.equal(fees.rebalance, true);
    assert.deepEqual(fees.fundedBinIds, held.fundedBinIds);
  }
});

test('Active v6 shifts only the distance beyond the crossed edge for every bin width', () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const distance of [1, 2, 10]) {
    const upper = 99 + width;
    const up = source(upper + distance, width);
    assert.equal(up.action, 'shift_up'); assert.equal(up.minBinId, 100 + distance); assert.equal(up.maxBinId, upper + distance);
    assert.equal(up.maxBinId, up.activeBin); assert.deepEqual(up.fundedBinIds, ids(100 + distance, width));
    const down = source(100 - distance, width);
    assert.equal(down.action, 'shift_down'); assert.equal(down.minBinId, 100 - distance); assert.equal(down.maxBinId, upper - distance);
    assert.equal(down.minBinId, down.activeBin); assert.deepEqual(down.fundedBinIds, ids(100 - distance, width));
  }
});

test('post-swap placement follows the same crossed edge rather than recentering', () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    const upper = 99 + width, up = source(upper + 1, width), down = source(99, width);
    for (const distance of [1, 3, 71]) {
      const a = resolve(up, upper + distance), b = resolve(down, 100 - distance);
      assert.equal(a.minBinId, 100 + distance); assert.equal(a.maxBinId, upper + distance);
      assert.equal(b.minBinId, 100 - distance); assert.equal(b.maxBinId, upper - distance);
      assert.deepEqual(resolveEqualExecutionTarget({ sourceTarget: up, expectedActiveBin: upper + distance,
        sourceFundedMinBinId: 100, sourceFundedMaxBinId: upper }), a);
      assert.doesNotThrow(() => assertEqualExecutionTarget({ sourceTarget: down, target: b, expectedActiveBin: 100 - distance }));
    }
  }
});

test('post-swap reentry or reversal discards the old shift rather than moving the wrong end', () => {
  for (const activeBin of [99, 100, 102, 104]) assert.throws(() => resolve(source(105), activeBin), error => error.code === 'EQUAL_WAIT');
  for (const activeBin of [100, 102, 104, 105]) assert.throws(() => resolve(source(99), activeBin), error => error.code === 'EQUAL_WAIT');
});

test('post-swap validation binds action, full source interval, marker, policy and exact selected width', () => {
  const original = source(105), target = resolve(original, 107);
  for (const patch of [{ action: 'recenter' }, { action: 'shift_down' }, { strategyVersion: 5 }, { activeEqual: false },
    { targetPolicy: 'post-swap-center' }, { sourceFundedMinBinId: 99 }, { sourceFundedMaxBinId: 103 },
    { width: 4 }, { minBinId: 104, maxBinId: 108, fundedBinIds: ids(104, 5) }, { fundedBinIds: ids(102, 5) }]) {
    assert.throws(() => assertActiveShiftExecutionTarget({ sourceTarget: original, target: { ...target, ...patch }, expectedActiveBin: 107 }));
  }
  assert.throws(() => resolveActiveShiftExecutionTarget({ sourceTarget: original, expectedActiveBin: 107,
    sourceFundedMinBinId: 99, sourceFundedMaxBinId: 104 }), /original funded interval/);
});

test('resizing preserves the source lower edge when possible and only adjusts enough to include price', () => {
  for (const [width, activeBin, expected] of [[10, 102, [100, 109]], [2, 103, [102, 103]], [3, 99, [99, 101]], [3, 105, [103, 105]]]) {
    const target = equalActiveShiftWindowTarget({ activeBin, width, fundedBinIds: ids(100, 5) });
    assert.equal(target.action, 'resize'); assert.deepEqual([target.minBinId, target.maxBinId], expected);
    const actual = resolve(target, activeBin);
    assert.deepEqual([actual.minBinId, actual.maxBinId], expected);
  }
  const sparse = equalActiveShiftWindowTarget({ activeBin: 101, width: 3, fundedBinIds: [100, 102] });
  assert.equal(sparse.action, 'resize'); assert.deepEqual(sparse.fundedBinIds, [100, 101, 102]);
});

test('v6 same-window compounding can occur at either end without causing a range shift', () => {
  for (const initialActive of [100, 104]) {
    const original = source(initialActive, 5, 100, { compoundFees: true });
    for (const expectedActiveBin of [100, 102, 104]) {
      const actual = resolve(original, expectedActiveBin);
      assert.equal(actual.action, 'compound_equal'); assert.deepEqual(actual.fundedBinIds, ids(100, 5));
    }
    for (const outside of [99, 105]) assert.throws(() => resolve(original, outside), error => error.code === 'EQUAL_WAIT');
  }
});

test('negative bins, single-bin ranges and bounded integer arithmetic retain minimum-shift placement', () => {
  const up = source(-5, 5, -10), down = source(-11, 5, -10);
  assert.deepEqual(up.fundedBinIds, ids(-9, 5)); assert.deepEqual(down.fundedBinIds, ids(-11, 5));
  assert.deepEqual(source(2, 1, 0).fundedBinIds, [2]); assert.deepEqual(source(-2, 1, 0).fundedBinIds, [-2]);
  assert.throws(() => minimalActiveEqualRangeForSource({ activeBin: Number.MIN_SAFE_INTEGER, width: 5, sourceMinBinId: 0, sourceMaxBinId: 4 }));
  for (const bad of [{ width: 6 }, { activeBin: 1.5 }, { fundedBinIds: [1, 1] }, { fundedBinIds: [] }, { compoundFees: 1 }]) {
    assert.throws(() => equalActiveShiftWindowTarget({ activeBin: 105, width: 5, fundedBinIds: ids(100, 5), ...bad }));
  }
});

test('old v5 and Edge source helpers keep their original centered behavior', () => {
  assert.deepEqual(equalActiveWindowTarget({ activeBin: 105, width: 5, fundedBinIds: ids(100, 5) }).fundedBinIds, ids(103, 5));
  assert.equal(equalBinWindowTarget({ activeBin: 104, width: 5, fundedBinIds: ids(100, 5) }).action, 'recenter');
});

test('placing price at the end still admits equal common-dollar allocations in all five bins', () => {
  const upper = planEqualBinFunding({ activeBin: 104, minBinId: 100, maxBinId: 104, width: 5,
    xRaw: 500n, yRaw: 4500n, activePriceQ64: Q64, activeBinXRaw: 1n, activeBinYRaw: 1n });
  const lower = planEqualBinFunding({ activeBin: 100, minBinId: 100, maxBinId: 104, width: 5,
    xRaw: 4500n, yRaw: 500n, activePriceQ64: Q64, activeBinXRaw: 1n, activeBinYRaw: 1n });
  for (const [plan, activeBin] of [[upper, 104], [lower, 100]]) {
    const bins = plan.bins.map(bin => ({ binId: bin.binId, xRaw: bin.xRaw, yRaw: bin.yRaw }));
    assert.doesNotThrow(() => assertEqualBinValues({ bins, expectedBinIds: ids(100, 5), activeBin, activePriceQ64: Q64 }));
  }
});
