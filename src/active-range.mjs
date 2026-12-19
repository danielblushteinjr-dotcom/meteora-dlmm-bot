import { planSplitTokenFunding } from './funding-strategy.mjs';
import { assertBinWidth } from './bin-widths.mjs';

const Q64 = 1n << 64n;

export function validateActiveRangeAuthorization(authorization, { owner, poolAddress, positionAddress }) {
  if (!authorization || authorization.enabled !== true || authorization.placement !== 'active-range' ||
      typeof authorization.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(authorization.id) ||
      !Number.isSafeInteger(authorization.revision) || authorization.revision < 1 ||
      !Number.isSafeInteger(authorization.updatedAtMs) || authorization.updatedAtMs < 0 ||
      typeof authorization.portfolioFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(authorization.portfolioFingerprint) ||
      authorization.owner !== owner || authorization.poolAddress !== poolAddress || authorization.positionAddress !== positionAddress) {
    throw new Error('Persistent active-range authorization is disabled or does not match this wallet, pool and position.');
  }
  const noFeePolicy = authorization.feeReinvestmentPolicy === undefined && authorization.combinedFeeThresholdUsdMicro === undefined;
  const legacyPolicy = authorization.strategyVersion === undefined && authorization.distribution === undefined &&
    authorization.activeConversionPolicy === undefined && authorization.movement === undefined && authorization.targetPolicy === undefined &&
    authorization.feeDistribution === undefined && noFeePolicy;
  const equalPolicy = [5, 6].includes(authorization.strategyVersion) && authorization.distribution === 'equal-value' && authorization.activeConversionPolicy === 'full' &&
    authorization.feeDistribution === undefined && noFeePolicy &&
    (authorization.strategyVersion !== 6 || authorization.movement === 'minimal-shift' && authorization.targetPolicy === 'post-swap-edge');
  const recyclePolicy = [7, 8].includes(authorization.strategyVersion) && authorization.distribution === 'spot' && authorization.activeConversionPolicy === 'recycled-only' &&
    authorization.movement === 'bin-recycle' && authorization.targetPolicy === 'one-bin-step' && authorization.feeDistribution === 'spot' &&
    (authorization.strategyVersion === 8 ? authorization.feeReinvestmentPolicy === 'no-swap-compatible' && authorization.combinedFeeThresholdUsdMicro === '20000000'
      : authorization.feeReinvestmentPolicy === undefined && authorization.combinedFeeThresholdUsdMicro === undefined);
  if (!legacyPolicy && !equalPolicy && !recyclePolicy) {
    throw new Error('Active-range equal-value policy does not match its authorized strategy.');
  }
  return authorization;
}

/** Include the active bin in one asset's segment, keeping the two native adds disjoint. */
export function planActiveRangeFunding({ activeBin, width = 2, xRaw, yRaw, activePriceQ64, oneBinAssetPolicy = 'larger' }) {
  assertBinWidth(width);
  const split = planSplitTokenFunding({ activeBin, width, xRaw, yRaw, activePriceQ64, oneBinAssetPolicy });
  const activeAsset = width === 1 ? split.deposits[0].side
    : xRaw * activePriceQ64 >= yRaw * Q64 ? 'X' : 'Y';
  const deposits = split.deposits.map(deposit => {
    const shift = deposit.side === activeAsset ? (activeAsset === 'X' ? -1 : 1) : 0;
    return { ...deposit, minBinId: deposit.minBinId + shift, maxBinId: deposit.maxBinId + shift,
      favorXInActiveBin: deposit.side === 'X' && deposit.side === activeAsset };
  });
  const fundedBinIds = deposits.flatMap(deposit => Array.from({ length: deposit.maxBinId - deposit.minBinId + 1 },
    (_, index) => deposit.minBinId + index)).sort((a, b) => a - b);
  if (new Set(fundedBinIds).size !== width || !fundedBinIds.includes(activeBin)) throw new Error('Invalid active-range funding layout.');
  return { deposits, fundedBinIds, minBinId: fundedBinIds[0], maxBinId: fundedBinIds.at(-1), activeAsset,
    side: deposits.length === 2 ? 'BOTH' : deposits[0].side };
}
