import { createRequire } from 'node:module';
import { isBinWidth } from './bin-widths.mjs';
import { planAffineAskProfile, encodeAffineAskProfile, assessEqualBinValues, EQUAL_BIN_Q64 as Q64 } from './equal-bin-plan.mjs';
import { quoteActiveBinSpotDeposit } from './edge-native-stage.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const U64_MAX = (1n << 64n) - 1n, profiles = new Map();
export const EQUAL_NATIVE_ROUNDING_UNITS = 4n;
const bn = value => new BN(String(value));
const abs = value => value < 0n ? -value : value;
const ceil = (value, by) => (value + by - 1n) / by;
const fail = message => Object.assign(new Error(message), { code: 'INSUFFICIENT_BIN_FUNDING' });
const raw = (value, label, maximum = null) => {
  if (typeof value !== 'bigint' || value < 0n || maximum !== null && value > maximum) throw new TypeError(`${label} must be a nonnegative${maximum === U64_MAX ? ' u64' : ''} BigInt.`);
  return value;
};

function profileFor(minimum, maximum, binStep) {
  const id = `${minimum}:${maximum}:${binStep}`;
  if (profiles.has(id)) return profiles.get(id);
  const bins = Array.from({ length: maximum - minimum + 1 }, (_, index) => {
    const binId = minimum + index;
    return { binId, priceQ64: BigInt(sdk.getQPriceFromId(bn(binId), bn(binStep)).toString()),
      inversePriceQ64: BigInt(sdk.getQPriceFromId(bn(-binId), bn(binStep)).toString()) };
  });
  const profile = planAffineAskProfile({ bins, maxDeviationBps: 80 });
  if (profiles.size >= 64) profiles.delete(profiles.keys().next().value);
  profiles.set(id, profile); return profile;
}

/**
 * Gross native inputs for an equal-value deposit. The active pool state must be
 * the actual state AFTER withdrawing this position, with no unrelated capital.
 * This only builds mathematical parameters; it never reads RPC or signs.
 */
export function buildEqualNativeFunding({ activeBin, minBinId, maxBinId, binStep, activePriceQ64,
  activeBinState, feeRateRaw, xBudgetRaw, yBudgetRaw, valueBudgetReductionScaled = 0n, retainedActiveBin = null }) {
  if (![activeBin, minBinId, maxBinId, binStep].every(Number.isSafeInteger) || binStep <= 0 || binStep > 65535 ||
      !isBinWidth(maxBinId - minBinId + 1)) throw new Error('Invalid equal native range or bin step.');
  raw(activePriceQ64, 'Active price'); raw(feeRateRaw, 'Composition fee rate'); raw(xBudgetRaw, 'Owned X budget', U64_MAX); raw(yBudgetRaw, 'Owned Y budget', U64_MAX);
  if (activePriceQ64 === 0n || feeRateRaw >= BigInt(sdk.FEE_PRECISION.toString())) throw new Error('Invalid equal native price or fee rate.');
  const actualPrice = BigInt(sdk.getQPriceFromId(bn(activeBin), bn(binStep)).toString());
  if (actualPrice !== activePriceQ64) throw Object.assign(new Error('The equal native price does not match the current active bin.'), { code: 'STALE_PLAN' });
  if (retainedActiveBin !== null) {
    if (typeof retainedActiveBin !== 'object' || activeBin < minBinId || activeBin > maxBinId) throw new Error('Retained active liquidity must stay inside the funded target.');
    raw(retainedActiveBin.xRaw, 'Retained active X principal', U64_MAX); raw(retainedActiveBin.yRaw, 'Retained active Y principal', U64_MAX);
    if (retainedActiveBin.xRaw * activePriceQ64 + retainedActiveBin.yRaw * Q64 === 0n) throw fail('Retained active liquidity has no representable marked value.');
  }
  const width = maxBinId - minBinId + 1, fundedBinIds = Array.from({ length: width }, (_, index) => minBinId + index),
    depositBinIds = retainedActiveBin ? fundedBinIds.filter(id => id !== activeBin) : fundedBinIds,
    below = fundedBinIds.filter(id => id < activeBin), above = fundedBinIds.filter(id => id > activeBin), includesActive = !retainedActiveBin && fundedBinIds.includes(activeBin);
  const totalOwnedValueScaled = xBudgetRaw * activePriceQ64 + yBudgetRaw * Q64;
  if (totalOwnedValueScaled === 0n) throw fail('No owned capital is available for equal native deposits.');
  raw(valueBudgetReductionScaled, 'Rounding value reduction');
  const rawRoundingLimitScaled = BigInt(width) * (activePriceQ64 + Q64) * EQUAL_NATIVE_ROUNDING_UNITS;
  const capitalLimitScaled = totalOwnedValueScaled / 10000n;
  const maxRoundingReductionScaled = rawRoundingLimitScaled < capitalLimitScaled ? rawRoundingLimitScaled : capitalLimitScaled;
  if (valueBudgetReductionScaled > maxRoundingReductionScaled) throw new RangeError('Equal native rounding headroom exceeds a few raw units per bin or 0.01% of owned capital.');
  const targetValueBudgetScaled = totalOwnedValueScaled - valueBudgetReductionScaled;
  const activeInputAsset = includesActive ? (below.length ? 'Y' : 'X') : null;
  let state = activeBinState;
  if (includesActive) {
    if (!state) throw new Error('Actual post-withdraw active-bin state is required.');
    for (const key of ['amountX', 'amountY', 'liquiditySupply']) {
      const value = String(state[key]);
      if (!/^\d+$/.test(value)) throw new Error('Invalid post-withdraw active-bin amount.');
    }
    state = { amountX: BigInt(String(state.amountX)), amountY: BigInt(String(state.amountY)), liquiditySupply: BigInt(String(state.liquiditySupply)) };
  }
  const activeQuoteCache = new Map();
  const activeQuote = input => {
    if (activeQuoteCache.has(input)) return activeQuoteCache.get(input);
    let result;
    try {
      const quote = quoteActiveBinSpotDeposit({ priceQ64Raw: activePriceQ64, feeRateRaw, bin: state,
        inputXRaw: activeInputAsset === 'X' ? input : 0n, inputYRaw: activeInputAsset === 'Y' ? input : 0n });
      result = { ...quote, valueScaled: quote.amountXRaw * activePriceQ64 + quote.amountYRaw * Q64 };
    } catch (error) {
      if (error.code !== 'INSUFFICIENT_BIN_FUNDING') throw error;
      result = { invalid: true, valueScaled: -1n };
    }
    activeQuoteCache.set(input, result); return result;
  };
  const grossActiveFor = target => {
    if (!includesActive || target === 0n) return { inputRaw: 0n, quote: null };
    const unit = activeInputAsset === 'X' ? activePriceQ64 : Q64;
    let low = 0n, high = ceil(target, unit);
    if (high < 1n) high = 1n;
    let quote;
    while (true) {
      if (high > U64_MAX) throw fail('Equal native active input exceeds u64 capacity.');
      quote = activeQuote(high);
      if (quote.valueScaled >= target) break;
      if (high === U64_MAX) throw fail('The active bin cannot represent the equal-value target.');
      high = high > U64_MAX / 2n ? U64_MAX : high * 2n;
    }
    while (low < high) {
      const middle = (low + high) >> 1n, predicted = activeQuote(middle);
      if (predicted.valueScaled >= target) high = middle; else low = middle + 1n;
    }
    return { inputRaw: low, quote: activeQuote(low) };
  };
  const cost = target => {
    const perBinXRaw = target / activePriceQ64, perBinYRaw = target / Q64, active = grossActiveFor(target);
    const xRaw = BigInt(above.length) * perBinXRaw + (activeInputAsset === 'X' ? active.inputRaw : 0n),
      yRaw = BigInt(below.length) * perBinYRaw + (activeInputAsset === 'Y' ? active.inputRaw : 0n);
    return { xRaw, yRaw, valueScaled: xRaw * activePriceQ64 + yRaw * Q64, perBinXRaw, perBinYRaw, active };
  };
  let low = 0n, high = targetValueBudgetScaled / BigInt(depositBinIds.length);
  while (low < high) {
    const middle = (low + high + 1n) >> 1n;
    if (cost(middle).valueScaled <= targetValueBudgetScaled) low = middle; else high = middle - 1n;
  }
  const targetPerBinValueScaled = low, allocation = cost(low), adds = [], predictedBins = [];
  if (targetPerBinValueScaled === 0n || above.length && allocation.perBinXRaw === 0n || below.length && allocation.perBinYRaw === 0n) throw fail('Owned capital cannot represent every equal native bin.');
  let activeInputRaw = allocation.active.inputRaw, activePrediction = allocation.active.quote;
  const add = (minimum, maximum, x0, y0, deltaX = 0n, favorX = false) => ({
    minDeltaId: minimum - activeBin, maxDeltaId: maximum - activeBin, minBinId: minimum, maxBinId: maximum,
    x0, y0, deltaX, deltaY: 0n, favorXInActiveBin: favorX,
  });
  let mergedActiveY = false;
  if (below.length) {
    let maximum = below.at(-1);
    if (activeInputAsset === 'Y') {
      const common = activeQuote(allocation.perBinYRaw);
      if (abs(common.valueScaled - targetPerBinValueScaled) * 10000n <= targetPerBinValueScaled * 80n) {
        maximum = activeBin; activeInputRaw = allocation.perBinYRaw; activePrediction = common; mergedActiveY = true;
      }
    }
    adds.push(add(below[0], maximum, 0n, allocation.perBinYRaw));
    predictedBins.push(...below.map(binId => ({ binId, xRaw: 0n, yRaw: allocation.perBinYRaw })));
  }
  if (includesActive && !mergedActiveY) {
    let activeXQuote = 0n;
    if (activeInputAsset === 'X') {
      const inverse = BigInt(sdk.getQPriceFromId(bn(-activeBin), bn(binStep)).toString());
      activeXQuote = activeInputRaw * Q64 / inverse;
      activeInputRaw = activeXQuote * inverse / Q64;
      activePrediction = activeQuote(activeInputRaw);
      if (activeInputRaw === 0n || activePrediction.invalid) throw fail('The active X input cannot be encoded at raw-token precision.');
    }
    adds.push(add(activeBin, activeBin, activeXQuote, activeInputAsset === 'Y' ? activeInputRaw : 0n, 0n, activeInputAsset === 'X'));
  }
  let affine = null;
  if (above.length) {
    affine = encodeAffineAskProfile({ profile: profileFor(above[0], above.at(-1), binStep), activeBin, perBinXRaw: allocation.perBinXRaw });
    if (!affine.withinTolerance) throw fail('Integer affine amounts cannot preserve the equal native tolerance.');
    for (const segment of affine.segments) adds.push(add(segment.minBinId, segment.maxBinId, segment.x0, 0n, segment.deltaX, true));
    predictedBins.push(...affine.amounts.map(bin => ({ ...bin, yRaw: 0n })));
    // A native add can carry a constant bid-side Y profile and the first affine
    // ask segment together without changing either profile or overlap policy.
    const firstX = adds.findIndex(item => item.minBinId === above[0]);
    if (firstX > 0 && adds[firstX - 1].maxBinId === activeBin && adds[firstX - 1].x0 === 0n) {
      const y = adds[firstX - 1], x = adds[firstX];
      adds.splice(firstX - 1, 2, { ...x, minBinId: y.minBinId, minDeltaId: y.minDeltaId,
        y0: y.y0, favorXInActiveBin: false });
    }
  }
  adds.sort((a, b) => a.minBinId - b.minBinId);
  const encodedIds = adds.flatMap(item => Array.from({ length: item.maxBinId - item.minBinId + 1 }, (_value, index) => item.minBinId + index));
  if (adds.some((item, index) => abs(item.x0) > U64_MAX || item.y0 > U64_MAX || item.deltaX > U64_MAX ||
      index > 0 && item.minBinId <= adds[index - 1].maxBinId) || JSON.stringify(encodedIds) !== JSON.stringify(depositBinIds)) throw fail('Equal native adds cannot encode their complete disjoint coverage.');
  // Use the pinned native-add fixed-point recurrence, including each segment's
  // inverse-price rounding, rather than assuming independent reciprocal prices.
  const nativeAmounts = adds.flatMap(add => sdk.toAmountIntoBins(bn(activeBin), bn(add.minDeltaId), bn(add.maxDeltaId),
    bn(add.deltaX), bn(add.deltaY), bn(add.x0), bn(add.y0), bn(binStep), add.favorXInActiveBin))
    .map(bin => ({ binId: bin.binId.toNumber(), xRaw: BigInt(bin.amountX.toString()), yRaw: BigInt(bin.amountY.toString()) }));
  if (nativeAmounts.length !== depositBinIds.length || nativeAmounts.some((bin, index) => bin.binId !== depositBinIds[index] || bin.xRaw < 0n || bin.yRaw < 0n)) throw new Error('Native add amounts changed the authorized disjoint coverage.');
  predictedBins.splice(0);
  for (const bin of nativeAmounts) {
    if (bin.binId === activeBin) {
      if ((activeInputAsset === 'X' && bin.yRaw !== 0n) || (activeInputAsset === 'Y' && bin.xRaw !== 0n)) throw new Error('Native active-bin input changed its authorized asset.');
      activeInputRaw = activeInputAsset === 'X' ? bin.xRaw : bin.yRaw; activePrediction = activeQuote(activeInputRaw);
      if (activePrediction.invalid) throw fail('Native active-bin rounding invalidated its composition quote.');
      predictedBins.push({ binId: activeBin, xRaw: activePrediction.amountXRaw, yRaw: activePrediction.amountYRaw });
    } else predictedBins.push(bin);
  }
  if (retainedActiveBin) {
    predictedBins.push({ binId: activeBin, xRaw: retainedActiveBin.xRaw, yRaw: retainedActiveBin.yRaw });
    predictedBins.sort((left, right) => left.binId - right.binId);
  }
  const depositedXRaw = nativeAmounts.reduce((sum, bin) => sum + bin.xRaw, 0n), depositedYRaw = nativeAmounts.reduce((sum, bin) => sum + bin.yRaw, 0n);
  const totalInputValueScaled = depositedXRaw * activePriceQ64 + depositedYRaw * Q64;
  if (totalInputValueScaled > totalOwnedValueScaled) throw new Error('Equal native funding exceeds its owned value budget.');
  const equalityPrediction = assessEqualBinValues({ bins: predictedBins, expectedBinIds: fundedBinIds, activeBin, activePriceQ64 });
  if (!equalityPrediction.valid) throw fail('The local native quote cannot prove equal marked value in every selected bin.');
  const imbalanceNumerator = xBudgetRaw * depositedYRaw - yBudgetRaw * depositedXRaw;
  const surplusSide = imbalanceNumerator > 0n ? 'X' : imbalanceNumerator < 0n ? 'Y' : null;
  return { adds, predictedBins, fundedBinIds, depositBinIds, retainedActiveBin, minBinId, maxBinId, width, activeInputAsset, activeInputRaw, activePrediction,
    mergedActiveY, affine, targetPerBinValueScaled, totalOwnedValueScaled, targetValueBudgetScaled,
    valueBudgetReductionScaled, maxRoundingReductionScaled, totalInputValueScaled, equalityPrediction,
    requiredXRaw: depositedXRaw, requiredYRaw: depositedYRaw, depositedXRaw, depositedYRaw,
    netDepositedXRaw: predictedBins.reduce((sum, bin) => sum + bin.xRaw, 0n),
    netDepositedYRaw: predictedBins.reduce((sum, bin) => sum + bin.yRaw, 0n),
    canFundWithoutSwap: depositedXRaw <= xBudgetRaw && depositedYRaw <= yBudgetRaw,
    shortfallXRaw: depositedXRaw > xBudgetRaw ? depositedXRaw - xBudgetRaw : 0n,
    shortfallYRaw: depositedYRaw > yBudgetRaw ? depositedYRaw - yBudgetRaw : 0n,
    residualXRaw: xBudgetRaw > depositedXRaw ? xBudgetRaw - depositedXRaw : 0n,
    residualYRaw: yBudgetRaw > depositedYRaw ? yBudgetRaw - depositedYRaw : 0n,
    targetFundingXValueNumerator: depositedXRaw * activePriceQ64, targetFundingValueDenominator: totalInputValueScaled,
    imbalanceNumerator, surplusSide, valuation: 'current_active_price' };
}

/**
 * Final-prefix rounding repair only, after swap convergence. Retain the actual
 * ownership budgets and lower every bin's common target by at most four raw
 * X-plus-Y units. Material asset imbalances still require a fresh swap quote.
 */
export function fitEqualNativeFundingWithRounding(args) {
  if (args.valueBudgetReductionScaled !== undefined && args.valueBudgetReductionScaled !== 0n) throw new Error('Rounding fitting must start from the full owned-value objective.');
  const base = buildEqualNativeFunding(args);
  if (base.canFundWithoutSwap) return { ...base, roundingHeadroomApplied: false };
  const width = BigInt(base.width), step = width * (args.activePriceQ64 + Q64);
  let previous = 0n;
  for (let units = 1n; units <= EQUAL_NATIVE_ROUNDING_UNITS; units++) {
    const requested = step * units, reduction = requested < base.maxRoundingReductionScaled ? requested : base.maxRoundingReductionScaled;
    if (reduction <= previous) break;
    previous = reduction;
    const fitted = buildEqualNativeFunding({ ...args, valueBudgetReductionScaled: reduction });
    if (fitted.canFundWithoutSwap && fitted.totalInputValueScaled * 10000n >= fitted.totalOwnedValueScaled * 9999n) {
      return { ...fitted, roundingHeadroomApplied: true };
    }
  }
  throw fail('Actual credits remain imbalanced beyond bounded equal-bin rounding headroom; refresh the swap quote.');
}
