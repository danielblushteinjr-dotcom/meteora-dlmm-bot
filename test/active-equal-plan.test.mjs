import test from 'node:test';
import assert from 'node:assert/strict';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import { equalActiveWindowTarget, centeredActiveEqualRangeForSource, isCenteredActiveEqualRange,
  resolveActiveEqualExecutionTarget, assertActiveEqualExecutionTarget, equalBinWindowTarget,
  planEqualBinFunding, assertEqualBinValues, EQUAL_BIN_Q64 as Q64 } from '../src/equal-bin-plan.mjs';
const ids = (minimum, width) => Array.from({ length: width }, (_, index) => minimum + index);

test('Active equal bins hold across the full current range, including both outermost bins', () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const activeBin of [100, 100 + width - 1]) {
    const result = equalActiveWindowTarget({ activeBin, fundedBinIds: ids(100, width), width });
    assert.equal(result.action, 'hold'); assert.equal(result.rebalance, false);
    assert.deepEqual(result.fundedBinIds, ids(100, width));
  }
  assert.equal(equalBinWindowTarget({ activeBin: 100, fundedBinIds: ids(100, 5), width: 5 }).action, 'recenter', 'Edge retains its own outer-20% trigger');
});

test('Active equal full-range exits center the exact selected width at the post-swap price', () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const activeBin of [99, 100 + width]) {
    const sourceTarget = { ...equalActiveWindowTarget({ activeBin, fundedBinIds: ids(100, width), width }), targetPolicy: 'post-swap-center' };
    assert.equal(sourceTarget.action, 'recenter'); assert.equal(sourceTarget.reason, 'active_range_exited');
    for (const expectedActiveBin of [activeBin - 3, activeBin, activeBin + 4]) {
      const target = resolveActiveEqualExecutionTarget({ sourceTarget, expectedActiveBin, sourceFundedMinBinId: 100, sourceFundedMaxBinId: 99 + width });
      assert.equal(target.width, width); assert.equal(target.fundedBinIds.length, width);
      assert.equal(isCenteredActiveEqualRange({ ...target, activeBin: expectedActiveBin }), true);
      assert.doesNotThrow(() => assertActiveEqualExecutionTarget({ sourceTarget, target, expectedActiveBin }));
      assert.throws(() => assertActiveEqualExecutionTarget({ sourceTarget, target: { ...target, activeEqual: false }, expectedActiveBin }), /Active equal-value/);
    }
  }
});

test('Active fee compounding rebuilds only the existing five-bin window', () => {
  const sourceTarget = { ...equalActiveWindowTarget({ activeBin: 100, fundedBinIds: ids(100, 5), width: 5, compoundFees: true }), targetPolicy: 'post-swap-center' };
  assert.equal(sourceTarget.action, 'compound_equal'); assert.equal(sourceTarget.rebalance, true);
  const target = resolveActiveEqualExecutionTarget({ sourceTarget, expectedActiveBin: 104, sourceFundedMinBinId: 100, sourceFundedMaxBinId: 104 });
  assert.deepEqual(target.fundedBinIds, ids(100, 5));
  assert.throws(() => resolveActiveEqualExecutionTarget({ sourceTarget, expectedActiveBin: 105, sourceFundedMinBinId: 100, sourceFundedMaxBinId: 104 }), error => error.code === 'EQUAL_WAIT');
});

test('Active resizing repairs width and sparse-layout mismatches without broadening supported widths', () => {
  assert.equal(equalActiveWindowTarget({ activeBin: 2, fundedBinIds: [0, 1, 3, 4, 5], width: 5 }).action, 'resize');
  const resized = equalActiveWindowTarget({ activeBin: 2, fundedBinIds: ids(0, 3), width: 5 });
  assert.equal(resized.action, 'resize'); assert.equal(resized.fundedBinIds.length, 5);
  for (const width of [0, 6, 9, 101]) assert.throws(() => equalActiveWindowTarget({ activeBin: 2, fundedBinIds: ids(0, 5), width }));
  assert.throws(() => equalActiveWindowTarget({ activeBin: 2, fundedBinIds: [0, 1, 1, 3, 4], width: 5 }), /unique/);
  assert.throws(() => equalBinWindowTarget({ activeBin: 2, fundedBinIds: ids(0, 3), width: 3 }), /supported edge width/);
});

test('one through four bins use exact current-price values without an Edge policy', () => {
  for (const width of [1, 2, 3, 4]) {
    const target = centeredActiveEqualRangeForSource({ activeBin: 0, width });
    const allocation = planEqualBinFunding({ ...target, xRaw: 1_000_000n, yRaw: 1_000_000n, activePriceQ64: Q64, activeBinXRaw: 1n, activeBinYRaw: 1n });
    assert.equal(allocation.bins.length, width);
    assert.doesNotThrow(() => assertEqualBinValues({ bins: allocation.bins, expectedBinIds: target.fundedBinIds, activeBin: 0, activePriceQ64: Q64 }));
  }
});
