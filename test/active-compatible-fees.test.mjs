import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldClaimCombinedFees, shouldClaimNativeSolFees, getUsdValuation } from '../src/usd-pricing.mjs';
import { DEFAULT_POOL } from '../src/pool-config.mjs';

const Q64 = 1n << 64n;
const valuation = () => ({ available: true, poolAddress: DEFAULT_POOL.address, tokenX: DEFAULT_POOL.tokenX,
  tokenY: DEFAULT_POOL.tokenY, activePriceQ64Raw: Q64.toString(), xUsdMicroPerRawQ64: Q64,
  yUsdMicroPerRawQ64: Q64, source: 'Synthetic exact USD test', asOfMs: Date.now() });

test('combined Active fee trigger includes both assets and reaches $20 inclusively', () => {
  for (const [feeXRaw, feeYRaw, expected] of [[10000000n, 9999999n, false], [10000000n, 10000000n, true],
    [0n, 20000000n, true], [20000000n, 0n, true], [20000001n, 0n, true]]) {
    assert.equal(shouldClaimCombinedFees({ feeXRaw, feeYRaw, valuation: valuation() }), expected);
  }
});

test('combined threshold compares full fixed-point value before rounding', () => {
  const v = valuation(); v.xUsdMicroPerRawQ64 = 20000000n * Q64 - 1n;
  assert.equal(shouldClaimCombinedFees({ feeXRaw: 1n, feeYRaw: 0n, valuation: v }), false);
  v.xUsdMicroPerRawQ64++;
  assert.equal(shouldClaimCombinedFees({ feeXRaw: 1n, feeYRaw: 0n, valuation: v }), true);
});

test('combined fee trigger requires fresh, nonnegative verified valuation', () => {
  const input = { feeXRaw: 20000000n, feeYRaw: 0n, valuation: valuation() };
  for (const patch of [{ feeXRaw: -1n }, { feeYRaw: '0' }, { thresholdUsdMicro: 0n },
    { valuation: { ...valuation(), available: false } }, { valuation: { ...valuation(), asOfMs: Date.now() - 31000 } }]) {
    assert.throws(() => shouldClaimCombinedFees({ ...input, ...patch }));
  }
});

test('existing Edge SOL-only threshold remains strict and ignores token fees', () => {
  const input = { pool: DEFAULT_POOL, valuation: valuation(), feeXRaw: 10000000n, feeYRaw: 1000000000n };
  assert.equal(shouldClaimNativeSolFees(input), false);
  assert.equal(shouldClaimNativeSolFees({ ...input, feeXRaw: 10000001n }), true);
});

test('unsupported USD anchor leaves combined fees unclaimed', async () => {
  const pool = { ...DEFAULT_POOL, tokenX: '11111111111111111111111111111111',
    tokenY: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' };
  const v = await getUsdValuation({ pool, activePriceQ64Raw: Q64.toString() });
  assert.equal(v.available, false);
  assert.throws(() => shouldClaimCombinedFees({ feeXRaw: 20000000n, feeYRaw: 20000000n, valuation: v }));
});
