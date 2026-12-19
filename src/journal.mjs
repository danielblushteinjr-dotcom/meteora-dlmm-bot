import fs from 'node:fs';
import path from 'node:path';
import bs58 from 'bs58';
import { POOL } from './config.mjs';
import { edgeRangeWindow, isEdgeBinWidth, isCenteredEdgeRange, centeredEdgeRangeForSource } from './edge-range.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { centeredActiveEqualRangeForSource, minimalActiveEqualRangeForSource } from './equal-bin-plan.mjs';
import { assertPositionResiduals, assertPositionResidualIntent } from './position-residuals.mjs';

export function json(value) { return JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v); }

function encodedBytes(value, length) {
  if (typeof value !== 'string') return false;
  try { return bs58.decode(value).length === length; } catch { return false; }
}

function binRange(min, max) {
  return Number.isSafeInteger(min) && Number.isSafeInteger(max) && min <= max;
}

const manualId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function returnedAmounts(value) {
  const raw = amount => typeof amount === 'string' && /^(0|[1-9]\d{0,19})$/.test(amount) && BigInt(amount) <= 18_446_744_073_709_551_615n;
  return value && typeof value === 'object' && !Array.isArray(value) && raw(value.xRaw) && raw(value.yRaw);
}

const compoundFields = ['feeXRaw', 'feeYRaw', 'solFeeUsdMicro', 'totalFeeUsdMicro'];
function compoundAmounts(value, receipt = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const compatible = value.strategyVersion === 8 && value.feeReinvestmentPolicy === 'no-swap-compatible';
  const amounts = compatible ? [...compoundFields, 'strategyVersion', 'feeReinvestmentPolicy'] : compoundFields;
  const fields = receipt ? [...amounts, 'signature', 'at'] : amounts;
  if (Object.keys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))) return false;
  const unsigned = (amount, maximum) => typeof amount === 'string' && /^(0|[1-9]\d{0,38})$/.test(amount) && BigInt(amount) <= maximum;
  return ['feeXRaw', 'feeYRaw'].every(field => unsigned(value[field], (1n << 64n) - 1n)) &&
    ['solFeeUsdMicro', 'totalFeeUsdMicro'].every(field => unsigned(value[field], (1n << 128n) - 1n)) &&
    (BigInt(value.feeXRaw) > 0n || BigInt(value.feeYRaw) > 0n) &&
    (compatible ? BigInt(value.totalFeeUsdMicro) >= 20000000n : BigInt(value.solFeeUsdMicro) > 0n) &&
    BigInt(value.totalFeeUsdMicro) >= BigInt(value.solFeeUsdMicro);
}

// Historical signed v2/v3 packets remain recoverable; new packets bind their
// centered execution target to the verified post-swap active bin.
function equalEdgePolicy(record) {
  return record.distribution === 'equal-value' &&
    (record.strategyVersion === 2 && record.targetPolicy === undefined && record.movement === 'one-bin' && ['slide_up', 'slide_down', 'resize', 'compound_equal'].includes(record.edgeAction) ||
     record.strategyVersion === 3 && record.targetPolicy === undefined && record.movement === 'recenter' && ['recenter', 'resize', 'compound_equal'].includes(record.edgeAction) ||
     record.strategyVersion === 4 && record.targetPolicy === 'post-swap-center' && record.movement === 'recenter' && ['recenter', 'resize', 'compound_equal'].includes(record.edgeAction));
}

function equalActivePolicy(record) {
  const shift = record.strategyVersion === 6;
  return record.activeEqual === true && [5, 6].includes(record.strategyVersion) && record.distribution === 'equal-value' &&
    record.movement === (shift ? 'minimal-shift' : 'recenter') && record.targetPolicy === (shift ? 'post-swap-edge' : 'post-swap-center') && record.activeConversionPolicy === 'full' &&
    isBinWidth(record.activeWidth) && (shift ? ['shift_up', 'shift_down', 'resize', 'compound_equal'] : ['recenter', 'resize', 'compound_equal']).includes(record.activeAction) &&
    ['edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction', 'conversionPolicy']
      .every(field => record[field] === undefined) &&
    ['manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs'].every(field => record[field] === undefined);
}

function recycleActivePolicy(record) {
  const compound = record.activeAction === 'compound_spot';
  return record.activeRecycle === true && record.strategyVersion === 7 && record.distribution === 'spot' &&
    record.movement === 'bin-recycle' && record.targetPolicy === 'one-bin-step' && record.activeConversionPolicy === 'recycled-only' &&
    record.feeDistribution === 'spot' && isBinWidth(record.activeWidth) && ['recycle_up', 'recycle_down', 'compound_spot'].includes(record.activeAction) &&
    (compound ? record.outgoingBinId == null && record.newBinId == null : Number.isSafeInteger(record.outgoingBinId) && Number.isSafeInteger(record.newBinId)) &&
    ['activeEqual', 'edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction',
      'conversionPolicy', 'manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs', 'compoundOnly'].every(field => record[field] === undefined);
}

function compatibleActivePolicy(record) {
  const fees = ['compound_spot', 'reinvest_spot'].includes(record.activeAction);
  return record.activeRecycle === true && record.strategyVersion === 8 && record.distribution === 'spot' &&
    record.movement === 'bin-recycle' && record.targetPolicy === 'one-bin-step' && record.activeConversionPolicy === 'recycled-only' &&
    record.feeDistribution === 'spot' && record.feeReinvestmentPolicy === 'no-swap-compatible' && record.combinedFeeThresholdUsdMicro === '20000000' &&
    isBinWidth(record.activeWidth) && ['recycle_up', 'recycle_down', 'compound_spot', 'reinvest_spot'].includes(record.activeAction) &&
    (fees ? record.outgoingBinId == null && record.newBinId == null : Number.isSafeInteger(record.outgoingBinId) && Number.isSafeInteger(record.newBinId)) &&
    ['activeEqual', 'edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction',
      'conversionPolicy', 'manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs', 'compoundOnly'].every(field => record[field] === undefined);
}

function validateRecoveryState(state) {
  if (state.positionResiduals !== undefined) assertPositionResiduals(state.positionResiduals, { owner: state.owner });
  if (state.lastLeftoverReinvestment !== undefined && (!returnedAmounts(state.lastLeftoverReinvestment) ||
      !encodedBytes(state.lastLeftoverReinvestment.signature, 64) || typeof state.lastLeftoverReinvestment.at !== 'string' ||
      !Number.isFinite(Date.parse(state.lastLeftoverReinvestment.at)))) throw new Error('State file has invalid leftover reinvestment metadata.');
  const optionalAddress = value => value == null || encodedBytes(value, 32);
  if (!['ready', 'closing', 'creating'].includes(state.phase) ||
      !optionalAddress(state.positionAddress) || !optionalAddress(state.newPositionAddress) ||
      ![null, 'SOL', 'USDC', 'X', 'Y'].includes(state.nextSide) ||
      !Number.isSafeInteger(state.consecutiveFailures) || state.consecutiveFailures < 0 ||
      (state.walletFundingActivated !== undefined && typeof state.walletFundingActivated !== 'boolean') ||
      (state.pausedReason != null && typeof state.pausedReason !== 'string')) {
    throw new Error('State file has invalid recovery metadata. Preserve it and inspect it before restarting.');
  }
  if (state.lastReturnedToWallet !== undefined && (!returnedAmounts(state.lastReturnedToWallet) ||
      !encodedBytes(state.lastReturnedToWallet.signature, 64) || typeof state.lastReturnedToWallet.at !== 'string' ||
      state.lastReturnedToWallet.at.length > 64 || !Number.isFinite(Date.parse(state.lastReturnedToWallet.at)))) {
    throw new Error('State file has invalid returned-capital metadata. Preserve it before recovery.');
  }
  if (state.lastCompound !== undefined && (!compoundAmounts(state.lastCompound, true) ||
      !encodedBytes(state.lastCompound.signature, 64) || typeof state.lastCompound.at !== 'string' ||
      state.lastCompound.at.length > 64 || !Number.isFinite(Date.parse(state.lastCompound.at)))) {
    throw new Error('State file has invalid fee-compounding receipt metadata. Preserve it before recovery.');
  }
  if (state.lastExecutionError !== undefined && (!state.lastExecutionError || typeof state.lastExecutionError !== 'object' ||
      Array.isArray(state.lastExecutionError) || typeof state.lastExecutionError.message !== 'string' ||
      state.lastExecutionError.message.length < 1 || state.lastExecutionError.message.length > 1000 ||
      typeof state.lastExecutionError.at !== 'string' || state.lastExecutionError.at.length > 64 ||
      !Number.isFinite(Date.parse(state.lastExecutionError.at)))) {
    throw new Error('State file has invalid execution-error metadata. Preserve it before recovery.');
  }
  if (state.lastManualActive !== undefined && (!state.lastManualActive || !manualId(state.lastManualActive.requestId) ||
      !encodedBytes(state.lastManualActive.signature, 64) || typeof state.lastManualActive.at !== 'string' ||
      state.lastManualActive.at.length > 64 || !Number.isFinite(Date.parse(state.lastManualActive.at)))) {
    throw new Error('State file has invalid manual active-bin receipt metadata. Preserve it before recovery.');
  }
  if (state.lastActiveFollow !== undefined && (!state.lastActiveFollow || !manualId(state.lastActiveFollow.modeId) ||
      !Number.isSafeInteger(state.lastActiveFollow.revision) || state.lastActiveFollow.revision < 1 ||
      !/^[0-9a-f]{64}$/.test(state.lastActiveFollow.portfolioFingerprint ?? '') ||
      !encodedBytes(state.lastActiveFollow.signature, 64) || typeof state.lastActiveFollow.at !== 'string' ||
      state.lastActiveFollow.at.length > 64 || !Number.isFinite(Date.parse(state.lastActiveFollow.at)))) {
    throw new Error('State file has invalid active-follow receipt metadata. Preserve it before recovery.');
  }
  if (state.lastActiveFollow && ['activeEqual', 'activeRecycle', 'strategyVersion', 'distribution', 'movement', 'targetPolicy', 'activeWidth', 'activeAction', 'activeConversionPolicy', 'feeDistribution']
    .some(field => state.lastActiveFollow[field] !== undefined) && !equalActivePolicy(state.lastActiveFollow) && !recycleActivePolicy(state.lastActiveFollow) && !compatibleActivePolicy(state.lastActiveFollow)) {
    throw new Error('State file has invalid equal-value active receipt metadata. Preserve it before recovery.');
  }
  if (state.lastEdgeFollow !== undefined && (!state.lastEdgeFollow || !manualId(state.lastEdgeFollow.modeId) ||
      !Number.isSafeInteger(state.lastEdgeFollow.revision) || state.lastEdgeFollow.revision < 1 ||
      !/^[0-9a-f]{64}$/.test(state.lastEdgeFollow.portfolioFingerprint ?? '') || !isEdgeBinWidth(state.lastEdgeFollow.width) ||
      !encodedBytes(state.lastEdgeFollow.signature, 64) || typeof state.lastEdgeFollow.at !== 'string' ||
      state.lastEdgeFollow.at.length > 64 || !Number.isFinite(Date.parse(state.lastEdgeFollow.at)))) {
    throw new Error('State file has invalid edge-follow receipt metadata. Preserve it before recovery.');
  }
  if (state.lastEdgeFollow && ['strategyVersion', 'distribution', 'movement', 'edgeAction', 'targetPolicy'].some(field => state.lastEdgeFollow[field] !== undefined) &&
      !equalEdgePolicy(state.lastEdgeFollow)) {
    throw new Error('State file has invalid edge-follow receipt metadata. Preserve it before recovery.');
  }
  if (state.pending === null) return;
  const pending = state.pending;
  const activeFollow = pending && (pending.activeModeId !== undefined || pending.activeModeRevision !== undefined ||
    pending.activeModePortfolioFingerprint !== undefined);
  const edgeFollow = Boolean(pending && ['edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'conversionPolicy']
    .some(field => pending[field] !== undefined));
  const activeRecycle = Boolean(pending && (pending.activeRecycle !== undefined || [7, 8].includes(pending.strategyVersion) || pending.feeDistribution !== undefined));
  const activeEqual = Boolean(!activeRecycle && pending && ['activeEqual', 'activeWidth', 'activeAction', 'activeConversionPolicy'].some(field => pending[field] !== undefined));
  const equalEdge = Boolean(!activeRecycle && !activeEqual && pending && ['strategyVersion', 'distribution', 'movement', 'edgeEqual', 'edgeAction', 'targetPolicy']
    .some(field => pending[field] !== undefined));
  if (pending?.positionResidualCapture !== undefined) {
    const intent = assertPositionResidualIntent(pending.positionResidualCapture, { capture: true });
    if (intent.owner !== state.owner || intent.pool.address !== state.poolAddress || intent.positionAddress !== pending.positionAddress ||
        pending.kind !== 'rebalance' || pending.stepIndex !== 0 || pending.totalSteps !== 1 || pending.walletFundingActivated !== true ||
        !(activeEqual && [5, 6].includes(pending.strategyVersion) || activeRecycle && (recycleActivePolicy(pending) || compatibleActivePolicy(pending)) || equalEdge && pending.strategyVersion === 4)) {
      throw new Error('State file has invalid pending position-leftover capture metadata.');
    }
    if (pending.strategyVersion === 8 && (['recycle_up', 'recycle_down'].includes(pending.activeAction)
      ? intent.usedXRaw !== '0' || intent.usedYRaw !== '0'
      : pending.activeAction === 'reinvest_spot' && intent.usedXRaw === '0' && intent.usedYRaw === '0')) {
      throw new Error('State file has invalid deferred-credit spending metadata.');
    }
  }
  if (activeRecycle && (!(recycleActivePolicy(pending) || compatibleActivePolicy(pending)) || !activeFollow || edgeFollow || pending.kind !== 'rebalance' ||
      pending.walletFundingActivated !== true || pending.totalSteps !== 1 || pending.stepIndex !== 0 ||
      pending.claimsFees !== (pending.activeAction === 'compound_spot') || !Number.isSafeInteger(pending.sourceActiveBin) ||
      !Number.isSafeInteger(pending.expectedActiveBin) || !Array.isArray(pending.previousFundedBinIds))) {
    throw new Error('State file has invalid pending retained-bin Active metadata. Preserve it before recovery.');
  }
  if (pending?.strategyVersion === 8 && (pending.positionResidualCapture === undefined ||
      pending.activeAction === 'compound_spot' && pending.compoundReceipt === undefined)) {
    throw new Error('State file is missing durable Active fee provenance. Preserve it before recovery.');
  }
  if (activeEqual && (!equalActivePolicy(pending) || !activeFollow || edgeFollow || pending.compoundOnly !== undefined ||
      pending.kind !== 'rebalance' || pending.walletFundingActivated !== true || pending.totalSteps !== 1 || pending.stepIndex !== 0 ||
      typeof pending.claimsFees !== 'boolean' || !Number.isSafeInteger(pending.sourceActiveBin) || !Number.isSafeInteger(pending.expectedActiveBin) ||
      !Array.isArray(pending.previousFundedBinIds) || pending.manualActiveRequestId !== undefined || pending.manualActiveExpiresAtMs !== undefined)) {
    throw new Error('State file has invalid pending equal-value active metadata. Preserve it before recovery.');
  }
  if (equalEdge && (!edgeFollow || !equalEdgePolicy(pending) || pending.edgeEqual !== true ||
      pending.compoundOnly !== undefined || typeof pending.claimsFees !== 'boolean' || !Number.isSafeInteger(pending.sourceActiveBin) ||
      !Number.isSafeInteger(pending.expectedActiveBin) || (!['slide_up', 'slide_down'].includes(pending.edgeAction) &&
        (pending.expectedActiveBin < pending.minBinId || pending.expectedActiveBin > pending.maxBinId)) ||
      ([3, 4].includes(pending.strategyVersion) && ['recenter', 'resize'].includes(pending.edgeAction) &&
        (!Number.isSafeInteger(pending.minBinId) || !Number.isSafeInteger(pending.maxBinId) || !isEdgeBinWidth(pending.edgeWidth) ||
          pending.maxBinId - pending.minBinId + 1 !== pending.edgeWidth || !isCenteredEdgeRange({ activeBin: pending.expectedActiveBin,
            minBinId: pending.minBinId, maxBinId: pending.maxBinId, width: pending.edgeWidth }))))) {
    throw new Error('State file has invalid pending equal-value edge metadata. Preserve it before recovery.');
  }
  if (edgeFollow && (!manualId(pending.edgeModeId) || !Number.isSafeInteger(pending.edgeModeRevision) || pending.edgeModeRevision < 1 ||
      !/^[0-9a-f]{64}$/.test(pending.edgeModePortfolioFingerprint ?? '') || !isEdgeBinWidth(pending.edgeWidth) ||
      pending.conversionPolicy !== 'full' || pending.kind !== 'rebalance' || pending.walletFundingActivated !== true ||
      !['X', 'Y', 'BOTH'].includes(pending.side) || pending.totalSteps !== 1 || pending.stepIndex !== 0 ||
      activeFollow || pending.activeFollow === true || pending.manualActiveRequestId !== undefined || pending.manualActiveExpiresAtMs !== undefined ||
      !Array.isArray(pending.previousFundedBinIds))) {
    throw new Error('State file has invalid pending edge-follow metadata. Preserve it before recovery.');
  }
  const compoundOnly = pending?.compoundOnly === true;
  const wideNormal = !edgeFollow && pending?.walletFundingActivated === true && Array.isArray(pending.fundedBinIds) && pending.fundedBinIds.length > 5;
  if (wideNormal && (pending.kind !== 'rebalance' || pending.totalSteps !== 1 || pending.stepIndex !== 0 ||
      pending.manualActiveRequestId !== undefined || pending.manualActiveExpiresAtMs !== undefined)) {
    throw new Error('State file has invalid atomic wide-range recovery metadata. Preserve it before recovery.');
  }
  if (!pending || typeof pending !== 'object' || Array.isArray(pending) ||
      !['create', 'close', 'rebalance'].includes(pending.kind) ||
      !encodedBytes(pending.signature, 64) || !encodedBytes(pending.blockhash, 32) ||
      !encodedBytes(pending.positionAddress, 32) ||
      !Number.isSafeInteger(pending.lastValidBlockHeight) || pending.lastValidBlockHeight < 0 ||
      !Number.isSafeInteger(pending.stepIndex) || pending.stepIndex < 0 ||
      !Number.isSafeInteger(pending.totalSteps) || pending.totalSteps <= pending.stepIndex ||
      (!['SOL', 'USDC', 'X', 'Y'].includes(pending.side) && !(pending.side === 'BOTH' && pending.kind === 'rebalance' && pending.walletFundingActivated === true)) ||
      (pending.walletFundingActivated !== undefined && typeof pending.walletFundingActivated !== 'boolean') ||
      (pending.bootstrap !== undefined && (typeof pending.bootstrap !== 'boolean' || pending.kind !== 'create')) ||
      (pending.kind !== 'close' && (!binRange(pending.minBinId, pending.maxBinId) ||
        (pending.walletFundingActivated === true
          ? pending.maxBinId - pending.minBinId + 1 > (edgeFollow ? pending.edgeWidth : pending.side === 'BOTH' || compoundOnly ? 101 : 100)
          : pending.maxBinId - pending.minBinId + 1 > 5))) ||
      (pending.kind === 'rebalance' && !binRange(pending.previousMinBinId, pending.previousMaxBinId))) {
    throw new Error('State file has invalid pending transaction metadata. Preserve it and inspect it before recovery.');
  }
  if (pending.walletFundingActivated === true) {
    const ids = pending.fundedBinIds;
    if (pending.kind !== 'rebalance' || !Array.isArray(ids) || ids.length < 1 || ids.length > (edgeFollow ? pending.edgeWidth : 100) ||
        (!edgeFollow && !compoundOnly && !isBinWidth(ids.length)) || new Set(ids).size !== ids.length ||
        ids.some(id => !Number.isSafeInteger(id) || id < pending.minBinId || id > pending.maxBinId) ||
        Math.min(...ids) !== pending.minBinId || Math.max(...ids) !== pending.maxBinId ||
        (edgeFollow ? ids.length !== pending.edgeWidth || pending.maxBinId - pending.minBinId + 1 !== pending.edgeWidth ||
          ids.some((id, index) => id !== pending.minBinId + index) : activeEqual || activeRecycle ? ids.length !== pending.activeWidth ||
          pending.maxBinId - pending.minBinId + 1 !== pending.activeWidth || ids.some((id, index) => id !== pending.minBinId + index) : compoundOnly ? pending.maxBinId - pending.minBinId + 1 - ids.length > 1 :
          pending.side === 'BOTH' ? ids.length < 2 || pending.maxBinId - pending.minBinId + (activeFollow ? 1 : 0) !== ids.length :
          pending.maxBinId - pending.minBinId + 1 !== ids.length)) {
      throw new Error('State file has invalid funded-bin recovery metadata. Preserve it before recovery.');
    }
  }
  if (pending.compoundOnly !== undefined && (!compoundOnly || pending.kind !== 'rebalance' || pending.walletFundingActivated !== true ||
      pending.totalSteps !== 1 || pending.stepIndex !== 0 || pending.manualActiveRequestId !== undefined ||
      pending.manualActiveExpiresAtMs !== undefined || pending.minBinId !== pending.previousMinBinId ||
      pending.maxBinId !== pending.previousMaxBinId ||
      JSON.stringify(pending.fundedBinIds) !== JSON.stringify(pending.previousFundedBinIds))) {
    throw new Error('State file has invalid pending fee-only compounding metadata. Preserve it before recovery.');
  }
  // Receipts describe an exact signed atomic claim, not a new funding grant.
  // Legacy pending records without these optional fields remain recoverable.
  if (pending.compoundReceipt !== undefined && (!compoundAmounts(pending.compoundReceipt) || pending.claimsFees !== true ||
      (pending.strategyVersion === 8 ? pending.compoundReceipt.strategyVersion !== 8 || pending.compoundReceipt.feeReinvestmentPolicy !== 'no-swap-compatible'
        : pending.compoundReceipt.strategyVersion !== undefined || pending.compoundReceipt.feeReinvestmentPolicy !== undefined) ||
      pending.kind !== 'rebalance' || pending.walletFundingActivated !== true || pending.stepIndex !== 0 || pending.totalSteps !== 1 ||
      pending.manualActive !== undefined || pending.manualActiveRequestId !== undefined || pending.manualActiveExpiresAtMs !== undefined ||
      !(activeEqual && [5, 6].includes(pending.strategyVersion) || activeRecycle && pending.activeAction === 'compound_spot' || equalEdge && pending.strategyVersion === 4 || compoundOnly))) {
    throw new Error('State file has invalid pending fee-compounding receipt metadata. Preserve it before recovery.');
  }
  if (pending.returnedToWallet !== undefined && (pending.kind !== 'rebalance' || pending.walletFundingActivated !== true ||
      !returnedAmounts(pending.returnedToWallet))) {
    throw new Error('State file has invalid pending returned-capital metadata. Preserve it before recovery.');
  }
  if ((pending.manualActiveRequestId !== undefined || pending.manualActiveExpiresAtMs !== undefined) &&
      (!manualId(pending.manualActiveRequestId) || !Number.isSafeInteger(pending.manualActiveExpiresAtMs) ||
       pending.manualActiveExpiresAtMs <= 0 || pending.kind !== 'rebalance' || pending.walletFundingActivated !== true ||
       !['X', 'Y'].includes(pending.side) || pending.minBinId !== pending.maxBinId || pending.totalSteps !== 1)) {
    throw new Error('State file has invalid pending manual active-bin metadata. Preserve it before recovery.');
  }
  if (activeFollow && (!manualId(pending.activeModeId) || !Number.isSafeInteger(pending.activeModeRevision) ||
      pending.activeModeRevision < 1 || !/^[0-9a-f]{64}$/.test(pending.activeModePortfolioFingerprint ?? '') ||
      pending.kind !== 'rebalance' || pending.walletFundingActivated !== true || !['X', 'Y', 'BOTH'].includes(pending.side) ||
      pending.maxBinId - pending.minBinId + 1 > (compoundOnly ? 101 : 100) || pending.manualActiveRequestId !== undefined ||
      pending.manualActiveExpiresAtMs !== undefined)) {
    throw new Error('State file has invalid pending active-follow metadata. Preserve it before recovery.');
  }
  if (pending.previousFundedBinIds !== undefined) {
    const ids = pending.previousFundedBinIds;
    const initialResize = pending.walletFundingActivated === true && (state.walletFundingActivated !== true || activeFollow || edgeFollow);
    if (pending.kind !== 'rebalance' || !Array.isArray(ids) || ids.length < 1 || ids.length > (initialResize ? 512 : 100) || new Set(ids).size !== ids.length ||
        ids.some(id => !Number.isSafeInteger(id) || id < pending.previousMinBinId || id > pending.previousMaxBinId) ||
        Math.min(...ids) !== pending.previousMinBinId || Math.max(...ids) !== pending.previousMaxBinId ||
        ((edgeFollow || activeEqual || activeRecycle) && ids.some((id, index) => index > 0 && id <= ids[index - 1])) ||
        (initialResize ? pending.previousMaxBinId - pending.previousMinBinId + 1 > 512 :
          pending.previousMaxBinId - pending.previousMinBinId + 1 - ids.length > 1)) {
      throw new Error('State file has invalid previous funded-bin recovery metadata. Preserve it before recovery.');
    }
  }
  if (activeRecycle) {
    const previous = pending.previousFundedBinIds, compound = pending.activeAction === 'compound_spot' || pending.strategyVersion === 8 && pending.activeAction === 'reinvest_spot', up = pending.activeAction === 'recycle_up';
    const removed = up ? previous[0] : previous.at(-1), added = up ? previous.at(-1) + 1 : previous[0] - 1;
    const target = compound ? previous : up ? [...previous.slice(1), added] : [added, ...previous.slice(0, -1)];
    const retained = compound ? previous : previous.filter(id => id !== removed);
    if (previous.length !== pending.activeWidth || previous.some((id, index) => id !== pending.previousMinBinId + index) ||
        pending.previousMaxBinId - pending.previousMinBinId + 1 !== pending.activeWidth ||
        JSON.stringify(pending.fundedBinIds) !== JSON.stringify(target) ||
        JSON.stringify(pending.retainedBinIds) !== JSON.stringify(retained) ||
        (pending.sourceFundedBinIds !== undefined && JSON.stringify(pending.sourceFundedBinIds) !== JSON.stringify(previous)) ||
        !Array.isArray(pending.retainedBinShares) || pending.retainedBinShares.length !== retained.length ||
        pending.retainedBinShares.some((value, index) => !value || Object.keys(value).length !== 2 || value.binId !== retained[index] ||
          typeof value.liquidityShareRaw !== 'string' || !/^[1-9]\d{0,38}$/.test(value.liquidityShareRaw) || BigInt(value.liquidityShareRaw) > (1n << 128n) - 1n) ||
        (!compound && (pending.outgoingBinId !== removed || pending.newBinId !== added ||
          (up ? pending.sourceActiveBin <= previous.at(-1) || pending.expectedActiveBin <= previous.at(-1)
            : pending.sourceActiveBin >= previous[0] || pending.expectedActiveBin >= previous[0])))) {
      throw new Error('State file has invalid pending one-bin Active transition metadata. Preserve it before recovery.');
    }
    if (pending.strategyVersion === 8) {
      const compatible = ['compound_spot', 'reinvest_spot'].includes(pending.activeAction);
      const raw = value => typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= (1n << 64n) - 1n;
      if (compatible) {
        const ids = pending.feeDepositBinIds;
        const metadata = raw(pending.feeDepositedXRaw) && raw(pending.feeDepositedYRaw) && Array.isArray(ids) &&
          typeof pending.feeClaimOnly === 'boolean';
        const expected = metadata ? previous.filter(id => id < pending.expectedActiveBin && BigInt(pending.feeDepositedYRaw) > 0n ||
          id > pending.expectedActiveBin && BigInt(pending.feeDepositedXRaw) > 0n) : null;
        if (!metadata || JSON.stringify(ids) !== JSON.stringify(expected) || !pending.feeClaimOnly && ids.length === 0 ||
            pending.feeClaimOnly !== (BigInt(pending.feeDepositedXRaw) + BigInt(pending.feeDepositedYRaw) === 0n) ||
            pending.feeClaimOnly && pending.activeAction !== 'compound_spot' ||
            pending.activeAction === 'reinvest_spot' && pending.positionResidualCapture === undefined) {
          throw new Error('State file has invalid compatible-side fee deposit metadata.');
        }
      } else if (['feeDepositBinIds', 'feeDepositedXRaw', 'feeDepositedYRaw', 'feeClaimOnly'].some(field => pending[field] !== undefined)) {
        throw new Error('State file includes fee spending during a rotation.');
      }
    }
  }
  if (activeEqual) {
    const previous = pending.previousFundedBinIds;
    const densePrevious = previous.length === pending.activeWidth && pending.previousMaxBinId - pending.previousMinBinId + 1 === pending.activeWidth &&
      previous.every((id, index) => id === pending.previousMinBinId + index);
    const insideSource = pending.sourceActiveBin >= pending.previousMinBinId && pending.sourceActiveBin <= pending.previousMaxBinId;
    const shift = pending.strategyVersion === 6;
    const centered = (shift ? minimalActiveEqualRangeForSource : centeredActiveEqualRangeForSource)({ activeBin: pending.expectedActiveBin, width: pending.activeWidth,
      sourceMinBinId: pending.previousMinBinId, sourceMaxBinId: pending.previousMaxBinId });
    const validCenteredTarget = pending.minBinId === centered.minBinId && pending.maxBinId === centered.maxBinId;
    if ((pending.activeAction === 'recenter' && (!densePrevious || insideSource || !validCenteredTarget)) ||
        (pending.activeAction === 'shift_up' && (!shift || !densePrevious || pending.sourceActiveBin <= pending.previousMaxBinId ||
          pending.expectedActiveBin <= pending.previousMaxBinId || !validCenteredTarget || pending.maxBinId !== pending.expectedActiveBin)) ||
        (pending.activeAction === 'shift_down' && (!shift || !densePrevious || pending.sourceActiveBin >= pending.previousMinBinId ||
          pending.expectedActiveBin >= pending.previousMinBinId || !validCenteredTarget || pending.minBinId !== pending.expectedActiveBin)) ||
        (pending.activeAction === 'resize' && (densePrevious || !validCenteredTarget)) ||
        (pending.activeAction === 'compound_equal' && (!densePrevious || !insideSource || pending.claimsFees !== true ||
          pending.minBinId !== pending.previousMinBinId || pending.maxBinId !== pending.previousMaxBinId ||
          JSON.stringify(pending.fundedBinIds) !== JSON.stringify(previous) ||
          pending.expectedActiveBin < pending.minBinId || pending.expectedActiveBin > pending.maxBinId))) {
      throw new Error('State file has invalid pending equal-value active window transition metadata. Preserve it before recovery.');
    }
  }
  if (equalEdge) {
    const previous = pending.previousFundedBinIds;
    const densePrevious = previous.length === pending.edgeWidth && pending.previousMaxBinId - pending.previousMinBinId + 1 === pending.edgeWidth &&
      previous.every((id, index) => id === pending.previousMinBinId + index);
    const shift = pending.edgeAction === 'slide_up' ? 1 : pending.edgeAction === 'slide_down' ? -1 : 0;
    const window = densePrevious ? edgeRangeWindow({ minBinId: pending.previousMinBinId, maxBinId: pending.previousMaxBinId, width: pending.edgeWidth }) : null;
    // Recovery must accept both valid even-width middle orientations. Earlier
    // signed v3 packets always used the lower middle; newer builders can select
    // the upper middle from the source side. This does not authorize a new plan.
    const validCenteredTarget = pending.strategyVersion === 4
      ? (() => { const target = centeredEdgeRangeForSource({ activeBin: pending.expectedActiveBin, width: pending.edgeWidth,
        sourceMinBinId: pending.previousMinBinId, sourceMaxBinId: pending.previousMaxBinId });
        return pending.minBinId === target.minBinId && pending.maxBinId === target.maxBinId; })()
      : pending.strategyVersion === 3
      ? isCenteredEdgeRange({ activeBin: pending.sourceActiveBin, minBinId: pending.minBinId,
        maxBinId: pending.maxBinId, width: pending.edgeWidth })
      : pending.minBinId === pending.sourceActiveBin - Math.floor((pending.edgeWidth - 1) / 2);
    if ((shift && (!densePrevious || pending.minBinId !== pending.previousMinBinId + shift || pending.maxBinId !== pending.previousMaxBinId + shift ||
          (shift > 0 ? pending.sourceActiveBin <= window.innerMaxBinId : pending.sourceActiveBin >= window.innerMinBinId))) ||
        (pending.edgeAction === 'recenter' && (!densePrevious ||
          pending.sourceActiveBin >= window.innerMinBinId && pending.sourceActiveBin <= window.innerMaxBinId ||
          !validCenteredTarget)) ||
        (pending.edgeAction === 'compound_equal' && (!densePrevious || pending.claimsFees !== true ||
          pending.minBinId !== pending.previousMinBinId || pending.maxBinId !== pending.previousMaxBinId ||
          JSON.stringify(pending.fundedBinIds) !== JSON.stringify(previous) ||
          pending.sourceActiveBin < window.innerMinBinId || pending.sourceActiveBin > window.innerMaxBinId)) ||
        (pending.edgeAction === 'resize' && (densePrevious || !validCenteredTarget))) {
      throw new Error('State file has invalid pending equal-value edge window transition metadata. Preserve it before recovery.');
    }
  }
}

export class Journal {
  constructor(file, owner, poolAddress = POOL.address) {
    if (!encodedBytes(poolAddress, 32)) throw new Error('The journal requires a valid selected pool address.');
    this.file = file;
    this.owner = owner;
    this.poolAddress = poolAddress;
    this.lockFile = `${file}.lock`;
    this.lockFd = null;
  }

  lock() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    try { this.lockFd = fs.openSync(this.lockFile, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let old;
      try { old = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); } catch { throw new Error('Unrecognized bot lock file; inspect it before starting another process.'); }
      if (!Number.isInteger(old.pid) || old.pid < 1) throw new Error('Invalid bot lock file.');
      let alive = true;
      try { process.kill(old.pid, 0); } catch (probe) { if (probe.code === 'ESRCH') alive = false; }
      if (alive) throw new Error('Another bot process owns this state file. Stop it before starting this one.');
      fs.unlinkSync(this.lockFile);
      this.lockFd = fs.openSync(this.lockFile, 'wx', 0o600);
    }
    fs.writeFileSync(this.lockFd, json({ pid: process.pid, owner: this.owner, startedAt: new Date().toISOString() }));
  }

  unlock() {
    if (this.lockFd === null) return;
    fs.closeSync(this.lockFd);
    this.lockFd = null;
    let record;
    try { record = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); } catch { return; }
    if (record.pid === process.pid && record.owner === this.owner) fs.unlinkSync(this.lockFile);
  }

  load() {
    if (!fs.existsSync(this.file)) return {
      version: 1, poolAddress: this.poolAddress, owner: this.owner, positionAddress: null,
      phase: 'ready', nextSide: null, pending: null, consecutiveFailures: 0, pausedReason: null,
    };
    const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!state || state.version !== 1 || state.poolAddress !== this.poolAddress || state.owner !== this.owner) {
      throw new Error('State belongs to a different wallet, pool, or bot version. Use a separate state file.');
    }
    validateRecoveryState(state);
    return state;
  }

  save(state) {
    if (this.lockFd === null) throw new Error('Cannot write journal without the process lock.');
    state.updatedAt = new Date().toISOString();
    const temporary = `${this.file}.${process.pid}.tmp`;
    const fd = fs.openSync(temporary, 'w', 0o600);
    try { fs.writeFileSync(fd, json(state)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, this.file);
  }
}
