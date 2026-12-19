import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { activeRecycleWindowTarget, planRecycleSpotDeposit, compatibleSpotFeeCredits, hasCompatibleSpotCredits, activeRecycleOperationSide, assertRecycleShares } from '../src/active-recycle-plan.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const ids = (minimum, width) => Array.from({ length: width }, (_, index) => minimum + index);

test('every normal width recycles exactly one opposite bin even after a large price jump', () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const lower of [-30, 100]) for (const gap of [1, 3, 200]) {
    const source = ids(lower, width), upper = source.at(-1);
    const up = activeRecycleWindowTarget({ activeBin: upper + gap, fundedBinIds: source, width });
    assert.equal(up.action, 'recycle_up'); assert.equal(up.outgoingBinId, lower); assert.equal(up.newBinId, upper + 1);
    assert.deepEqual(up.fundedBinIds, ids(lower + 1, width)); assert.deepEqual(up.retainedBinIds, source.slice(1));
    assert.equal(up.fundedBinIds.length, width);
    const down = activeRecycleWindowTarget({ activeBin: lower - gap, fundedBinIds: source, width });
    assert.equal(down.action, 'recycle_down'); assert.equal(down.outgoingBinId, upper); assert.equal(down.newBinId, lower - 1);
    assert.deepEqual(down.fundedBinIds, ids(lower - 1, width)); assert.deepEqual(down.retainedBinIds, source.slice(0, -1));
    assert.deepEqual(source, ids(lower, width), 'planning never mutates source IDs');
  }
});

test('fee Spot additions take priority without moving an in-range or out-of-range funded window', () => {
  for (const activeBin of [90, 100, 102, 104, 120]) {
    const plan = activeRecycleWindowTarget({ activeBin, fundedBinIds: ids(100, 5), width: 5, compoundFees: true });
    assert.equal(plan.action, 'compound_spot'); assert.equal(plan.rebalance, true);
    assert.deepEqual(plan.fundedBinIds, ids(100, 5)); assert.deepEqual(plan.retainedBinIds, ids(100, 5));
    assert.equal(plan.outgoingBinId, null); assert.equal(plan.newBinId, null);
  }
  for (const activeBin of [100, 102, 104]) {
    const held = activeRecycleWindowTarget({ activeBin, fundedBinIds: ids(100, 5), width: 5 });
    assert.equal(held.action, 'hold'); assert.equal(held.rebalance, false);
  }
});

test('a width mismatch or sparse layout waits for manual correction and cannot rebuild principal', () => {
  for (const source of [ids(100, 3), [100, 102, 104, 106, 108]]) {
    const plan = activeRecycleWindowTarget({ activeBin: 110, fundedBinIds: source, width: 5, compoundFees: true });
    assert.equal(plan.action, 'layout_wait'); assert.equal(plan.rebalance, false); assert.equal(plan.reason, 'layout_mismatch');
    assert.deepEqual(plan.fundedBinIds, source); assert.equal(plan.outgoingBinId, null);
  }
  assert.throws(() => activeRecycleWindowTarget({ activeBin: 100, fundedBinIds: [100, 100], width: 2 }));
});

test('Spot fees use the official flat SDK profile across the full compatible range', () => {
  for (const activeBin of [-5, 0, 4]) {
    const plan = planRecycleSpotDeposit({ activeBin, minBinId: -5, maxBinId: 4, binStep: 4, xBudgetRaw: 1000000n, yBudgetRaw: 2000000n });
    assert.equal(plan.adds.length, 1); assert.equal(plan.adds[0].delta_x.toString(), '0'); assert.equal(plan.adds[0].delta_y.toString(), '0');
    assert.equal(plan.adds[0].bit_flag, 0); assert.deepEqual(plan.amounts.map(bin => bin.binId), ids(-5, 10));
    assert(plan.depositedXRaw > 0n && plan.depositedXRaw <= 1000000n); assert(plan.depositedYRaw > 0n && plan.depositedYRaw <= 2000000n);
    const expected = sdk.buildLiquidityStrategyParameters(new BN(1000000), new BN(2000000), new BN(-5 - activeBin), new BN(4 - activeBin),
      new BN(4), plan.favorXInActiveBin, new BN(activeBin), sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.Spot));
    assert.equal(plan.adds[0].x0.toString(), expected.x0.toString()); assert.equal(plan.adds[0].y0.toString(), expected.y0.toString());
    const yInputs = plan.amounts.filter(bin => bin.yRaw > 0n).map(bin => bin.yRaw);
    assert(yInputs.every(value => value === yInputs[0]), 'Spot uses a constant bid-side base, without global principal equalization');
  }
});

test('one-sided new endpoints and single-active fee ranges use only compatible Spot inputs', () => {
  const below = planRecycleSpotDeposit({ activeBin: 110, minBinId: 105, maxBinId: 105, binStep: 4, xBudgetRaw: 0n, yBudgetRaw: 2000000n });
  assert.equal(below.depositedXRaw, 0n); assert.equal(below.depositedYRaw, 2000000n);
  const above = planRecycleSpotDeposit({ activeBin: 90, minBinId: 99, maxBinId: 99, binStep: 4, xBudgetRaw: 1000000n, yBudgetRaw: 0n });
  assert(above.depositedXRaw > 0n); assert.equal(above.depositedYRaw, 0n);
  assert.throws(() => planRecycleSpotDeposit({ activeBin: 110, minBinId: 105, maxBinId: 105, binStep: 4, xBudgetRaw: 10n, yBudgetRaw: 100n }), error => error.code === 'EQUAL_WAIT');
  assert.throws(() => planRecycleSpotDeposit({ activeBin: 0, minBinId: 0, maxBinId: 0, binStep: 4, xBudgetRaw: 10n, yBudgetRaw: 100n }), error => error.code === 'EQUAL_WAIT');
});

test('Spot budgets require exact unsigned raw units, including transfer-fee rounding dust', () => {
  for (const amount of [Number.MAX_SAFE_INTEGER + 1, 1, -1n, '01', '1.5', (1n << 64n)]) {
    assert.throws(() => planRecycleSpotDeposit({ activeBin: 110, minBinId: 105, maxBinId: 105, binStep: 4, xBudgetRaw: 0n, yBudgetRaw: amount }));
  }
});

test('normal rotation proves retained LP shares exactly and rejects changes to any other bin', () => {
  const before = new Map(ids(100, 5).map((id, index) => [id, BigInt(index + 1)]));
  const target = activeRecycleWindowTarget({ activeBin: 105, fundedBinIds: ids(100, 5), width: 5 });
  const after = new Map(before); after.set(100, 0n); after.set(105, 7n);
  assert.equal(assertRecycleShares({ before, after, target, compound: false }), true);
  for (const [id, value] of [[100, 1n], [102, 4n], [102, 2n], [105, 0n], [106, 8n]]) {
    const changed = new Map(after); changed.set(id, value);
    assert.throws(() => assertRecycleShares({ before, after: changed, target, compound: false }), error => error.code === 'EQUAL_WAIT');
  }
});

test('rotation accepts the selected new endpoint inside the SDK’s zero-share capacity rows', () => {
  const funded = [4777, 4778, 4779];
  for (const strategyVersion of [7, 8]) for (const direction of ['up', 'down']) for (const allocationStart of [4775, 4777]) {
    // Actual three-bin PositionV2 layout: the SDK still returns 70 share rows.
    // Historical rotations can also leave zero rows below the funded window.
    const before = new Map(ids(allocationStart, 70).map(id => [id, funded.includes(id) ? BigInt((id - 4776) * 100) : 0n]));
    const activeBin = direction === 'up' ? 4780 : 4776;
    const target = activeRecycleWindowTarget({ activeBin, fundedBinIds: funded, width: 3, strategyVersion });
    const after = new Map(before); after.set(target.outgoingBinId, 0n); after.set(target.newBinId, 400n);
    assert.equal(assertRecycleShares({ before, after, target, compound: false }), true);
    for (const id of target.retainedBinIds) assert.equal(after.get(id), before.get(id));
    assert.equal(before.get(target.newBinId) ?? 0n, 0n);
  }
});

test('zero-capacity endpoint allowance cannot change retained principal, other zero rows or an already funded endpoint', () => {
  for (const direction of ['up', 'down']) {
    const funded = [4777, 4778, 4779], before = new Map(ids(4775, 70).map(id => [id, funded.includes(id) ? 100n : 0n]));
    const target = activeRecycleWindowTarget({ activeBin: direction === 'up' ? 4780 : 4776,
      fundedBinIds: funded, width: 3, strategyVersion: 8 });
    const after = new Map(before); after.set(target.outgoingBinId, 0n); after.set(target.newBinId, 200n);
    for (const [id, value] of [[target.outgoingBinId, 1n], [target.retainedBinIds[0], 101n],
      [target.retainedBinIds[1], 99n], [target.newBinId, 0n], [4844, 1n]]) {
      const changed = new Map(after); changed.set(id, value);
      assert.throws(() => assertRecycleShares({ before, after: changed, target, compound: false }), error => error.code === 'EQUAL_WAIT');
    }
    const alreadyFunded = new Map(before); alreadyFunded.set(target.newBinId, 1n);
    assert.throws(() => assertRecycleShares({ before: alreadyFunded, after, target, compound: false }), error => error.code === 'EQUAL_WAIT');
  }
});

test('Spot fee additions cannot reduce principal, erase bins, or claim success without adding liquidity', () => {
  const before = new Map(ids(100, 5).map(id => [id, 10n]));
  const target = activeRecycleWindowTarget({ activeBin: 102, fundedBinIds: ids(100, 5), width: 5, compoundFees: true });
  assert.throws(() => assertRecycleShares({ before, after: before, target, compound: true }));
  const after = new Map(before); after.set(103, 11n);
  assert.equal(assertRecycleShares({ before, after, target, compound: true }), true);
  after.set(101, 9n); assert.throws(() => assertRecycleShares({ before, after, target, compound: true }));
});

test('v8 deferred reinvestment does not need new fees or move the funded window', () => {
  for (const activeBin of [90, 100, 102, 104, 110]) {
    const target = activeRecycleWindowTarget({ activeBin, fundedBinIds: ids(100, 5), width: 5, strategyVersion: 8, reinvestFees: true });
    assert.equal(target.strategyVersion, 8); assert.equal(target.action, 'reinvest_spot'); assert.deepEqual(target.fundedBinIds, ids(100, 5));
    assert.deepEqual(target.retainedBinIds, ids(100, 5)); assert.equal(target.outgoingBinId, null);
    assert.equal(activeRecycleWindowTarget({ activeBin, fundedBinIds: ids(100, 5), width: 5, strategyVersion: 8, reinvestFees: true, compoundFees: true }).action, 'compound_spot');
  }
  assert.throws(() => activeRecycleWindowTarget({ activeBin: 102, fundedBinIds: ids(100, 5), width: 5, reinvestFees: true }));
});

test('v8 Spot fee credits stay in their original asset and strictly exclude the active bin', () => {
  for (const activeBin of [95, 100, 102, 104, 110]) {
    const input = { activeBin, minBinId: 100, maxBinId: 104, binStep: 4, xBudgetRaw: 1_000_000n, yBudgetRaw: 2_000_000n };
    const plan = compatibleSpotFeeCredits(input);
    assert.equal(hasCompatibleSpotCredits(input), plan.hasDeposit); assert.equal(plan.hasDeposit, true);
    assert(!plan.feeDepositBinIds.includes(activeBin));
    assert(plan.adds.length >= 1 && plan.adds.length <= 2);
    for (const bin of plan.amounts) { assert(bin.xRaw === 0n || bin.binId > activeBin); assert(bin.yRaw === 0n || bin.binId < activeBin); }
    for (const add of plan.adds) {
      assert.equal(add.delta_x.toString(), '0'); assert.equal(add.delta_y.toString(), '0'); assert.equal(add.bit_flag, 0);
      assert(add.x0.isZero() || add.y0.isZero(), 'each Spot range contains only one unchanged asset');
    }
    if (activeBin <= 100) { assert.equal(plan.depositedYRaw, 0n); assert.equal(plan.deferredYRaw, 2_000_000n); }
    if (activeBin >= 104) { assert.equal(plan.depositedXRaw, 0n); assert.equal(plan.deferredXRaw, 1_000_000n); }
  }
});

test('claim-only and incompatible deferred credits can wait safely without inventing a swap', () => {
  const single = compatibleSpotFeeCredits({ activeBin: 100, minBinId: 100, maxBinId: 100, binStep: 4, xBudgetRaw: 10_000n, yBudgetRaw: 20_000n });
  assert.equal(single.hasDeposit, false); assert.deepEqual(single.adds, []); assert.deepEqual(single.feeDepositBinIds, []);
  assert.equal(single.deferredXRaw, 10_000n); assert.equal(single.deferredYRaw, 20_000n);
  assert.equal(hasCompatibleSpotCredits({ activeBin: 90, minBinId: 100, maxBinId: 104, binStep: 4, xBudgetRaw: 0n, yBudgetRaw: 50_000n }), false);
  assert.equal(hasCompatibleSpotCredits({ activeBin: 110, minBinId: 100, maxBinId: 104, binStep: 4, xBudgetRaw: 50_000n, yBudgetRaw: 0n }), false);
  const source = new Map([[100, 500n]]), target = activeRecycleWindowTarget({ activeBin: 100, fundedBinIds: [100], width: 1, compoundFees: true, strategyVersion: 8 });
  assert.equal(assertRecycleShares({ before: source, after: source, target, compound: true, allowUnchanged: true }), true);
  assert.throws(() => assertRecycleShares({ before: source, after: new Map([[100, 499n]]), target, compound: true, allowUnchanged: true }));
});

test('claim-only metadata journals the claimed assets and never a NONE side', () => {
  for (const [x, y, expected] of [[10n, 20n, 'BOTH'], [10n, 0n, 'X'], [0n, 20n, 'Y']]) {
    assert.equal(activeRecycleOperationSide({ depositedXRaw: 0n, depositedYRaw: 0n, claimedFeeXRaw: x, claimedFeeYRaw: y }), expected);
  }
  assert.equal(activeRecycleOperationSide({ depositedXRaw: 1n, depositedYRaw: 0n, claimedFeeXRaw: 10n, claimedFeeYRaw: 20n }), 'X');
  assert.throws(() => activeRecycleOperationSide({ depositedXRaw: 0n, depositedYRaw: 0n }));
});
