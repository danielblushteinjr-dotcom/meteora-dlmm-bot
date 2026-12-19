import { centeredEdgeRange, centeredEdgeRangeForSource, edgeRangeDecision, edgeRangeWindow, isEdgeBinWidth, isCenteredEdgeRange } from './edge-range.mjs';
import { isBinWidth } from './bin-widths.mjs';

export const EQUAL_BIN_Q64 = 1n << 64n;
export const EQUAL_BIN_MAX_DEVIATION_BPS = 100;
const amount = (value, name, positive = false) => {
  if (typeof value !== 'bigint' || value < 0n || (positive && value === 0n)) throw new TypeError(`${name} must be a ${positive ? 'positive' : 'nonnegative'} BigInt.`);
  return value;
};
const integer = (value, name) => {
  if (!Number.isSafeInteger(value)) throw new TypeError(`${name} must be a safe integer.`);
  return value;
};
const abs = value => value < 0n ? -value : value;
const ceil = (numerator, denominator) => (numerator + denominator - 1n) / denominator;
const precision = message => Object.assign(new Error(message), { code: 'INSUFFICIENT_BIN_FUNDING' });

/** Active-mode placement uses the normal bin choices, without an outer-edge trigger. */
export function centeredActiveEqualRangeForSource({ activeBin, width, sourceMinBinId = activeBin, sourceMaxBinId = activeBin }) {
  integer(activeBin, 'Active bin'); integer(sourceMinBinId, 'Source minimum bin'); integer(sourceMaxBinId, 'Source maximum bin');
  if (!isBinWidth(width) || sourceMinBinId > sourceMaxBinId) throw new RangeError('Invalid active equal-value range.');
  let minBinId = integer(activeBin - Math.floor((width - 1) / 2), 'Minimum active bin');
  if (width % 2 === 0 && BigInt(activeBin) * 2n < BigInt(sourceMinBinId) + BigInt(sourceMaxBinId)) minBinId = integer(minBinId - 1, 'Minimum active bin');
  const maxBinId = integer(minBinId + width - 1, 'Maximum active bin');
  return { minBinId, maxBinId, width, activeBin, fundedBinIds: Array.from({ length: width }, (_, index) => minBinId + index) };
}

export function isCenteredActiveEqualRange({ activeBin, minBinId, maxBinId, width = maxBinId - minBinId + 1 }) {
  integer(activeBin, 'Active bin'); integer(minBinId, 'Minimum active bin'); integer(maxBinId, 'Maximum active bin');
  if (!isBinWidth(width) || maxBinId - minBinId + 1 !== width) throw new RangeError('Invalid active equal-value width.');
  return activeBin >= minBinId && activeBin <= maxBinId && Math.abs((activeBin - minBinId) - (maxBinId - activeBin)) <= 1;
}

/** Preserve Active's full-range exit trigger; fees rebuild the same existing window. */
export function equalActiveWindowTarget({ activeBin, fundedBinIds, width, compoundFees = false }) {
  integer(activeBin, 'Active bin');
  if (!isBinWidth(width) || typeof compoundFees !== 'boolean' || !Array.isArray(fundedBinIds) || fundedBinIds.length < 1 || fundedBinIds.length > 512) throw new RangeError('Invalid active equal-value source.');
  const ids = [...fundedBinIds].sort((a, b) => a - b);
  ids.forEach((id, index) => { integer(id, 'Funded bin'); if (index && id === ids[index - 1]) throw new RangeError('Funded bins must be unique.'); });
  const minBinId = ids[0], maxBinId = ids.at(-1);
  const dense = ids.length === width && maxBinId - minBinId + 1 === width;
  const source = { activeEqual: true, activeBin, width, fundedBinIds: ids, minBinId, maxBinId };
  if (dense && activeBin >= minBinId && activeBin <= maxBinId) return { ...source,
    action: compoundFees ? 'compound_equal' : 'hold', reason: compoundFees ? 'compound_fees' : 'active_range_contains_price', rebalance: compoundFees };
  return { ...source, ...centeredActiveEqualRangeForSource({ activeBin, width, sourceMinBinId: minBinId, sourceMaxBinId: maxBinId }),
    action: dense ? 'recenter' : 'resize', reason: dense ? 'active_range_exited' : 'layout_mismatch', rebalance: true };
}

/** V6 keeps the previous window as close as possible while including price. */
export function minimalActiveEqualRangeForSource({ activeBin, width, sourceMinBinId, sourceMaxBinId }) {
  integer(activeBin, 'Active bin'); integer(sourceMinBinId, 'Source minimum bin'); integer(sourceMaxBinId, 'Source maximum bin');
  if (!isBinWidth(width) || sourceMinBinId > sourceMaxBinId) throw new RangeError('Invalid Active minimum-shift range.');
  const earliest = integer(activeBin - width + 1, 'Minimum possible active bin');
  const minBinId = activeBin < sourceMinBinId ? activeBin : activeBin > sourceMaxBinId ? earliest
    : Math.max(earliest, Math.min(sourceMinBinId, activeBin));
  const maxBinId = integer(minBinId + width - 1, 'Maximum active bin');
  return { minBinId, maxBinId, width, activeBin, fundedBinIds: Array.from({ length: width }, (_, index) => minBinId + index) };
}

/** Only a full-range exit moves a correctly sized Active window; fees keep it. */
export function equalActiveShiftWindowTarget({ activeBin, fundedBinIds, width, compoundFees = false }) {
  integer(activeBin, 'Active bin');
  if (!isBinWidth(width) || typeof compoundFees !== 'boolean' || !Array.isArray(fundedBinIds) || fundedBinIds.length < 1 || fundedBinIds.length > 512) throw new RangeError('Invalid Active minimum-shift source.');
  const ids = [...fundedBinIds].sort((a, b) => a - b);
  ids.forEach((id, index) => { integer(id, 'Funded bin'); if (index && id === ids[index - 1]) throw new RangeError('Funded bins must be unique.'); });
  const sourceFundedMinBinId = ids[0], sourceFundedMaxBinId = ids.at(-1);
  const dense = ids.length === width && sourceFundedMaxBinId - sourceFundedMinBinId + 1 === width;
  const source = { activeEqual: true, strategyVersion: 6, activeBin, width,
    sourceFundedMinBinId, sourceFundedMaxBinId, fundedBinIds: ids, minBinId: sourceFundedMinBinId, maxBinId: sourceFundedMaxBinId };
  if (dense && activeBin >= sourceFundedMinBinId && activeBin <= sourceFundedMaxBinId) return { ...source,
    action: compoundFees ? 'compound_equal' : 'hold', reason: compoundFees ? 'compound_fees' : 'active_range_contains_price', rebalance: compoundFees };
  return { ...source, ...minimalActiveEqualRangeForSource({ activeBin, width, sourceMinBinId: sourceFundedMinBinId, sourceMaxBinId: sourceFundedMaxBinId }),
    action: dense ? activeBin > sourceFundedMaxBinId ? 'shift_up' : 'shift_down' : 'resize',
    reason: dense ? 'active_range_exited' : 'layout_mismatch', rebalance: true };
}

/** Recenter the entire equal-value window when price enters either outer 20%. */
export function equalBinWindowTarget({ activeBin, fundedBinIds, width, compoundFees = false }) {
  if (!isEdgeBinWidth(width)) throw new RangeError('The centered equal-value window needs a supported edge width.');
  if (typeof compoundFees !== 'boolean') throw new TypeError('The fee-compounding decision must be explicit.');
  const decision = edgeRangeDecision({ activeBin, fundedBinIds, width });
  const sourceIds = [...fundedBinIds].sort((left, right) => left - right);
  const centeredTarget = () => sourceIds.length
    ? centeredEdgeRangeForSource({ activeBin, width, sourceMinBinId: sourceIds[0], sourceMaxBinId: sourceIds.at(-1) })
    : centeredEdgeRange({ activeBin, width });
  if (decision.reason === 'layout_mismatch') {
    const target = centeredTarget();
    return { action: 'resize', reason: decision.reason, rebalance: true, ...target };
  }
  const current = decision.window;
  if (!decision.rebalance) return { action: compoundFees ? 'compound_equal' : 'hold', reason: compoundFees ? 'compound_fees' : 'inner_range',
    rebalance: compoundFees, ...current, activeBin, fundedBinIds: [...fundedBinIds].sort((a, b) => a - b) };
  return { action: 'recenter', reason: decision.reason, rebalance: true, ...centeredTarget() };
}

function exactExecutionWindow(target, label) {
  if (!target || !(target.activeEqual === true ? isBinWidth(target.width) : isEdgeBinWidth(target.width)) || !Number.isSafeInteger(target.minBinId) ||
      !Number.isSafeInteger(target.maxBinId) || target.maxBinId - target.minBinId + 1 !== target.width ||
      !Array.isArray(target.fundedBinIds) || target.fundedBinIds.length !== target.width ||
      target.fundedBinIds.some((id, index) => id !== target.minBinId + index)) {
    throw new RangeError(`${label} must contain exactly the selected consecutive funded bins.`);
  }
}

/** Check a quote resolver without permitting a new action, width or fee window. */
export function assertEqualExecutionTarget({ sourceTarget, target, expectedActiveBin }) {
  if (sourceTarget?.activeEqual === true && sourceTarget.strategyVersion === 6) return assertActiveShiftExecutionTarget({ sourceTarget, target, expectedActiveBin });
  integer(expectedActiveBin, 'Expected post-swap active bin');
  exactExecutionWindow(sourceTarget, 'Source equal-value target');
  exactExecutionWindow(target, 'Post-swap equal-value target');
  if (!['recenter', 'resize', 'compound_equal'].includes(sourceTarget.action) || sourceTarget.rebalance !== true ||
      target.action !== sourceTarget.action || target.reason !== sourceTarget.reason ||
      target.rebalance !== sourceTarget.rebalance || target.width !== sourceTarget.width || target.activeBin !== expectedActiveBin || target.activeEqual !== sourceTarget.activeEqual ||
      (Object.hasOwn(sourceTarget, 'targetPolicy') && target.targetPolicy !== sourceTarget.targetPolicy)) {
    throw new Error('Post-swap target must preserve its source-authorized action, policy and selected width.');
  }
  if (sourceTarget.action === 'compound_equal') {
    if (target.minBinId !== sourceTarget.minBinId || target.maxBinId !== sourceTarget.maxBinId ||
        expectedActiveBin < target.minBinId || expectedActiveBin > target.maxBinId) {
      throw Object.assign(new Error('Fee compounding must keep its source window and contain the post-swap price.'), { code: 'EQUAL_WAIT' });
    }
  } else if (!(sourceTarget.activeEqual === true ? isCenteredActiveEqualRange : isCenteredEdgeRange)({ activeBin: expectedActiveBin, minBinId: target.minBinId,
    maxBinId: target.maxBinId, width: target.width })) {
    throw new Error('The rebuilt equal-value target must center the post-swap active bin.');
  }
  return target;
}

/** Resolve only the placement after a quoted swap; the original edge trigger stays bound. */
export function resolveEqualExecutionTarget({ sourceTarget, expectedActiveBin, sourceFundedMinBinId, sourceFundedMaxBinId }) {
  if (sourceTarget?.activeEqual === true && sourceTarget.strategyVersion === 6) return resolveActiveShiftExecutionTarget({ sourceTarget, expectedActiveBin, sourceFundedMinBinId, sourceFundedMaxBinId });
  integer(expectedActiveBin, 'Expected post-swap active bin');
  exactExecutionWindow(sourceTarget, 'Source equal-value target');
  let target;
  if (sourceTarget.action === 'recenter' || sourceTarget.action === 'resize') {
    const centered = (sourceTarget.activeEqual === true ? centeredActiveEqualRangeForSource : centeredEdgeRangeForSource)({ activeBin: expectedActiveBin, width: sourceTarget.width,
      sourceMinBinId: sourceFundedMinBinId, sourceMaxBinId: sourceFundedMaxBinId });
    target = { ...sourceTarget, ...centered };
  } else target = { ...sourceTarget, activeBin: expectedActiveBin, fundedBinIds: [...sourceTarget.fundedBinIds] };
  return assertEqualExecutionTarget({ sourceTarget, target, expectedActiveBin });
}

export function assertActiveEqualExecutionTarget(args) {
  if (args?.sourceTarget?.activeEqual !== true || args?.target?.activeEqual !== true) throw new Error('Active equal-value target authorization is required.');
  return assertEqualExecutionTarget(args);
}

export function resolveActiveEqualExecutionTarget(args) {
  if (args?.sourceTarget?.activeEqual !== true) throw new Error('Active equal-value source authorization is required.');
  return resolveEqualExecutionTarget(args);
}

/** V6 quotes cannot change the crossed edge, source interval, count or fee window. */
export function assertActiveShiftExecutionTarget({ sourceTarget, target, expectedActiveBin }) {
  integer(expectedActiveBin, 'Expected post-swap active bin');
  exactExecutionWindow(sourceTarget, 'Source Active minimum-shift target');
  exactExecutionWindow(target, 'Post-swap Active minimum-shift target');
  const lower = sourceTarget.sourceFundedMinBinId, upper = sourceTarget.sourceFundedMaxBinId;
  if (sourceTarget.activeEqual !== true || sourceTarget.strategyVersion !== 6 || target.activeEqual !== true || target.strategyVersion !== 6 ||
      !Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || lower > upper ||
      target.sourceFundedMinBinId !== lower || target.sourceFundedMaxBinId !== upper ||
      !['shift_up', 'shift_down', 'resize', 'compound_equal'].includes(sourceTarget.action) || sourceTarget.rebalance !== true ||
      target.action !== sourceTarget.action || target.reason !== sourceTarget.reason || target.rebalance !== true ||
      target.width !== sourceTarget.width || target.activeBin !== expectedActiveBin ||
      (Object.hasOwn(sourceTarget, 'targetPolicy') && target.targetPolicy !== sourceTarget.targetPolicy)) {
    throw new Error('Post-swap Active target must preserve its source-authorized action, policy, interval and selected width.');
  }
  if (sourceTarget.action === 'compound_equal') {
    if (sourceTarget.minBinId !== lower || sourceTarget.maxBinId !== upper || target.minBinId !== lower || target.maxBinId !== upper ||
        expectedActiveBin < lower || expectedActiveBin > upper) {
      throw Object.assign(new Error('Active fee compounding must retain its source window and contain the post-swap price.'), { code: 'EQUAL_WAIT' });
    }
  } else {
    if (sourceTarget.action === 'shift_up' && (sourceTarget.activeBin <= upper || expectedActiveBin <= upper) ||
        sourceTarget.action === 'shift_down' && (sourceTarget.activeBin >= lower || expectedActiveBin >= lower)) {
      throw Object.assign(new Error('The post-swap price reentered or crossed the original Active range. Refresh before a minimum shift.'), { code: 'EQUAL_WAIT' });
    }
    const expected = minimalActiveEqualRangeForSource({ activeBin: expectedActiveBin, width: target.width, sourceMinBinId: lower, sourceMaxBinId: upper });
    if (target.minBinId !== expected.minBinId || target.maxBinId !== expected.maxBinId) throw new Error('The Active target must move only enough to include the post-swap price.');
  }
  return target;
}

export function resolveActiveShiftExecutionTarget({ sourceTarget, expectedActiveBin, sourceFundedMinBinId, sourceFundedMaxBinId }) {
  if (sourceTarget?.activeEqual !== true || sourceTarget.strategyVersion !== 6 ||
      sourceFundedMinBinId !== sourceTarget.sourceFundedMinBinId || sourceFundedMaxBinId !== sourceTarget.sourceFundedMaxBinId) {
    throw new Error('Active minimum-shift placement requires its exact original funded interval.');
  }
  integer(expectedActiveBin, 'Expected post-swap active bin');
  const target = sourceTarget.action === 'compound_equal'
    ? { ...sourceTarget, activeBin: expectedActiveBin, fundedBinIds: [...sourceTarget.fundedBinIds] }
    : { ...sourceTarget, ...minimalActiveEqualRangeForSource({ activeBin: expectedActiveBin, width: sourceTarget.width,
      sourceMinBinId: sourceFundedMinBinId, sourceMaxBinId: sourceFundedMaxBinId }) };
  return assertActiveShiftExecutionTarget({ sourceTarget, target, expectedActiveBin });
}

function range({ activeBin, minBinId, maxBinId, width }) {
  integer(activeBin, 'Active bin');
  if (minBinId === undefined && maxBinId === undefined) return isEdgeBinWidth(width) ? centeredEdgeRange({ activeBin, width }) : centeredActiveEqualRangeForSource({ activeBin, width });
  integer(minBinId, 'Minimum bin'); integer(maxBinId, 'Maximum bin');
  const count = maxBinId - minBinId + 1;
  if (!isBinWidth(count) || (width !== undefined && width !== count)) throw new RangeError('An equal-value range needs an exact supported bin count.');
  return { ...(isEdgeBinWidth(count) ? edgeRangeWindow({ minBinId, maxBinId, width: count }) : { minBinId, maxBinId, width: count }), activeBin,
    fundedBinIds: Array.from({ length: count }, (_, index) => minBinId + index) };
}

/** All bins use the SAME current price, never each bin's strike price. */
export function markedBinValueScaled({ xRaw, yRaw, activePriceQ64 }) {
  return amount(xRaw, 'Token X amount') * amount(activePriceQ64, 'Current raw price', true) + amount(yRaw, 'Token Y amount') * EQUAL_BIN_Q64;
}

/**
 * Ideal allocations for the caller's own principal plus eligible fees AFTER a
 * candidate swap. Recompute with every quote's resulting price and composition.
 * Returned targets are not permission to spend any unrelated wallet balance.
 */
export function planEqualBinFunding({ activeBin, minBinId, maxBinId, width, xRaw, yRaw, activePriceQ64,
  activeBinXRaw = 0n, activeBinYRaw = 0n }) {
  const target = range({ activeBin, minBinId, maxBinId, width });
  amount(xRaw, 'Owned token X amount'); amount(yRaw, 'Owned token Y amount'); amount(activePriceQ64, 'Current raw price', true);
  amount(activeBinXRaw, 'Active-bin X amount'); amount(activeBinYRaw, 'Active-bin Y amount');
  const totalValueScaled = markedBinValueScaled({ xRaw, yRaw, activePriceQ64 });
  if (totalValueScaled === 0n) throw precision('No owned capital is available for equal-value bins.');
  const count = BigInt(target.width), belowCount = target.fundedBinIds.filter(id => id < activeBin).length,
    aboveCount = target.fundedBinIds.filter(id => id > activeBin).length, includesActive = target.fundedBinIds.includes(activeBin);
  let activeXValue = activeBinXRaw * activePriceQ64, activeYValue = activeBinYRaw * EQUAL_BIN_Q64;
  let activeCompositionSource = 'pool';
  if (!includesActive) { activeXValue = 0n; activeYValue = 0n; activeCompositionSource = 'outside_range'; }
  else if (activeXValue + activeYValue === 0n) {
    // Empty bins impose no inherited composition: choose equal marked value.
    activeXValue = 1n; activeYValue = 1n; activeCompositionSource = 'empty_equal_value';
  }
  const activeValue = includesActive ? activeXValue + activeYValue : 1n;
  const targetXValueNumerator = BigInt(aboveCount) * activeValue + activeXValue;
  const targetYValueNumerator = BigInt(belowCount) * activeValue + activeYValue;
  const targetValueDenominator = count * activeValue;
  const targetXRawNumerator = totalValueScaled * targetXValueNumerator, targetXRawDenominator = targetValueDenominator * activePriceQ64;
  const targetYRawNumerator = totalValueScaled * targetYValueNumerator, targetYRawDenominator = targetValueDenominator * EQUAL_BIN_Q64;
  const bins = target.fundedBinIds.map(binId => {
    const x = binId > activeBin ? totalValueScaled / (count * activePriceQ64)
      : binId === activeBin ? totalValueScaled * activeXValue / (count * activeValue * activePriceQ64) : 0n;
    const y = binId < activeBin ? totalValueScaled / (count * EQUAL_BIN_Q64)
      : binId === activeBin ? totalValueScaled * activeYValue / (count * activeValue * EQUAL_BIN_Q64) : 0n;
    if (x === 0n && y === 0n) throw precision('Owned capital cannot represent every equal-value bin at raw-token precision.');
    return { binId, xRaw: x, yRaw: y, valueScaled: x * activePriceQ64 + y * EQUAL_BIN_Q64 };
  });
  const requiredXRaw = bins.reduce((sum, bin) => sum + bin.xRaw, 0n), requiredYRaw = bins.reduce((sum, bin) => sum + bin.yRaw, 0n);
  const imbalanceNumerator = xRaw * activePriceQ64 * targetValueDenominator - totalValueScaled * targetXValueNumerator;
  const surplusSide = imbalanceNumerator > 0n ? 'X' : imbalanceNumerator < 0n ? 'Y' : null;
  return { ...target, valuation: 'current_active_price', bins, belowCount, aboveCount, includesActive, activeCompositionSource,
    totalValueScaled, targetPerBinValueNumerator: totalValueScaled, targetPerBinValueDenominator: count,
    targetXValueNumerator, targetYValueNumerator, targetValueDenominator,
    targetXRawNumerator, targetXRawDenominator, targetYRawNumerator, targetYRawDenominator,
    requiredXRaw, requiredYRaw, canFundWithoutSwap: requiredXRaw <= xRaw && requiredYRaw <= yRaw,
    shortfallXRaw: requiredXRaw > xRaw ? requiredXRaw - xRaw : 0n, shortfallYRaw: requiredYRaw > yRaw ? requiredYRaw - yRaw : 0n,
    residualXRaw: xRaw > requiredXRaw ? xRaw - requiredXRaw : 0n, residualYRaw: yRaw > requiredYRaw ? yRaw - requiredYRaw : 0n,
    imbalanceNumerator, surplusSide,
    noFeeSwapInputRaw: surplusSide ? abs(imbalanceNumerator) / (targetValueDenominator * (surplusSide === 'X' ? activePriceQ64 : EQUAL_BIN_Q64)) : 0n,
  };
}

/** Quote-value weights counteract inverse-bin-price X allocation in weight2. */
export function buildEqualBinWeights({ activeBin, activePriceQ64, binPrices, totalWeight = 65535 }) {
  integer(activeBin, 'Active bin'); amount(activePriceQ64, 'Current raw price', true);
  if (totalWeight !== 65535 || !Array.isArray(binPrices) || !isBinWidth(binPrices.length)) throw new Error('Invalid equal-bin weight vector.');
  const sorted = [...binPrices].sort((a, b) => a.binId - b.binId);
  sorted.forEach((bin, index) => {
    integer(bin.binId, 'Weight bin ID'); amount(bin.priceQ64, 'Bin raw price', true);
    if (index > 0 && bin.binId !== sorted[index - 1].binId + 1) throw new Error('Equal-bin weight coverage must be contiguous and unique.');
    if (bin.binId === activeBin && bin.priceQ64 !== activePriceQ64) throw new Error('The active bin weight price is stale.');
  });
  const ideal = sorted.map(bin => bin.binId > activeBin ? bin.priceQ64 : activePriceQ64), total = ideal.reduce((sum, value) => sum + value, 0n);
  const weights = sorted.map((bin, index) => ({ binId: bin.binId, weight: Number(ideal[index] * BigInt(totalWeight) / total) }));
  if (weights.some(bin => bin.weight === 0)) throw precision('Equal-value weights cannot represent every selected bin.');
  return { weights, totalWeight: weights.reduce((sum, bin) => sum + bin.weight, 0),
    maxWeightRoundingBps: weights.reduce((maximum, bin) => Math.max(maximum, Number(ceil(10000n, BigInt(bin.weight)))), 0) };
}

/** Actual post-SVM principal only; callers must separately prove ownership and fees. */
export function assessEqualBinValues({ bins, expectedBinIds, activeBin, activePriceQ64, maxDeviationBps = EQUAL_BIN_MAX_DEVIATION_BPS,
  rawRoundingUnits = 1n }) {
  integer(activeBin, 'Active bin'); amount(activePriceQ64, 'Current raw price', true); amount(rawRoundingUnits, 'Raw rounding allowance');
  if (!Number.isSafeInteger(maxDeviationBps) || maxDeviationBps < 0 || maxDeviationBps > EQUAL_BIN_MAX_DEVIATION_BPS) throw new Error('Equal-bin tolerance cannot exceed one percent.');
  if (!Array.isArray(bins) || !Array.isArray(expectedBinIds) || !isBinWidth(expectedBinIds.length) || bins.length !== expectedBinIds.length) throw new Error('The actual equal-bin layout has the wrong funded count.');
  const expected = [...expectedBinIds].sort((a, b) => a - b), sorted = [...bins].sort((a, b) => a.binId - b.binId);
  expected.forEach((id, index) => {
    integer(id, 'Expected bin ID');
    if (index > 0 && id !== expected[index - 1] + 1 || sorted[index]?.binId !== id) throw new Error('The actual equal-bin layout differs from the exact target.');
  });
  const values = sorted.map(bin => markedBinValueScaled({ xRaw: bin.xRaw, yRaw: bin.yRaw, activePriceQ64 }));
  if (values.some(value => value === 0n)) throw new Error('Every equal-value target bin must contain funded principal.');
  const totalValueScaled = values.reduce((sum, value) => sum + value, 0n), count = BigInt(values.length);
  let precisionLimited = false, maximumDeviationNumerator = 0n;
  const deviations = sorted.map((bin, index) => {
    const difference = abs(values[index] * count - totalValueScaled);
    maximumDeviationNumerator = difference > maximumDeviationNumerator ? difference : maximumDeviationNumerator;
    const rawRoundingScaled = rawRoundingUnits * (bin.binId < activeBin ? EQUAL_BIN_Q64 : bin.binId > activeBin ? activePriceQ64 : activePriceQ64 + EQUAL_BIN_Q64);
    const material = totalValueScaled * BigInt(maxDeviationBps);
    const roundingDominates = rawRoundingScaled * count * 10000n > material;
    if (roundingDominates) precisionLimited = true;
    const withinMaterialTolerance = difference * 10000n <= material;
    const withinTolerance = difference * 10000n <= material + rawRoundingScaled * count * 10000n;
    return { binId: bin.binId, valueScaled: values[index], differenceNumerator: difference, rawRoundingScaled,
      withinTolerance, withinMaterialTolerance, accepted: withinMaterialTolerance || (!roundingDominates && withinTolerance) };
  });
  // A raw-token step larger than the entire percentage allowance must not turn
  // a visibly unequal low-capital range into a false equality success.
  const valid = deviations.every(bin => bin.accepted);
  return { valid, precisionLimited, totalValueScaled, count: values.length, deviations,
    maximumDeviationBpsCeil: ceil(maximumDeviationNumerator * 10000n, totalValueScaled),
    maxDeviationBps, valuation: 'current_active_price' };
}

export function assertEqualBinValues(args) {
  const proof = assessEqualBinValues(args);
  if (!proof.valid) throw Object.assign(new Error(proof.precisionLimited ? 'Raw token precision cannot prove the requested equal-dollar allocation.'
    : 'The actual funded bins differ by more than the equal-dollar tolerance.'), { code: 'EQUAL_BIN_VALUE_MISMATCH', proof });
  return proof;
}

/**
 * Minimum-piece affine quote-price profile. Each convex chord is normalized so
 * its implied raw X amounts average exactly one. This is a native-add encoding
 * design aid; it never substitutes for actual final SVM value verification.
 */
export function planAffineAskProfile({ bins, maxDeviationBps = EQUAL_BIN_MAX_DEVIATION_BPS }) {
  if (!Array.isArray(bins) || bins.length < 1 || bins.length > 100 || !Number.isSafeInteger(maxDeviationBps) || maxDeviationBps < 0 || maxDeviationBps > 100) throw new Error('Invalid affine ask profile.');
  const sorted = [...bins].sort((a, b) => a.binId - b.binId);
  sorted.forEach((bin, index) => {
    integer(bin.binId, 'Affine bin ID'); amount(bin.priceQ64, 'Affine bin price', true); amount(bin.inversePriceQ64, 'Affine inverse price', true);
    if (index > 0 && (bin.binId !== sorted[index - 1].binId + 1 || bin.priceQ64 < sorted[index - 1].priceQ64)) throw new Error('Affine ask prices must cover a unique contiguous increasing range.');
  });
  const cache = new Map();
  const candidate = (start, end) => {
    const id = `${start}:${end}`;
    if (cache.has(id)) return cache.get(id);
    const selected = sorted.slice(start, end + 1), count = BigInt(selected.length), intervals = BigInt(Math.max(1, selected.length - 1));
    const lineStart = selected[0].priceQ64 * intervals, lineStep = selected.at(-1).priceQ64 - selected[0].priceQ64;
    const coefficients = selected.map((bin, index) => (lineStart + lineStep * BigInt(index)) * bin.inversePriceQ64);
    const sum = coefficients.reduce((total, value) => total + value, 0n);
    const maximumDifference = coefficients.reduce((maximum, value) => {
      const difference = abs(value * count - sum); return difference > maximum ? difference : maximum;
    }, 0n);
    const result = maximumDifference * 10000n <= sum * BigInt(maxDeviationBps) ? {
      minBinId: selected[0].binId, maxBinId: selected.at(-1).binId, bins: selected,
      quoteStartNumerator: lineStart * count * EQUAL_BIN_Q64,
      quoteStepNumerator: lineStep * count * EQUAL_BIN_Q64, quoteDenominator: sum,
      maximumDeviationBpsCeil: ceil(maximumDifference * 10000n, sum),
    } : null;
    cache.set(id, result); return result;
  };
  const best = new Array(sorted.length + 1).fill(Infinity), next = new Array(sorted.length);
  best[sorted.length] = 0;
  for (let start = sorted.length - 1; start >= 0; start--) for (let end = sorted.length - 1; end >= start; end--) {
    const segment = candidate(start, end);
    if (segment && best[end + 1] + 1 < best[start]) { best[start] = best[end + 1] + 1; next[start] = { end, segment }; }
  }
  const segments = [];
  for (let start = 0; start < sorted.length;) {
    if (!next[start]) throw precision('No bounded affine profile can represent these bins.');
    segments.push(next[start].segment); start = next[start].end + 1;
  }
  const prefix = new Array(sorted.length + 1).fill(Infinity); prefix[0] = 0;
  for (let end = 0; end < sorted.length; end++) for (let start = 0; start <= end; start++) {
    if (candidate(start, end)) prefix[end + 1] = Math.min(prefix[end + 1], prefix[start] + 1);
  }
  return { segments, binCount: sorted.length, minimumPieceCountsByPrefix: prefix.slice(1), maxDeviationBps, valuation: 'current_active_price' };
}

/** Conservative integer native-add coefficients; summed deposits never exceed their own X budget. */
export function encodeAffineAskProfile({ profile, activeBin, perBinXRaw }) {
  integer(activeBin, 'Active bin'); amount(perBinXRaw, 'Per-bin X budget', true);
  if (!profile || !Array.isArray(profile.segments) || !Number.isSafeInteger(profile.binCount)) throw new Error('Invalid affine profile encoding.');
  const maximum = (1n << 64n) - 1n;
  const segments = profile.segments.map(segment => {
    const startQuote = perBinXRaw * segment.quoteStartNumerator / segment.quoteDenominator;
    const deltaX = perBinXRaw * segment.quoteStepNumerator / segment.quoteDenominator;
    const x0 = startQuote - deltaX * BigInt(segment.minBinId - activeBin);
    if (abs(x0) > maximum || deltaX > maximum) throw precision('Affine strategy coefficients exceed native u64 limits.');
    const amounts = segment.bins.map(bin => ({ binId: bin.binId,
      xRaw: (x0 + deltaX * BigInt(bin.binId - activeBin)) * bin.inversePriceQ64 / EQUAL_BIN_Q64 }));
    if (amounts.some(bin => bin.xRaw <= 0n)) throw precision('Affine strategy rounding leaves an empty funded bin.');
    return { minBinId: segment.minBinId, maxBinId: segment.maxBinId, minDeltaId: segment.minBinId - activeBin,
      maxDeltaId: segment.maxBinId - activeBin, x0, deltaX, y0: 0n, deltaY: 0n, amounts };
  });
  const amounts = segments.flatMap(segment => segment.amounts), budgetXRaw = perBinXRaw * BigInt(profile.binCount),
    depositedXRaw = amounts.reduce((sum, bin) => sum + bin.xRaw, 0n);
  if (depositedXRaw > budgetXRaw) throw new Error('Affine profile exceeded its own token budget.');
  const maximumDeviationBpsCeil = amounts.reduce((maximum, bin) => {
    const difference = ceil(abs(bin.xRaw - perBinXRaw) * 10000n, perBinXRaw); return difference > maximum ? difference : maximum;
  }, 0n);
  return { segments, amounts, budgetXRaw, depositedXRaw, residualXRaw: budgetXRaw - depositedXRaw, maximumDeviationBpsCeil,
    withinTolerance: maximumDeviationBpsCeil <= BigInt(profile.maxDeviationBps) };
}
