import { createRequire } from 'node:module';
import { isBinWidth } from './bin-widths.mjs';
import { boundedSpotBuilder } from './spot-parameters.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const bn = value => new BN(String(value));
const integer = value => Number.isSafeInteger(value);
const raw = value => {
  if (typeof value !== 'string' && typeof value !== 'bigint' && !BN.isBN(value) || !/^(0|[1-9]\d*)$/.test(String(value))) throw Error('Invalid recycle amount.');
  const result = BigInt(String(value)); if (result > (1n << 64n) - 1n) throw Error('Invalid recycle amount.'); return result;
};
export const recycleWait = message => Object.assign(new Error(message), { code: 'EQUAL_WAIT' });

/** Claim-only actions still journal the assets received, never an invalid NONE. */
export function activeRecycleOperationSide({ depositedXRaw, depositedYRaw, claimedFeeXRaw = 0n, claimedFeeYRaw = 0n }) {
  let x = raw(depositedXRaw), y = raw(depositedYRaw);
  if (x + y === 0n) { x = raw(claimedFeeXRaw); y = raw(claimedFeeYRaw); }
  if (x + y === 0n) throw Error('An Active operation must move an actual asset.');
  return x > 0n && y > 0n ? 'BOTH' : x > 0n ? 'X' : 'Y';
}

/** One opposite endpoint per atomic step; fees are independent add-only actions. */
export function activeRecycleWindowTarget({ activeBin, fundedBinIds, width, compoundFees = false, reinvestFees = false, strategyVersion = 7 }) {
  if (!integer(activeBin) || !isBinWidth(width) || ![7, 8].includes(strategyVersion) || typeof compoundFees !== 'boolean' || typeof reinvestFees !== 'boolean' ||
      strategyVersion === 7 && reinvestFees || !Array.isArray(fundedBinIds) || !fundedBinIds.length ||
      fundedBinIds.length > 512 || fundedBinIds.some(id => !integer(id)) || new Set(fundedBinIds).size !== fundedBinIds.length) throw Error('Invalid recycle source range.');
  const ids = [...fundedBinIds].sort((a, b) => a - b), lower = ids[0], upper = ids.at(-1);
  const source = { activeRecycle: true, strategyVersion, activeBin, width, sourceFundedBinIds: ids,
    sourceFundedMinBinId: lower, sourceFundedMaxBinId: upper };
  if (ids.length !== width || upper - lower + 1 !== width) return { ...source, action: 'layout_wait', reason: 'layout_mismatch', rebalance: false,
    minBinId: lower, maxBinId: upper, fundedBinIds: ids, retainedBinIds: ids, outgoingBinId: null, newBinId: null };
  if (compoundFees) return { ...source, action: 'compound_spot', reason: 'compound_fees', rebalance: true,
    minBinId: lower, maxBinId: upper, fundedBinIds: ids, retainedBinIds: ids, outgoingBinId: null, newBinId: null };
  if (reinvestFees) return { ...source, action: 'reinvest_spot', reason: 'reinvest_deferred_fees', rebalance: true,
    minBinId: lower, maxBinId: upper, fundedBinIds: ids, retainedBinIds: ids, outgoingBinId: null, newBinId: null };
  if (activeBin >= lower && activeBin <= upper) return { ...source, action: 'hold', reason: 'active_range_contains_price', rebalance: false,
    minBinId: lower, maxBinId: upper, fundedBinIds: ids, retainedBinIds: ids, outgoingBinId: null, newBinId: null };
  const up = activeBin > upper, outgoingBinId = up ? lower : upper, newBinId = up ? upper + 1 : lower - 1;
  if (!integer(newBinId)) throw Error('Recycle endpoint overflow.');
  const retainedBinIds = ids.filter(id => id !== outgoingBinId), targetIds = [...retainedBinIds, newBinId].sort((a, b) => a - b);
  return { ...source, action: up ? 'recycle_up' : 'recycle_down', reason: 'active_range_exited', rebalance: true,
    minBinId: targetIds[0], maxBinId: targetIds.at(-1), fundedBinIds: targetIds, retainedBinIds, outgoingBinId, newBinId };
}

/** Fee credits never enter the active bin or cross to their opposite asset. */
export function compatibleSpotFeeCredits({ activeBin, minBinId, maxBinId, binStep, xBudgetRaw, yBudgetRaw }) {
  if (![activeBin, minBinId, maxBinId, binStep].every(integer) || minBinId > maxBinId || maxBinId - minBinId + 1 > 100 || binStep <= 0) throw Error('Invalid compatible Spot fee range.');
  const budgets = { X: raw(xBudgetRaw), Y: raw(yBudgetRaw) }, adds = [], amounts = [], deposited = { X: 0n, Y: 0n };
  for (const side of ['Y', 'X']) {
    const lower = side === 'Y' ? minBinId : Math.max(minBinId, activeBin + 1);
    const upper = side === 'Y' ? Math.min(maxBinId, activeBin - 1) : maxBinId;
    if (budgets[side] === 0n || lower > upper) continue;
    try {
      const plan = planRecycleSpotDeposit({ activeBin, minBinId: lower, maxBinId: upper, binStep,
        xBudgetRaw: side === 'X' ? budgets.X : 0n, yBudgetRaw: side === 'Y' ? budgets.Y : 0n });
      adds.push(...plan.adds); amounts.push(...plan.amounts);
      deposited.X += plan.depositedXRaw; deposited.Y += plan.depositedYRaw;
    } catch (error) { if (error?.code !== 'EQUAL_WAIT' && error?.code !== 'INSUFFICIENT_BIN_FUNDING') throw error; }
  }
  const feeDepositBinIds = [...new Set(amounts.map(bin => bin.binId))].sort((a, b) => a - b);
  return { adds, amounts, depositedXRaw: deposited.X, depositedYRaw: deposited.Y, feeDepositBinIds,
    deferredXRaw: budgets.X - deposited.X, deferredYRaw: budgets.Y - deposited.Y,
    hasDeposit: deposited.X + deposited.Y > 0n };
}

export const hasCompatibleSpotCredits = input => compatibleSpotFeeCredits(input).hasDeposit;

/** The official Spot strategy, with a fixed flat base and no affine deltas. */
export function planRecycleSpotDeposit({ activeBin, minBinId, maxBinId, binStep, xBudgetRaw, yBudgetRaw, favorXInActiveBin }) {
  if (![activeBin, minBinId, maxBinId, binStep].every(integer) || minBinId > maxBinId || maxBinId - minBinId + 1 > 100 || binStep <= 0) throw Error('Invalid Spot target range.');
  const x = raw(xBudgetRaw), y = raw(yBudgetRaw);
  const favorX = favorXInActiveBin ?? (minBinId !== maxBinId && activeBin === maxBinId);
  if (typeof favorX !== 'boolean') throw Error('Invalid Spot active-bin asset.');
  const xPossible = maxBinId > activeBin || maxBinId === activeBin && favorX;
  const yPossible = minBinId < activeBin || minBinId === activeBin && !favorX;
  if ((!xPossible && x > 0n) || (!yPossible && y > 0n)) throw recycleWait('The Spot window needs a conversion of its incompatible fee or recycled-bin asset.');
  const minDeltaId = minBinId - activeBin, maxDeltaId = maxBinId - activeBin;
  const strategy = sdk.buildLiquidityStrategyParameters(bn(x), bn(y), bn(minDeltaId), bn(maxDeltaId), bn(binStep), favorX, bn(activeBin), boundedSpotBuilder());
  if (!strategy.deltaX.isZero() || !strategy.deltaY.isZero()) throw Error('The official Spot strategy changed its flat distribution.');
  const amounts = sdk.toAmountIntoBins(bn(activeBin), bn(minDeltaId), bn(maxDeltaId), strategy.deltaX, strategy.deltaY, strategy.x0, strategy.y0, bn(binStep), favorX);
  const depositedXRaw = amounts.reduce((sum, item) => sum + raw(item.amountX), 0n), depositedYRaw = amounts.reduce((sum, item) => sum + raw(item.amountY), 0n);
  if (depositedXRaw > x || depositedYRaw > y || depositedXRaw + depositedYRaw === 0n || x > 0n && depositedXRaw === 0n || y > 0n && depositedYRaw === 0n) {
    throw recycleWait('The Spot deposit cannot represent its own token credits at raw precision.');
  }
  const encoded = sdk.buildBitFlagAndNegateStrategyParameters(strategy.x0, strategy.y0, strategy.deltaX, strategy.deltaY);
  return { adds: [{ min_delta_id: minDeltaId, max_delta_id: maxDeltaId, x0: encoded.x0, y0: encoded.y0,
    delta_x: encoded.deltaX, delta_y: encoded.deltaY, bit_flag: encoded.bitFlag, favor_x_in_active_id: favorX, padding: Array(16).fill(0) }],
    depositedXRaw, depositedYRaw, favorXInActiveBin: favorX, amounts: amounts.map(item => ({ binId: item.binId.toNumber(), xRaw: raw(item.amountX), yRaw: raw(item.amountY) })) };
}

/** Proof binds every retained share; trade-driven token composition may change. */
export function assertRecycleShares({ before, after, target, compound, allowUnchanged = false }) {
  const source = before instanceof Map ? before : new Map(before), actual = after instanceof Map ? after : new Map(after);
  const actualIds = [...actual].filter(([, shares]) => BigInt(shares) > 0n).map(([id]) => id).sort((a, b) => a - b);
  if (JSON.stringify(actualIds) !== JSON.stringify(target.fundedBinIds)) throw recycleWait('The funded bins differ from the exact recycle target.');
  for (const [id, previous] of source) {
    const next = BigInt(actual.get(id) ?? 0n), old = BigInt(previous);
    // The SDK includes unfunded capacity rows in the source share array. The
    // selected new endpoint may already be one of those zero-share rows.
    if (!compound && id === target.newBinId) {
      if (old !== 0n || next <= 0n) throw recycleWait('The new endpoint must replace an unfunded bin with positive principal.');
    } else if (!compound && id === target.outgoingBinId) { if (next !== 0n) throw recycleWait('The outgoing bin still has principal.'); }
    else if (compound ? next < old : next !== old) throw recycleWait('The operation changed a retained principal share.');
  }
  if (compound && !allowUnchanged && ![...source].some(([id, previous]) => BigInt(actual.get(id) ?? 0n) > BigInt(previous))) throw recycleWait('The Spot fee deposit did not increase any position shares.');
  return true;
}
