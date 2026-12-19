import { NORMAL_BIN_WIDTHS } from './bin-widths.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const EDGE_BIN_COUNTS = Object.freeze(NORMAL_BIN_WIDTHS.filter(value => value >= 5));
export const EDGE_BIN_WIDTHS = EDGE_BIN_COUNTS;
export const EDGE_ZONE_BPS = 2000;
export const EDGE_STRATEGY = Object.freeze({ strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center' });
export const isEdgeBinWidth = value => Number.isSafeInteger(value) && EDGE_BIN_COUNTS.includes(value);

function width(value) {
  if (!isEdgeBinWidth(value)) throw new RangeError('Choose a multiple of five from 5 through 100 bins.');
  return value;
}
const bin = value => {
  if (!Number.isSafeInteger(value)) throw new RangeError('Bin IDs must be safe integers.');
  return value;
};

export function validateEdgeRangeAuthorization(authorization, { owner, poolAddress, positionAddress }) {
  if (!authorization || authorization.enabled !== true || authorization.placement !== 'edge-range' ||
      authorization.edgeBps !== EDGE_ZONE_BPS || authorization.conversionPolicy !== 'full' ||
      authorization.strategyVersion !== 4 || authorization.distribution !== 'equal-value' || authorization.movement !== 'recenter' ||
      authorization.targetPolicy !== 'post-swap-center' ||
      !isEdgeBinWidth(authorization.width) || typeof authorization.id !== 'string' || !UUID.test(authorization.id) ||
      !Number.isSafeInteger(authorization.revision) || authorization.revision < 1 ||
      !Number.isSafeInteger(authorization.updatedAtMs) || authorization.updatedAtMs <= 0 ||
      typeof authorization.portfolioFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(authorization.portfolioFingerprint) ||
      authorization.owner !== owner || authorization.poolAddress !== poolAddress || authorization.positionAddress !== positionAddress) {
    throw new Error('Edge-range authorization is disabled or does not match this wallet, pool, position and conversion policy.');
  }
  return authorization;
}

/** Inclusive price-bin boundaries. At width20, indices0..3 and16..19 are edges. */
export function edgeRangeWindow({ minBinId, maxBinId, width: count = maxBinId - minBinId + 1 }) {
  width(count); bin(minBinId); bin(maxBinId);
  if (maxBinId - minBinId + 1 !== count) throw new RangeError('The edge range must contain exactly the selected number of bins.');
  const edgeBins = Math.ceil(count / 5);
  return { minBinId, maxBinId, width: count, edgeBins,
    lowerEdgeMinBinId: minBinId, lowerEdgeMaxBinId: minBinId + edgeBins - 1,
    innerMinBinId: minBinId + edgeBins, innerMaxBinId: maxBinId - edgeBins,
    upperEdgeMinBinId: maxBinId - edgeBins + 1, upperEdgeMaxBinId: maxBinId };
}

/** Odd widths center on one bin; even widths place active at the lower middle bin. */
export function centeredEdgeRange({ activeBin, width: count = 5 }) {
  width(count); bin(activeBin);
  const minBinId = bin(activeBin - Math.floor((count - 1) / 2));
  const maxBinId = bin(minBinId + count - 1);
  const window = edgeRangeWindow({ minBinId, maxBinId, width: count });
  if (activeBin < window.innerMinBinId || activeBin > window.innerMaxBinId) throw new Error('Centered edge range did not contain the active bin in its inner zone.');
  return { ...window, activeBin, fundedBinIds: Array.from({ length: count }, (_, index) => minBinId + index) };
}

/** Orient either valid even-width center toward the source edge's swap direction. */
export function centeredEdgeRangeForSource({ activeBin, width: count = 5, sourceMinBinId, sourceMaxBinId }) {
  bin(sourceMinBinId); bin(sourceMaxBinId);
  if (sourceMinBinId > sourceMaxBinId) throw new RangeError('Source bin bounds must be ordered.');
  const target = centeredEdgeRange({ activeBin, width: count });
  const lowerSourceHalf = BigInt(activeBin) * 2n < BigInt(sourceMinBinId) + BigInt(sourceMaxBinId);
  if (count % 2 !== 0 || !lowerSourceHalf) return target;
  const minBinId = bin(target.minBinId - 1), maxBinId = bin(target.maxBinId - 1);
  return { ...edgeRangeWindow({ minBinId, maxBinId, width: count }), activeBin,
    fundedBinIds: Array.from({ length: count }, (_, index) => minBinId + index) };
}

/** Final price must occupy the middle bin, or either middle bin for an even width. */
export function isCenteredEdgeRange({ activeBin, minBinId, maxBinId, width: count = maxBinId - minBinId + 1 }) {
  bin(activeBin);
  edgeRangeWindow({ minBinId, maxBinId, width: count });
  if (activeBin < minBinId || activeBin > maxBinId) return false;
  return Math.abs((activeBin - minBinId) - (maxBinId - activeBin)) <= 1;
}

/** Price entering either outer20% triggers once; recentering returns it to the middle. */
export function edgeRangeDecision({ activeBin, fundedBinIds, width: count = 5 }) {
  width(count); bin(activeBin);
  if (!Array.isArray(fundedBinIds) || fundedBinIds.some(id => !Number.isSafeInteger(id)) ||
      new Set(fundedBinIds).size !== fundedBinIds.length) throw new Error('The current funded-bin layout is invalid.');
  const ids = [...fundedBinIds].sort((left, right) => left - right);
  const target = centeredEdgeRange({ activeBin, width: count });
  if (ids.length !== count || ids.some((id, index) => index > 0 && id !== ids[index - 1] + 1)) {
    return { rebalance: true, reason: 'layout_mismatch', target, window: null };
  }
  const window = edgeRangeWindow({ minBinId: ids[0], maxBinId: ids.at(-1), width: count });
  const reason = activeBin < window.minBinId || activeBin > window.maxBinId ? 'out_of_range'
    : activeBin < window.innerMinBinId ? 'edge_low'
    : activeBin > window.innerMaxBinId ? 'edge_high' : 'inner_range';
  return { rebalance: reason !== 'inner_range', reason, target, window };
}

/** Prepare one inner bin before an outer20% trigger; readiness never authorizes a rebalance. */
export function edgeRangeReadiness({ activeBin, fundedBinIds, width: count = 5 }) {
  const decision = edgeRangeDecision({ activeBin, fundedBinIds, width: count });
  const idle = reason => ({ prepare: false, reason, side: null, prepareBinId: null, triggerBinId: null, window: decision.window });
  if (decision.reason === 'layout_mismatch') return idle('layout_mismatch');
  if (decision.rebalance) return idle('rebalance_due');
  const { window } = decision;
  const side = activeBin === window.innerMinBinId ? 'low' : activeBin === window.innerMaxBinId ? 'high' : null;
  if (side === null) return idle('inner_range');
  return { prepare: true, reason: `approaching_edge_${side}`, side, prepareBinId: activeBin,
    triggerBinId: side === 'low' ? window.lowerEdgeMaxBinId : window.upperEdgeMinBinId, window };
}

export const planCenteredEdgeRange = centeredEdgeRange;

/** Split only the position's available assets over an exact centered Spot range. */
export function planCenteredEdgeFunding({ activeBin, width: count = 5, xRaw, yRaw, activePriceQ64 }) {
  const target = centeredEdgeRange({ activeBin, width: count }), maxRaw = (1n << 64n) - 1n;
  for (const [name, value] of [['xRaw', xRaw], ['yRaw', yRaw]]) {
    if (typeof value !== 'bigint' || value < 0n || value > maxRaw) throw new TypeError(`${name} must be an unsigned 64-bit BigInt.`);
  }
  if (typeof activePriceQ64 !== 'bigint' || activePriceQ64 <= 0n) throw new TypeError('activePriceQ64 must be a positive BigInt.');
  const activeAsset = xRaw * activePriceQ64 >= yRaw * (1n << 64n) ? 'X' : 'Y';
  const yMaximum = activeBin - (activeAsset === 'X' ? 1 : 0);
  const xMinimum = activeBin + (activeAsset === 'Y' ? 1 : 0);
  const yCount = yMaximum - target.minBinId + 1, xCount = target.maxBinId - xMinimum + 1;
  if (xRaw < BigInt(xCount) || yRaw < BigInt(yCount)) {
    const error = new Error('The available position assets cannot fund both sides of the centered edge range.');
    error.code = 'EDGE_WAIT'; throw error;
  }
  return { ...target, side: 'BOTH', activeAsset, deposits: [
    { side: 'Y', minBinId: target.minBinId, maxBinId: yMaximum, amountRaw: yRaw, favorXInActiveBin: false },
    { side: 'X', minBinId: xMinimum, maxBinId: target.maxBinId, amountRaw: xRaw, favorXInActiveBin: activeAsset === 'X' },
  ] };
}
