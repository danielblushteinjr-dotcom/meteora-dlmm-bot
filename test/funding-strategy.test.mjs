import test from 'node:test';
import assert from 'node:assert/strict';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import {
  PRICE_Q64, DEFAULT_COMPOUND_THRESHOLD_USDC_MICRO,
  quoteFeesUsdcMicro, shouldClaimFees, planSplitSpotFunding, planOneSidedSpotFunding, planSplitTokenFunding,
} from '../src/funding-strategy.mjs';

const quote = (change = {}) => ({ feeSolLamports: 0n, feeUsdcMicro: 0n, activePriceQ64: PRICE_Q64 / 8n, ...change });
const funding = (change = {}) => ({ activeBin: 100, width: 3, solLamports: 1_000_000_000n, usdcMicro: 100_000_000n,
  activePriceQ64: PRICE_Q64 / 8n, ...change }); // 125 USDC per SOL, raw ratio 1/8.

test('generic asset allocation compares pair value despite different decimals and no USD anchor', () => {
  // X has 6 decimals, Y has 9; 1 X = 2 Y gives 2000 raw Y per raw X.
  const plan = planSplitTokenFunding({ activeBin: -20, width: 3, xRaw: 1_000_000n,
    yRaw: 1_000_000_000n, activePriceQ64: 2000n * PRICE_Q64 });
  assert.deepEqual(plan.deposits, [
    { side: 'Y', minBinId: -21, maxBinId: -21, amountRaw: 1_000_000_000n },
    { side: 'X', minBinId: -19, maxBinId: -18, amountRaw: 1_000_000n },
  ]);
  assert.equal(plan.fundedBinIds.includes(-20), false);
});

test('generic widths preserve both nonzero assets and all requested bins without dropping raw dust', () => {
  const input = { activeBin: 0, xRaw: 1n << 200n, yRaw: 1n, activePriceQ64: PRICE_Q64 };
  for (const width of NORMAL_BIN_WIDTHS.filter(width => width > 1)) {
    const plan = planSplitTokenFunding({ ...input, width });
    assert.equal(plan.fundedBinIds.length, width);
    assert.deepEqual(plan.deposits[0], { side: 'Y', minBinId: -1, maxBinId: -1, amountRaw: 1n });
    assert.equal(plan.deposits[1].maxBinId, width - 1);
    const reversed = planSplitTokenFunding({ ...input, width, xRaw: 1n, yRaw: 1n << 200n });
    assert.equal(reversed.deposits[1].minBinId, reversed.deposits[1].maxBinId);
    assert.equal(reversed.deposits[1].amountRaw, 1n);
  }
  assert.throws(() => planSplitTokenFunding({ ...input, width: 5, xRaw: 2n, yRaw: 2n }), { code: 'INSUFFICIENT_BIN_FUNDING' });
});

test('generic one-bin fixed policies fail closed on a zero selected asset', () => {
  const input = { activeBin: 7, width: 1, xRaw: 10n, yRaw: 10n, activePriceQ64: PRICE_Q64 };
  assert.equal(planSplitTokenFunding(input).deposits[0].side, 'X');
  assert.equal(planSplitTokenFunding({ ...input, oneBinAssetPolicy: 'Y' }).deposits[0].side, 'Y');
  assert.throws(() => planSplitTokenFunding({ ...input, xRaw: 0n, oneBinAssetPolicy: 'X' }), { code: 'INSUFFICIENT_BIN_FUNDING' });
  assert.throws(() => planSplitTokenFunding({ ...input, oneBinAssetPolicy: 'SOL' }), /larger, X or Y/);
});

test('wide mixed ranges preserve each exact raw budget and fail when the requested bin count cannot be funded', () => {
  for (const width of NORMAL_BIN_WIDTHS.filter(width => width > 5)) {
    for (const [xRaw, yRaw] of [[1n << 200n, 1n << 180n], [1n, 1n << 200n], [1n << 200n, 1n]]) {
      const plan = planSplitTokenFunding({ activeBin: -200, width, xRaw, yRaw, activePriceQ64: PRICE_Q64 });
      assert.equal(plan.fundedBinIds.length, width); assert.equal(new Set(plan.fundedBinIds).size, width);
      assert.equal(plan.deposits.find(deposit => deposit.side === 'X').amountRaw, xRaw);
      assert.equal(plan.deposits.find(deposit => deposit.side === 'Y').amountRaw, yRaw);
      assert.equal(plan.fundedBinIds.includes(-200), false); assert.equal(plan.maxBinId - plan.minBinId + 1, width + 1);
      assert.ok(plan.deposits.every(deposit => deposit.amountRaw >= BigInt(deposit.maxBinId - deposit.minBinId + 1)));
    }
    const input = { activeBin: 0, width, xRaw: BigInt(width - 2), yRaw: 1n, activePriceQ64: PRICE_Q64 };
    assert.throws(() => planSplitTokenFunding(input), { code: 'INSUFFICIENT_BIN_FUNDING' });
  }
});

test('fee quotes combine both assets with exact raw-unit conversions and floor only the display', () => {
  assert.equal(quoteFeesUsdcMicro(quote({ feeSolLamports: 80_000_000n, feeUsdcMicro: 500_000n })), 10_500_000n);
  assert.equal(quoteFeesUsdcMicro(quote({ feeSolLamports: 7n })), 0n);
  assert.equal(quoteFeesUsdcMicro(quote({ feeSolLamports: 8n })), 1n);
  const enormous = 1n << 200n;
  assert.equal(quoteFeesUsdcMicro(quote({ feeSolLamports: enormous, feeUsdcMicro: enormous })), enormous + enormous / 8n);
});

test('fee claims require strictly more than ten USD, including fractional USDC micro-units', () => {
  assert.equal(DEFAULT_COMPOUND_THRESHOLD_USDC_MICRO, 10_000_000n);
  assert.equal(shouldClaimFees(quote()), false);
  assert.equal(shouldClaimFees(quote({ feeUsdcMicro: 9_999_999n })), false);
  assert.equal(shouldClaimFees(quote({ feeUsdcMicro: 10_000_000n })), false);
  assert.equal(shouldClaimFees(quote({ feeSolLamports: 80_000_000n })), false);
  assert.equal(shouldClaimFees(quote({ feeSolLamports: 80_000_001n })), true);
  const fractionalExcess = quote({ feeUsdcMicro: 10_000_000n, feeSolLamports: 1n });
  assert.equal(quoteFeesUsdcMicro(fractionalExcess), 10_000_000n);
  assert.equal(shouldClaimFees(fractionalExcess), true, 'threshold logic must not use the floored display quote');
  assert.equal(shouldClaimFees(quote({ feeUsdcMicro: 10_000_001n })), true);
  assert.equal(shouldClaimFees(quote({ feeUsdcMicro: 2n, thresholdUsdcMicro: 1n })), true);
});

test('both assets fund three adjacent Spot bins with the active bin left empty', () => {
  const plan = planSplitSpotFunding(funding());
  assert.deepEqual(plan, {
    deposits: [
      { side: 'USDC', minBinId: 99, maxBinId: 99, amountRaw: 100_000_000n },
      { side: 'SOL', minBinId: 101, maxBinId: 102, amountRaw: 1_000_000_000n },
    ],
    fundedBinIds: [99, 101, 102], minBinId: 99, maxBinId: 102,
  });
  assert.equal(plan.maxBinId - plan.minBinId + 1, 4, 'three funded bins span four allocated bins');
});

test('the larger USDC-valued asset receives two bins and a valuation tie prefers SOL', () => {
  assert.deepEqual(planSplitSpotFunding(funding({ usdcMicro: 125_000_001n })).fundedBinIds, [98, 99, 101]);
  assert.deepEqual(planSplitSpotFunding(funding({ usdcMicro: 125_000_000n })).fundedBinIds, [99, 101, 102]);
  assert.deepEqual(planSplitSpotFunding(funding({ solLamports: 3n, usdcMicro: 4n, activePriceQ64: PRICE_Q64 * 2n })).fundedBinIds,
    [99, 101, 102], 'compare values, rather than raw token quantities');
});

test('only one available asset receives all three bins on its valid side', () => {
  const sol = planSplitSpotFunding(funding({ activeBin: -20, usdcMicro: 0n }));
  assert.deepEqual(sol.deposits, [{ side: 'SOL', minBinId: -19, maxBinId: -17, amountRaw: 1_000_000_000n }]);
  assert.deepEqual(sol.fundedBinIds, [-19, -18, -17]);
  const usdc = planSplitSpotFunding(funding({ solLamports: 0n }));
  assert.deepEqual(usdc.deposits, [{ side: 'USDC', minBinId: 97, maxBinId: 99, amountRaw: 100_000_000n }]);
  assert.deepEqual(usdc.fundedBinIds, [97, 98, 99]);
});

test('four-bin option splits two per side and excludes the active bin', () => {
  const split = planSplitSpotFunding(funding({ width: 4 }));
  assert.deepEqual(split.fundedBinIds, [98, 99, 101, 102]);
  assert.equal(split.maxBinId - split.minBinId + 1, 5);
  assert.deepEqual(planSplitSpotFunding(funding({ width: 4, usdcMicro: 0n })).fundedBinIds, [101, 102, 103, 104]);
});

test('single-sided policy leaves the opposite asset unallocated and never swaps', () => {
  const sol = planOneSidedSpotFunding({ ...funding(), side: 'SOL' });
  assert.deepEqual(sol.deposits, [{ side: 'SOL', minBinId: 101, maxBinId: 103, amountRaw: 1_000_000_000n }]);
  const usdc = planOneSidedSpotFunding({ ...funding(), side: 'USDC' });
  assert.deepEqual(usdc.deposits, [{ side: 'USDC', minBinId: 97, maxBinId: 99, amountRaw: 100_000_000n }]);
});

test('every selected bin requires at least one raw unit and underfunding never silently reduces bin count', () => {
  const allowed = planSplitSpotFunding(funding({ solLamports: 2n, usdcMicro: 1n, activePriceQ64: PRICE_Q64 }));
  assert.equal(allowed.fundedBinIds.length, 3);
  for (const input of [
    funding({ solLamports: 1n, usdcMicro: 1n, activePriceQ64: PRICE_Q64 }),
    funding({ solLamports: 2n, usdcMicro: 0n }),
    funding({ solLamports: 0n, usdcMicro: 2n }),
  ]) assert.throws(() => planSplitSpotFunding(input), (error) => error.code === 'INSUFFICIENT_BIN_FUNDING');
  assert.throws(() => planSplitSpotFunding(funding({ solLamports: 0n, usdcMicro: 0n })), /No deployable/);
  assert.throws(() => planOneSidedSpotFunding({ ...funding({ solLamports: 0n }), side: 'SOL' }), /too small/);
});

test('amounts, prices and thresholds reject floats, coercion, negatives and zero prices', () => {
  for (const field of ['feeSolLamports', 'feeUsdcMicro', 'activePriceQ64']) {
    for (const invalid of [-1n, 1, '1', true, null, undefined]) {
      assert.throws(() => quoteFeesUsdcMicro(quote({ [field]: invalid })), /BigInt/);
      assert.throws(() => shouldClaimFees(quote({ [field]: invalid })), /BigInt/);
    }
  }
  assert.throws(() => quoteFeesUsdcMicro(quote({ activePriceQ64: 0n })), /positive/);
  for (const threshold of [-1n, 10, '10', false]) assert.throws(() => shouldClaimFees(quote({ thresholdUsdcMicro: threshold })), /BigInt/);
  for (const field of ['solLamports', 'usdcMicro', 'activePriceQ64']) {
    for (const invalid of [-1n, 1, '1', true]) assert.throws(() => planSplitSpotFunding(funding({ [field]: invalid })), /BigInt/);
  }
});

test('bin IDs and width remain exact safe integers at both boundaries', () => {
  for (const width of [0, -1, 6, 9, 11, 14, 16, 99, 101, 1.5, 3n, '3']) assert.throws(() => planSplitSpotFunding(funding({ width })), /1 through 5/);
  for (const activeBin of [1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
    assert.throws(() => planSplitSpotFunding(funding({ activeBin })), /safe integer/);
  }
  assert.throws(() => planOneSidedSpotFunding({ ...funding(), side: 'ETH' }), /SOL or USDC/);
});

test('two and five funded bins split around the active gap toward the larger-valued asset', () => {
  for (const [width, usdcMicro, expected] of [
    [2, 100_000_000n, [99, 101]],
    [5, 100_000_000n, [98, 99, 101, 102, 103]],
    [5, 125_000_001n, [97, 98, 99, 101, 102]],
    [5, 125_000_000n, [98, 99, 101, 102, 103]],
  ]) {
    const plan = planSplitSpotFunding(funding({ width, usdcMicro }));
    assert.deepEqual(plan.fundedBinIds, expected);
    assert.equal(plan.maxBinId - plan.minBinId + 1, width + 1);
    assert.ok(!plan.fundedBinIds.includes(100));
  }
});

test('one funded bin selects the larger asset by value, with SOL winning exact ties', () => {
  for (const [usdcMicro, side, id] of [[100_000_000n, 'SOL', 101], [125_000_000n, 'SOL', 101], [125_000_001n, 'USDC', 99]]) {
    const plan = planSplitSpotFunding(funding({ width: 1, usdcMicro }));
    assert.deepEqual(plan.fundedBinIds, [id]);
    assert.equal(plan.deposits.length, 1);
    assert.equal(plan.deposits[0].side, side);
    assert.equal(plan.deposits[0].amountRaw, side === 'SOL' ? 1_000_000_000n : usdcMicro);
    assert.equal(plan.minBinId, plan.maxBinId);
  }
  assert.equal(planSplitSpotFunding(funding({ width: 1, solLamports: 0n })).deposits[0].side, 'USDC');
  assert.equal(planSplitSpotFunding(funding({ width: 1, usdcMicro: 0n })).deposits[0].side, 'SOL');
});

test('fixed one-bin asset policies leave the other asset idle and do not substitute a zero selected asset', () => {
  const sol = planSplitSpotFunding(funding({ width: 1, usdcMicro: 500_000_000n, oneBinAssetPolicy: 'SOL' }));
  assert.deepEqual(sol.deposits, [{ side: 'SOL', minBinId: 101, maxBinId: 101, amountRaw: 1_000_000_000n }]);
  const usdc = planSplitSpotFunding(funding({ width: 1, oneBinAssetPolicy: 'USDC' }));
  assert.deepEqual(usdc.deposits, [{ side: 'USDC', minBinId: 99, maxBinId: 99, amountRaw: 100_000_000n }]);
  for (const input of [funding({ width: 1, solLamports: 0n, oneBinAssetPolicy: 'SOL' }),
    funding({ width: 1, usdcMicro: 0n, oneBinAssetPolicy: 'USDC' })]) {
    assert.throws(() => planSplitSpotFunding(input), (error) => error.code === 'INSUFFICIENT_BIN_FUNDING');
  }
  for (const oneBinAssetPolicy of ['both', 'sol', '', true, null]) {
    assert.throws(() => planSplitSpotFunding(funding({ width: 1, oneBinAssetPolicy })), /asset policy/);
  }
});

test('single-asset budgets support every selected width without touching the active bin', () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    for (const side of ['SOL', 'USDC']) {
      const input = funding({ width, ...(side === 'SOL' ? { usdcMicro: 0n } : { solLamports: 0n }) });
      const plan = planSplitSpotFunding(input);
      assert.equal(plan.fundedBinIds.length, width);
      assert.equal(plan.maxBinId - plan.minBinId + 1, width);
      assert.ok(!plan.fundedBinIds.includes(input.activeBin));
      assert.equal(plan.deposits[0].side, side);
      assert.deepEqual(planOneSidedSpotFunding({ ...input, side }), plan);
    }
  }
});

test('tiny positive balances retain their own funded bin while the other asset fills the remaining bins', () => {
  for (const [width, solLamports, usdcMicro, expected] of [
    [5, 1_000_000_000n, 1n, [99, 101, 102, 103, 104]],
    [4, 1_000_000_000n, 1n, [99, 101, 102, 103]],
    [5, 1n, 100_000_000n, [96, 97, 98, 99, 101]],
    [4, 1n, 100_000_000n, [97, 98, 99, 101]],
  ]) {
    const plan = planSplitSpotFunding(funding({ width, solLamports, usdcMicro }));
    assert.deepEqual(plan.fundedBinIds, expected);
    assert.equal(plan.fundedBinIds.length, width);
    assert.equal(plan.deposits.length, 2, 'neither positive asset may be silently discarded');
    assert.equal(plan.deposits.find((entry) => entry.side === 'SOL').amountRaw, solLamports);
    assert.equal(plan.deposits.find((entry) => entry.side === 'USDC').amountRaw, usdcMicro);
    assert.ok(!plan.fundedBinIds.includes(100));
    assert.equal(plan.maxBinId - plan.minBinId + 1, width + 1);
  }
});

test('raw capacity takes precedence over a larger valuation without changing either asset budget', () => {
  const plan = planSplitSpotFunding(funding({ width: 3, solLamports: 1n, usdcMicro: 2n, activePriceQ64: PRICE_Q64 * 100n }));
  assert.deepEqual(plan.fundedBinIds, [98, 99, 101]);
  assert.equal(plan.deposits[0].amountRaw, 2n);
  assert.equal(plan.deposits[1].amountRaw, 1n);
  for (const [width, solLamports, usdcMicro] of [[3, 1n, 1n], [4, 2n, 1n], [5, 3n, 1n], [5, 1n, 3n]]) {
    assert.throws(() => planSplitSpotFunding(funding({ width, solLamports, usdcMicro })),
      (error) => error.code === 'INSUFFICIENT_BIN_FUNDING');
  }
});

test('capacity checks cap enormous BigInt budgets before converting only small bin counts to Number', () => {
  const enormous = 1n << 2048n;
  for (const [solLamports, usdcMicro, expectedSolCount] of [[enormous, 1n, 4], [1n, enormous, 1]]) {
    const plan = planSplitSpotFunding(funding({ width: 5, solLamports, usdcMicro }));
    const sol = plan.deposits.find((entry) => entry.side === 'SOL');
    const usdc = plan.deposits.find((entry) => entry.side === 'USDC');
    assert.equal(sol.maxBinId - sol.minBinId + 1, expectedSolCount);
    assert.equal(sol.amountRaw, solLamports);
    assert.equal(usdc.amountRaw, usdcMicro);
    assert.equal(plan.fundedBinIds.length, 5);
  }
});
