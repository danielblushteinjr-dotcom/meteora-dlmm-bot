import { assertBinWidth } from './bin-widths.mjs';

/** Hard native-SOL floor. Wrapped SOL, position liquidity and rent do not count. */
export const MIN_RESERVE_LAMPORTS = 50_000_000n;
/** Preserve the conservative default unless the owner explicitly configures less. */
export const DEFAULT_RESERVE_LAMPORTS = 500_000_000n;

function requireBin(value, name) {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer bin ID.`);
  }
  return value;
}

function requireSide(side) {
  if (!['SOL', 'USDC', 'X', 'Y'].includes(side)) {
    throw new TypeError('Asset side must be SOL or USDC (legacy), or X or Y.');
  }
  return side;
}

function requireWidth(width) {
  return assertBinWidth(width);
}

function requireLamports(value, name) {
  if (typeof value !== 'bigint') {
    throw new TypeError(`${name} must be a BigInt lamport amount.`);
  }
  if (value < 0n) {
    throw new RangeError(`${name} cannot be negative.`);
  }
  return value;
}

function requireReserve(reserveLamports) {
  requireLamports(reserveLamports, 'reserveLamports');
  if (reserveLamports < MIN_RESERVE_LAMPORTS) {
    throw new RangeError('The native SOL reserve cannot be below 0.05 SOL.');
  }
  return reserveLamports;
}

/**
 * Token X occupies asks above active; token Y bids below. SOL/USDC aliases retain
 * the original pool's X=SOL, Y=USDC orientation. Bounds are inclusive;
 * the active bin is deliberately excluded so deposits are initially one-sided.
 */
export function targetRange(activeBin, side, width = 3) {
  requireBin(activeBin, 'activeBin');
  requireSide(side);
  requireWidth(width);
  const above = side === 'SOL' || side === 'X';
  const minBinId = above ? activeBin + 1 : activeBin - width;
  const maxBinId = above ? activeBin + width : activeBin - 1;
  requireBin(minBinId, 'minBinId');
  requireBin(maxBinId, 'maxBinId');
  return { minBinId, maxBinId };
}

/**
 * Pure range decision. `position` describes the funded bounds, not the account's
 * allocated storage range. Never infer a trade or a swap from wallet holdings.
 * Partial conversion while active is inside the range is intentionally held.
 */
export function decideAction({
  activeBin,
  position = null,
  startingSide = 'SOL',
  width = 3,
  executionMode = 'rebalance',
} = {}) {
  requireBin(activeBin, 'activeBin');
  requireSide(startingSide);
  requireWidth(width);
  if (executionMode !== 'rebalance' && executionMode !== 'recreate') {
    throw new TypeError('executionMode must be rebalance or recreate.');
  }
  if (position === null) {
    return {
      type: 'create',
      side: startingSide,
      ...targetRange(activeBin, startingSide, width),
      reason: 'no_position',
    };
  }
  if (typeof position !== 'object' || Array.isArray(position)) {
    throw new TypeError('position must be null or a funded-position object.');
  }
  const { minBinId, maxBinId, hasLiquidity } = position;
  requireBin(minBinId, 'position.minBinId');
  requireBin(maxBinId, 'position.maxBinId');
  if (minBinId > maxBinId) {
    throw new RangeError('Position lower bin cannot exceed its upper bin.');
  }
  if (typeof hasLiquidity !== 'boolean') {
    throw new TypeError('position.hasLiquidity must be a boolean.');
  }
  if (!hasLiquidity) {
    return {
      type: 'create',
      side: startingSide,
      ...targetRange(activeBin, startingSide, width),
      reason: 'empty_position',
    };
  }
  if (activeBin >= minBinId && activeBin <= maxBinId) {
    return { type: 'hold', reason: 'active_inside_range' };
  }
  // Outside the full range, principal is normally one-sided again. Direction is
  // determined from the pool price relative to the range, never a 50/50 swap.
  const canonical = startingSide === 'X' || startingSide === 'Y';
  const side = activeBin < minBinId ? (canonical ? 'X' : 'SOL') : (canonical ? 'Y' : 'USDC');
  const target = targetRange(activeBin, side, width);
  if (target.minBinId === minBinId && target.maxBinId === maxBinId) {
    return { type: 'hold', side, ...target, reason: 'already_adjacent' };
  }
  return {
    type: executionMode,
    side,
    ...target,
    reason: 'range_not_adjacent',
  };
}

/**
 * Conservatively budget maximum native-SOL debits, including transient debits,
 * without crediting later withdrawals/refunds. Fees must include failed-attempt
 * liability. The caller must serialize transactions and recheck before sending.
 * Returns the minimum budgeted remaining native balance, or throws.
 */
export function assertReserve({
  balanceLamports,
  maxDebitLamports,
  feeLamports,
  reserveLamports = DEFAULT_RESERVE_LAMPORTS,
} = {}) {
  requireLamports(balanceLamports, 'balanceLamports');
  requireLamports(maxDebitLamports, 'maxDebitLamports');
  requireLamports(feeLamports, 'feeLamports');
  requireReserve(reserveLamports);
  const remainingLamports = balanceLamports - maxDebitLamports - feeLamports;
  if (remainingLamports < reserveLamports) {
    throw new RangeError('Transaction would breach the native SOL reserve; execution must pause.');
  }
  return remainingLamports;
}

/**
 * Initial/new-position SOL allocation. costBudgetLamports includes setup rent,
 * network/priority fees and other bounded SOL costs; the execution buffer remains
 * in the wallet above the hard reserve. Insufficient funds yield zero allocation.
 */
export function deployableSol({
  balanceLamports,
  costBudgetLamports,
  executionBufferLamports,
  reserveLamports = DEFAULT_RESERVE_LAMPORTS,
} = {}) {
  requireLamports(balanceLamports, 'balanceLamports');
  requireLamports(costBudgetLamports, 'costBudgetLamports');
  requireLamports(executionBufferLamports, 'executionBufferLamports');
  requireReserve(reserveLamports);
  const deployable = balanceLamports - reserveLamports - costBudgetLamports - executionBufferLamports;
  return deployable > 0n ? deployable : 0n;
}
