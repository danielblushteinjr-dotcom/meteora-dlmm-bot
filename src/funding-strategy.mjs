import { assertBinWidth } from './bin-widths.mjs';

/** USDC has six decimals; USD thresholds assume one USDC equals one USD. */
export const DEFAULT_COMPOUND_THRESHOLD_USDC_MICRO = 10_000_000n;
export const PRICE_Q64 = 1n << 64n;

function amount(value, name, positive = false) {
  if (typeof value !== 'bigint' || value < 0n || (positive && value === 0n)) {
    throw new TypeError(`${name} must be a ${positive ? 'positive' : 'nonnegative'} BigInt.`);
  }
  return value;
}

function bin(value, name) {
  if (!Number.isSafeInteger(value)) throw new TypeError(`${name} must be a safe integer bin ID.`);
  return value;
}

function feeValueScaled({ feeSolLamports, feeUsdcMicro, activePriceQ64 }) {
  amount(feeSolLamports, 'feeSolLamports');
  amount(feeUsdcMicro, 'feeUsdcMicro');
  amount(activePriceQ64, 'activePriceQ64', true);
  return feeSolLamports * activePriceQ64 + feeUsdcMicro * PRICE_Q64;
}

/** Floor only the displayed quote, using raw token-Y/token-X Q64 price. */
export function quoteFeesUsdcMicro(input) {
  return feeValueScaled(input) / PRICE_Q64;
}

/** Strict threshold comparison preserves fractions of a USDC micro-unit. */
export function shouldClaimFees({ thresholdUsdcMicro = DEFAULT_COMPOUND_THRESHOLD_USDC_MICRO, ...fees }) {
  amount(thresholdUsdcMicro, 'thresholdUsdcMicro');
  return feeValueScaled(fees) > thresholdUsdcMicro * PRICE_Q64;
}

function checkFunding({ activeBin, width, solLamports, usdcMicro }) {
  bin(activeBin, 'activeBin');
  assertBinWidth(width);
  amount(solLamports, 'solLamports');
  amount(usdcMicro, 'usdcMicro');
}

function deposit(activeBin, side, count, amountRaw) {
  if (amountRaw < BigInt(count)) {
    const error = new Error(`${side} funding is too small for ${count} nonempty bins.`);
    error.code = 'INSUFFICIENT_BIN_FUNDING';
    throw error;
  }
  return {
    side,
    minBinId: bin(side === 'SOL' || side === 'X' ? activeBin + 1 : activeBin - count, 'minBinId'),
    maxBinId: bin(side === 'SOL' || side === 'X' ? activeBin + count : activeBin - 1, 'maxBinId'),
    amountRaw,
  };
}

function finish(deposits) {
  deposits.sort((left, right) => left.minBinId - right.minBinId);
  const fundedBinIds = deposits.flatMap(({ minBinId, maxBinId }) =>
    Array.from({ length: maxBinId - minBinId + 1 }, (_, index) => minBinId + index));
  return { deposits, fundedBinIds, minBinId: fundedBinIds[0], maxBinId: fundedBinIds.at(-1) };
}

/**
 * Plan independent one-sided Spot segments above/below the active bin.
 * Caller supplies eligible principal plus authorized wallet capital, with the
 * native-SOL reserve and costs already excluded, and unclaimed fees excluded.
 * Odd widths favor the larger asset at the raw pair price (X wins ties); even widths
 * split evenly. Counts adapt when a tiny balance cannot supply its usual bins,
 * preserving both assets and the total funded count without dropping dust.
 * One bin selects a single asset according to the explicit policy.
 * A fixed one-bin asset with zero eligible capital fails without switching sides.
 * Amounts are per-side budgets: SDK Spot math must determine and validate actual
 * positive per-bin amounts. This helper does not assume equal raw token-X splits.
 */
export function planSplitTokenFunding({ activeBin, width = 3, xRaw, yRaw, activePriceQ64, oneBinAssetPolicy = 'larger' }) {
  bin(activeBin, 'activeBin');
  assertBinWidth(width);
  amount(xRaw, 'xRaw'); amount(yRaw, 'yRaw');
  amount(activePriceQ64, 'activePriceQ64', true);
  if (!['larger', 'X', 'Y'].includes(oneBinAssetPolicy)) throw new TypeError('One-bin asset policy must be larger, X or Y.');
  if (xRaw === 0n && yRaw === 0n) throw new Error('No deployable token X or token Y is available.');
  const xIsLarger = xRaw * activePriceQ64 >= yRaw * PRICE_Q64;
  if (width === 1) {
    const side = oneBinAssetPolicy === 'larger' ? (xIsLarger ? 'X' : 'Y') : oneBinAssetPolicy;
    return finish([deposit(activeBin, side, 1, side === 'X' ? xRaw : yRaw)]);
  }
  if (yRaw === 0n) return finish([deposit(activeBin, 'X', width, xRaw)]);
  if (xRaw === 0n) return finish([deposit(activeBin, 'Y', width, yRaw)]);
  const desiredXCount = xIsLarger ? Math.ceil(width / 2) : Math.floor(width / 2);
  // Convert only after capping to at most 100 bins; raw balances may
  // be much larger than Number.MAX_SAFE_INTEGER and must never be rounded.
  const xCapacity = xRaw >= BigInt(width) ? width : Number(xRaw);
  const yCapacity = yRaw >= BigInt(width) ? width : Number(yRaw);
  const lowerXCount = Math.max(1, width - yCapacity);
  const upperXCount = Math.min(width - 1, xCapacity);
  if (lowerXCount > upperXCount) {
    const error = new Error('Combined funding is too small for the selected number of nonempty bins.');
    error.code = 'INSUFFICIENT_BIN_FUNDING';
    throw error;
  }
  const xCount = Math.max(lowerXCount, Math.min(upperXCount, desiredXCount));
  return finish([
    deposit(activeBin, 'Y', width - xCount, yRaw),
    deposit(activeBin, 'X', xCount, xRaw),
  ]);
}

/** Backwards-compatible wrapper for the original X=SOL, Y=USDC pool. */
export function planSplitSpotFunding({ activeBin, width = 3, solLamports, usdcMicro, activePriceQ64, oneBinAssetPolicy = 'larger' }) {
  checkFunding({ activeBin, width, solLamports, usdcMicro });
  const policy = { larger: 'larger', SOL: 'X', USDC: 'Y', X: 'X', Y: 'Y' }[oneBinAssetPolicy];
  if (!policy) throw new TypeError('One-bin asset policy must be larger, SOL or USDC.');
  const plan = planSplitTokenFunding({ activeBin, width, xRaw: solLamports, yRaw: usdcMicro, activePriceQ64, oneBinAssetPolicy: policy });
  return { ...plan, deposits: plan.deposits.map(entry => ({ ...entry, side: entry.side === 'X' ? 'SOL' : 'USDC' })) };
}

/** Preserve the original one-sided policy; the unselected asset stays idle. */
export function planOneSidedSpotFunding({ activeBin, width = 3, side, solLamports, usdcMicro }) {
  checkFunding({ activeBin, width, solLamports, usdcMicro });
  if (side !== 'SOL' && side !== 'USDC') throw new TypeError('Asset side must be SOL or USDC.');
  return finish([deposit(activeBin, side, width, side === 'SOL' ? solLamports : usdcMicro)]);
}
