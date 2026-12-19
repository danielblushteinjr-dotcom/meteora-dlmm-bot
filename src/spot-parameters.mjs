import { createRequire } from 'node:module';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const bn = value => new BN(String(value));

/** The SDK's exact Spot x0 threshold without its potentially enormous x0++ loop. */
export function boundedSpotBuilder() {
  const spot = sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.Spot), Q64 = 1n << 64n, maximum = Q64 - 1n;
  return {
    findYParameters: (...args) => spot.findYParameters(...args),
    findXParameters(amountX, minDeltaId, maxDeltaId, binStep, activeId) {
      const budget = BigInt(amountX.toString());
      const weights = sdk.getAmountInBinsAskSide(activeId, binStep, minDeltaId, maxDeltaId, bn(0), bn(Q64))
        .map(bin => BigInt(bin.amountX.toString()));
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0n);
      if (totalWeight <= 0n || weights.some(weight => weight <= 0n)) throw Object.assign(new Error('The Spot range price is below raw token precision.'), { code: 'INSUFFICIENT_BIN_FUNDING' });
      const total = value => weights.reduce((sum, weight) => sum + ((value * weight) >> 64n), 0n);
      const initial = budget * Q64 / totalWeight;
      if (initial > maximum || total(maximum) < budget) throw Object.assign(new Error('The Spot range exceeds representable raw strategy amounts.'), { code: 'INSUFFICIENT_BIN_FUNDING' });
      let low = initial, high = maximum;
      if (total(initial) < budget) {
        low = initial + 1n;
        while (low < high) {
          const middle = (low + high) >> 1n;
          if (total(middle) >= budget) high = middle; else low = middle + 1n;
        }
      }
      return { base: bn(low > 0n ? low - 1n : 0n), delta: bn(0) };
    },
  };
}
