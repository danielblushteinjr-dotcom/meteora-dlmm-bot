import test from 'node:test';
import assert from 'node:assert/strict';
import { planActiveRangeFunding, validateActiveRangeAuthorization } from '../src/active-range.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

const Q64 = 1n << 64n;

test('default two-bin active range deposits both assets into nonoverlapping active and adjacent bins', () => {
  const x = planActiveRangeFunding({ activeBin: -30, xRaw: 200n, yRaw: 100n, activePriceQ64: Q64 });
  assert.equal(x.activeAsset, 'X'); assert.equal(x.side, 'BOTH'); assert.deepEqual(x.fundedBinIds, [-31, -30]);
  assert.deepEqual(x.deposits.map(d => [d.side, d.minBinId, d.maxBinId]), [['Y', -31, -31], ['X', -30, -30]]);
  const y = planActiveRangeFunding({ activeBin: -30, xRaw: 100n, yRaw: 200n, activePriceQ64: Q64 });
  assert.equal(y.activeAsset, 'Y'); assert.deepEqual(y.fundedBinIds, [-30, -29]);
  assert.deepEqual(y.deposits.map(d => [d.side, d.minBinId, d.maxBinId]), [['Y', -30, -30], ['X', -29, -29]]);
});

test('active ranges cover every requested width and retain both assets including adaptive dust', () => {
  for (const width of NORMAL_BIN_WIDTHS.filter(width => width > 1)) for (const [xRaw, yRaw] of [[100n, 50n], [50n, 100n], [100n, 1n], [1n, 100n]]) {
    const result = planActiveRangeFunding({ activeBin: 20, width, xRaw, yRaw, activePriceQ64: Q64 });
    assert.equal(result.fundedBinIds.length, width); assert.equal(new Set(result.fundedBinIds).size, width);
    assert.equal(result.fundedBinIds.includes(20), true); assert.equal(result.maxBinId - result.minBinId + 1, width);
    assert.deepEqual(result.deposits.map(d => d.amountRaw), [yRaw, xRaw]);
    for (const deposit of result.deposits) {
      if (deposit.side === 'X') assert.ok(deposit.minBinId >= 20);
      else assert.ok(deposit.maxBinId <= 20);
    }
  }
});

test('single-asset active ranges and one-bin policy avoid unavailable-asset fallbacks', () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const side of ['X', 'Y']) {
    const result = planActiveRangeFunding({ activeBin: 0, width, xRaw: side === 'X' ? 100n : 0n,
      yRaw: side === 'Y' ? 100n : 0n, activePriceQ64: Q64 });
    assert.equal(result.side, side); assert.equal(result.fundedBinIds.length, width); assert.ok(result.fundedBinIds.includes(0));
  }
  const y = planActiveRangeFunding({ activeBin: 0, width: 1, xRaw: 200n, yRaw: 100n, activePriceQ64: Q64, oneBinAssetPolicy: 'Y' });
  assert.equal(y.side, 'Y'); assert.deepEqual(y.fundedBinIds, [0]);
  assert.throws(() => planActiveRangeFunding({ activeBin: 0, width: 1, xRaw: 200n, yRaw: 0n, activePriceQ64: Q64, oneBinAssetPolicy: 'Y' }));
});

test('persistent authorization binds the enabled generation, portfolio and selected position', () => {
  const binding = { owner: 'wallet', poolAddress: 'pool', positionAddress: 'position' };
  const authorization = { ...binding, id: '11111111-1111-4111-8111-111111111111', revision: 1,
    enabled: true, placement: 'active-range', portfolioFingerprint: 'a'.repeat(64), updatedAtMs: 1 };
  assert.equal(validateActiveRangeAuthorization(authorization, binding), authorization);
  for (const patch of [{ enabled: false }, { id: 'malformed' }, { revision: 0 }, { owner: 'other' }, { poolAddress: 'other' },
    { positionAddress: 'other' }, { portfolioFingerprint: '' }, { placement: 'active' }, { updatedAtMs: undefined }]) {
    assert.throws(() => validateActiveRangeAuthorization({ ...authorization, ...patch }, binding), /authorization/);
  }
});

test('Active authorization keeps v8 combined-fee policy distinct from historical policies', () => {
  const binding = { owner: 'wallet', poolAddress: 'pool', positionAddress: 'position' };
  const base = { ...binding, id: '11111111-1111-4111-8111-111111111111', revision: 1,
    enabled: true, placement: 'active-range', portfolioFingerprint: 'a'.repeat(64), updatedAtMs: 1 };
  const policies = [base,
    { ...base, strategyVersion: 5, distribution: 'equal-value', activeConversionPolicy: 'full' },
    { ...base, strategyVersion: 6, distribution: 'equal-value', activeConversionPolicy: 'full', movement: 'minimal-shift', targetPolicy: 'post-swap-edge' },
    { ...base, strategyVersion: 7, distribution: 'spot', activeConversionPolicy: 'recycled-only', movement: 'bin-recycle', targetPolicy: 'one-bin-step', feeDistribution: 'spot' }];
  for (const old of policies) {
    assert.equal(validateActiveRangeAuthorization(old, binding), old);
    for (const extra of [{ feeReinvestmentPolicy: 'no-swap-compatible' }, { combinedFeeThresholdUsdMicro: '20000000' }]) {
      assert.throws(() => validateActiveRangeAuthorization({ ...old, ...extra }, binding), /policy/);
    }
  }
  const current = { ...policies.at(-1), strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' };
  assert.equal(validateActiveRangeAuthorization(current, binding), current);
  for (const patch of [{ feeReinvestmentPolicy: undefined }, { combinedFeeThresholdUsdMicro: undefined },
    { feeReinvestmentPolicy: 'full' }, { combinedFeeThresholdUsdMicro: '10000000' }, { feeDistribution: 'curve' }]) {
    assert.throws(() => validateActiveRangeAuthorization({ ...current, ...patch }, binding), /policy/);
  }
});
