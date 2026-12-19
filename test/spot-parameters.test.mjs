import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { boundedSpotBuilder } from '../src/spot-parameters.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const bn = value => new BN(String(value));

test('bounded Spot parameters match the official SDK threshold and keep uniform bid allocation', () => {
  for (const active of [-400, 0, 400]) for (const width of [1, 5, 20, 100]) {
    const args = [bn(123456789), bn(1), bn(width), bn(4), bn(active)];
    const expected = sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.Spot).findXParameters(...args);
    const actual = boundedSpotBuilder().findXParameters(...args);
    assert.equal(actual.base.toString(), expected.base.toString()); assert.equal(actual.delta.toString(), '0');
    const yArgs = [bn(123456789), bn(-width), bn(-1)];
    const expectedY = sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.Spot).findYParameters(...yArgs);
    const actualY = boundedSpotBuilder().findYParameters(...yArgs);
    assert.equal(actualY.base.toString(), expectedY.base.toString()); assert.equal(actualY.delta.toString(), '0');
  }
});

test('high-price hundred-bin Spot search reaches the exact safe threshold without a linear increment loop', { timeout: 1000 }, () => {
  const budget = 123456789n, args = [bn(budget), bn(1), bn(100), bn(4), bn(60000)];
  const result = boundedSpotBuilder().findXParameters(...args), base = BigInt(result.base.toString());
  const amount = value => sdk.getAmountInBinsAskSide(args[4], args[3], args[1], args[2], bn(0), bn(value))
    .reduce((sum, item) => sum + BigInt(item.amountX.toString()), 0n);
  assert(amount(base) < budget); assert(amount(base + 1n) >= budget); assert.equal(result.delta.toString(), '0');
});

test('unrepresentable raw Spot prices or budgets fail instead of truncating or changing strategy', () => {
  assert.throws(() => boundedSpotBuilder().findXParameters(bn(1), bn(1), bn(100), bn(4), bn(200000)), { code: 'INSUFFICIENT_BIN_FUNDING' });
  assert.throws(() => boundedSpotBuilder().findXParameters(bn((1n << 64n) - 1n), bn(1), bn(1), bn(4), bn(60000)), { code: 'INSUFFICIENT_BIN_FUNDING' });
});
