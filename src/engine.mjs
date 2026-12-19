import { Keypair, PublicKey } from '@solana/web3.js';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { decideAction, deployableSol } from './strategy.mjs';
import { getWalletBalances } from './balances.mjs';
import { createTransactionExecutor, UncertainTransactionError, simulationDiagnostics as publicSimulationDiagnostics } from './transactions.mjs';
import { shouldClaimFees, planSplitSpotFunding } from './funding-strategy.mjs';
import { isRpcRateLimitError, isRpcUnavailableError } from './rpc.mjs';
import { DEFAULT_POOL, NATIVE_SOL_MINT, normalizePoolDescriptor, sideForAsset } from './pool-config.mjs';
import { getUsdValuation, assertUsdValuation, shouldClaimNativeSolFees, shouldClaimCombinedFees, quoteTokenFeesUsdMicro, quoteNativeSolFeesUsdMicro } from './usd-pricing.mjs';
import { redactError } from './bot-config.mjs';
import { readSignatureStatus } from './confirmation.mjs';
import { edgeRangeWindow, edgeRangeReadiness, isEdgeBinWidth, validateEdgeRangeAuthorization, isCenteredEdgeRange } from './edge-range.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { equalBinWindowTarget, resolveEqualExecutionTarget, equalActiveWindowTarget, resolveActiveEqualExecutionTarget,
  equalActiveShiftWindowTarget, resolveActiveShiftExecutionTarget, isCenteredActiveEqualRange } from './equal-bin-plan.mjs';
import { assertPositionCreditLedger } from './position-credit-ledger.mjs';
import { assertSwapSlippageBps, minimumNetSwapOutput } from './swap-slippage.mjs';
import { activeRecycleWindowTarget, compatibleSpotFeeCredits } from './active-recycle-plan.mjs';

function activeEqualMetadata(plan) {
  return plan?.activeEqual === true ? { activeEqual: true, strategyVersion: plan.strategyVersion, distribution: plan.distribution,
    movement: plan.movement, targetPolicy: plan.targetPolicy, activeWidth: plan.activeWidth,
    activeAction: plan.activeAction, activeConversionPolicy: plan.activeConversionPolicy,
    sourceActiveBin: plan.sourceActiveBin, expectedActiveBin: plan.expectedActiveBin, claimsFees: plan.claimsFees } : {};
}

function activeRecycleMetadata(plan) {
  return plan?.activeRecycle === true ? { activeRecycle: true, strategyVersion: plan.strategyVersion, distribution: 'spot',
    movement: 'bin-recycle', targetPolicy: 'one-bin-step', feeDistribution: 'spot', activeConversionPolicy: 'recycled-only',
    ...(plan.strategyVersion === 8 ? { feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000',
      ...(plan.feeDepositBinIds ? { feeClaimOnly: plan.feeClaimOnly, feeDepositBinIds: plan.feeDepositBinIds,
        feeDepositedXRaw: String(plan.feeDepositedXRaw), feeDepositedYRaw: String(plan.feeDepositedYRaw) } : {}) } : {}),
    activeWidth: plan.activeWidth, activeAction: plan.activeAction, sourceActiveBin: plan.sourceActiveBin,
    expectedActiveBin: plan.expectedActiveBin, outgoingBinId: plan.outgoingBinId, newBinId: plan.newBinId,
    sourceFundedBinIds: plan.sourceFundedBinIds, retainedBinIds: plan.retainedBinIds, retainedBinShares: plan.retainedBinShares,
    claimsFees: plan.claimsFees } : {};
}

// Operational receipt only. Funding authorization still comes from the freshly
// verified plan; historical packets without this metadata remain recoverable.
function compoundReceiptMetadata(plan) {
  if (plan?.claimsFees !== true || plan.fundingMode !== 'wallet' ||
      !(plan.activeEqual === true && [5, 6].includes(plan.strategyVersion) || plan.activeRecycle === true && [7, 8].includes(plan.strategyVersion) || plan.edgeEqual === true && plan.strategyVersion === 4 || plan.compoundOnly === true)) return null;
  const fields = { feeXRaw: plan.claimedFeeXRaw, feeYRaw: plan.claimedFeeYRaw,
    solFeeUsdMicro: plan.solFeeQuoteUsdMicro, totalFeeUsdMicro: plan.feeQuoteUsdMicro };
  if (Object.values(fields).some(value => !(typeof value === 'bigint' && value >= 0n || typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)))) return null;
  const receipt = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)]));
  const combined = plan.activeRecycle === true && plan.strategyVersion === 8;
  if (BigInt(receipt.feeXRaw) + BigInt(receipt.feeYRaw) === 0n ||
      (combined ? BigInt(receipt.totalFeeUsdMicro) < 20000000n : BigInt(receipt.solFeeUsdMicro) === 0n) ||
      ['feeXRaw', 'feeYRaw'].some(key => BigInt(receipt[key]) > (1n << 64n) - 1n) ||
      ['solFeeUsdMicro', 'totalFeeUsdMicro'].some(key => BigInt(receipt[key]) > (1n << 128n) - 1n) ||
      BigInt(receipt.totalFeeUsdMicro) < BigInt(receipt.solFeeUsdMicro)) return null;
  return { ...receipt, ...(combined ? { strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible' } : {}) };
}

function fixedInitialDeposit(config, side) {
  const amount = config.initialDepositLamports;
  if (amount === undefined) return undefined;
  if (typeof amount !== 'bigint' || amount <= 0n) throw new Error('The initial deposit must be a positive BigInt lamport amount.');
  if (side !== 'SOL') throw new Error('An initial deposit override is supported only for a new SOL position.');
  return amount;
}

const INITIAL_POSITION_ONLY = 'An initial deposit override requires a first position with no existing, tracked, staged or pending position.';

function rawAmount(value, name) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(`${name} must be a nonnegative integer amount.`);
}

function matchesFundedRange(position, minBinId, maxBinId, fundedBinIds) {
  if (position.minBinId !== minBinId || position.maxBinId !== maxBinId) return false;
  if (fundedBinIds === undefined) return true;
  const actual = [...position.fundedBinIds].sort((a, b) => a - b);
  const desired = [...fundedBinIds].sort((a, b) => a - b);
  return actual.length === desired.length && actual.every((id, index) => id === desired[index]);
}

function tightFundedLayout(position, width, exactCount = false) {
  const ids = position.fundedBinIds;
  const sorted = Array.isArray(ids) ? [...ids].sort((a, b) => a - b) : [];
  const span = position.maxBinId - position.minBinId + 1;
  return sorted.length > 0 && sorted.length <= width && (!exactCount || sorted.length === width) &&
    new Set(sorted).size === sorted.length && sorted.every(Number.isSafeInteger) &&
    sorted[0] === position.minBinId && sorted.at(-1) === position.maxBinId &&
    span <= sorted.length + 1 && span <= width + 1;
}

function supportedManualLayout(position) {
  const ids = position.fundedBinIds;
  const lower = position.allocatedMinBinId ?? position.minBinId;
  const upper = position.allocatedMaxBinId ?? position.maxBinId;
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 512 &&
    ids.every(Number.isSafeInteger) && new Set(ids).size === ids.length &&
    Number.isSafeInteger(lower) && Number.isSafeInteger(upper) &&
    lower <= position.minBinId && upper >= position.maxBinId && upper - lower + 1 <= 512 &&
    Math.min(...ids) === position.minBinId && Math.max(...ids) === position.maxBinId;
}

function denseEdgeLayout(position, width) {
  const ids = position.fundedBinIds;
  return isEdgeBinWidth(width) && Array.isArray(ids) && ids.length === width &&
    ids.every((id, index) => Number.isSafeInteger(id) && id === position.minBinId + index) &&
    position.maxBinId === position.minBinId + width - 1;
}

export class BotEngine {
  constructor({ connection, adapter, owner, wallet, config, journal, state, live, logger = () => {}, balanceReader = getWalletBalances, executorFactory = createTransactionExecutor, usdValuationReader = getUsdValuation, activeModeReader = () => null, edgeModeReader = () => null, positionCreditLedgerValidator = assertPositionCreditLedger, edgePreparationClock = Date.now, residualManager = null }) {
    Object.assign(this, { connection, adapter, owner, config, journal, state, live, logger, balanceReader, usdValuationReader, activeModeReader, edgeModeReader, positionCreditLedgerValidator, residualManager });
    if (config.manageFees !== undefined && typeof config.manageFees !== 'boolean') throw new Error('manageFees must be a boolean.');
    this.manageFees = config.manageFees !== false;
    this.edgeSwapSlippageBps = assertSwapSlippageBps(config.edgeSwapSlippageBps);
    this.canonical = config.pool !== undefined;
    this.pool = this.canonical ? normalizePoolDescriptor(config.pool) : DEFAULT_POOL;
    this.isDefaultPool = this.pool.address === DEFAULT_POOL.address &&
      this.pool.tokenX === DEFAULT_POOL.tokenX && this.pool.tokenY === DEFAULT_POOL.tokenY;
    this.startingSide = this.canonical ? sideForAsset(config.startingSide ?? 'X', this.pool) : config.startingSide;
    this.positionsOnly = config.walletFundingLimit === 'positions_only';
    if (config.walletFundingLimit !== undefined && !['all', 'positions_only'].includes(config.walletFundingLimit)) {
      throw new Error('Unknown wallet funding limit.');
    }
    this.manageExistingOnly = config.manageExistingOnly === undefined ? false : config.manageExistingOnly;
    if (typeof this.manageExistingOnly !== 'boolean') throw new Error('manageExistingOnly must be a boolean.');
    this.useWalletFunds = config.useWalletFunds === undefined ? false : config.useWalletFunds;
    this.twoSided = config.twoSided === undefined ? false : config.twoSided;
    if (typeof this.useWalletFunds !== 'boolean' || typeof this.twoSided !== 'boolean') throw new Error('useWalletFunds and twoSided must be booleans.');
    if (this.useWalletFunds && (!this.twoSided || config.executionMode !== 'rebalance')) {
      throw new Error('Wallet-funded management requires two-sided native rebalance mode.');
    }
    this.bootstrapWhenMissing = config.bootstrapWhenMissing === undefined ? false : config.bootstrapWhenMissing;
    if (typeof this.bootstrapWhenMissing !== 'boolean') throw new Error('bootstrapWhenMissing must be a boolean.');
    if (this.bootstrapWhenMissing && (!this.manageExistingOnly || !this.useWalletFunds || !this.twoSided ||
        config.positionAddress || config.initialDepositLamports !== undefined)) {
      throw new Error('Bootstrap requires explicit existing-position wallet funding, a blank selected position and no deposit override.');
    }
    if (this.bootstrapWhenMissing && !this.isDefaultPool) throw new Error('Custom pools require a manually created and explicitly selected existing position.');
    if (this.positionsOnly && (this.bootstrapWhenMissing || config.initialDepositLamports !== undefined)) throw new Error('Positions-only management cannot bootstrap a new position or deposit wallet capital.');
    if (!this.isDefaultPool && config.executionMode !== 'rebalance') throw new Error('Custom pools support native rebalancing of an existing position only.');
    this.compoundThresholdUsdcMicro = config.compoundThresholdUsdcMicro;
    if (this.compoundThresholdUsdcMicro !== undefined &&
        (typeof this.compoundThresholdUsdcMicro !== 'bigint' || this.compoundThresholdUsdcMicro < 0n)) throw new Error('compoundThresholdUsdcMicro must be a nonnegative BigInt.');
    this.currentPlan = null;
    this.busy = false;
    if (typeof edgePreparationClock !== 'function') throw new TypeError('The preparation clock must be a function.');
    this.edgePreparationClock = edgePreparationClock;
    this.edgePreparation = null;
    this.executor = executorFactory({
      connection, wallet, owner, config, live,
      logger: (entry) => logger(entry),
      onPrepared: async (pending) => {
        if (this.currentPlan?.positionResidualTracking === true) {
          const capture = pending.positionResidualCapture;
          const { messageHash, ...intent } = capture ?? {};
          if (!capture || !/^[0-9a-f]{64}$/.test(capture.messageHash ?? '') ||
              !isDeepStrictEqual(intent, this.currentPlan.positionResidualIntent)) {
            throw new Error('The prepared transaction did not retain its exact position-leftover capture authorization.');
          }
        }
        const compoundReceipt = this.canonical && pending.kind === 'rebalance' && pending.stepIndex === 0 && pending.totalSteps === 1
          ? compoundReceiptMetadata(this.currentPlan) : null;
        this.state.pending = {
          ...pending,
          minBinId: this.currentPlan?.minBinId,
          maxBinId: this.currentPlan?.maxBinId,
          previousMinBinId: this.lastPosition?.minBinId,
          previousMaxBinId: this.lastPosition?.maxBinId,
          side: this.currentPlan?.side || this.state.nextSide,
          ...(this.currentPlan?.fundingMode === 'wallet' ? { walletFundingActivated: true,
            fundedBinIds: this.currentPlan.fundedBinIds, previousFundedBinIds: this.lastPosition?.fundedBinIds } : {}),
          ...(this.currentPlan?.bootstrap === true ? { bootstrap: true } : {}),
          ...(this.currentPlan?.returnedToWallet && pending.stepIndex === pending.totalSteps - 1
            ? { returnedToWallet: this.currentPlan.returnedToWallet } : {}),
          ...(this.currentPlan?.manualActive === true ? { manualActiveRequestId: this.currentPlan.manualActiveRequestId,
            manualActiveExpiresAtMs: this.currentPlan.manualActiveExpiresAtMs } : {}),
          ...(this.currentPlan?.activeFollow === true ? { activeModeId: this.currentPlan.activeModeId,
            activeModeRevision: this.currentPlan.activeModeRevision, activeModePortfolioFingerprint: this.currentPlan.activeModePortfolioFingerprint,
            ...activeEqualMetadata(this.currentPlan), ...activeRecycleMetadata(this.currentPlan) } : {}),
          ...(this.currentPlan?.edgeFollow === true ? { edgeModeId: this.currentPlan.edgeModeId,
            edgeModeRevision: this.currentPlan.edgeModeRevision, edgeModePortfolioFingerprint: this.currentPlan.edgeModePortfolioFingerprint,
            edgeWidth: this.currentPlan.edgeWidth, conversionPolicy: this.currentPlan.conversionPolicy,
            strategyVersion: this.currentPlan.strategyVersion, distribution: this.currentPlan.distribution, movement: this.currentPlan.movement,
            ...(this.currentPlan.strategyVersion === 4 ? { targetPolicy: this.currentPlan.targetPolicy } : {}),
            edgeEqual: this.currentPlan.edgeEqual, edgeAction: this.currentPlan.edgeAction, claimsFees: this.currentPlan.claimsFees,
            sourceActiveBin: this.currentPlan.sourceActiveBin, expectedActiveBin: this.currentPlan.expectedActiveBin } : {}),
          ...(this.currentPlan?.compoundOnly === true ? { compoundOnly: true } : {}),
          ...(compoundReceipt ? { claimsFees: true, compoundReceipt } : {}),
        };
        this.journal.save(this.state);
        if (this.currentPlan?.manualActive === true && this.manualActivePrepared) await this.manualActivePrepared(this.state.pending);
      },
      onConfirmed: async (result) => {
        const prepared = this.state.pending;
        if (result.status === 'confirmed' && prepared?.positionResidualCapture) {
          if (!this.residualManager || prepared.signature !== result.signature) throw new Error('Confirmed position leftovers require the exact pending receipt and wallet coordinator.');
          await this.residualManager.confirmed({ intent: prepared.positionResidualCapture, signature: result.signature });
        }
        this.state.pending = null;
        if (result.status === 'confirmed') {
          this.applySuccess(result);
          this.state.consecutiveFailures = 0;
        } else if (result.status === 'canceled' && result.preflightRejected === true && result.submitted === false &&
          result.error === 'PREFLIGHT_REJECTED' && result.feeLamports === 0n) {
          this.state.lastUnsentCancellation = { signature: result.signature, at: new Date().toISOString(), reason: 'PREFLIGHT_REJECTED' };
        } else {
          this.state.lastFailure = { signature: result.signature, at: new Date().toISOString() };
        }
        try { this.journal.save(this.state); }
        catch (error) {
          // The executor treats persistence failure after submission as unknown.
          // Keep the in-memory barrier too, so this process must reconcile before
          // another transaction even if it does not restart immediately.
          this.state.pending = prepared;
          throw error;
        }
      },
    });
  }

  applySuccess(result) {
    if (result.kind === 'rebalance' && result.stepIndex === result.totalSteps - 1) {
      const residualIntent = result.positionResidualCapture ?? this.currentPlan?.positionResidualIntent;
      if (residualIntent && (BigInt(residualIntent.usedXRaw) > 0n || BigInt(residualIntent.usedYRaw) > 0n)) {
        this.state.lastLeftoverReinvestment = { xRaw: residualIntent.usedXRaw, yRaw: residualIntent.usedYRaw,
          signature: result.signature, at: new Date().toISOString() };
      }
      const compoundReceipt = result.totalSteps === 1
        ? result.compoundReceipt ?? (this.canonical ? compoundReceiptMetadata(this.currentPlan) : null) : null;
      if (compoundReceipt) {
        this.state.lastCompound = { ...compoundReceipt, signature: result.signature, at: new Date().toISOString() };
        try {
          this.logger({ event: 'fees_compounded', position: result.positionAddress, ...this.state.lastCompound,
            message: compoundReceipt.strategyVersion === 8
              ? 'Both earned fee assets were claimed. Compatible amounts were deposited using Spot; remaining own credits stay queued without swaps.'
              : 'Both earned fee assets were included in this confirmed reinvestment. Small swap and rounding leftovers may remain in the wallet.' });
        } catch { /* Receipt logging must not interrupt confirmation persistence. */ }
      }
      const requestId = result.manualActiveRequestId ?? this.currentPlan?.manualActiveRequestId;
      if (requestId) this.state.lastManualActive = { requestId, signature: result.signature, at: new Date().toISOString() };
      const mode = result.activeModeId ? result : this.currentPlan?.activeFollow ? this.currentPlan : null;
      if (mode) this.state.lastActiveFollow = { modeId: mode.activeModeId, revision: mode.activeModeRevision,
        portfolioFingerprint: mode.activeModePortfolioFingerprint, signature: result.signature, at: new Date().toISOString(), ...activeEqualMetadata(mode), ...activeRecycleMetadata(mode) };
      const edge = result.edgeModeId ? { ...(this.currentPlan?.edgeModeId === result.edgeModeId ? this.currentPlan : {}), ...result,
        edgeWidth: result.edgeWidth ?? (this.currentPlan?.edgeModeId === result.edgeModeId ? this.currentPlan.edgeWidth : undefined) }
        : this.currentPlan?.edgeFollow ? this.currentPlan : null;
      if (edge) {
        if (!isEdgeBinWidth(edge.edgeWidth)) throw new Error('The confirmed edge-range receipt is missing its authorized bin width. Preserve the pending receipt for reconciliation.');
        this.state.lastEdgeFollow = { modeId: edge.edgeModeId, revision: edge.edgeModeRevision,
          portfolioFingerprint: edge.edgeModePortfolioFingerprint, width: edge.edgeWidth,
          ...([2, 3, 4].includes(edge.strategyVersion) ? { strategyVersion: edge.strategyVersion, distribution: edge.distribution, movement: edge.movement, edgeAction: edge.edgeAction,
            ...(edge.strategyVersion === 4 ? { targetPolicy: edge.targetPolicy } : {}) } : {}),
          signature: result.signature, at: new Date().toISOString() };
      }
    }
    if (result.kind === 'rebalance' && result.stepIndex === result.totalSteps - 1 &&
        (result.walletFundingActivated === true || this.currentPlan?.fundingMode === 'wallet')) {
      this.state.walletFundingActivated = true;
      const returned = result.returnedToWallet ?? this.currentPlan?.returnedToWallet;
      if (returned) {
        this.state.lastReturnedToWallet = { ...returned, signature: result.signature, at: new Date().toISOString() };
        this.logger({ event: 'position_tokens_held_in_wallet', position: result.positionAddress, signature: result.signature,
          ...returned, message: this.config.positionResidualTracking === true
            ? 'Confirmed own-position leftovers are tracked for the next rebalance or fee compounding.'
            : 'Unused position tokens were returned to the wallet. They are held there and are not authorized for automatic redeposit.' });
      }
    }
    if (result.kind === 'create' && result.stepIndex === result.totalSteps - 1) {
      this.state.positionAddress = result.positionAddress;
      this.state.phase = 'ready';
      this.state.nextSide = null;
      this.state.newPositionAddress = null;
      if (result.bootstrap === true || this.currentPlan?.bootstrap === true) this.state.walletFundingActivated = false;
    }
    if (result.kind === 'close' && result.stepIndex === result.totalSteps - 1) {
      this.state.positionAddress = null;
      this.state.phase = 'creating';
    }
    this.state.lastConfirmedSignature = result.signature;
  }

  normalFundedLimit() {
    return this.canonical && this.positionsOnly && this.manageExistingOnly && this.useWalletFunds && this.twoSided ? 100 : 5;
  }

  pause(reason) {
    this.state.pausedReason = reason;
    if (this.live) this.journal.save(this.state);
    throw new Error(reason);
  }

  assertExistingPositionScope() {
    if (!this.manageExistingOnly && this.isDefaultPool && !this.positionsOnly) return;
    if (this.isBootstrapping()) {
      const pending = this.state.pending;
      if (!['ready', 'creating'].includes(this.state.phase) || this.state.nextSide ||
          (this.state.phase === 'ready' && (this.state.newPositionAddress || pending)) ||
          (pending && (pending.kind !== 'create' || pending.bootstrap !== true ||
            pending.positionAddress !== this.state.newPositionAddress))) {
        this.pause('Bootstrap recovery does not match the staged creation. Inspect it before restarting.');
      }
      return;
    }
    if (this.config.executionMode !== 'rebalance' || this.config.initialDepositLamports !== undefined) {
      this.pause('Existing-position-only management requires native rebalance mode without an initial deposit override.');
    }
    const selected = this.config.positionAddress || this.state.positionAddress;
    if (!selected) this.pause('Existing-position-only management requires an explicit existing position. No new position will be created.');
    if (this.config.positionAddress && this.state.positionAddress && this.config.positionAddress !== this.state.positionAddress) {
      this.pause('The tracked position differs from the requested existing position. Manual approval is required.');
    }
    if (this.state.phase !== 'ready' || this.state.newPositionAddress || this.state.nextSide) {
      this.pause('Existing-position-only management cannot continue a creation or closure. Manual approval is required.');
    }
    if (this.state.pending && (this.state.pending.kind !== 'rebalance' || this.state.pending.positionAddress !== selected)) {
      this.pause('Existing-position-only management can reconcile only a rebalance of the selected position. Manual approval is required.');
    }
  }

  isBootstrapping() {
    return this.bootstrapWhenMissing && !this.config.positionAddress && !this.state.positionAddress;
  }

  legacyCreateSide(side) {
    if (!this.isDefaultPool) this.pause('Create the position manually in the selected pool, then select its address.');
    return side === 'X' ? 'SOL' : side === 'Y' ? 'USDC' : side;
  }

  assertSnapshotPool(snapshot) {
    if (this.canonical && snapshot.poolAddress !== this.pool.address) {
      this.pause('The refreshed position does not belong to the selected pool. Nothing will be submitted.');
    }
    if (Number.isSafeInteger(snapshot.activeBin)) this.lastObservedActiveBin = snapshot.activeBin;
  }

  async feePolicy(position, snapshot) {
    if (!this.manageFees) return { compoundFees: false };
    if (!this.canonical) {
      return { compoundFees: this.compoundThresholdUsdcMicro !== undefined && shouldClaimFees({
        feeSolLamports: rawAmount(position.feeXRaw, 'Unclaimed SOL fees'),
        feeUsdcMicro: 0n,
        activePriceQ64: rawAmount(snapshot.activePriceQ64Raw, 'Active raw Q64 price'),
        thresholdUsdcMicro: this.compoundThresholdUsdcMicro,
      }) };
    }
    if (this.compoundThresholdUsdcMicro === undefined) return { compoundFees: false };
    if (this.pool.tokenX !== NATIVE_SOL_MINT && this.pool.tokenY !== NATIVE_SOL_MINT) return { compoundFees: false };
    const feeXRaw = rawAmount(position.feeXRaw, 'Unclaimed token X fees');
    const feeYRaw = rawAmount(position.feeYRaw, 'Unclaimed token Y fees');
    if ((this.pool.tokenX === NATIVE_SOL_MINT ? feeXRaw : feeYRaw) === 0n) return { compoundFees: false };
    let usdValuation;
    try {
      usdValuation = await this.usdValuationReader({ connection: this.connection, pool: this.pool,
        activePriceQ64Raw: snapshot.activePriceQ64Raw });
      if (usdValuation?.available === true) {
        assertUsdValuation(usdValuation, { pool: this.pool, activePriceQ64Raw: snapshot.activePriceQ64Raw });
        this.lastUnavailableFeePool = null;
        return { usdValuation, compoundFees: shouldClaimNativeSolFees({
          pool: this.pool, feeXRaw, feeYRaw,
          valuation: usdValuation, thresholdUsdMicro: this.compoundThresholdUsdcMicro,
        }) };
      }
    } catch { usdValuation = { available: false, reason: 'USD valuation could not be verified.' }; }
    if (this.lastUnavailableFeePool !== this.pool.address) {
      this.logger({ event: 'fee_valuation_unavailable', message: 'LP fees remain unclaimed until a reliable USD valuation is available.' });
      this.lastUnavailableFeePool = this.pool.address;
    }
    return { compoundFees: false, usdValuation };
  }

  async activeCombinedFeePolicy(position, snapshot) {
    if (!this.manageFees) return { compoundFees: false };
    const feeXRaw = rawAmount(position.feeXRaw, 'Unclaimed token X fees');
    const feeYRaw = rawAmount(position.feeYRaw, 'Unclaimed token Y fees');
    if (feeXRaw + feeYRaw === 0n) return { compoundFees: false };
    let usdValuation;
    try {
      usdValuation = await this.usdValuationReader({ connection: this.connection, pool: this.pool,
        activePriceQ64Raw: snapshot.activePriceQ64Raw });
      assertUsdValuation(usdValuation, { pool: this.pool, activePriceQ64Raw: snapshot.activePriceQ64Raw });
      this.lastUnavailableFeePool = null;
      return { usdValuation, compoundFees: shouldClaimCombinedFees({ feeXRaw, feeYRaw, valuation: usdValuation }) };
    } catch { usdValuation = { available: false, reason: 'A fresh combined fee valuation could not be verified.' }; }
    if (this.lastUnavailableFeePool !== this.pool.address) {
      this.logger({ event: 'fee_valuation_unavailable', message: 'LP fees remain unclaimed until a reliable USD valuation is available.' });
      this.lastUnavailableFeePool = this.pool.address;
    }
    return { compoundFees: false, usdValuation };
  }

  holdActiveFundedPosition(position, activeBin) {
    const reason = 'active_funded_bin';
    const key = `${activeBin}:${position.address}:${reason}`;
    if (key !== this.lastHold) this.logger({ event: 'hold', activeBin, position: position.address, reason,
      message: this.manageFees
        ? 'This funded bin is trading. Principal stays in place; eligible fees can compound separately without moving it.'
        : 'This funded bin is trading. Principal stays in place and fees remain unclaimed.' });
    this.lastHold = key;
  }

  readActiveMode() {
    const positionAddress = this.config.positionAddress || this.state.positionAddress;
    const mode = this.activeModeReader(this.config, positionAddress);
    if (mode === null || mode === undefined) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(mode.id) ||
        !Number.isSafeInteger(mode.revision) || mode.revision < 1 || typeof mode.enabled !== 'boolean' ||
        mode.owner !== new PublicKey(this.owner).toBase58() || mode.positionAddress !== positionAddress ||
        mode.poolAddress !== this.pool.address || mode.placement !== 'active-range' || !/^[0-9a-f]{64}$/.test(mode.portfolioFingerprint)) {
      throw new Error('Active-follow authorization does not match the selected wallet, pool and position.');
    }
    const equalPolicy = [5, 6].includes(mode.strategyVersion) && mode.distribution === 'equal-value' && mode.activeConversionPolicy === 'full' &&
      mode.feeReinvestmentPolicy === undefined && mode.combinedFeeThresholdUsdMicro === undefined &&
      (mode.strategyVersion !== 6 || mode.movement === 'minimal-shift' && mode.targetPolicy === 'post-swap-edge');
    const recyclePolicy = [7, 8].includes(mode.strategyVersion) && mode.distribution === 'spot' && mode.activeConversionPolicy === 'recycled-only' &&
      mode.movement === 'bin-recycle' && mode.targetPolicy === 'one-bin-step' && mode.feeDistribution === 'spot' &&
      (mode.strategyVersion === 8 ? mode.feeReinvestmentPolicy === 'no-swap-compatible' && mode.combinedFeeThresholdUsdMicro === '20000000'
        : mode.feeReinvestmentPolicy === undefined && mode.combinedFeeThresholdUsdMicro === undefined);
    if (mode.strategyVersion !== undefined && !equalPolicy && !recyclePolicy) {
      throw new Error('Active-follow equality policy does not match its selected authorization.');
    }
    return mode;
  }

  authorizeActiveMode(snapshot, mode) {
    this.activeModeAuthorization = { ...mode, expectedActiveBin: snapshot.activeBin,
      sourceActivePriceQ64Raw: snapshot.activePriceQ64Raw };
    this.activeModeCheck = () => {
      const latest = this.readActiveMode();
      if (!latest?.enabled || latest.id !== mode.id || latest.revision !== mode.revision || latest.portfolioFingerprint !== mode.portfolioFingerprint || latest.strategyVersion !== mode.strategyVersion ||
          latest.movement !== mode.movement || latest.targetPolicy !== mode.targetPolicy || latest.feeDistribution !== mode.feeDistribution ||
          latest.feeReinvestmentPolicy !== mode.feeReinvestmentPolicy || latest.combinedFeeThresholdUsdMicro !== mode.combinedFeeThresholdUsdMicro) {
        throw Object.assign(new Error('Active-follow mode changed before submission. The unsigned plan was canceled.'), { code: 'ACTIVE_MODE_CHANGED' });
      }
      return true;
    };
  }

  readEdgeMode() {
    const positionAddress = this.config.positionAddress || this.state.positionAddress;
    const mode = this.edgeModeReader(this.config, positionAddress);
    if (mode === null || mode === undefined) return null;
    if (typeof mode.enabled !== 'boolean') throw new Error('Edge-range enabled must be a boolean.');
    validateEdgeRangeAuthorization({ ...mode, enabled: true }, { owner: new PublicKey(this.owner).toBase58(),
      poolAddress: this.pool.address, positionAddress });
    return mode;
  }

  authorizeEdgeMode(snapshot, mode) {
    validateEdgeRangeAuthorization(mode, { owner: new PublicKey(this.owner).toBase58(), poolAddress: this.pool.address,
      positionAddress: this.config.positionAddress || this.state.positionAddress });
    this.edgeModeAuthorization = { ...mode, expectedActiveBin: snapshot.activeBin,
      sourceActivePriceQ64Raw: rawAmount(snapshot.activePriceQ64Raw, 'Authorized equal-value source price').toString() };
    this.edgeModeCheck = () => {
      let latest;
      try { latest = this.readEdgeMode(); } catch { /* A changed or invalid authorization cancels an unsigned plan. */ }
      if (!latest?.enabled || latest.id !== mode.id || latest.revision !== mode.revision ||
          latest.portfolioFingerprint !== mode.portfolioFingerprint || latest.width !== mode.width ||
          latest.conversionPolicy !== mode.conversionPolicy || latest.strategyVersion !== 4 ||
          latest.targetPolicy !== 'post-swap-center' || latest.distribution !== mode.distribution || latest.movement !== mode.movement) {
        throw Object.assign(new Error('Edge-range mode changed before submission. The unsigned plan was canceled.'), { code: 'EDGE_MODE_CHANGED' });
      }
      return true;
    };
  }

  clearEdgePreparation(emit = false) {
    const prior = this.edgePreparation;
    this.edgePreparation = null;
    if (prior) this.lastHold = null;
    if (emit && prior) this.logger({ event: 'edge_range_preparation_cleared', position: prior.positionAddress,
      message: 'Price left the preparation zone; monitoring the current range.' });
    return Boolean(prior);
  }

  /** Warm reusable public details only; every financial plan still starts fresh at its trigger. */
  async prepareEdgeRange(position, snapshot, mode) {
    if (this.config.stopRequestFile && fs.existsSync(this.config.stopRequestFile)) {
      this.clearEdgePreparation();
      throw Object.assign(new Error('Stop requested before early preparation.'), { code: 'STOP_REQUESTED' });
    }
    const readiness = edgeRangeReadiness({ activeBin: snapshot.activeBin, fundedBinIds: position.fundedBinIds, width: mode.width });
    if (!readiness.prepare || typeof this.adapter.prepareEdgeRange !== 'function') return this.clearEdgePreparation(true);
    const now = this.edgePreparationClock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('The preparation clock is invalid.');
    const key = JSON.stringify([new PublicKey(this.owner).toBase58(), this.pool.address, position.address,
      mode.id, mode.revision, mode.portfolioFingerprint, mode.width, position.allocatedMinBinId,
      position.allocatedMaxBinId, [...position.fundedBinIds].sort((a, b) => a - b), readiness.side]);
    if (this.edgePreparation?.key === key && now >= this.edgePreparation.at && now - this.edgePreparation.at < 30_000) return true;
    this.clearEdgePreparation();
    this.authorizeEdgeMode(snapshot, mode);
    const authorized = this.edgeModeCheck;
    const check = () => {
      if (this.config.stopRequestFile && fs.existsSync(this.config.stopRequestFile)) {
        throw Object.assign(new Error('Stop requested during early preparation.'), { code: 'STOP_REQUESTED' });
      }
      if (this.state.pending || this.state.pausedReason) {
        throw Object.assign(new Error('Position state changed during early preparation.'), { code: 'EDGE_MODE_CHANGED' });
      }
      return authorized();
    };
    const metadata = { position: position.address, edgeModeId: mode.id, edgeModeRevision: mode.revision,
      edgeWidth: mode.width, prepareBinId: readiness.prepareBinId, triggerBinId: readiness.triggerBinId, side: readiness.side };
    try {
      check();
      const result = await this.adapter.prepareEdgeRange({ position, edgeModeAuthorization: mode,
        triggerBinId: readiness.triggerBinId, side: readiness.side, assertEdgeModeAuthorized: check });
      check();
      if (result?.prepared !== true) throw new Error('Early preparation was unavailable.');
      this.edgePreparation = { key, at: now, positionAddress: position.address, status: 'prepared' };
      this.logger({ event: 'edge_range_prepared', ...metadata,
        message: 'Account details prepared one bin before the outer 20% boundary. Final amounts and safety checks refresh at the edge.' });
    } catch (error) {
      if (['EDGE_MODE_CHANGED', 'STOP_REQUESTED'].includes(error?.code) || error?.signature ||
          error?.status === 'failed' || this.state.pending || this.state.pausedReason) {
        this.clearEdgePreparation();
        throw error;
      }
      this.edgePreparation = { key, at: now, positionAddress: position.address, status: 'waiting' };
      // Respect the shared transport cooldown without counting an advisory read
      // as a funded execution failure. Other preparation errors defer this warmup.
      if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
      this.logger({ event: 'edge_range_preparation_wait', ...metadata,
        message: 'Early preparation is unavailable; monitoring continues with fresh checks at the edge.' });
    }
    return true;
  }

  async compoundFeesOnly(position, snapshot, usdValuation, mode = null, edgeMode = null) {
    if (!this.manageFees) return false;
    try {
      if (!this.canonical || typeof this.adapter.buildFeeOnlyCompound !== 'function' ||
          !(edgeMode ? denseEdgeLayout(position, edgeMode.width) : tightFundedLayout(position, this.normalFundedLimit()))) {
        throw Object.assign(new Error('Fee-only compounding is unavailable for this existing layout; fees remain unclaimed.'), { code: 'COMPOUND_WAIT' });
      }
      this.feeOnlyAuthorization = { positionAddress: position.address, minBinId: position.minBinId, maxBinId: position.maxBinId,
        fundedBinIds: [...position.fundedBinIds].sort((a, b) => a - b), expectedActiveBin: snapshot.activeBin,
        claimedFeeXRaw: rawAmount(position.feeXRaw, 'Unclaimed token X fees'),
        claimedFeeYRaw: rawAmount(position.feeYRaw, 'Unclaimed token Y fees'), activeFollow: mode !== null, edgeFollow: edgeMode !== null };
      if (mode) this.authorizeActiveMode(snapshot, mode);
      if (edgeMode) this.authorizeEdgeMode(snapshot, edgeMode);
      const balances = await this.balanceReader(this.connection, this.owner, this.pool);
      this.walletFundingAuthorization = { maxWalletXRaw: 0n, maxWalletYRaw: 0n, compoundFees: true, usdValuation };
      const plan = await this.adapter.buildFeeOnlyCompound({ position, width: edgeMode?.width ?? this.config.width, usdValuation,
        nativeWalletLamports: rawAmount(balances.nativeLamports, 'Native SOL balance'),
        walletXRaw: rawAmount(balances.xRaw, 'Token X wallet balance'), walletYRaw: rawAmount(balances.yRaw, 'Token Y wallet balance'),
        activeModeAuthorization: mode, edgeModeAuthorization: edgeMode,
        ...(edgeMode ? { assertEdgeModeAuthorized: this.edgeModeCheck } : {}) });
      if (mode) plan.assertActiveModeAuthorized = this.activeModeCheck;
      if (edgeMode) plan.assertEdgeModeAuthorized = this.edgeModeCheck;
      if (plan.compoundOnly !== true) this.pause('The adapter did not return an explicitly principal-preserving fee-only plan.');
      await this.execute(plan);
      this.lastCompoundWait = null;
      return true;
    } catch (error) {
      if (error?.code !== 'COMPOUND_WAIT') throw error;
      const message = redactError(error, this.config).slice(0, 500);
      const key = `${position.address}:${snapshot.activeBin}:${message}`;
      if (key !== this.lastCompoundWait) this.logger({ event: 'fee_compound_wait', position: position.address,
        activeBin: snapshot.activeBin, message });
      this.lastCompoundWait = key;
      return false;
    }
  }

  async followActiveRange(position, snapshot, mode, target = null, feePolicy = null) {
    this.authorizeActiveMode(snapshot, mode);
    const { compoundFees, usdValuation } = feePolicy ?? await this.feePolicy(position, snapshot);
    const equal = [5, 6].includes(mode.strategyVersion), shift = mode.strategyVersion === 6;
    if (equal) {
      target ??= (shift ? equalActiveShiftWindowTarget : equalActiveWindowTarget)({ activeBin: snapshot.activeBin, fundedBinIds: position.fundedBinIds, width: this.config.width, compoundFees });
      if (!target.rebalance) throw new Error('Active equal-value management requires a current rebalance or fee action.');
      this.activeTargetAuthorization = { ...target, targetPolicy: shift ? 'post-swap-edge' : 'post-swap-center', fundedBinIds: [...target.fundedBinIds], claimsFees: compoundFees };
    }
    const source = equal ? snapshot.edgeSourceBalances : null;
    if (source && (source.owner !== new PublicKey(this.owner).toBase58() || source.poolAddress !== this.pool.address || source.positionAddress !== position.address)) this.pause('The coherent Active source wallet belongs to another selection.');
    const balances = source ?? await this.balanceReader(this.connection, this.owner, this.pool);
    const residual = equal ? await this.preparePositionResiduals(position, balances) : null;
    this.walletFundingAuthorization = { maxWalletXRaw: 0n, maxWalletYRaw: 0n, compoundFees, usdValuation };
    const plan = await this.adapter.buildActiveRangeRebalance({ position, width: this.config.width, activeModeAuthorization: mode,
      ...(equal ? { activeAction: target.action, targetRange: { minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: [...target.fundedBinIds], width: this.config.width },
        assertActiveModeAuthorized: this.activeModeCheck } : {}),
      ...(residual?.positionCarry ? { positionCarry: residual.positionCarry, assertPositionCarryAuthorized: residual.assertAuthorized } : {}),
      nativeWalletLamports: rawAmount(balances.nativeLamports, 'Native SOL balance'), walletXRaw: rawAmount(balances.xRaw, 'Token X wallet balance'),
      walletYRaw: rawAmount(balances.yRaw, 'Token Y wallet balance'), compoundFees, usdValuation });
    plan.assertActiveModeAuthorized = this.activeModeCheck;
    if (equal && residual) this.attachPositionResidualIntent(plan, residual);
    if (!plan.activeFollow || plan.fundingMode !== 'wallet' || (equal && plan.activeEqual !== true)) this.pause('The adapter did not return an explicitly authorized active-range plan.');
    if (equal && plan.claimsFees) await this.refreshEqualFeeValuation(plan, position);
    try { return await this.execute(plan); }
    catch (error) { if (error.code === 'RECREATE_REQUIRED') this.pause('Active-range management cannot close or replace the selected position.'); throw error; }
  }

  async followActiveRecycle(position, snapshot, mode, target, fees, preparedResidual = null) {
    this.authorizeActiveMode(snapshot, mode);
    this.activeTargetAuthorization = structuredClone(target);
    const source = snapshot.edgeSourceBalances;
    if (!source || source.owner !== new PublicKey(this.owner).toBase58() || source.poolAddress !== this.pool.address || source.positionAddress !== position.address) {
      this.pause('Active bin recycling requires a coherent source for the exact selected position and wallet.');
    }
    const compoundFees = target.action === 'compound_spot';
    const feeAction = compoundFees || target.action === 'reinvest_spot';
    const residual = preparedResidual ?? await this.preparePositionResiduals(position, source,
      { useCredits: mode.strategyVersion !== 8 || feeAction });
    this.walletFundingAuthorization = { maxWalletXRaw: 0n, maxWalletYRaw: 0n, compoundFees, usdValuation: fees.usdValuation };
    const plan = await this.adapter.buildActiveRangeRebalance({ position, width: this.config.width, activeModeAuthorization: mode,
      activeAction: target.action, targetRange: target, assertActiveModeAuthorized: this.activeModeCheck,
      nativeWalletLamports: rawAmount(source.nativeLamports, 'Native SOL balance'), walletXRaw: rawAmount(source.xRaw, 'Token X balance'),
      walletYRaw: rawAmount(source.yRaw, 'Token Y balance'), compoundFees, usdValuation: fees.usdValuation,
      ...(mode.strategyVersion === 8 ? { reinvestFees: target.action === 'reinvest_spot' } : {}),
      ...(residual?.positionCarry ? { positionCarry: residual.positionCarry, assertPositionCarryAuthorized: residual.assertAuthorized } : {}) });
    plan.assertActiveModeAuthorized = this.activeModeCheck;
    if (residual) this.attachPositionResidualIntent(plan, residual);
    if (compoundFees) await this.refreshEqualFeeValuation(plan, position);
    const result = await this.execute(plan);
    if (feeAction && this.live && !this.state.pending) this.activeSpotRetryAt = mode.strategyVersion === 8 ? Date.now() + 5000 : 0;
    if (this.live && !this.state.pending && !this.state.pausedReason && !(this.config.stopRequestFile && fs.existsSync(this.config.stopRequestFile))) {
      return { ...result, retry: { kind: 'active-recycle', reason: result?.status === 'confirmed' && !feeAction &&
        ['recycle_up', 'recycle_down'].includes(target.action) ? 'confirmed_endpoint_step' : 'fresh_position_check' } };
    }
    return result;
  }

  async preparePositionResiduals(position, balances, { useCredits = true } = {}) {
    if (!this.live || this.config.positionResidualTracking !== true) return null;
    if (!this.canonical || !this.positionsOnly || !this.residualManager) this.pause('Position leftover tracking requires the serialized wallet coordinator.');
    const reservation = await this.residualManager.prepare({ pool: this.pool, positionAddress: position.address, balances, config: this.config, journalState: this.state,
      useCredits: useCredits && this.manageFees });
    this.positionResidualReservation = reservation;
    return reservation;
  }

  attachPositionResidualIntent(plan, reservation) {
    plan.positionResidualTracking = true;
    plan.positionResidualIntent = structuredClone(reservation.intent);
  }

  assertPositionResidualPlan(plan) {
    const carryFields = ['positionCarry', 'authorizedPositionCreditsXRaw', 'authorizedPositionCreditsYRaw',
      'protectedWalletBalances', 'assertPositionCarryAuthorized'];
    const trackedEqual = this.live && this.config.positionResidualTracking === true && (plan.activeEqual === true || plan.edgeEqual === true || plan.activeRecycle === true);
    if (!trackedEqual && plan.positionResidualTracking !== true && carryFields.every(field => plan[field] === undefined)) return;
    const reservation = this.positionResidualReservation;
    if (!trackedEqual || !reservation || plan.positionResidualTracking !== true ||
        !isDeepStrictEqual(plan.positionResidualIntent, reservation.intent) || plan.positionAddress !== reservation.intent.positionAddress) {
      this.pause('The leftover reinvestment does not match this selected position’s verified reservation.');
    }
    if (!reservation.positionCarry) {
      if (carryFields.some(field => plan[field] !== undefined) || plan.positionCreditLedger?.positionCarry !== undefined) {
        this.pause('Unverified wallet balances cannot become position leftover credit.');
      }
      return;
    }
    if (!isDeepStrictEqual(plan.positionCarry, reservation.positionCarry) || plan.assertPositionCarryAuthorized !== reservation.assertAuthorized) {
      this.pause('The proposed leftover credit differs from the current position’s verified proceeds.');
    }
    for (const side of ['X', 'Y']) {
      if (rawAmount(plan[`authorizedPositionCredits${side}Raw`], `Own leftover ${side}`) !== BigInt(reservation.intent[`used${side}Raw`])) {
        this.pause('A leftover deposit exceeds its exact position credit.');
      }
      const baseline = plan.positionCreditLedger?.walletBaseline;
      const expected = side === this.pool.nativeSolSide ? 0n : BigInt(reservation.balances[`${side.toLowerCase()}Raw`]);
      if (!baseline || rawAmount(baseline[`${side.toLowerCase()}Raw`], 'Initial token wallet baseline') !== expected) {
        this.pause('The protected token balance differs from the coherent wallet source.');
      }
    }
    if (rawAmount(plan.positionCreditLedger?.walletBaseline?.nativeLamports, 'Initial native wallet baseline') !== BigInt(reservation.balances.nativeLamports)) {
      this.pause('The protected SOL balance differs from the coherent wallet source.');
    }
  }

  async followEdgeRange(position, snapshot, mode, target, feePolicy = null) {
    if (!this.canonical || !this.positionsOnly || !this.manageExistingOnly || !this.useWalletFunds || !this.twoSided ||
        typeof this.adapter.buildEdgeRangeRebalance !== 'function') {
      this.pause('Edge-range mode requires supported positions-only native management of this selected position.');
    }
    this.authorizeEdgeMode(snapshot, mode);
    const { compoundFees, usdValuation } = feePolicy ?? await this.feePolicy(position, snapshot);
    target ??= equalBinWindowTarget({ activeBin: snapshot.activeBin, fundedBinIds: position.fundedBinIds, width: mode.width, compoundFees });
    if (!target.rebalance || !['recenter', 'resize', 'compound_equal'].includes(target.action)) {
      throw new Error('The equal-value edge builder requires an explicit current window action.');
    }
    this.edgeTargetAuthorization = { ...target, fundedBinIds: [...target.fundedBinIds], claimsFees: compoundFees };
    const sourceBalances = snapshot.edgeSourceBalances;
    let balances;
    if (sourceBalances !== undefined) {
      if (sourceBalances.owner !== new PublicKey(this.owner).toBase58() || sourceBalances.poolAddress !== this.pool.address ||
          sourceBalances.positionAddress !== position.address) this.pause('The coherent edge source wallet belongs to another selection.');
      balances = { nativeLamports: rawAmount(sourceBalances.nativeLamports, 'Coherent native SOL balance'),
        xRaw: rawAmount(sourceBalances.xRaw, 'Coherent token X balance'), yRaw: rawAmount(sourceBalances.yRaw, 'Coherent token Y balance') };
    } else balances = await this.balanceReader(this.connection, this.owner, this.pool);
    const residual = await this.preparePositionResiduals(position, balances);
    this.walletFundingAuthorization = { maxWalletXRaw: 0n, maxWalletYRaw: 0n, compoundFees, usdValuation };
    const plan = await this.adapter.buildEdgeRangeRebalance({ position, width: mode.width, edgeModeAuthorization: mode,
      edgeAction: target.action, targetRange: { minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: [...target.fundedBinIds], width: mode.width },
      assertEdgeModeAuthorized: this.edgeModeCheck,
      ...(residual?.positionCarry ? { positionCarry: residual.positionCarry, assertPositionCarryAuthorized: residual.assertAuthorized } : {}),
      nativeWalletLamports: rawAmount(balances.nativeLamports, 'Native SOL balance'), walletXRaw: rawAmount(balances.xRaw, 'Token X wallet balance'),
      walletYRaw: rawAmount(balances.yRaw, 'Token Y wallet balance'), compoundFees, usdValuation });
    plan.assertEdgeModeAuthorized = this.edgeModeCheck;
    if (residual) this.attachPositionResidualIntent(plan, residual);
    if (plan.edgeFollow !== true || plan.fundingMode !== 'wallet') this.pause('The adapter did not return an explicitly authorized edge-range plan.');
    if (plan.edgeEqual === true && plan.claimsFees === true) await this.refreshEqualFeeValuation(plan, position);
    try { return await this.execute(plan); }
    catch (error) { if (error.code === 'RECREATE_REQUIRED') this.pause('Edge-range management cannot close or replace the selected position.'); throw error; }
  }

  async refreshEqualFeeValuation(plan, position) {
    const authorization = plan.activeEqual === true || plan.activeRecycle === true ? this.activeModeAuthorization : this.edgeModeAuthorization, proof = this.walletFundingAuthorization;
    const checkMode = plan.activeEqual === true || plan.activeRecycle === true ? this.activeModeCheck : this.edgeModeCheck;
    const stale = (message, replanReason = 'fee_quote_expired') => Object.assign(new Error(message), { code: 'STALE_PLAN', replanReason });
    if (!authorization || plan.positionAddress !== authorization.positionAddress || proof?.compoundFees !== true ||
        (!(plan.activeRecycle === true && plan.strategyVersion === 8) && this.compoundThresholdUsdcMicro === undefined) ||
        rawAmount(plan.claimedFeeXRaw, 'Equal-value claimed X fees') !== rawAmount(position.feeXRaw, 'Authorized own X fees') ||
        rawAmount(plan.claimedFeeYRaw, 'Equal-value claimed Y fees') !== rawAmount(position.feeYRaw, 'Authorized own Y fees')) {
      this.pause('The equal-value fee claim differs from its authorized selected-position fees.');
    }
    if (rawAmount(plan.activePriceQ64Raw, 'Equal-value source price').toString() !== authorization.sourceActivePriceQ64Raw) {
      throw stale('The equal-value fee source price changed during planning. Refresh and replan.', 'fee_quote_source_changed');
    }
    checkMode();
    let valuation, feeQuoteUsdMicro, solFeeQuoteUsdMicro;
    try {
      valuation = await this.usdValuationReader({ connection: this.connection, pool: this.pool,
        activePriceQ64Raw: authorization.sourceActivePriceQ64Raw });
      assertUsdValuation(valuation, { pool: this.pool, activePriceQ64Raw: authorization.sourceActivePriceQ64Raw });
      const fees = { pool: this.pool, feeXRaw: rawAmount(plan.claimedFeeXRaw, 'Claimed X fees'),
        feeYRaw: rawAmount(plan.claimedFeeYRaw, 'Claimed Y fees'), valuation };
      const combined = plan.activeRecycle === true && plan.strategyVersion === 8;
      if (!(combined ? shouldClaimCombinedFees(fees) : shouldClaimNativeSolFees({ ...fees, thresholdUsdMicro: this.compoundThresholdUsdcMicro }))) {
        throw stale(combined ? 'Combined earned fees no longer reach $20. Nothing was claimed.'
          : 'The refreshed SOL fee value no longer exceeds the configured threshold. Nothing was claimed.', 'fee_threshold_changed');
      }
      feeQuoteUsdMicro = quoteTokenFeesUsdMicro(fees); solFeeQuoteUsdMicro = quoteNativeSolFeesUsdMicro(fees);
    } catch (error) {
      if (error?.replanReason === 'fee_threshold_changed') throw error;
      throw stale(plan.activeRecycle === true && plan.strategyVersion === 8
        ? 'A fresh source-bound USD quote with combined fees of at least $20 is required before claiming.'
        : 'A fresh source-bound USD quote with SOL fees strictly above the configured threshold is required. Refresh and replan before claiming.');
    }
    checkMode();
    proof.usdValuation = valuation;
    Object.assign(plan, { usdValuation: valuation, feeQuoteUsdMicro, solFeeQuoteUsdMicro });
  }

  allowsBootstrapCreate(plan) {
    const intent = this.bootstrapCreationAuthorization;
    return this.isBootstrapping() && !this.state.pending && plan.bootstrap === true && plan.kind === 'create' &&
      plan.claimsFees === false && intent && plan.positionAddress === intent.positionAddress &&
      plan.side === intent.side && plan.minBinId === intent.minBinId && plan.maxBinId === intent.maxBinId &&
      plan.amountRaw === intent.amountRaw &&
      (this.live ? this.state.phase === 'creating' && this.state.newPositionAddress === intent.positionAddress :
        ['ready', 'creating'].includes(this.state.phase) && !this.state.newPositionAddress);
  }

  async recoverUnsubmittedBootstrap(plan, error) {
    if (!plan.bootstrap || !this.live || this.state.pending) return;
    if (error instanceof UncertainTransactionError) this.pause('Bootstrap submission outcome is unknown. Inspect the staged position before restarting.');
    if (error.signature || error.status === 'failed') return;
    // Keep the staged address until a later fresh read; avoid an immediate
    // extra request to a provider that has just rate-limited the transaction.
    if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) return;
    let snapshot;
    try { snapshot = await this.adapter.refresh({ positionAddress: plan.positionAddress, discover: false }); }
    catch (verificationError) {
      if (isRpcRateLimitError(verificationError) || isRpcUnavailableError(verificationError)) throw verificationError;
      this.pause('Could not verify the unsubmitted bootstrap account is absent. Inspect the staged creation before restarting.');
    }
    this.assertSnapshotPool(snapshot);
    if (snapshot.positions.some(position => position.address === plan.positionAddress)) {
      this.pause('The staged bootstrap account already exists. Inspect it manually; no close or replacement will be submitted.');
    }
    this.state.newPositionAddress = null;
    this.state.phase = 'ready';
    this.state.nextSide = null;
    this.journal.save(this.state);
    this.logger({ event: 'bootstrap_retry_ready', message: 'The unsubmitted staged account is absent. A fresh creation can be planned.' });
  }

  async reconcilePending() {
    const pending = this.state.pending;
    if (!pending) return true;
    if (!this.live) {
      this.logger({ event: 'pending_transaction_requires_live_reconciliation', signature: pending.signature });
      return false;
    }
    const response = await this.connection.getSignatureStatuses([pending.signature], { searchTransactionHistory: true });
    const status = readSignatureStatus(response);
    const confirmed = status && ['confirmed', 'finalized'].includes(status.confirmationStatus);
    if (confirmed && status.err) {
      this.state.pending = null;
      this.state.lastFailure = { signature: pending.signature, at: new Date().toISOString() };
      this.journal.save(this.state);
      this.logger({ event: 'recovered_failed_transaction', signature: pending.signature });
      return true;
    }
    if (confirmed) {
      if (pending.positionResidualCapture) {
        if (!this.residualManager) throw new Error('Pending position leftovers require the wallet coordinator before any further spending.');
        await this.residualManager.confirmed({ intent: pending.positionResidualCapture, signature: pending.signature });
      }
      this.applySuccess(pending);
      this.state.pending = null;
      this.state.consecutiveFailures = 0;
      this.journal.save(this.state);
      this.logger({ event: 'recovered_confirmed_transaction', signature: pending.signature });
      return true;
    }
    if (status) {
      this.logger({ event: 'awaiting_transaction_status', signature: pending.signature });
      return false;
    }
    const height = await this.connection.getBlockHeight('confirmed');
    if (height <= pending.lastValidBlockHeight) {
      this.logger({ event: 'awaiting_transaction_status', signature: pending.signature });
      return false;
    }
    // A missing historical signature alone is not proof the transaction failed.
    // Reconcile the precise position account before permitting any new action.
    const snapshot = await this.adapter.refresh({ positionAddress: pending.positionAddress, discover: false });
    this.assertSnapshotPool(snapshot);
    const position = snapshot.positions.find(p => p.address === pending.positionAddress);
    if (pending.positionResidualCapture) {
      if (!this.residualManager) throw new Error('Expired leftover spending requires the wallet coordinator before clearing its barrier.');
      await this.residualManager.expired({ intent: pending.positionResidualCapture });
    }
    if (pending.kind === 'create' && position?.hasLiquidity &&
        position.minBinId === pending.minBinId && position.maxBinId === pending.maxBinId) {
      // Actual funded state proves creation succeeded even if the pending packet
      // was one step of a larger setup/cleanup sequence.
      this.applySuccess({ ...pending, stepIndex: pending.totalSteps - 1 });
    } else if (pending.kind === 'create' && position?.hasLiquidity) {
      this.state.pausedReason = 'Expired creation has an unexpected funded range. Inspect it before resuming.';
      this.journal.save(this.state);
      throw new Error(this.state.pausedReason);
    } else if (pending.kind === 'create' && position && pending.bootstrap === true) {
      this.pause('The staged bootstrap position is empty. Inspect it manually; it will not be closed or replaced.');
    } else if (pending.kind === 'create' && position) {
      this.state.positionAddress = position.address;
      this.state.phase = 'closing';
      this.state.nextSide = pending.side;
    } else if (pending.kind === 'create' && !position) {
      this.state.newPositionAddress = null;
      if (pending.bootstrap === true) { this.state.phase = 'ready'; this.state.nextSide = null; }
    } else if (pending.kind === 'close' && !position) {
      this.state.positionAddress = null;
      this.state.phase = 'creating';
    } else if (pending.kind === 'close' && position) {
      // Expired packets cannot land later. Rebuild the remaining withdrawal/fee
      // claims from the actual account instead of replaying a stale close plan.
      this.state.phase = 'closing';
    } else if (pending.compoundOnly === true && position &&
      matchesFundedRange(position, pending.minBinId, pending.maxBinId, pending.fundedBinIds)) {
      // Before and after a fee-only claim the bin layout is identical. Expiry
      // permits a fresh plan from current fees; it cannot prove confirmation.
      this.state.phase = 'ready';
      this.logger({ event: 'expired_fee_compound_reconciled', signature: pending.signature,
        message: 'The fee-only packet expired without a confirmed receipt. Its unchanged layout is not proof of a claim; future plans use fresh on-chain fees.' });
    } else if ((([2, 3, 4].includes(pending.strategyVersion) && pending.edgeEqual === true) || ([5, 6].includes(pending.strategyVersion) && pending.activeEqual === true) || ([7, 8].includes(pending.strategyVersion) && pending.activeRecycle === true)) && position &&
      (matchesFundedRange(position, pending.minBinId, pending.maxBinId, pending.fundedBinIds) ||
       matchesFundedRange(position, pending.previousMinBinId, pending.previousMaxBinId, pending.previousFundedBinIds))) {
      this.state.phase = 'ready';
      this.logger({ event: pending.activeEqual === true ? 'expired_active_equal_reconciled' : 'expired_edge_equal_reconciled', signature: pending.signature,
        message: 'The atomic edge packet expired without a confirmed receipt. A matching window does not prove a swap or fee claim; future plans use fresh position amounts and fees.' });
    } else if (pending.kind === 'rebalance' && pending.compoundOnly !== true && position &&
      matchesFundedRange(position, pending.minBinId, pending.maxBinId, pending.fundedBinIds)) {
      this.state.lastConfirmedSignature = pending.signature;
    } else if (pending.kind === 'rebalance' && pending.compoundOnly !== true && position &&
      matchesFundedRange(position, pending.previousMinBinId, pending.previousMaxBinId, pending.previousFundedBinIds)) {
      this.state.phase = 'ready';
    } else {
      this.state.pausedReason = 'Transaction expired with an ambiguous position state. Inspect status before using --resume.';
      this.journal.save(this.state);
      throw new Error(this.state.pausedReason);
    }
    this.state.pending = null;
    this.journal.save(this.state);
    this.logger({ event: 'expired_transaction_reconciled', signature: pending.signature });
    return true;
  }

  async execute(plan) {
    if (!this.manageFees && (plan.claimsFees === true || plan.compoundOnly === true ||
        ['compound_spot', 'reinvest_spot'].includes(plan.activeAction) || plan.positionCarry != null)) {
      throw Object.assign(new Error('Automatic fee claiming and reinvestment are disabled; fees must remain unclaimed.'), { code: 'FEE_MANAGEMENT_DISABLED' });
    }
    this.assertPositionResidualPlan(plan);
    const bootstrapCreate = this.allowsBootstrapCreate(plan);
    if (plan.bootstrap && !bootstrapCreate) this.pause('The proposed creation does not match the explicit bootstrap authorization.');
    if (this.useWalletFunds && plan.fundingMode !== 'wallet' && !bootstrapCreate) this.pause('Wallet-funded management requires an explicitly wallet-funded native rebalance.');
    if (plan.fundingMode === 'wallet') this.assertWalletFundingPlan(plan);
    const claimsAllowed = plan.claimsFees === false ||
      (plan.claimsFees === true && this.useWalletFunds && plan.fundingMode === 'wallet');
    if ((this.manageExistingOnly || !this.isDefaultPool || this.positionsOnly) && !bootstrapCreate && (plan.kind !== 'rebalance' || !claimsAllowed ||
        plan.positionAddress !== (this.config.positionAddress || this.state.positionAddress) || this.state.pending)) {
      this.pause('Only an authorized native rebalance of the selected existing position is allowed. Manual approval is required.');
    }
    if (this.positionsOnly && plan.fundingMode === 'wallet') {
      delete plan.returnedToWallet;
      if (plan.edgeEqual === true || plan.activeEqual === true || plan.activeRecycle === true) {
        const budget = this.edgeCreditBudget;
        if (!budget || typeof budget !== 'object') this.pause('The equal-value position-credit ledger did not return a verified residual budget.');
        const xRaw = rawAmount(budget.residualXRaw, 'Verified own token X residual');
        const yRaw = rawAmount(budget.residualYRaw, 'Verified own token Y residual');
        if (xRaw > (1n << 64n) - 1n || yRaw > (1n << 64n) - 1n ||
            xRaw !== rawAmount(plan.withdrawnToWalletXRaw, 'Equal-value spendable token X return') ||
            yRaw !== rawAmount(plan.withdrawnToWalletYRaw, 'Equal-value spendable token Y return')) {
          this.pause('Equal-value returned amounts do not match the verified position-credit residuals.');
        }
        if (xRaw > 0n || yRaw > 0n) plan.returnedToWallet = { xRaw: xRaw.toString(), yRaw: yRaw.toString() };
      } else {
        const xRaw = rawAmount(plan.unselectedWithdrawnXRaw ?? 0n, 'Unused token X return');
        const yRaw = rawAmount(plan.unselectedWithdrawnYRaw ?? 0n, 'Unused token Y return');
        if (xRaw > 0n || yRaw > 0n) {
          if (xRaw > rawAmount(plan.withdrawnToWalletXRaw, 'Verified token X withdrawal') ||
              yRaw > rawAmount(plan.withdrawnToWalletYRaw, 'Verified token Y withdrawal') ||
              (xRaw > 0n && rawAmount(plan.grossTargetXRaw, 'Token X target') !== 0n) ||
              (yRaw > 0n && rawAmount(plan.grossTargetYRaw, 'Token Y target') !== 0n) ||
              xRaw > (1n << 64n) - 1n || yRaw > (1n << 64n) - 1n) {
            this.pause('Returned position-token amounts do not match the verified unselected withdrawals.');
          }
          const netX = rawAmount(plan.netWithdrawnToWalletXRaw ?? xRaw, 'Spendable token X return');
          const netY = rawAmount(plan.netWithdrawnToWalletYRaw ?? yRaw, 'Spendable token Y return');
          if ((xRaw > 0n && netX > xRaw) || (yRaw > 0n && netY > yRaw)) this.pause('Spendable returned tokens exceed the gross authorized withdrawals.');
          plan.returnedToWallet = { xRaw: (xRaw > 0n ? netX : 0n).toString(), yRaw: (yRaw > 0n ? netY : 0n).toString() };
        }
      }
    }
    this.currentPlan = plan;
    this.logger({ event: this.live ? 'execute' : 'simulate', kind: plan.kind, position: plan.positionAddress,
      side: plan.side, minBinId: plan.minBinId, maxBinId: plan.maxBinId, claimsFees: plan.claimsFees,
      compoundOnly: plan.compoundOnly === true,
      depositAmountRaw: plan.amountRaw, fundingMode: plan.fundingMode,
      authorizedWalletXRaw: plan.authorizedWalletXRaw, authorizedWalletYRaw: plan.authorizedWalletYRaw,
      feeQuoteUsdMicro: plan.feeQuoteUsdMicro, solFeeQuoteUsdMicro: plan.solFeeQuoteUsdMicro,
      transferFeeSettlements: plan.transferFeeSettlements,
      edgeFollow: plan.edgeFollow === true, edgeWidth: plan.edgeWidth,
      activeEqual: plan.activeEqual === true, activeWidth: plan.activeWidth, activeAction: plan.activeAction,
      activeRecycle: plan.activeRecycle === true,
      feeQuoteUsdcMicro: plan.feeQuoteUsdcMicro, bootstrap: plan.bootstrap === true,
      bootstrapHeadroomLamports: plan.bootstrapHeadroomLamports, transactionCount: plan.transactions.length });
    return this.executor.execute(plan);
  }

  assertEdgePlan(plan) {
    const mode = this.edgeModeAuthorization;
    const target = this.edgeTargetAuthorization;
    const proof = this.walletFundingAuthorization;
    const own = this.lastPosition;
    let executionTarget = null;
    try {
      if (target && own && Number.isSafeInteger(plan.expectedActiveBin)) executionTarget = resolveEqualExecutionTarget({
        sourceTarget: target, expectedActiveBin: plan.expectedActiveBin,
        sourceFundedMinBinId: own.minBinId, sourceFundedMaxBinId: own.maxBinId });
    } catch { /* Invalid or off-policy final placement is rejected below. */ }
    if (!this.canonical || !this.positionsOnly || !this.manageExistingOnly || !this.useWalletFunds || !this.twoSided ||
        !mode || plan.edgeFollow !== true || plan.placement !== 'edge-range' || plan.fundingMode !== 'wallet' ||
        plan.kind !== 'rebalance' || plan.positionAddress !== mode.positionAddress || !Array.isArray(plan.transactions) || plan.transactions.length !== 1 ||
        plan.edgeModeId !== mode.id || plan.edgeModeRevision !== mode.revision ||
        plan.edgeModePortfolioFingerprint !== mode.portfolioFingerprint || plan.edgeWidth !== mode.width ||
        !isEdgeBinWidth(plan.edgeWidth) || (plan.width !== undefined && plan.width !== mode.width) ||
        plan.conversionPolicy !== 'full' || plan.sourceActiveBin !== mode.expectedActiveBin ||
        rawAmount(plan.activePriceQ64Raw, 'Equal-value source price').toString() !== mode.sourceActivePriceQ64Raw ||
        plan.strategyVersion !== 4 || plan.targetPolicy !== 'post-swap-center' || plan.distribution !== 'equal-value' || plan.movement !== 'recenter' ||
        plan.edgeEqual !== true || !target || plan.edgeAction !== target.action || plan.compoundOnly !== undefined ||
        !executionTarget || plan.minBinId !== executionTarget.minBinId || plan.maxBinId !== executionTarget.maxBinId ||
        JSON.stringify(plan.fundedBinIds) !== JSON.stringify(executionTarget.fundedBinIds) || plan.claimsFees !== target.claimsFees ||
        !Number.isSafeInteger(plan.expectedActiveBin) ||
        (plan.expectedActiveBin < executionTarget.minBinId || plan.expectedActiveBin > executionTarget.maxBinId) ||
        (['recenter', 'resize'].includes(plan.edgeAction) && !isCenteredEdgeRange({ activeBin: plan.expectedActiveBin,
          minBinId: plan.minBinId, maxBinId: plan.maxBinId, width: mode.width })) ||
        plan.activeFollow === true || plan.activeModeId !== undefined || plan.activeModeRevision !== undefined ||
        plan.activeModePortfolioFingerprint !== undefined || plan.manualActive === true ||
        plan.manualActiveRequestId !== undefined || plan.manualActiveExpiresAtMs !== undefined ||
        plan.externalSwaps !== false || plan.allowsCompositionFee !== true ||
        plan.assertEdgeModeAuthorized !== this.edgeModeCheck || !denseEdgeLayout(plan, mode.width) ||
        !['X', 'Y', 'BOTH'].includes(plan.side) || !proof || proof.maxWalletXRaw !== 0n || proof.maxWalletYRaw !== 0n) {
      this.pause('The edge-range plan does not match the current selected-position authorization and exact funded width.');
    }
    const expected = plan.expectedSimulationPosition;
    if (assertSwapSlippageBps(plan.swapSlippageBps) !== this.edgeSwapSlippageBps) {
      this.pause('The edge swap tolerance does not match the configured authorization.');
    }
    const swap = plan.positionCreditLedger?.swap;
    if (swap) {
      const details = plan.swapDetails;
      const quote = rawAmount(details?.quotedOutputNetRaw, 'Edge swap quoted net output');
      const minimum = minimumNetSwapOutput(quote, this.edgeSwapSlippageBps);
      if (!details || details.swapSlippageBps !== this.edgeSwapSlippageBps ||
          rawAmount(details.minOutputNetRaw, 'Edge swap minimum net output') !== minimum ||
          rawAmount(swap.minOutRaw, 'Edge swap encoded minimum') !== minimum) {
        this.pause('The edge swap minimum must match its authorized net-output tolerance and position credits.');
      }
    } else if (plan.swapDetails != null) {
      this.pause('Edge swap metadata requires an encoded position-funded swap.');
    }
    if (!expected || expected.address !== plan.positionAddress || expected.owner !== new PublicKey(this.owner).toBase58() ||
        expected.poolAddress !== this.pool.address || JSON.stringify(expected.fundedBinIds) !== JSON.stringify(plan.fundedBinIds) ||
        typeof plan.validateSimulationPosition !== 'function' || !Array.isArray(plan.simulationStateAccounts) ||
        plan.simulationStateAccounts.length === 0 || typeof plan.validateSimulationState !== 'function' ||
        rawAmount(plan.finalEqualityPriceQ64Raw, 'Final equal-value raw price') === 0n) {
      this.pause('Edge-range management requires a verified final simulation of its exact selected position and funded bins.');
    }
    for (const field of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) {
      if (rawAmount(plan[field], `Edge-range ${field}`) !== 0n) this.pause('Edge-range management cannot deposit unrelated wallet capital.');
    }
    if (Object.hasOwn(plan, 'sourceFundedMinBinId') || Object.hasOwn(plan, 'sourceFundedMaxBinId')) {
      if (!own || plan.sourceFundedMinBinId !== own.minBinId || plan.sourceFundedMaxBinId !== own.maxBinId) {
        this.pause('The centered target does not match this selected position\'s actual funded source range.');
      }
    }
    if (['recycle', 'retain_active'].includes(plan.positionCreditLedger?.kind)) {
      const ledger = plan.positionCreditLedger;
      const sourceIds = [...(own?.fundedBinIds ?? [])].sort((a, b) => a - b);
      if (plan.edgeAction === 'resize' && (!own || sourceIds.length === mode.width || sourceIds.length < 2 ||
          sourceIds.length !== own.maxBinId - own.minBinId + 1 || sourceIds.some((id, index) => id !== own.minBinId + index))) {
        this.pause('An inactive resize must match this selected position\'s dense funded source and changed bin count.');
      }
      if (!own || plan.claimsFees !== false || ledger.sourceMinBinId !== own.minBinId || ledger.sourceMaxBinId !== own.maxBinId ||
          (ledger.kind === 'recycle' && (ledger.recycle?.minBinId !== own.minBinId || ledger.recycle?.maxBinId !== own.maxBinId)) ||
          (ledger.kind === 'retain_active' && (ledger.retainActiveBinId !== mode.expectedActiveBin ||
            plan.expectedActiveBin !== ledger.retainActiveBinId || !own.fundedBinIds.includes(ledger.retainActiveBinId) ||
            !plan.fundedBinIds.includes(ledger.retainActiveBinId)))) {
        this.pause('The recycled liquidity does not match this selected position\'s actual funded range.');
      }
    }
    if (Object.hasOwn(plan, 'sourceAllocatedMinBinId') || Object.hasOwn(plan, 'sourceAllocatedMaxBinId')) {
      if (!own || !Number.isSafeInteger(plan.sourceAllocatedMinBinId) || !Number.isSafeInteger(plan.sourceAllocatedMaxBinId) ||
          plan.sourceAllocatedMinBinId !== own.allocatedMinBinId || plan.sourceAllocatedMaxBinId !== own.allocatedMaxBinId ||
          plan.sourceAllocatedMinBinId > own.minBinId || plan.sourceAllocatedMaxBinId < own.maxBinId ||
          plan.sourceAllocatedMaxBinId - plan.sourceAllocatedMinBinId + 1 > 512) {
        this.pause('The historical bin accounts do not match the selected position\'s verified allocation.');
      }
    }
    if (!own || rawAmount(plan.claimedFeeXRaw, 'Edge-range claimed token X fees') !== (proof.compoundFees ? rawAmount(own.feeXRaw, 'Own token X fees') : 0n) ||
        rawAmount(plan.claimedFeeYRaw, 'Edge-range claimed token Y fees') !== (proof.compoundFees ? rawAmount(own.feeYRaw, 'Own token Y fees') : 0n) ||
        rawAmount(plan.grossAvailableXRaw, 'Edge-range original token X assets') !== rawAmount(own.amountXRaw, 'Own token X principal') + rawAmount(plan.claimedFeeXRaw, 'Edge-range token X fees') + rawAmount(plan.authorizedPositionCreditsXRaw ?? 0n, 'Own X leftovers') ||
        rawAmount(plan.grossAvailableYRaw, 'Edge-range original token Y assets') !== rawAmount(own.amountYRaw, 'Own token Y principal') + rawAmount(plan.claimedFeeYRaw, 'Edge-range token Y fees') + rawAmount(plan.authorizedPositionCreditsYRaw ?? 0n, 'Own Y leftovers')) {
      this.pause('Edge-range conversion may use only this position\'s original principal and its authorized own fees.');
    }
    this.edgeCreditBudget = this.positionCreditLedgerValidator(plan, { owner: new PublicKey(this.owner).toBase58(), poolAddress: this.pool.address, positionAddress: own.address });
    this.edgeModeCheck();
  }

  assertActiveEqualPlan(plan) {
    const mode = this.activeModeAuthorization, target = this.activeTargetAuthorization;
    const proof = this.walletFundingAuthorization, own = this.lastPosition;
    const shift = mode?.strategyVersion === 6;
    let executionTarget;
    try { if (target && own) executionTarget = (shift ? resolveActiveShiftExecutionTarget : resolveActiveEqualExecutionTarget)({ sourceTarget: target,
      expectedActiveBin: plan.expectedActiveBin, sourceFundedMinBinId: own.minBinId, sourceFundedMaxBinId: own.maxBinId }); } catch { }
    const forbidden = ['edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction', 'conversionPolicy',
      'manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs', 'compoundOnly', 'principalWithdrawalBps'];
    if (!this.canonical || !this.positionsOnly || !this.manageExistingOnly || !this.useWalletFunds || !this.twoSided || !own ||
        !mode || ![5, 6].includes(mode.strategyVersion) || plan.activeEqual !== true || plan.activeFollow !== true || plan.placement !== 'active-range' ||
        plan.kind !== 'rebalance' || plan.fundingMode !== 'wallet' || plan.positionAddress !== mode.positionAddress ||
        plan.activeModeId !== mode.id || plan.activeModeRevision !== mode.revision || plan.activeModePortfolioFingerprint !== mode.portfolioFingerprint ||
        plan.strategyVersion !== mode.strategyVersion || plan.distribution !== 'equal-value' || plan.movement !== (shift ? 'minimal-shift' : 'recenter') || plan.targetPolicy !== (shift ? 'post-swap-edge' : 'post-swap-center') ||
        plan.activeConversionPolicy !== 'full' || plan.activeWidth !== this.config.width || !isBinWidth(plan.activeWidth) ||
        (plan.width !== undefined && plan.width !== this.config.width) || !Array.isArray(plan.transactions) || plan.transactions.length !== 1 ||
        plan.sourceActiveBin !== mode.expectedActiveBin || !target || plan.activeAction !== target.action ||
        !executionTarget || plan.minBinId !== executionTarget.minBinId || plan.maxBinId !== executionTarget.maxBinId ||
        JSON.stringify(plan.fundedBinIds) !== JSON.stringify(executionTarget.fundedBinIds) || plan.claimsFees !== target.claimsFees ||
        plan.externalSwaps !== false || plan.allowsCompositionFee !== true || plan.assertActiveModeAuthorized !== this.activeModeCheck ||
        forbidden.some(field => plan[field] !== undefined) || !proof || proof.maxWalletXRaw !== 0n || proof.maxWalletYRaw !== 0n ||
        plan.claimsFees !== proof.compoundFees || !['X', 'Y', 'BOTH'].includes(plan.side)) {
      this.pause('The Active equal-value plan does not match its exact selected-position authorization.');
    }
    if (rawAmount(plan.activePriceQ64Raw, 'Active equal source price').toString() !== mode.sourceActivePriceQ64Raw ||
        plan.sourceFundedMinBinId !== own.minBinId || plan.sourceFundedMaxBinId !== own.maxBinId ||
        JSON.stringify(plan.sourceFundedBinIds) !== JSON.stringify(own.fundedBinIds) ||
        plan.sourceAllocatedMinBinId !== own.allocatedMinBinId || plan.sourceAllocatedMaxBinId !== own.allocatedMaxBinId) {
      this.pause('The Active equal-value source does not match this position’s verified price and allocation.');
    }
    if (!shift && plan.activeAction !== 'compound_equal' && !isCenteredActiveEqualRange({ activeBin: plan.expectedActiveBin,
      minBinId: plan.minBinId, maxBinId: plan.maxBinId, width: plan.activeWidth })) this.pause('Active equal-value rebalancing must center its post-conversion price.');
    const expected = plan.expectedSimulationPosition;
    if (!expected || expected.address !== own.address || expected.owner !== new PublicKey(this.owner).toBase58() || expected.poolAddress !== this.pool.address ||
        JSON.stringify(expected.fundedBinIds) !== JSON.stringify(plan.fundedBinIds) || typeof plan.validateSimulationPosition !== 'function' ||
        !Array.isArray(plan.simulationStateAccounts) || !plan.simulationStateAccounts.length || typeof plan.validateSimulationState !== 'function' ||
        rawAmount(plan.finalEqualityPriceQ64Raw, 'Active final equality price') === 0n) this.pause('Active equality requires a final on-chain state simulation of every funded bin.');
    for (const field of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) {
      if (rawAmount(plan[field], `Active equal ${field}`) !== 0n) this.pause('Active equal-value updates cannot add unrelated wallet capital.');
    }
    for (const side of ['X', 'Y']) {
      const claimed = rawAmount(plan[`claimedFee${side}Raw`], `Active claimed ${side} fees`);
      if (claimed !== (proof.compoundFees ? rawAmount(own[`fee${side}Raw`], `Own ${side} fees`) : 0n) ||
          rawAmount(plan[`grossAvailable${side}Raw`], `Active available ${side}`) !== rawAmount(own[`amount${side}Raw`], `Own ${side} principal`) + claimed + rawAmount(plan[`authorizedPositionCredits${side}Raw`] ?? 0n, `Own ${side} leftovers`)) {
        this.pause('Active equal-value conversion may use only this position’s principal and authorized earned fees.');
      }
    }
    if (assertSwapSlippageBps(plan.swapSlippageBps) !== this.edgeSwapSlippageBps) this.pause('Active swap tolerance differs from the configured net-output limit.');
    const swap = plan.positionCreditLedger?.swap;
    if (swap) {
      const details = plan.swapDetails, minimum = minimumNetSwapOutput(rawAmount(details?.quotedOutputNetRaw, 'Active quoted net output'), this.edgeSwapSlippageBps);
      if (details.swapSlippageBps !== this.edgeSwapSlippageBps || rawAmount(details.minOutputNetRaw, 'Active minimum net output') !== minimum ||
          rawAmount(swap.minOutRaw, 'Active encoded swap minimum') !== minimum) this.pause('Active conversion minimum differs from its authorized quote and position credits.');
    } else if (plan.swapDetails != null) this.pause('Active swap metadata requires an encoded own-position conversion.');
    if (plan.claimsFees) {
      if (this.compoundThresholdUsdcMicro === undefined) this.pause('LP-fee compounding is disabled.');
      try {
        assertUsdValuation(proof.usdValuation, { pool: this.pool, activePriceQ64Raw: plan.activePriceQ64Raw });
        assertUsdValuation(plan.usdValuation, { pool: this.pool, activePriceQ64Raw: plan.activePriceQ64Raw });
      } catch { throw Object.assign(new Error('A fresh source-bound USD fee quote is required before Active compounding.'), { code: 'STALE_PLAN', replanReason: 'fee_quote_expired' }); }
      if (proof.usdValuation.xUsdMicroPerRawQ64 !== plan.usdValuation.xUsdMicroPerRawQ64 || proof.usdValuation.yUsdMicroPerRawQ64 !== plan.usdValuation.yUsdMicroPerRawQ64 ||
          !shouldClaimNativeSolFees({ pool: this.pool, feeXRaw: rawAmount(plan.claimedFeeXRaw, 'Active X fees'), feeYRaw: rawAmount(plan.claimedFeeYRaw, 'Active SOL fees'),
            valuation: proof.usdValuation, thresholdUsdMicro: this.compoundThresholdUsdcMicro })) this.pause('Own SOL fees must strictly exceed the configured threshold before Active compounding.');
    }
    if (!['internal', 'external'].includes(plan.positionCreditLedger?.kind)) this.pause('Active equal-value updates require a full own-position withdrawal and verified deposit.');
    this.edgeCreditBudget = this.positionCreditLedgerValidator(plan, { owner: new PublicKey(this.owner).toBase58(), poolAddress: this.pool.address, positionAddress: own.address });
    this.activeModeCheck();
  }

  assertActiveRecyclePlan(plan) {
    const mode = this.activeModeAuthorization, target = this.activeTargetAuthorization;
    const own = this.lastPosition, proof = this.walletFundingAuthorization;
    const compound = target?.action === 'compound_spot';
    const feeAction = compound || target?.action === 'reinvest_spot';
    const combined = mode?.strategyVersion === 8;
    const forbidden = ['activeEqual', 'edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint',
      'edgeWidth', 'edgeAction', 'conversionPolicy', 'manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs', 'compoundOnly'];
    if (!this.canonical || !this.positionsOnly || !this.manageExistingOnly || !this.useWalletFunds || !this.twoSided || !own || !proof || !target ||
        !mode || ![7, 8].includes(mode.strategyVersion) || plan.activeRecycle !== true || plan.activeFollow !== true || plan.placement !== 'active-range' ||
        plan.kind !== 'rebalance' || plan.fundingMode !== 'wallet' || plan.positionAddress !== mode.positionAddress ||
        plan.activeModeId !== mode.id || plan.activeModeRevision !== mode.revision || plan.activeModePortfolioFingerprint !== mode.portfolioFingerprint ||
        plan.strategyVersion !== mode.strategyVersion || plan.distribution !== 'spot' || plan.movement !== 'bin-recycle' || plan.targetPolicy !== 'one-bin-step' ||
        plan.activeConversionPolicy !== 'recycled-only' || plan.feeDistribution !== 'spot' || plan.activeWidth !== this.config.width || !isBinWidth(plan.activeWidth) ||
        (combined ? plan.feeReinvestmentPolicy !== 'no-swap-compatible' || plan.combinedFeeThresholdUsdMicro !== '20000000'
          : plan.feeReinvestmentPolicy !== undefined || plan.combinedFeeThresholdUsdMicro !== undefined) ||
        forbidden.some(field => plan[field] !== undefined) || !Array.isArray(plan.transactions) || plan.transactions.length !== 1 ||
        plan.sourceActiveBin !== mode.expectedActiveBin || rawAmount(plan.activePriceQ64Raw, 'Active recycling source price').toString() !== mode.sourceActivePriceQ64Raw ||
        plan.activeAction !== target.action || plan.minBinId !== target.minBinId || plan.maxBinId !== target.maxBinId ||
        !isDeepStrictEqual(plan.fundedBinIds, target.fundedBinIds) || !isDeepStrictEqual(plan.sourceFundedBinIds, own.fundedBinIds) ||
        !isDeepStrictEqual(plan.retainedBinIds, target.retainedBinIds) || plan.outgoingBinId !== target.outgoingBinId || plan.newBinId !== target.newBinId ||
        plan.sourceFundedMinBinId !== own.minBinId || plan.sourceFundedMaxBinId !== own.maxBinId ||
        plan.sourceAllocatedMinBinId !== own.allocatedMinBinId || plan.sourceAllocatedMaxBinId !== own.allocatedMaxBinId ||
        plan.claimsFees !== compound || proof.compoundFees !== compound || proof.maxWalletXRaw !== 0n || proof.maxWalletYRaw !== 0n ||
        plan.assertActiveModeAuthorized !== this.activeModeCheck || plan.externalSwaps !== false || plan.allowsCompositionFee !== !(combined && feeAction)) {
      this.pause('The Active rotation must preserve this selected position, its untouched bins and its exact one-bin or Spot-fee action.');
    }
    if (!Number.isSafeInteger(plan.expectedActiveBin) ||
        (target.action === 'recycle_up' && (plan.sourceActiveBin <= own.maxBinId || plan.expectedActiveBin <= own.maxBinId)) ||
        (target.action === 'recycle_down' && (plan.sourceActiveBin >= own.minBinId || plan.expectedActiveBin >= own.minBinId))) {
      throw Object.assign(new Error('The active price reentered the original range. Refresh before recycling one endpoint.'), { code: 'STALE_PLAN' });
    }
    const records = own.sdkPosition?.positionData?.positionBinData;
    if (!Array.isArray(records)) this.pause('A fresh per-bin principal and liquidity-share source is required for untouched-bin management.');
    const retained = target.retainedBinIds.map(binId => {
      const record = records.find(bin => bin.binId === binId);
      return { binId, liquidityShareRaw: rawAmount(record?.positionLiquidity?.toString(), 'Retained bin liquidity share').toString() };
    });
    if (!isDeepStrictEqual(plan.retainedBinShares, retained)) this.pause('The retained-bin proof differs from the position’s actual liquidity shares.');
    const outgoing = feeAction ? null : records.find(bin => bin.binId === target.outgoingBinId);
    for (const side of ['X', 'Y']) {
      const principal = feeAction ? 0n : rawAmount(outgoing?.[`position${side}Amount`]?.toString(), 'Outgoing bin principal');
      const claimed = compound ? rawAmount(own[`fee${side}Raw`], 'Own pending LP fees') : 0n;
      if (rawAmount(plan[`principalWithdrawn${side}Raw`], 'Recycled principal') !== principal ||
          rawAmount(plan[`claimedFee${side}Raw`], 'Claimed fee source') !== claimed ||
          rawAmount(plan[`grossAvailable${side}Raw`], 'Own recycled and fee assets') !== principal + claimed + rawAmount(plan[`authorizedPositionCredits${side}Raw`] ?? 0n, 'Own leftover source')) {
        this.pause('Only the outgoing bin’s principal, eligible own fees and verified own leftovers may fund this action.');
      }
    }
    for (const field of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) {
      if (rawAmount(plan[field], 'Excluded wallet capital') !== 0n) this.pause('Active rotation cannot add unrelated wallet capital.');
    }
    const expected = plan.expectedSimulationPosition;
    if (!expected || expected.address !== own.address || expected.owner !== new PublicKey(this.owner).toBase58() || expected.poolAddress !== this.pool.address ||
        !isDeepStrictEqual(expected.fundedBinIds, target.fundedBinIds) || typeof plan.validateSimulationPosition !== 'function' ||
        !Array.isArray(plan.simulationStateAccounts) || !plan.simulationStateAccounts.length || typeof plan.validateSimulationState !== 'function') {
      this.pause('Final simulation must prove the selected bins, retained principal and Spot additions.');
    }
    if (assertSwapSlippageBps(plan.swapSlippageBps) !== this.edgeSwapSlippageBps) this.pause('Active conversion tolerance differs from the configured maximum.');
    const swap = plan.positionCreditLedger?.swap;
    if (combined && (feeAction && (swap != null || plan.swapDetails != null) || !feeAction &&
        (rawAmount(plan.authorizedPositionCreditsXRaw ?? 0n, 'Deferred X credit') !== 0n ||
         rawAmount(plan.authorizedPositionCreditsYRaw ?? 0n, 'Deferred Y credit') !== 0n || plan.positionCarry != null))) {
      this.pause('Deferred own credits may only be reinvested as unchanged assets through compatible Spot deposits.');
    }
    if (swap) {
      const details = plan.swapDetails, minimum = minimumNetSwapOutput(rawAmount(details?.quotedOutputNetRaw, 'Quoted own-fund output'), this.edgeSwapSlippageBps);
      if (details.swapSlippageBps !== this.edgeSwapSlippageBps || rawAmount(details.minOutputNetRaw, 'Minimum own-fund output') !== minimum ||
          rawAmount(swap.minOutRaw, 'Encoded conversion minimum') !== minimum) this.pause('The conversion exceeds its authorized net-output tolerance.');
    } else if (plan.swapDetails != null) this.pause('Active conversion metadata requires a matching encoded swap.');
    if (compound) {
      try {
        assertUsdValuation(proof.usdValuation, { pool: this.pool, activePriceQ64Raw: plan.activePriceQ64Raw });
        assertUsdValuation(plan.usdValuation, { pool: this.pool, activePriceQ64Raw: plan.activePriceQ64Raw });
      } catch { throw Object.assign(new Error('A fresh own-fee quote is required before Spot compounding.'), { code: 'STALE_PLAN', replanReason: 'fee_quote_expired' }); }
      if (proof.usdValuation.xUsdMicroPerRawQ64 !== plan.usdValuation.xUsdMicroPerRawQ64 || proof.usdValuation.yUsdMicroPerRawQ64 !== plan.usdValuation.yUsdMicroPerRawQ64 ||
          !(combined ? shouldClaimCombinedFees({ feeXRaw: rawAmount(plan.claimedFeeXRaw, 'Own X fees'), feeYRaw: rawAmount(plan.claimedFeeYRaw, 'Own Y fees'), valuation: proof.usdValuation })
            : shouldClaimNativeSolFees({ pool: this.pool, feeXRaw: rawAmount(plan.claimedFeeXRaw, 'Own X fees'), feeYRaw: rawAmount(plan.claimedFeeYRaw, 'Own Y fees'),
              valuation: proof.usdValuation, thresholdUsdMicro: this.compoundThresholdUsdcMicro }))) {
        this.pause(combined ? 'Combined own fees must reach $20 before claiming.' : 'Own SOL fees must strictly exceed the configured threshold before Spot compounding.');
      }
    }
    this.edgeCreditBudget = this.positionCreditLedgerValidator(plan, { owner: new PublicKey(this.owner).toBase58(), poolAddress: this.pool.address, positionAddress: own.address });
    this.activeModeCheck();
  }

  assertWalletFundingPlan(plan) {
    if (plan.activeRecycle === true) { this.assertActiveRecyclePlan(plan); return; }
    if (plan.activeEqual === true) { this.assertActiveEqualPlan(plan); return; }
    const proof = this.walletFundingAuthorization;
    const compoundOnly = plan.compoundOnly === true;
    const compoundAuthorization = this.feeOnlyAuthorization;
    const manual = plan.manualActive === true;
    const authorization = this.manualActiveAuthorization;
    const following = plan.activeFollow === true;
    const activeAuthorization = this.activeModeAuthorization;
    if (following && [5, 6, 7, 8].includes(activeAuthorization?.strategyVersion)) this.pause('The Active strategy requires its current verified position-management plan.');
    const edge = Boolean(this.edgeModeAuthorization) || plan.edgeFollow === true || ['edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'conversionPolicy']
      .some(field => plan[field] !== undefined);
    if (edge) this.assertEdgePlan(plan);
    if ((following || plan.activeModeId !== undefined) && (!following || manual || plan.manualActiveRequestId !== undefined || !activeAuthorization ||
        plan.activeModeId !== activeAuthorization.id || plan.activeModeRevision !== activeAuthorization.revision ||
        plan.activeModePortfolioFingerprint !== activeAuthorization.portfolioFingerprint || plan.expectedActiveBin !== activeAuthorization.expectedActiveBin ||
        plan.placement !== 'active-range' || plan.transactions?.length !== 1 || plan.allowsCompositionFee !== true || plan.externalSwaps !== false ||
        plan.assertActiveModeAuthorized !== this.activeModeCheck || !plan.fundedBinIds?.includes(plan.expectedActiveBin))) {
      this.pause('The active-range plan does not match the current persistent mode authorization.');
    }
    if (following) {
      const expected = plan.expectedSimulationPosition;
      if (!expected || expected.address !== plan.positionAddress || expected.owner !== new PublicKey(this.owner).toBase58() || expected.poolAddress !== this.pool.address ||
          JSON.stringify(expected.fundedBinIds) !== JSON.stringify(plan.fundedBinIds) || typeof plan.validateSimulationPosition !== 'function') {
        this.pause('Active-range management requires a verified final simulation of its exact funded bins.');
      }
      this.activeModeCheck();
    }
    if ((manual || plan.manualActiveRequestId !== undefined) && (!manual || !authorization ||
        plan.manualActiveRequestId !== authorization.id || plan.manualActiveExpiresAtMs !== authorization.expiresAtMs ||
        plan.transactions?.length !== 1 ||
        plan.expectedActiveBin !== authorization.expectedActiveBin ||
        plan.placement !== 'active' || plan.allowsCompositionFee !== true || plan.externalSwaps !== false ||
        plan.minBinId !== plan.expectedActiveBin || plan.maxBinId !== plan.expectedActiveBin ||
        !['X', 'Y'].includes(plan.side) || !Number.isSafeInteger(plan.expectedActiveBin))) {
      this.pause('The active-bin plan does not match the explicit manual authorization.');
    }
    if (manual) {
      const expected = plan.expectedSimulationPosition;
      if (!expected || expected.address !== plan.positionAddress || expected.owner !== new PublicKey(this.owner).toBase58() ||
          expected.poolAddress !== this.pool.address || !Array.isArray(expected.fundedBinIds) || expected.fundedBinIds.length !== 1 ||
          expected.fundedBinIds[0] !== plan.expectedActiveBin || typeof plan.validateSimulationPosition !== 'function') {
        this.pause('Manual active-bin execution requires a verified final simulation of the selected position.');
      }
      if (Date.now() >= authorization.expiresAtMs) throw Object.assign(new Error('The manual active-bin request expired before signing.'), { code: 'MANUAL_ACTIVE_EXPIRED' });
    }
    if (plan.claimsFees && this.compoundThresholdUsdcMicro === undefined) this.pause('LP-fee compounding is disabled. No fee claim will be submitted.');
    if (!this.useWalletFunds || !proof || plan.kind !== 'rebalance' ||
        plan.positionAddress !== (this.config.positionAddress || this.state.positionAddress) ||
        plan.claimsFees !== proof.compoundFees) {
      this.pause('The wallet-funded plan does not match the authorized existing-position action.');
    }
    const permittedSides = this.canonical ? ['X', 'Y', 'BOTH'] : ['SOL', 'USDC', 'BOTH'];
    const width = manual ? 1 : this.config.width;
    if (!edge && (width > 5 || (compoundOnly && plan.fundedBinIds?.length > 5))) {
      const expected = plan.expectedSimulationPosition;
      if (!this.canonical || !this.positionsOnly || !this.manageExistingOnly || !this.twoSided ||
          plan.transactions?.length !== 1 || plan.externalSwaps !== false || !expected ||
          expected.address !== plan.positionAddress || expected.owner !== new PublicKey(this.owner).toBase58() ||
          expected.poolAddress !== this.pool.address || JSON.stringify(expected.fundedBinIds) !== JSON.stringify(plan.fundedBinIds) ||
          typeof plan.validateSimulationPosition !== 'function') {
        this.pause('Wide normal ranges require one atomic positions-only update with an exact final funded-bin simulation.');
      }
      for (const field of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) {
        if (rawAmount(plan[field], `Wide range ${field}`) !== 0n) this.pause('Wide ranges cannot deposit unrelated wallet capital.');
      }
    }
    if (compoundOnly || compoundAuthorization || plan.principalWithdrawalBps !== undefined) {
      const expected = plan.expectedSimulationPosition;
      if (!compoundOnly || !compoundAuthorization || manual || plan.claimsFees !== true || plan.principalWithdrawalBps !== 0 ||
          plan.transactions?.length !== 1 || plan.externalSwaps !== false || following !== compoundAuthorization.activeFollow ||
          (plan.edgeFollow === true) !== (compoundAuthorization.edgeFollow === true) ||
          plan.allowsCompositionFee !== (compoundAuthorization.activeFollow || compoundAuthorization.edgeFollow === true) ||
          plan.positionAddress !== compoundAuthorization.positionAddress || plan.expectedActiveBin !== compoundAuthorization.expectedActiveBin ||
          plan.minBinId !== compoundAuthorization.minBinId || plan.maxBinId !== compoundAuthorization.maxBinId ||
          JSON.stringify(plan.fundedBinIds) !== JSON.stringify(compoundAuthorization.fundedBinIds) ||
          !(edge ? denseEdgeLayout(plan, this.edgeModeAuthorization.width) : tightFundedLayout(plan, this.normalFundedLimit())) ||
          !permittedSides.includes(plan.side) || !expected || expected.address !== plan.positionAddress ||
          expected.owner !== new PublicKey(this.owner).toBase58() || expected.poolAddress !== this.pool.address ||
          JSON.stringify(expected.fundedBinIds) !== JSON.stringify(compoundAuthorization.fundedBinIds) || typeof plan.validateSimulationPosition !== 'function') {
        this.pause('Fee-only compounding requires an explicitly authorized unchanged position layout and principal-preserving simulation.');
      }
      for (const field of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports',
        'withdrawnPrincipalXRaw', 'withdrawnPrincipalYRaw']) {
        if (rawAmount(plan[field], `Fee-only ${field}`) !== 0n) this.pause('Fee-only compounding cannot deposit unrelated wallet capital.');
      }
      const claimedX = rawAmount(plan.claimedFeeXRaw, 'Claimed token X fees');
      const claimedY = rawAmount(plan.claimedFeeYRaw, 'Claimed token Y fees');
      const depositX = rawAmount(plan.grossTargetXRaw, 'Fee-only token X deposit');
      const depositY = rawAmount(plan.grossTargetYRaw, 'Fee-only token Y deposit');
      const residualX = rawAmount(plan.withdrawnToWalletXRaw, 'Unused token X fees');
      const residualY = rawAmount(plan.withdrawnToWalletYRaw, 'Unused token Y fees');
      if (claimedX !== compoundAuthorization.claimedFeeXRaw || claimedY !== compoundAuthorization.claimedFeeYRaw ||
          depositX + residualX !== claimedX || depositY + residualY !== claimedY ||
          (claimedX > 0n && depositX === 0n) || (claimedY > 0n && depositY === 0n) || depositX + depositY === 0n) {
        this.pause('Fee-only deposits must use only the selected position\'s freshly quoted own trading fees.');
      }
    } else if (!edge && (!isBinWidth(width) || !tightFundedLayout(plan, width, true) || !permittedSides.includes(plan.side) ||
        (width === 1 && plan.side === 'BOTH') ||
        plan.maxBinId - plan.minBinId + 1 !== width + (!following && plan.side === 'BOTH' ? 1 : 0))) {
      this.pause('The funded rebalance must target the configured number of tight funded bins.');
    }
    const walletX = rawAmount(plan.authorizedWalletXRaw, 'Authorized token X funding');
    const walletY = rawAmount(plan.authorizedWalletYRaw, 'Authorized token Y funding');
    if (walletX > proof.maxWalletXRaw || walletY > proof.maxWalletYRaw) this.pause('The funded plan exceeds the observed authorized wallet balances.');
    const claimedX = rawAmount(plan.claimedFeeXRaw, 'Claimed token X fees');
    const claimedY = rawAmount(plan.claimedFeeYRaw, 'Claimed token Y fees');
    if (!plan.claimsFees && (claimedX !== 0n || claimedY !== 0n)) this.pause('A plan cannot include unclaimed fees below the compound threshold.');
    if (plan.claimsFees) {
      let exceedsThreshold;
      if (this.canonical) {
        try {
          assertUsdValuation(proof.usdValuation, { pool: this.pool, activePriceQ64Raw: plan.activePriceQ64Raw });
          assertUsdValuation(plan.usdValuation, { pool: this.pool, activePriceQ64Raw: plan.activePriceQ64Raw });
        } catch {
          const stale = new Error('A fresh USD valuation bound to this pool and price is required before claiming fees.');
          stale.code = 'STALE_PLAN';
          throw stale;
        }
        if (plan.usdValuation.xUsdMicroPerRawQ64 !== proof.usdValuation.xUsdMicroPerRawQ64 ||
            plan.usdValuation.yUsdMicroPerRawQ64 !== proof.usdValuation.yUsdMicroPerRawQ64) {
          this.pause('The fee valuation differs from the authorized USD quote. Nothing will be submitted.');
        }
        exceedsThreshold = shouldClaimNativeSolFees({ pool: this.pool, feeXRaw: claimedX, feeYRaw: claimedY,
          valuation: proof.usdValuation, thresholdUsdMicro: this.compoundThresholdUsdcMicro });
      } else {
        exceedsThreshold = shouldClaimFees({ feeSolLamports: claimedX, feeUsdcMicro: 0n,
          activePriceQ64: rawAmount(plan.activePriceQ64Raw, 'Active raw Q64 price'),
          thresholdUsdcMicro: this.compoundThresholdUsdcMicro });
      }
      if (!exceedsThreshold) this.pause('Unclaimed SOL LP fees do not exceed the compound threshold. Nothing will be claimed or submitted.');
    }
  }

  async fundExistingPosition(position, compoundFees, usdValuation) {
    const balances = await this.balanceReader(this.connection, this.owner, this.pool);
    const native = rawAmount(balances.nativeLamports, 'Native SOL balance');
    const xRaw = this.canonical ? rawAmount(balances.xRaw, 'Token X wallet balance') : native;
    const yRaw = this.canonical ? rawAmount(balances.yRaw, 'Token Y wallet balance') : rawAmount(balances.usdcRaw, 'USDC wallet balance');
    this.walletFundingAuthorization = {
      maxWalletXRaw: this.positionsOnly ? 0n : this.canonical && this.pool.tokenX !== NATIVE_SOL_MINT ? xRaw : native,
      maxWalletYRaw: this.positionsOnly ? 0n : this.canonical && this.pool.tokenY === NATIVE_SOL_MINT ? native : yRaw,
      compoundFees, usdValuation,
    };
    try {
      const request = this.canonical
        ? { position, walletXRaw: xRaw, walletYRaw: yRaw, nativeWalletLamports: native,
          compoundFees, width: this.config.width, usdValuation,
          ...(this.positionsOnly ? { maxNativeDepositLamports: 0n, maxWalletDepositXRaw: 0n, maxWalletDepositYRaw: 0n } : {}) }
        : { position, walletNativeLamports: native, walletUsdcRaw: yRaw, compoundFees, width: this.config.width,
          ...(this.positionsOnly ? { maxNativeDepositLamports: 0n, maxWalletDepositXRaw: 0n, maxWalletDepositYRaw: 0n } : {}) };
      const plan = await this.adapter.buildFundedRebalance(request);
      if (plan.fundingMode !== 'wallet') this.pause('The adapter did not return an explicitly wallet-funded rebalance.');
      return await this.execute(plan);
    } catch (error) {
      if (error.code === 'RECREATE_REQUIRED') this.pause('Funded native rebalance requires a new position. Manual approval is required; the existing position will not be closed or replaced.');
      throw error;
    }
  }

  async rebalanceActive(request, { onPrepared } = {}) {
    if (this.busy) throw new Error('Another position operation is already in flight.');
    this.busy = true;
    try {
      if (this.state.pausedReason) throw new Error(`Bot paused: ${this.state.pausedReason}`);
      this.assertExistingPositionScope();
      const now = Date.now();
      if (!request || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.id) ||
          request.state !== 'claimed' || request.placement !== 'active' || request.owner !== new PublicKey(this.owner).toBase58() ||
          request.poolAddress !== this.pool.address || request.positionAddress !== (this.config.positionAddress || this.state.positionAddress) ||
          !Number.isSafeInteger(request.requestedAtMs) || !Number.isSafeInteger(request.expiresAtMs) ||
          request.requestedAtMs > now || request.expiresAtMs - request.requestedAtMs !== 30_000 || this.state.pending) {
        throw new Error('The manual active-bin request is not a claimed authorization for this wallet and selected position.');
      }
      if (request.expiresAtMs <= now) throw Object.assign(new Error('The manual active-bin request expired before signing.'), { code: 'MANUAL_ACTIVE_EXPIRED' });
      if (this.state.lastManualActive?.requestId === request.id) throw new Error('This manual request already has a confirmed receipt. It will not be executed again.');
      this.manualActiveAuthorization = request;
      this.manualActivePrepared = onPrepared;
      const snapshot = await this.adapter.refresh({ positionAddress: request.positionAddress, discover: false });
      this.assertSnapshotPool(snapshot);
      const position = snapshot.positions.find(value => value.address === request.positionAddress);
      if (!position?.hasLiquidity) throw new Error('The selected manual position is missing or empty. No new position will be created.');
      this.lastPosition = position;
      this.manualActiveAuthorization = { ...request, expectedActiveBin: snapshot.activeBin };
      const { compoundFees, usdValuation } = await this.feePolicy(position, snapshot);
      const balances = await this.balanceReader(this.connection, this.owner, this.pool);
      this.walletFundingAuthorization = { maxWalletXRaw: 0n, maxWalletYRaw: 0n, compoundFees, usdValuation };
      const plan = await this.adapter.buildActiveBinRebalance({ position, manualRequest: request, width: 1,
        nativeWalletLamports: rawAmount(balances.nativeLamports, 'Native SOL balance'),
        walletXRaw: rawAmount(balances.xRaw, 'Token X wallet balance'), walletYRaw: rawAmount(balances.yRaw, 'Token Y wallet balance'),
        compoundFees, usdValuation });
      if (plan.manualActive !== true || plan.fundingMode !== 'wallet') throw new Error('The adapter did not produce an explicitly authorized active-bin plan.');
      return await this.execute(plan);
    } finally {
      this.currentPlan = null; this.walletFundingAuthorization = null; this.manualActiveAuthorization = null;
      this.manualActivePrepared = null; this.busy = false;
    }
  }

  async create(snapshot) {
    if (this.positionsOnly) this.pause('Positions-only management requires a manually created existing position. No wallet capital will be deposited.');
    if (!this.isDefaultPool) this.pause('Create the position manually in the selected pool, then select its address.');
    const bootstrap = this.isBootstrapping();
    if ((this.manageExistingOnly || this.useWalletFunds) && !bootstrap) this.pause('Existing-position-only management cannot create or fund a new position. Manual approval is required.');
    if (bootstrap && (this.state.pending || this.state.newPositionAddress || !['ready', 'creating'].includes(this.state.phase))) {
      this.pause('Resolve the staged bootstrap creation before creating another position.');
    }
    let side = this.legacyCreateSide(this.state.nextSide || this.startingSide);
    const balances = await this.balanceReader(this.connection, this.owner, this.pool);
    let action = decideAction({ activeBin: snapshot.activeBin, startingSide: side, width: this.config.width });
    let rent;
    let bootstrapHeadroomLamports = 0n;
    if (bootstrap) {
      const quotes = await Promise.all(['SOL', 'USDC'].map(asset => this.adapter.estimateCreateRent(
        decideAction({ activeBin: snapshot.activeBin, startingSide: asset, width: this.config.width }))));
      rent = quotes[0] > quotes[1] ? quotes[0] : quotes[1];
      bootstrapHeadroomLamports = rent > 20_000_000n ? rent : 20_000_000n;
    } else { rent = await this.adapter.estimateCreateRent(action); }
    const costBudget = rent + bootstrapHeadroomLamports + this.config.maxTxFeeLamports * (bootstrap ? 2n : 1n);
    const availableSol = deployableSol({
      balanceLamports: balances.nativeLamports, costBudgetLamports: costBudget,
      executionBufferLamports: this.config.executionBufferLamports,
      reserveLamports: this.config.minReserveLamports,
    });
    if (balances.nativeLamports < this.config.minReserveLamports + costBudget + this.config.executionBufferLamports) {
      throw new Error('Not enough native SOL above the configured SOL reserve for setup, fees and the execution buffer.');
    }
    if (bootstrap) {
      side = planSplitSpotFunding({ activeBin: snapshot.activeBin, width: 1, solLamports: availableSol,
        usdcMicro: balances.usdcRaw, activePriceQ64: rawAmount(snapshot.activePriceQ64Raw, 'Active raw Q64 price'),
        oneBinAssetPolicy: this.config.width === 1 ? this.config.oneBinAssetPolicy : 'larger' }).deposits[0].side;
      action = decideAction({ activeBin: snapshot.activeBin, startingSide: side, width: this.config.width });
    }
    const initialDepositLamports = fixedInitialDeposit(this.config, side);
    const amountRaw = initialDepositLamports ?? (side === 'SOL' ? availableSol : balances.usdcRaw);
    if (initialDepositLamports !== undefined && initialDepositLamports > availableSol) {
      throw new Error('The requested initial SOL deposit exceeds available SOL after reserving the floor, rent, fees and execution buffer.');
    }
    if (amountRaw === 0n) {
      this.logger({ event: 'waiting_for_funds', asset: side });
      return;
    }
    const positionKeypair = Keypair.generate();
    const plan = await this.adapter.buildCreate({ ...action, amountRaw, positionKeypair });
    plan.amountRaw = amountRaw;
    if (bootstrap) {
      this.bootstrapCreationAuthorization = { positionAddress: positionKeypair.publicKey.toBase58(), side: plan.side,
        minBinId: action.minBinId, maxBinId: action.maxBinId, amountRaw };
      if (plan.kind !== 'create' || plan.claimsFees !== false || plan.positionAddress !== this.bootstrapCreationAuthorization.positionAddress ||
          (this.canonical ? sideForAsset(plan.side, this.pool) !== sideForAsset(side, this.pool) : plan.side !== side) ||
          plan.minBinId !== action.minBinId || plan.maxBinId !== action.maxBinId) this.pause('The adapter creation does not match the bootstrap authorization.');
      plan.bootstrap = true;
      plan.bootstrapHeadroomLamports = bootstrapHeadroomLamports;
    }
    if (this.live) {
      this.state.phase = 'creating';
      this.state.newPositionAddress = plan.positionAddress;
      this.journal.save(this.state);
    }
    try { await this.execute(plan); }
    catch (error) { await this.recoverUnsubmittedBootstrap(plan, error); throw error; }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (this.state.pausedReason || this.state.pending) this.clearEdgePreparation();
      if (this.state.pausedReason) throw new Error(`Bot paused: ${this.state.pausedReason}`);
      this.assertExistingPositionScope();
      const initialDepositLamports = fixedInitialDeposit(this.config,
        this.isDefaultPool ? this.legacyCreateSide(this.startingSide) : this.startingSide);
      if (initialDepositLamports !== undefined &&
          (this.state.positionAddress || this.config.positionAddress || this.state.newPositionAddress ||
           this.state.pending || this.state.nextSide || this.state.phase !== 'ready')) {
        throw new Error(INITIAL_POSITION_ONLY);
      }
      if (!await this.reconcilePending()) return;
      const stagedAddress = !this.state.positionAddress && this.state.phase === 'creating'
        ? this.state.newPositionAddress : null;
      const adoptionAddress = !this.state.positionAddress && this.state.phase === 'ready'
        ? this.config.positionAddress : null;
      const tracked = this.state.positionAddress || stagedAddress || adoptionAddress;
      const requestedEdgeMode = tracked && this.canonical ? this.readEdgeMode() : null;
      const requestedActiveMode = tracked && this.canonical && !requestedEdgeMode?.enabled ? this.readActiveMode() : null;
      if (!requestedEdgeMode?.enabled) this.clearEdgePreparation();
      let snapshot = await this.adapter.refresh({ positionAddress: tracked || null,
        discover: !tracked && (this.state.phase === 'ready' || this.isBootstrapping()),
        ...((requestedEdgeMode?.enabled && requestedEdgeMode.strategyVersion === 4) || (requestedActiveMode?.enabled && [5, 6, 7, 8].includes(requestedActiveMode.strategyVersion)) ? { equalSource: true } : {}) });
      this.assertSnapshotPool(snapshot);
      if (initialDepositLamports !== undefined && snapshot.positions.length) throw new Error(INITIAL_POSITION_ONLY);
      if (stagedAddress) {
        const bootstrapRecovery = this.isBootstrapping();
        const staged = snapshot.positions.find(p => p.address === stagedAddress);
        if (staged) {
          if (bootstrapRecovery && !staged.hasLiquidity) this.pause('The staged bootstrap position is empty. Inspect it manually; it will not be closed or replaced.');
          this.state.positionAddress = staged.address;
          this.state.phase = staged.hasLiquidity ? 'ready' : 'closing';
          if (staged.hasLiquidity) {
            this.state.nextSide = null;
            this.state.newPositionAddress = null;
            if (bootstrapRecovery) this.state.walletFundingActivated = false;
          } else {
            this.state.nextSide ||= this.config.startingSide;
          }
        } else {
          this.state.newPositionAddress = null;
          if (bootstrapRecovery) { this.state.phase = 'ready'; this.state.nextSide = null; }
        }
        if (this.live) this.journal.save(this.state);
        if (bootstrapRecovery && !staged) {
          snapshot = await this.adapter.refresh({ positionAddress: null, discover: true });
          this.assertSnapshotPool(snapshot);
        }
      }
      if (this.isBootstrapping() && snapshot.positions.length) this.pause('Existing pool positions were found. Select the intended position explicitly instead of creating a duplicate.');
      if (adoptionAddress) {
        const adopted = snapshot.positions.find(p => p.address === adoptionAddress);
        if (!adopted) {
          if (this.manageExistingOnly) this.pause('The selected existing position was not found in this wallet and pool. Manual approval is required.');
          throw new Error('BOT_POSITION_ADDRESS does not identify a position in this wallet and pool.');
        }
        this.state.positionAddress = adopted.address;
        if (this.live) this.journal.save(this.state);
      }
      let position = snapshot.positions.find(p => p.address === this.state.positionAddress);
      this.lastPosition = position || null;
      if (this.state.positionAddress && !position) {
        this.state.pausedReason = 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.';
        if (this.live) this.journal.save(this.state);
        throw new Error(this.state.pausedReason);
      }
      if (!tracked && this.state.phase === 'ready' && snapshot.positions.length) {
        throw new Error('Existing positions were found in this pool. Set BOT_POSITION_ADDRESS explicitly to manage one, or use a dedicated wallet.');
      }
      if (this.state.phase === 'closing') {
        if (position) return await this.execute(await this.adapter.buildClose({ position }));
        this.state.phase = 'creating';
      }
      if (!position) {
        if (this.manageExistingOnly && !this.isBootstrapping()) this.pause('The selected existing position is missing. Manual approval is required; no new position will be created.');
        return await this.create(snapshot);
      }
      const initialManualResize = this.canonical && this.config.positionAddress === position.address &&
        this.state.walletFundingActivated !== true;
      const edgeMode = this.readEdgeMode();
      const activeMode = edgeMode?.enabled ? null : this.readActiveMode();
      if (edgeMode?.enabled && (!this.canonical || !this.positionsOnly || !this.manageExistingOnly || !this.useWalletFunds || !this.twoSided)) {
        this.pause('Edge-range mode requires supported positions-only native management of this selected position.');
      }
      if ((initialManualResize || activeMode?.enabled || edgeMode?.enabled) && position.hasLiquidity) {
        if (!supportedManualLayout(position)) this.pause('The selected manual position exceeds the supported 512-bin range or has an invalid funded layout.');
      } else if (this.useWalletFunds && this.twoSided && position.hasLiquidity) {
        if (!tightFundedLayout(position, this.normalFundedLimit())) {
          this.pause(`The funded bin layout is not a tight supported position of up to ${this.normalFundedLimit()} funded bins. Manual review is required.`);
        }
      } else if (position.fundedBinIds?.length > this.normalFundedLimit() || position.maxBinId - position.minBinId + 1 > this.normalFundedLimit()) {
        throw new Error(`Managed liquidity spans more than ${this.normalFundedLimit()} bins. Adjust it manually before this bot adopts it.`);
      }
      if (!position.hasLiquidity) {
        if (this.manageExistingOnly || !this.isDefaultPool) this.pause('The selected existing position is empty. Manual approval is required; it will not be closed or replaced.');
        if (this.live) {
          this.state.phase = 'closing';
          this.state.nextSide ||= this.config.startingSide;
          this.journal.save(this.state);
        }
        return await this.execute(await this.adapter.buildClose({ position }));
      }
      if (edgeMode?.enabled) {
        const fees = await this.feePolicy(position, snapshot);
        const decision = equalBinWindowTarget({ activeBin: snapshot.activeBin, fundedBinIds: position.fundedBinIds,
          width: edgeMode.width, compoundFees: fees.compoundFees });
        if (decision.rebalance) {
          this.clearEdgePreparation();
          return await this.followEdgeRange(position, snapshot, edgeMode, decision, fees);
        }
        if (await this.prepareEdgeRange(position, snapshot, edgeMode)) return;
        const window = edgeRangeWindow({ minBinId: position.minBinId, maxBinId: position.maxBinId, width: edgeMode.width });
        const key = `${snapshot.activeBin}:${position.address}:edge_range_inner:${edgeMode.id}:${edgeMode.revision}`;
        if (key !== this.lastHold) this.logger({ event: 'hold', reason: 'edge_range_inner', position: position.address,
          activeBin: snapshot.activeBin, edgeModeId: edgeMode.id, edgeModeRevision: edgeMode.revision, edgeWidth: edgeMode.width,
          innerMinBinId: window.innerMinBinId, innerMaxBinId: window.innerMaxBinId });
        this.lastHold = key;
        return;
      }
      const action = decideAction({ activeBin: snapshot.activeBin, position, startingSide: this.startingSide,
        width: this.config.width, executionMode: this.config.executionMode });
      if (activeMode?.enabled) {
        if ([7, 8].includes(activeMode.strategyVersion)) {
          const combined = activeMode.strategyVersion === 8;
          const fees = await (combined ? this.activeCombinedFeePolicy(position, snapshot) : this.feePolicy(position, snapshot));
          const retryReady = Date.now() >= (this.activeSpotRetryAt ?? 0);
          const compoundNow = fees.compoundFees && retryReady;
          let reinvestFees = false, preparedResidual = null;
          const queued = this.residualManager?.state?.positions?.[position.address];
          const deferredKey = queued ? `${position.address}:${snapshot.activeBin}:${position.minBinId}:${position.maxBinId}:${activeMode.revision}:${queued.xRaw}:${queued.yRaw}` : null;
          const deferredReady = deferredKey !== this.activeDeferredAttemptKey || Date.now() >= (this.activeDeferredRetryAt ?? 0);
          if (this.manageFees && combined && !compoundNow && retryReady && deferredReady && queued && (BigInt(queued.xRaw) > 0n || BigInt(queued.yRaw) > 0n)) {
            // The adapter checks exact post-tax amounts. Avoid repeatedly quoting
            // unchanged taxed dust; a new bin, range or credit is checked afresh.
            this.activeDeferredAttemptKey = deferredKey;
            this.activeDeferredRetryAt = Date.now() + 30000;
            preparedResidual = await this.preparePositionResiduals(position, snapshot.edgeSourceBalances);
            if (preparedResidual?.positionCarry) {
              const compatible = compatibleSpotFeeCredits({ activeBin: snapshot.activeBin, minBinId: position.minBinId,
                maxBinId: position.maxBinId, binStep: snapshot.binStepBps,
                xBudgetRaw: BigInt(preparedResidual.positionCarry.xRaw), yBudgetRaw: BigInt(preparedResidual.positionCarry.yRaw) });
              reinvestFees = compatible.hasDeposit;
            }
            if (!reinvestFees) this.activeSpotRetryAt = Date.now() + 5000;
          }
          const target = activeRecycleWindowTarget({ activeBin: snapshot.activeBin, fundedBinIds: position.fundedBinIds,
            width: this.config.width, compoundFees: compoundNow, reinvestFees, strategyVersion: activeMode.strategyVersion });
          if (target.rebalance) return await this.followActiveRecycle(position, snapshot, activeMode, target, fees,
            target.action === 'reinvest_spot' ? preparedResidual : null);
          const key = `${snapshot.activeBin}:${position.address}:${target.reason}:${activeMode.revision}`;
          if (key !== this.lastHold) this.logger({ event: target.action === 'layout_wait' ? 'active_recycle_wait' : 'hold',
            reason: target.reason, activeBin: snapshot.activeBin, position: position.address,
            message: target.action === 'layout_wait'
              ? 'The funded position must match the selected bin count and contiguous layout. Adjust its range or the saved bin setting; untouched principal will not be rebuilt automatically.'
              : this.manageFees
                ? 'The active bin remains inside this position. Existing principal stays in its bins; eligible fees are checked separately for Spot additions.'
                : 'The active bin remains inside this position. Existing principal stays in its bins; automatic fee claiming and reinvestment are OFF.' });
          this.lastHold = key;
          return;
        }
        if ([5, 6].includes(activeMode.strategyVersion)) {
          const fees = await this.feePolicy(position, snapshot);
          const target = (activeMode.strategyVersion === 6 ? equalActiveShiftWindowTarget : equalActiveWindowTarget)({ activeBin: snapshot.activeBin, fundedBinIds: position.fundedBinIds, width: this.config.width, compoundFees: fees.compoundFees });
          if (target.rebalance) return await this.followActiveRange(position, snapshot, activeMode, target, fees);
          const key = `${snapshot.activeBin}:${position.address}:active_range_contains_price:${activeMode.revision}`;
          if (key !== this.lastHold) this.logger({ event: 'hold', reason: 'active_range_contains_price', position: position.address,
            activeBin: snapshot.activeBin, activeModeId: activeMode.id, activeModeRevision: activeMode.revision });
          this.lastHold = key; return;
        }
        if (position.fundedBinIds.includes(snapshot.activeBin) && position.fundedBinIds.length === this.config.width) {
          const fees = await this.feePolicy(position, snapshot);
          if (fees.compoundFees && await this.compoundFeesOnly(position, snapshot, fees.usdValuation, activeMode)) return;
          const key = `${snapshot.activeBin}:${position.address}:active_range_contains_price:${activeMode.revision}`;
          if (key !== this.lastHold) this.logger({ event: 'hold', reason: 'active_range_contains_price', position: position.address,
            activeBin: snapshot.activeBin, activeModeId: activeMode.id, activeModeRevision: activeMode.revision });
          this.lastHold = key;
          return;
        }
        return await this.followActiveRange(position, snapshot, activeMode);
      }
      const activeFunded = position.fundedBinIds.includes(snapshot.activeBin);
      if (this.positionsOnly && activeFunded) {
        const fees = await this.feePolicy(position, snapshot);
        if (fees.compoundFees && await this.compoundFeesOnly(position, snapshot, fees.usdValuation)) return;
        return this.holdActiveFundedPosition(position, snapshot.activeBin);
      }
      if (this.useWalletFunds) {
        const { compoundFees, usdValuation } = await this.feePolicy(position, snapshot);
        if (compoundFees && activeFunded) {
          if (await this.compoundFeesOnly(position, snapshot, usdValuation)) return;
          return this.holdActiveFundedPosition(position, snapshot.activeBin);
        }
        if (action.type !== 'hold' || compoundFees || this.state.walletFundingActivated !== true ||
            position.fundedBinIds.length !== this.config.width) {
          return await this.fundExistingPosition(position, compoundFees, usdValuation);
        }
      }
      if (action.type === 'hold') {
        const key = `${snapshot.activeBin}:${position.address}:${action.reason}`;
        if (key !== this.lastHold) this.logger({ event: 'hold', activeBin: snapshot.activeBin, position: position.address, reason: action.reason });
        this.lastHold = key;
        return;
      }
      if (action.type === 'rebalance') {
        try { return await this.execute(await this.adapter.buildRebalance({ position, ...action })); }
        catch (error) {
          if (error.code !== 'RECREATE_REQUIRED') throw error;
          if (this.manageExistingOnly || !this.isDefaultPool) this.pause('Native rebalance requires a new position. Manual approval is required; the existing position will not be closed or replaced.');
        }
      }
      if (this.manageExistingOnly || !this.isDefaultPool) this.pause('Existing-position-only management permits only holding or native rebalancing. Manual approval is required.');
      if (this.live) {
        this.state.phase = 'closing';
        this.state.nextSide = action.side;
        this.journal.save(this.state);
      }
      return await this.execute(await this.adapter.buildClose({ position }));
    } catch (error) {
      const recycleWait = [7, 8].includes(this.activeModeAuthorization?.strategyVersion) || this.currentPlan?.activeRecycle === true;
      const equalStateWait = error?.code === 'SIMULATION_STATE_MISMATCH' && (this.currentPlan?.edgeEqual === true || this.currentPlan?.activeEqual === true || this.currentPlan?.activeRecycle === true);
      const replanMessage = { position_source_changed_before_planning: 'The coherent position source changed or expired. Refreshing before a new plan.',
        fee_quote_expired: 'A fresh source-bound USD fee quote is unavailable. Refreshing before any fee claim.',
        fee_threshold_changed: this.activeModeAuthorization?.strategyVersion === 8
          ? 'Combined fees no longer reach $20. Nothing was claimed; refreshing the position.'
          : 'The refreshed SOL fee value no longer exceeds the compounding threshold. Nothing was claimed; refreshing the position.',
        fee_quote_source_changed: 'The equal-value fee source price changed during planning. Nothing was claimed; refreshing the position.',
        swap_quote_changed_before_submission: 'The pool swap quote changed before submission. Refreshing before another unsigned check.' }[error?.replanReason];
      if ((equalStateWait || ['STALE_PLAN', 'STOP_REQUESTED', 'ACTIVE_MODE_CHANGED', 'EDGE_MODE_CHANGED', 'EDGE_WAIT', 'EQUAL_WAIT', ...(recycleWait ? ['COMPOUND_WAIT'] : [])].includes(error?.code)) && !this.state.pending &&
          !(error instanceof UncertainTransactionError) && !error.signature && error.status !== 'failed') {
        const equalWaitMessage = equalStateWait || ['EDGE_WAIT', 'EQUAL_WAIT', 'COMPOUND_WAIT'].includes(error.code)
          ? redactError(error, this.config).replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
            .replace(/[\x00-\x1f\x7f]/g, ' ').replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL redacted]').slice(0, 500)
          : null;
        this.logger(recycleWait && (equalStateWait || ['EQUAL_WAIT', 'COMPOUND_WAIT'].includes(error.code))
          ? { event: 'active_recycle_wait', reason: 'fresh_source_required', message: equalWaitMessage || 'Waiting for a verified endpoint-only rotation or Spot fee deposit.' }
          : error.code === 'EDGE_MODE_CHANGED' ? { event: 'edge_mode_changed', message: 'The edge-range authorization changed. Refreshing before any new action.' }
          : equalStateWait ? { event: 'edge_range_wait', reason: 'equal_state_changed', message: equalWaitMessage || 'Waiting for verified equal bin values and isolated position credits. Nothing was submitted.' }
          : ['EDGE_WAIT', 'EQUAL_WAIT'].includes(error.code) ? { event: 'edge_range_wait', message: equalWaitMessage || 'Waiting for a verified equal-value allocation. Nothing was submitted.' }
          : error.code === 'ACTIVE_MODE_CHANGED' ? { event: 'active_mode_changed', message: 'The active-follow authorization changed. Refreshing before any new action.' }
          : error.code === 'STOP_REQUESTED'
          ? { event: 'stop_requested_before_submission', message: 'Stop was requested before submission. Nothing was submitted.' }
          : { event: 'replan', reason: replanMessage ? error.replanReason : error.replanReason === 'position_amounts_changed_before_submission'
            ? error.replanReason : 'active_bin_changed_before_submission',
            message: replanMessage ?? (error.replanReason === 'position_amounts_changed_before_submission'
              ? 'Position amounts changed before submission. The next tick will refresh and replan.'
              : 'The active bin changed before submission. The next tick will refresh and replan.') });
        // A due fee claim must not depend on another price update after an
        // unsigned quote/state wait. The coordinator bounds fresh-tick retries;
        // every previous plan and financial authorization is still discarded.
        if (recycleWait && ['compound_spot', 'reinvest_spot'].includes(this.activeTargetAuthorization?.action) &&
            (equalStateWait || ['STALE_PLAN', 'EQUAL_WAIT', 'COMPOUND_WAIT'].includes(error.code))) {
          this.activeSpotRetryAt = Date.now() + 5000;
        }
        const freshCompoundRetry = this.canonical && this.walletFundingAuthorization?.compoundFees === true &&
          !this.state.pausedReason && !(this.config.stopRequestFile && fs.existsSync(this.config.stopRequestFile)) &&
          (equalStateWait || ['STALE_PLAN', 'EQUAL_WAIT'].includes(error.code)) &&
          !['fee_threshold_changed', 'fee_quote_expired'].includes(error.replanReason) &&
          !isRpcRateLimitError(error) && !isRpcUnavailableError(error);
        if (freshCompoundRetry) return { retry: { kind: 'fee-compound',
          reason: equalStateWait ? 'equal_state_changed' : error.code === 'EQUAL_WAIT' ? 'equal_quote_changed'
            : /^[a-z_]{1,80}$/.test(error.replanReason ?? '') ? error.replanReason : 'position_state_changed' } };
        if (recycleWait && !this.state.pausedReason && !(this.config.stopRequestFile && fs.existsSync(this.config.stopRequestFile)) &&
            (equalStateWait || ['STALE_PLAN', 'EQUAL_WAIT', 'COMPOUND_WAIT'].includes(error.code)) &&
            !isRpcRateLimitError(error) && !isRpcUnavailableError(error)) return { retry: { kind: 'active-recycle', reason: 'fresh_position_check' } };
        return;
      }
      if (error instanceof UncertainTransactionError || this.state.pending) {
        this.logger({ event: 'pending_confirmation', signature: this.state.pending?.signature });
      } else if (!error?.signature && error?.status !== 'failed' && isRpcRateLimitError(error)) {
        this.logger({ event: 'rpc_rate_limited', retryAfterMs: error?.retryAfterMs,
          message: 'The Solana RPC is rate-limited. Waiting before retrying; no new transaction will be sent blindly.' });
      } else if (!error?.signature && error?.status !== 'failed' && isRpcUnavailableError(error)) {
        this.logger({ event: 'rpc_unavailable', retryAfterMs: error?.retryAfterMs ?? 10000,
          message: 'The Solana RPC connection is temporarily unavailable. Waiting before refreshing or reconciling; no transaction will be blindly replayed.' });
      } else if (this.live) {
        const rawMessage = (error instanceof Error ? error.message : String(error))
          .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
        const message = redactError(rawMessage, this.config).replace(/[\x00-\x1f\x7f]/g, ' ')
          .replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL redacted]').slice(0, 1000);
        let diagnostics;
        const supplied = error?.simulationDiagnostics;
        if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) {
          let programId;
          try {
            if (typeof supplied.programId === 'string' && supplied.programId.length <= 44) {
              const parsed = new PublicKey(supplied.programId);
              if (parsed.toBase58() === supplied.programId) programId = parsed;
            }
          } catch { /* A malformed provider field is not public program metadata. */ }
          const index = Number.isSafeInteger(supplied.instructionIndex) && supplied.instructionIndex >= 0 && supplied.instructionIndex <= 1023
            ? supplied.instructionIndex : null;
          const custom = Number.isSafeInteger(supplied.customCode) && supplied.customCode >= 0 && supplied.customCode <= 0xffffffff;
          const hasInstruction = programId && index !== null;
          const instructions = hasInstruction ? Array.from({ length: index + 1 }, () => ({ programId })) : [];
          const failure = hasInstruction ? { InstructionError: [index, custom ? { Custom: supplied.customCode } : supplied.instructionError] }
            : supplied.transactionError;
          const logs = Array.isArray(supplied.logs) ? supplied.logs.slice(-32).filter(line => typeof line === 'string')
            .map(line => line.slice(0, 2000).replace(/[\x00-\x1f\x7f]/g, ' ')) : [];
          const safe = publicSimulationDiagnostics({ err: failure, logs }, instructions);
          if (Object.keys(safe).some(field => field !== 'logs') || safe.logs.length) diagnostics = safe;
        }
        const code = typeof error?.code === 'string' && /^[A-Z][A-Z_]{0,63}$/.test(error.code) ? error.code : undefined;
        this.state.lastExecutionError = { at: new Date().toISOString(), message,
          ...(code ? { code } : {}), ...(diagnostics ? { simulationDiagnostics: diagnostics } : {}) };
        this.state.consecutiveFailures = (this.state.consecutiveFailures || 0) + 1;
        if (this.state.consecutiveFailures >= this.config.maxConsecutiveFailures) {
          this.state.pausedReason ||= `Repeated execution errors. Last error: ${message}`;
        }
        this.journal.save(this.state);
        if (diagnostics) {
          try { this.logger({ event: 'execution_error', message, ...(code ? { code } : {}), simulationDiagnostics: diagnostics }); }
          catch { /* Diagnostic logging must not change failure counting or mask the original error. */ }
        }
      }
      throw error;
    } finally { if (this.state.pending || this.state.pausedReason || (this.config.stopRequestFile && fs.existsSync(this.config.stopRequestFile))) this.clearEdgePreparation();
      this.currentPlan = null; this.walletFundingAuthorization = null; this.bootstrapCreationAuthorization = null; this.feeOnlyAuthorization = null;
      this.activeModeAuthorization = null; this.activeModeCheck = null; this.edgeModeAuthorization = null; this.edgeModeCheck = null;
      this.edgeTargetAuthorization = null; this.activeTargetAuthorization = null; this.edgeCreditBudget = null; this.positionResidualReservation = null; this.busy = false; }
  }
}
