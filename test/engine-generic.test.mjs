import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BotEngine } from '../src/engine.mjs';
import { planSplitTokenFunding, PRICE_Q64 } from '../src/funding-strategy.mjs';
import { equalBinWindowTarget, resolveEqualExecutionTarget, equalActiveWindowTarget, resolveActiveEqualExecutionTarget,
  equalActiveShiftWindowTarget, resolveActiveShiftExecutionTarget } from '../src/equal-bin-plan.mjs';
import { DEFAULT_POOL, CLASSIC_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, NATIVE_SOL_MINT, USDC_MINT,
  normalizePoolDescriptor, sideForAsset } from '../src/pool-config.mjs';
import { getUsdValuation, assertUsdValuation, quoteTokenFeesUsdMicro, quoteNativeSolFeesUsdMicro } from '../src/usd-pricing.mjs';
import { randomUUID } from 'node:crypto';
import { planActiveRangeFunding } from '../src/active-range.mjs';
import { centeredEdgeRange, EDGE_BIN_COUNTS } from '../src/edge-range.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bs58 from 'bs58';
import { Journal } from '../src/journal.mjs';
import { UncertainTransactionError } from '../src/transactions.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import { activeRecycleWindowTarget, compatibleSpotFeeCredits } from '../src/active-recycle-plan.mjs';
import { RpcRateLimitError, RpcUnavailableError } from '../src/rpc.mjs';

const key = n => fixturePublicKey(n).toBase58();
const PAIR = normalizePoolDescriptor({ address: key(30), tokenX: key(31), tokenY: key(32), decimalsX: 6,
  decimalsY: 9, programX: TOKEN_2022_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM, symbolX: 'XTEST', symbolY: 'YTEST' });
const nativeY = normalizePoolDescriptor({ ...PAIR, tokenY: NATIVE_SOL_MINT, decimalsY: 9, programY: CLASSIC_TOKEN_PROGRAM });
const usdcX = normalizePoolDescriptor({ ...PAIR, tokenX: USDC_MINT, decimalsX: 6, programX: CLASSIC_TOKEN_PROGRAM });
const nativeX = normalizePoolDescriptor({ ...PAIR, tokenX: NATIVE_SOL_MINT, decimalsX: 9, programX: CLASSIC_TOKEN_PROGRAM });
const nativeUsdValuation = input => getUsdValuation({ ...input, referencePriceReader: async () => PRICE_Q64 });
const position = (changes = {}) => ({ address: key(33), minBinId: 101, maxBinId: 103,
  allocatedMinBinId: 101, allocatedMaxBinId: 103, fundedBinIds: [101, 102, 103], hasLiquidity: true,
  amountXRaw: '10000', amountYRaw: '1000', feeXRaw: '0', feeYRaw: '0', ...changes });

function harness(options = {}) {
  const pool = options.pool ?? PAIR;
  const config = { pool, poolAddress: pool.address, startingSide: 'X', positionAddress: key(33), width: 3,
    executionMode: 'rebalance', manageExistingOnly: true, useWalletFunds: true, twoSided: true,
    compoundThresholdUsdcMicro: 10_000_000n, minReserveLamports: 500_000_000n, executionBufferLamports: 10_000_000n,
    maxTxFeeLamports: 100_000n, maxConsecutiveFailures: 3, oneBinAssetPolicy: 'larger', ...options.config };
  const state = { phase: 'ready', positionAddress: options.fresh ? null : key(33), newPositionAddress: null,
    nextSide: null, pending: null, pausedReason: null, consecutiveFailures: 0,
    walletFundingActivated: false, ...options.state };
  const world = { activeBin: 100, activePriceQ64Raw: String(PRICE_Q64), nativeLamports: 2_000_000_000n,
    xRaw: 1_000_000n, yRaw: 2_000_000n, positions: options.fresh ? [] : [position()], ...options.world };
  const calls = { funded: [], manual: [], activeRange: [], edgeRange: [], preparation: [], creditLedgers: [], compound: [], create: [], close: [], execute: [], saves: [], balances: [], logs: [] };
  const adapter = {
    async refresh({ positionAddress, discover, equalSource }) {
      return { pool, poolAddress: options.snapshotPoolAddress ?? pool.address, activeBin: world.activeBin,
        activePriceQ64Raw: world.activePriceQ64Raw, binStepBps: 4,
        ...(options.coherentSource && equalSource ? { edgeSourceBalances: { owner: key(34), poolAddress: pool.address, positionAddress,
          nativeLamports: world.nativeLamports, xRaw: world.xRaw, yRaw: world.yRaw, ...options.coherentSourceOverride } } : {}),
        positions: discover ? world.positions : world.positions.filter(p => p.address === positionAddress) };
    },
    async estimateCreateRent() { return 10_000_000n; },
    async prepareEdgeRange(request) {
      calls.preparation.push(request);
      await options.preparationHook?.(request);
      if (options.preparationError) throw options.preparationError;
      return { prepared: true, cachedRentSizes: [165] };
    },
    async buildCreate(request) {
      calls.create.push(request);
      const side = sideForAsset(request.side, pool);
      return { ...request, kind: 'create', side, claimsFees: false,
        positionAddress: request.positionKeypair.publicKey.toBase58(),
        fundedBinIds: Array.from({ length: config.width }, (_, i) => request.minBinId + i), transactions: [{}] };
    },
    async buildClose(request) { calls.close.push(request); throw new Error('No close should be built.'); },
    async buildFeeOnlyCompound(request) {
      calls.compound.push(request); options.compoundBuildHook?.(request);
      if (options.compoundError) throw options.compoundError;
      const current = request.position;
      const mode = request.activeModeAuthorization;
      const edge = request.edgeModeAuthorization;
      return { kind: 'rebalance', fundingMode: 'wallet', compoundOnly: true, principalWithdrawalBps: 0,
        positionAddress: current.address, minBinId: current.minBinId, maxBinId: current.maxBinId, fundedBinIds: [...current.fundedBinIds],
        side: current.fundedBinIds.length > 1 ? 'BOTH' : 'X', expectedActiveBin: world.activeBin,
        claimsFees: true, transactions: [{}], externalSwaps: false, allowsCompositionFee: Boolean(mode || edge),
        ...(mode ? { activeFollow: true, placement: 'active-range', activeModeId: mode.id,
          activeModeRevision: mode.revision, activeModePortfolioFingerprint: mode.portfolioFingerprint } : {}),
        ...(edge ? { edgeFollow: true, placement: 'edge-range', edgeModeId: edge.id, edgeModeRevision: edge.revision,
          edgeModePortfolioFingerprint: edge.portfolioFingerprint, edgeWidth: edge.width, width: edge.width, conversionPolicy: 'full' } : {}),
        authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
        withdrawnPrincipalXRaw: 0n, withdrawnPrincipalYRaw: 0n, withdrawnToWalletXRaw: 0n, withdrawnToWalletYRaw: 0n,
        claimedFeeXRaw: BigInt(current.feeXRaw), claimedFeeYRaw: BigInt(current.feeYRaw),
        grossTargetXRaw: BigInt(current.feeXRaw), grossTargetYRaw: BigInt(current.feeYRaw),
        activePriceQ64Raw: world.activePriceQ64Raw, usdValuation: request.usdValuation,
        expectedSimulationPosition: { address: current.address, owner: key(34), poolAddress: pool.address, fundedBinIds: [...current.fundedBinIds] },
        validateSimulationPosition: () => true, ...options.compoundPlanOverride };
    },
    async buildActiveBinRebalance(request) {
      calls.manual.push(request);
      const claimX = request.compoundFees ? BigInt(request.position.feeXRaw) : 0n;
      const claimY = request.compoundFees ? BigInt(request.position.feeYRaw) : 0n;
      const y = BigInt(request.position.amountYRaw) + claimY;
      return { kind: 'rebalance', fundingMode: 'wallet', manualActive: true, placement: 'active', allowsCompositionFee: true,
        externalSwaps: false, manualActiveRequestId: request.manualRequest.id, manualActiveExpiresAtMs: request.manualRequest.expiresAtMs,
        expectedActiveBin: world.activeBin, minBinId: world.activeBin, maxBinId: world.activeBin, fundedBinIds: [world.activeBin],
        side: 'X', positionAddress: request.position.address, transactions: [{}], claimsFees: request.compoundFees,
        authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, claimedFeeXRaw: claimX, claimedFeeYRaw: claimY,
        grossTargetXRaw: BigInt(request.position.amountXRaw) + claimX, grossTargetYRaw: 0n,
        unselectedWithdrawnXRaw: 0n, unselectedWithdrawnYRaw: y, withdrawnToWalletXRaw: 0n, withdrawnToWalletYRaw: y,
        activePriceQ64Raw: world.activePriceQ64Raw, usdValuation: request.usdValuation,
        expectedSimulationPosition: { address: request.position.address, owner: key(34), poolAddress: pool.address, fundedBinIds: [world.activeBin] },
        validateSimulationPosition: () => true, ...options.manualPlanOverride };
    },
    async buildActiveRangeRebalance(request) {
      calls.activeRange.push(request); options.activeBuildHook?.(request);
      const claimedX = request.compoundFees ? BigInt(request.position.feeXRaw) : 0n;
      const claimedY = request.compoundFees ? BigInt(request.position.feeYRaw) : 0n;
      const carryX = BigInt(request.positionCarry?.xRaw ?? '0'), carryY = BigInt(request.positionCarry?.yRaw ?? '0');
      const xRaw = BigInt(request.position.amountXRaw) + claimedX + carryX, yRaw = BigInt(request.position.amountYRaw) + claimedY + carryY;
      if ([7, 8].includes(request.activeModeAuthorization.strategyVersion)) {
        const current = request.position, mode = request.activeModeAuthorization;
        const target = activeRecycleWindowTarget({ activeBin: world.activeBin, fundedBinIds: current.fundedBinIds,
          width: request.width, compoundFees: request.compoundFees, strategyVersion: mode.strategyVersion, reinvestFees: request.activeAction === 'reinvest_spot' });
        if (mode.strategyVersion === 8) assert.equal(request.reinvestFees, target.action === 'reinvest_spot');
        assert.equal(request.activeAction, target.action);
        assert.deepEqual(request.targetRange.fundedBinIds, target.fundedBinIds);
        const records = current.sdkPosition.positionData.positionBinData;
        const outgoing = records.find(bin => bin.binId === target.outgoingBinId);
        const principalX = outgoing ? BigInt(outgoing.positionXAmount) : 0n;
        const principalY = outgoing ? BigInt(outgoing.positionYAmount) : 0n;
        const availableX = principalX + claimedX + carryX, availableY = principalY + claimedY + carryY;
        const compound = target.action === 'compound_spot';
        const feeAction = compound || target.action === 'reinvest_spot';
        const spot = mode.strategyVersion === 8 && feeAction ? compatibleSpotFeeCredits({ activeBin: world.activeBin,
          minBinId: current.minBinId, maxBinId: current.maxBinId, binStep: 4, xBudgetRaw: availableX, yBudgetRaw: availableY }) : null;
        return { ...target, kind: 'rebalance', fundingMode: 'wallet', activeFollow: true, activeRecycle: true, placement: 'active-range',
          activeModeId: mode.id, activeModeRevision: mode.revision, activeModePortfolioFingerprint: mode.portfolioFingerprint,
          strategyVersion: mode.strategyVersion, distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step',
          ...(mode.strategyVersion === 8 ? { feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000',
            ...(feeAction ? { feeClaimOnly: !spot.hasDeposit, feeDepositBinIds: spot.feeDepositBinIds,
              feeDepositedXRaw: spot.depositedXRaw, feeDepositedYRaw: spot.depositedYRaw } : {}) } : {}),
          activeConversionPolicy: 'recycled-only', feeDistribution: 'spot', activeWidth: request.width, activeAction: target.action,
          sourceActiveBin: world.activeBin, expectedActiveBin: options.activePlanOverride?.expectedActiveBin ?? world.activeBin,
          sourceFundedBinIds: [...current.fundedBinIds], sourceFundedMinBinId: current.minBinId, sourceFundedMaxBinId: current.maxBinId,
          sourceAllocatedMinBinId: current.allocatedMinBinId, sourceAllocatedMaxBinId: current.allocatedMaxBinId,
          retainedBinShares: target.retainedBinIds.map(binId => ({ binId, liquidityShareRaw: String(records.find(bin => bin.binId === binId).positionLiquidity) })),
          principalWithdrawnXRaw: principalX, principalWithdrawnYRaw: principalY,
          side: availableX > 0n && availableY > 0n ? 'BOTH' : availableX > 0n ? 'X' : 'Y', positionAddress: current.address,
          transactions: [{}], claimsFees: request.compoundFees, claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY,
          grossAvailableXRaw: availableX, grossAvailableYRaw: availableY, grossTargetXRaw: availableX, grossTargetYRaw: availableY,
          authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
          withdrawnToWalletXRaw: 0n, withdrawnToWalletYRaw: 0n,
          activePriceQ64Raw: world.activePriceQ64Raw, usdValuation: request.usdValuation, swapSlippageBps: config.edgeSwapSlippageBps ?? 0,
          externalSwaps: false, allowsCompositionFee: !(mode.strategyVersion === 8 && feeAction),
          simulationStateAccounts: [pool.address], validateSimulationState: () => true,
          expectedSimulationPosition: { address: current.address, owner: key(34), poolAddress: pool.address, fundedBinIds: [...target.fundedBinIds] },
          validateSimulationPosition: () => true,
          positionCreditLedger: { kind: compound ? 'active_spot' : 'active_recycle', fixture: true, positionAddress: current.address,
            ...(request.positionCarry ? { walletBaseline: { xRaw: pool.nativeSolSide === 'X' ? '0' : String(world.xRaw),
              yRaw: pool.nativeSolSide === 'Y' ? '0' : String(world.yRaw), nativeLamports: String(world.nativeLamports) } } : {}) },
          ...(request.positionCarry ? { positionCarry: request.positionCarry, assertPositionCarryAuthorized: request.assertPositionCarryAuthorized,
            authorizedPositionCreditsXRaw: carryX, authorizedPositionCreditsYRaw: carryY,
            protectedWalletBalances: { xRaw: pool.nativeSolSide === 'X' ? '0' : String(world.xRaw - carryX),
              yRaw: pool.nativeSolSide === 'Y' ? '0' : String(world.yRaw - carryY), nativeLamports: '50000000' } } : {}),
          ...options.activePlanOverride };
      }
      if ([5, 6].includes(request.activeModeAuthorization.strategyVersion)) {
        const current = request.position, mode = request.activeModeAuthorization;
        const shift = mode.strategyVersion === 6;
        const sourceTarget = { ...(shift ? equalActiveShiftWindowTarget : equalActiveWindowTarget)({ activeBin: world.activeBin, fundedBinIds: current.fundedBinIds,
          width: request.width, compoundFees: request.compoundFees }), targetPolicy: shift ? 'post-swap-edge' : 'post-swap-center' };
        assert.equal(request.activeAction, sourceTarget.action);
        assert.deepEqual(request.targetRange.fundedBinIds, sourceTarget.fundedBinIds);
        const finalActive = options.activePlanOverride?.expectedActiveBin ?? world.activeBin;
        const target = (shift ? resolveActiveShiftExecutionTarget : resolveActiveEqualExecutionTarget)({ sourceTarget, expectedActiveBin: finalActive,
          sourceFundedMinBinId: current.minBinId, sourceFundedMaxBinId: current.maxBinId });
        return { ...target, kind: 'rebalance', fundingMode: 'wallet', activeFollow: true, activeEqual: true, placement: 'active-range',
          activeModeId: mode.id, activeModeRevision: mode.revision, activeModePortfolioFingerprint: mode.portfolioFingerprint,
          activeWidth: request.width, activeAction: request.activeAction, activeConversionPolicy: 'full',
          strategyVersion: mode.strategyVersion, distribution: 'equal-value', movement: shift ? 'minimal-shift' : 'recenter', targetPolicy: shift ? 'post-swap-edge' : 'post-swap-center',
          sourceActiveBin: world.activeBin, expectedActiveBin: finalActive,
          sourceFundedMinBinId: current.minBinId, sourceFundedMaxBinId: current.maxBinId,
          sourceFundedBinIds: [...current.fundedBinIds],
          sourceAllocatedMinBinId: current.allocatedMinBinId, sourceAllocatedMaxBinId: current.allocatedMaxBinId,
          side: 'BOTH', positionAddress: current.address, transactions: [{}], claimsFees: request.compoundFees,
          allowsCompositionFee: true, externalSwaps: false, swapSlippageBps: config.edgeSwapSlippageBps ?? 0,
          authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
          claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY, grossAvailableXRaw: xRaw, grossAvailableYRaw: yRaw,
          grossTargetXRaw: xRaw, grossTargetYRaw: yRaw, withdrawnToWalletXRaw: 0n, withdrawnToWalletYRaw: 0n,
          activePriceQ64Raw: world.activePriceQ64Raw, usdValuation: request.usdValuation,
          finalEqualityPriceQ64Raw: world.activePriceQ64Raw, simulationStateAccounts: [pool.address], validateSimulationState: () => true,
          positionCreditLedger: { kind: request.positionCarry ? 'external' : 'internal', fixture: true, positionAddress: current.address,
            ...(request.positionCarry ? { walletBaseline: { xRaw: pool.nativeSolSide === 'X' ? '0' : String(world.xRaw),
              yRaw: pool.nativeSolSide === 'Y' ? '0' : String(world.yRaw), nativeLamports: String(world.nativeLamports) } } : {}) },
          ...(request.positionCarry ? { positionCarry: request.positionCarry, assertPositionCarryAuthorized: request.assertPositionCarryAuthorized,
            authorizedPositionCreditsXRaw: carryX, authorizedPositionCreditsYRaw: carryY,
            protectedWalletBalances: { xRaw: pool.nativeSolSide === 'X' ? '0' : String(world.xRaw - carryX),
              yRaw: pool.nativeSolSide === 'Y' ? '0' : String(world.yRaw - carryY), nativeLamports: '50000000' } } : {}),
          expectedSimulationPosition: { address: current.address, owner: key(34), poolAddress: pool.address, fundedBinIds: [...target.fundedBinIds] },
          validateSimulationPosition: () => true, ...options.activePlanOverride };
      }
      const split = planActiveRangeFunding({ activeBin: world.activeBin, width: request.width, xRaw, yRaw, activePriceQ64: BigInt(world.activePriceQ64Raw) });
      return { ...split, kind: 'rebalance', fundingMode: 'wallet', activeFollow: true, placement: 'active-range',
        activeModeId: request.activeModeAuthorization.id, activeModeRevision: request.activeModeAuthorization.revision,
        activeModePortfolioFingerprint: request.activeModeAuthorization.portfolioFingerprint,
        allowsCompositionFee: true, externalSwaps: false, expectedActiveBin: world.activeBin, positionAddress: request.position.address,
        transactions: [{}], claimsFees: request.compoundFees, authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n,
        actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
        claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY, activePriceQ64Raw: world.activePriceQ64Raw, usdValuation: request.usdValuation,
        grossTargetXRaw: split.deposits.find(d => d.side === 'X')?.amountRaw ?? 0n,
        grossTargetYRaw: split.deposits.find(d => d.side === 'Y')?.amountRaw ?? 0n,
        expectedSimulationPosition: { address: request.position.address, owner: key(34), poolAddress: pool.address, fundedBinIds: split.fundedBinIds },
        validateSimulationPosition: () => true, ...options.activePlanOverride };
    },
    async buildEdgeRangeRebalance(request) {
      calls.edgeRange.push(request); options.edgeBuildHook?.(request);
      if (options.edgeError) throw options.edgeError;
      const edge = request.edgeModeAuthorization;
      const target = equalBinWindowTarget({ activeBin: world.activeBin, fundedBinIds: request.position.fundedBinIds,
        width: edge.width, compoundFees: request.compoundFees });
      const finalActive = options.edgePlanOverride?.expectedActiveBin ?? world.activeBin;
      const executionTarget = resolveEqualExecutionTarget({ sourceTarget: target, expectedActiveBin: finalActive,
        sourceFundedMinBinId: request.position.minBinId, sourceFundedMaxBinId: request.position.maxBinId });
      const claimedX = request.compoundFees ? BigInt(request.position.feeXRaw) : 0n;
      const claimedY = request.compoundFees ? BigInt(request.position.feeYRaw) : 0n;
      return { ...executionTarget, kind: 'rebalance', fundingMode: 'wallet', edgeFollow: true, placement: 'edge-range',
        edgeModeId: edge.id, edgeModeRevision: edge.revision, edgeModePortfolioFingerprint: edge.portfolioFingerprint,
        edgeWidth: edge.width, conversionPolicy: 'full', side: 'BOTH', positionAddress: request.position.address,
        strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center', edgeEqual: true, edgeAction: request.edgeAction,
        sourceActiveBin: world.activeBin, expectedActiveBin: world.activeBin, transactions: [{}], claimsFees: request.compoundFees,
        sourceFundedMinBinId: request.position.minBinId, sourceFundedMaxBinId: request.position.maxBinId,
        allowsCompositionFee: true, externalSwaps: false,
        authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
        claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY,
        grossAvailableXRaw: BigInt(request.position.amountXRaw) + claimedX, grossAvailableYRaw: BigInt(request.position.amountYRaw) + claimedY,
        grossTargetXRaw: BigInt(request.position.amountXRaw) + claimedX, grossTargetYRaw: BigInt(request.position.amountYRaw) + claimedY,
        withdrawnToWalletXRaw: 0n, withdrawnToWalletYRaw: 0n,
        activePriceQ64Raw: world.activePriceQ64Raw, usdValuation: request.usdValuation,
        finalEqualityPriceQ64Raw: world.activePriceQ64Raw, simulationStateAccounts: [pool.address], validateSimulationState: () => true,
        positionCreditLedger: { fixture: true, positionAddress: request.position.address },
        expectedSimulationPosition: { address: request.position.address, owner: key(34), poolAddress: pool.address, fundedBinIds: executionTarget.fundedBinIds },
        validateSimulationPosition: () => true, ...options.edgePlanOverride };
    },
    async buildFundedRebalance(request) {
      calls.funded.push(request);
      if (options.fundedError) throw options.fundedError;
      const nativeAvailable = request.nativeWalletLamports > config.minReserveLamports + config.executionBufferLamports + config.maxTxFeeLamports + 20_000_000n
        ? request.nativeWalletLamports - config.minReserveLamports - config.executionBufferLamports - config.maxTxFeeLamports - 20_000_000n : 0n;
      let walletX = pool.tokenX === NATIVE_SOL_MINT ? nativeAvailable : request.walletXRaw;
      let walletY = pool.tokenY === NATIVE_SOL_MINT ? nativeAvailable : request.walletYRaw;
      if (request.maxWalletDepositXRaw !== undefined && walletX > request.maxWalletDepositXRaw) walletX = request.maxWalletDepositXRaw;
      if (request.maxWalletDepositYRaw !== undefined && walletY > request.maxWalletDepositYRaw) walletY = request.maxWalletDepositYRaw;
      const claimedX = request.compoundFees ? BigInt(request.position.feeXRaw) : 0n;
      const claimedY = request.compoundFees ? BigInt(request.position.feeYRaw) : 0n;
      const grossX = BigInt(request.position.amountXRaw) + walletX + claimedX;
      const grossY = BigInt(request.position.amountYRaw) + walletY + claimedY;
      const selected = planSplitTokenFunding({ activeBin: world.activeBin, width: request.width, xRaw: grossX, yRaw: grossY,
        activePriceQ64: BigInt(world.activePriceQ64Raw), oneBinAssetPolicy: config.oneBinAssetPolicy === 'larger' ? 'larger' : sideForAsset(config.oneBinAssetPolicy, pool) });
      if (!selected.deposits.some(d => d.side === 'X')) walletX = 0n;
      if (!selected.deposits.some(d => d.side === 'Y')) walletY = 0n;
      const plan = { ...selected, kind: 'rebalance', positionAddress: request.position.address, claimsFees: request.compoundFees,
        side: selected.deposits.length === 2 ? 'BOTH' : selected.deposits[0].side, fundingMode: 'wallet', transactions: [{}],
        authorizedWalletXRaw: walletX, authorizedWalletYRaw: walletY, claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY,
        actualWalletXRaw: walletX, actualWalletYRaw: walletY, nativeDebitLamports: 0n, externalSwaps: false,
        expectedSimulationPosition: { address: request.position.address, owner: key(34), poolAddress: pool.address, fundedBinIds: selected.fundedBinIds },
        validateSimulationPosition: () => true,
        grossTargetXRaw: selected.deposits.find(d => d.side === 'X')?.amountRaw ?? 0n,
        grossTargetYRaw: selected.deposits.find(d => d.side === 'Y')?.amountRaw ?? 0n,
        usdValuation: request.usdValuation, activePriceQ64Raw: world.activePriceQ64Raw };
      options.mutatePlan?.(plan, request);
      return plan;
    },
  };
  const connection = {};
  const engine = new BotEngine({ connection, adapter, owner: key(34), config, state, live: true,
    residualManager: options.residualManager ?? null,
    logger: entry => calls.logs.push(entry), journal: { save: data => calls.saves.push(structuredClone(data)) },
    usdValuationReader: options.usdValuationReader ?? (async () => ({ available: false, reason: 'No test USD anchor.' })),
    activeModeReader: options.activeModeReader ?? (() => null),
    edgeModeReader: options.edgeModeReader ?? (() => null),
    edgePreparationClock: options.edgePreparationClock ?? Date.now,
    positionCreditLedgerValidator: options.positionCreditLedgerValidator ?? ((plan, binding) => {
      calls.creditLedgers.push({ plan, binding });
      assert.equal(plan.positionCreditLedger?.fixture, true, 'the engine must require a bound position-credit ledger');
      assert.equal(plan.positionCreditLedger.positionAddress, binding.positionAddress);
      return { residualXRaw: 0n, residualYRaw: 0n };
    }),
    balanceReader: async (_connection, _owner, descriptor) => {
      calls.balances.push(descriptor);
      return { nativeLamports: world.nativeLamports, xRaw: world.xRaw, yRaw: world.yRaw,
        usdcRaw: pool.tokenX === USDC_MINT ? world.xRaw : pool.tokenY === USDC_MINT ? world.yRaw : 0n,
        wrappedSolRaw: pool.tokenX === NATIVE_SOL_MINT ? world.xRaw : pool.tokenY === NATIVE_SOL_MINT ? world.yRaw : 0n };
    },
    executorFactory: ({ onPrepared, onConfirmed, config: executorConfig }) => ({ async execute(plan) {
      calls.executorConfig = executorConfig;
      await options.executorBeforePrepare?.(plan);
      plan.assertEdgeModeAuthorized?.();
      plan.assertActiveModeAuthorized?.();
      await plan.assertPositionCarryAuthorized?.();
      calls.execute.push(plan);
      const result = { kind: plan.kind, positionAddress: plan.positionAddress, signature: `fixture-${calls.execute.length}`,
        stepIndex: 0, totalSteps: 1, blockhash: 'fixture', lastValidBlockHeight: 100,
        ...(plan.positionResidualTracking ? { positionResidualCapture: { ...plan.positionResidualIntent, messageHash: 'b'.repeat(64) } } : {}),
        ...(plan.edgeFollow ? { edgeModeId: plan.edgeModeId, edgeModeRevision: plan.edgeModeRevision,
          edgeModePortfolioFingerprint: plan.edgeModePortfolioFingerprint, edgeWidth: plan.edgeWidth,
          conversionPolicy: plan.conversionPolicy, strategyVersion: plan.strategyVersion, distribution: plan.distribution,
          movement: plan.movement, targetPolicy: plan.targetPolicy, edgeEqual: plan.edgeEqual, edgeAction: plan.edgeAction,
          sourceActiveBin: plan.sourceActiveBin, expectedActiveBin: plan.expectedActiveBin } : {}), ...options.executorResultOverride };
      await onPrepared(result);
      if (plan.kind === 'create') {
        world.positions = [position({ address: plan.positionAddress, minBinId: plan.minBinId, maxBinId: plan.maxBinId,
          allocatedMinBinId: plan.minBinId, allocatedMaxBinId: plan.maxBinId, fundedBinIds: plan.fundedBinIds,
          amountXRaw: plan.side === 'X' ? String(plan.amountRaw) : '0', amountYRaw: plan.side === 'Y' ? String(plan.amountRaw) : '0' })];
        if ((plan.side === 'X' ? pool.tokenX : pool.tokenY) === NATIVE_SOL_MINT) world.nativeLamports -= plan.amountRaw;
        else if (plan.side === 'X') world.xRaw -= plan.amountRaw;
        else world.yRaw -= plan.amountRaw;
        world.nativeLamports -= 10_055_000n;
      } else if (plan.activeRecycle) {
        const previous = world.positions[0], compound = ['compound_spot', 'reinvest_spot'].includes(plan.activeAction);
        const records = previous.sdkPosition.positionData.positionBinData.map(bin => ({ ...bin }));
        const finalRecords = compound ? records : records.filter(bin => bin.binId !== plan.outgoingBinId);
        if (compound && plan.strategyVersion === 8) {
          const spot = compatibleSpotFeeCredits({ activeBin: world.activeBin, minBinId: plan.minBinId,
            maxBinId: plan.maxBinId, binStep: 4, xBudgetRaw: plan.grossTargetXRaw, yBudgetRaw: plan.grossTargetYRaw });
          for (const amount of spot.amounts) {
            const bin = finalRecords.find(item => item.binId === amount.binId);
            if (amount.xRaw + amount.yRaw > 0n) bin.positionLiquidity = String(BigInt(bin.positionLiquidity) + 1n);
            bin.positionXAmount = String(BigInt(bin.positionXAmount) + amount.xRaw);
            bin.positionYAmount = String(BigInt(bin.positionYAmount) + amount.yRaw);
          }
        } else if (compound) {
          // Adding fees changes shares; it must never remove existing principal.
          finalRecords[0].positionLiquidity = String(BigInt(finalRecords[0].positionLiquidity) + 1n);
          finalRecords[0].positionXAmount = String(BigInt(finalRecords[0].positionXAmount) + plan.grossTargetXRaw);
          finalRecords[0].positionYAmount = String(BigInt(finalRecords[0].positionYAmount) + plan.grossTargetYRaw);
        } else finalRecords.push({ binId: plan.newBinId, positionLiquidity: '1000', positionXAmount: String(plan.grossTargetXRaw), positionYAmount: String(plan.grossTargetYRaw) });
        finalRecords.sort((a, b) => a.binId - b.binId);
        world.positions = [position({ address: plan.positionAddress, minBinId: plan.minBinId, maxBinId: plan.maxBinId,
          allocatedMinBinId: Math.min(previous.allocatedMinBinId, plan.minBinId), allocatedMaxBinId: Math.max(previous.allocatedMaxBinId, plan.maxBinId),
          fundedBinIds: [...plan.fundedBinIds], sdkPosition: { positionData: { positionBinData: finalRecords } },
          amountXRaw: String(finalRecords.reduce((sum, bin) => sum + BigInt(bin.positionXAmount), 0n)),
          amountYRaw: String(finalRecords.reduce((sum, bin) => sum + BigInt(bin.positionYAmount), 0n)),
          feeXRaw: plan.claimsFees ? '0' : previous.feeXRaw, feeYRaw: plan.claimsFees ? '0' : previous.feeYRaw })];
      } else {
        world.positions = [position({ address: plan.positionAddress, minBinId: plan.minBinId, maxBinId: plan.maxBinId,
          allocatedMinBinId: plan.minBinId, allocatedMaxBinId: plan.maxBinId, fundedBinIds: plan.fundedBinIds,
          amountXRaw: String(plan.grossTargetXRaw + (plan.compoundOnly ? BigInt(world.positions[0].amountXRaw) : 0n)),
          amountYRaw: String(plan.grossTargetYRaw + (plan.compoundOnly ? BigInt(world.positions[0].amountYRaw) : 0n)),
          feeXRaw: plan.claimsFees ? '0' : world.positions[0].feeXRaw, feeYRaw: plan.claimsFees ? '0' : world.positions[0].feeYRaw })];
      }
      await onConfirmed({ ...result, status: 'confirmed' });
    } }),
  });
  return { engine, config, state, world, calls };
}

test('a pair without SOL deploys only its selected token balances and keeps native SOL separate', async () => {
  const h = harness({ world: { xRaw: 50n, yRaw: 70n, nativeLamports: 9_000_000_000n } });
  await h.engine.tick();
  const request = h.calls.funded[0], plan = h.calls.execute[0];
  assert.equal(request.walletXRaw, 50n); assert.equal(request.walletYRaw, 70n);
  assert.equal(request.nativeWalletLamports, 9_000_000_000n);
  assert.equal('walletUsdcRaw' in request, false); assert.equal('walletNativeLamports' in request, false);
  assert.equal(plan.authorizedWalletXRaw, 50n); assert.equal(plan.authorizedWalletYRaw, 70n);
  assert.equal(plan.side, 'BOTH'); assert.equal(h.calls.balances[0].address, PAIR.address);
  assert.equal(h.state.walletFundingActivated, true); assert.equal(h.calls.create.length + h.calls.close.length, 0);
});

test('SOL on token Y receives the native budget while token X is capped by its ATA, including legacy SOL preference', async () => {
  const h = harness({ pool: nativeY, config: { startingSide: 'SOL' }, world: { xRaw: 51n, yRaw: 0n } });
  assert.equal(h.engine.startingSide, 'Y');
  await h.engine.tick();
  const plan = h.calls.execute[0];
  assert.equal(plan.authorizedWalletXRaw, 51n);
  assert.equal(plan.authorizedWalletYRaw, 1_469_900_000n);
  assert(plan.authorizedWalletYRaw < h.world.nativeLamports - 500_000_000n);
  const badX = harness({ pool: nativeY, world: { xRaw: 51n, yRaw: 0n }, mutatePlan: p => { p.authorizedWalletXRaw = 52n; } });
  await assert.rejects(badX.engine.tick(), /exceeds the observed/); assert.equal(badX.calls.execute.length, 0);
  const badY = harness({ pool: nativeY, world: { yRaw: 0n }, mutatePlan: p => { p.authorizedWalletYRaw = 2_000_000_001n; } });
  await assert.rejects(badY.engine.tick(), /exceeds the observed/); assert.equal(badY.calls.execute.length, 0);
});

test('unknown USD prices leave large apparent fees unclaimed while ordinary funding continues', async () => {
  const h = harness({ pool: nativeY, world: { positions: [position({ feeYRaw: '999999999999' })] } });
  await h.engine.tick();
  assert.equal(h.calls.funded[0].compoundFees, false);
  assert.equal(h.calls.execute[0].claimedFeeYRaw, 0n);
  assert.equal(h.calls.execute[0].claimsFees, false);
  assert(h.calls.logs.some(entry => entry.event === 'fee_valuation_unavailable'));
});

test('only SOL on X strictly over ten USD triggers, regardless of other-token fees', async () => {
  for (const nativeFee of [10_000_000n, 10_000_001n]) {
    const h = harness({ pool: nativeX, usdValuationReader: nativeUsdValuation, state: { walletFundingActivated: true },
      world: { activeBin: 102, activePriceQ64Raw: String(2000n * PRICE_Q64),
        positions: [position({ maxBinId: 104, allocatedMaxBinId: 104, fundedBinIds: [101, 103, 104], feeXRaw: String(nativeFee), feeYRaw: '999999999' })] } });
    await h.engine.tick();
    assert.equal(h.calls.funded.length, nativeFee > 10_000_000n ? 1 : 0);
    if (nativeFee > 10_000_000n) {
      assert.equal(h.calls.execute[0].claimsFees, true);
      assert.equal(h.calls.execute[0].usdValuation.tokenX, NATIVE_SOL_MINT);
    }
  }
});

test('expired or wrong-pool USD proofs cannot turn fee claiming on', async () => {
  for (const mutation of [proof => ({ ...proof, asOfMs: Date.now() - 31_000 }), proof => ({ ...proof, poolAddress: DEFAULT_POOL.address })]) {
    const h = harness({ pool: nativeX, world: { positions: [position({ feeXRaw: '20000000' })] },
      usdValuationReader: async input => mutation(await nativeUsdValuation(input)) });
    await h.engine.tick();
    assert.equal(h.calls.funded[0].compoundFees, false); assert.equal(h.calls.execute[0].claimsFees, false);
  }
});

test('a changed USD proof or below-threshold actual claimed fees is rejected before submission', async () => {
  for (const mutatePlan of [plan => { plan.usdValuation = { ...plan.usdValuation, xUsdMicroPerRawQ64: 100n * PRICE_Q64 }; },
    plan => { plan.claimedFeeXRaw = 1n; plan.claimedFeeYRaw = 0n; }]) {
    const h = harness({ pool: nativeX, usdValuationReader: nativeUsdValuation,
      world: { positions: [position({ feeXRaw: '20000000' })] }, mutatePlan });
    await assert.rejects(h.engine.tick(), /authorized USD|do not exceed/);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('an active-price change invalidates a claim quote and replans without submitting or counting a financial failure', async () => {
  const h = harness({ pool: nativeX, usdValuationReader: nativeUsdValuation,
    world: { positions: [position({ feeXRaw: '20000000' })] },
    mutatePlan: plan => { plan.activePriceQ64Raw = String(BigInt(plan.activePriceQ64Raw) + 1n); } });
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 0); assert.equal(h.state.consecutiveFailures, 0);
  assert.equal(h.state.pausedReason, null); assert(h.calls.logs.some(entry => entry.event === 'replan'));
});

test('an explicitly selected 512-bin manual position shrinks natively once, preserving previous layout recovery metadata', async () => {
  const ids = Array.from({ length: 512 }, (_, i) => i);
  const h = harness({ fresh: true, world: { activeBin: 250,
    positions: [position({ minBinId: 0, maxBinId: 511, allocatedMinBinId: 0, allocatedMaxBinId: 511, fundedBinIds: ids })] } });
  await h.engine.tick();
  assert.equal(h.calls.funded.length, 1); assert.equal(h.calls.execute[0].fundedBinIds.length, 3);
  assert.equal(h.calls.create.length + h.calls.close.length, 0); assert.equal(h.state.walletFundingActivated, true);
  const pending = h.calls.saves.find(s => s.pending)?.pending;
  assert.deepEqual(pending.previousFundedBinIds, ids); assert.equal(pending.previousMaxBinId, 511);
});

test('unselected, oversized or already-migrated wide layouts cannot be silently adopted', async () => {
  const oversized = position({ minBinId: 0, maxBinId: 512, allocatedMinBinId: 0, allocatedMaxBinId: 512, fundedBinIds: [0, 512] });
  const wide = position({ minBinId: 10, maxBinId: 20, allocatedMinBinId: 10, allocatedMaxBinId: 20, fundedBinIds: [10, 20] });
  for (const options of [{ world: { positions: [oversized] } },
    { state: { walletFundingActivated: true }, world: { positions: [wide] } },
    { config: { positionAddress: '' }, world: { positions: [wide] } }]) {
    const h = harness(options);
    await assert.rejects(h.engine.tick(), /512-bin|tight supported/);
    assert.equal(h.calls.funded.length + h.calls.create.length + h.calls.close.length, 0);
  }
});

test('missing, empty or recreation-required custom positions never cause creation or closure', async () => {
  for (const options of [{ world: { positions: [] } },
    { config: { manageExistingOnly: false }, world: { positions: [position({ hasLiquidity: false, fundedBinIds: [] })] } },
    { fundedError: Object.assign(new Error('must replace'), { code: 'RECREATE_REQUIRED' }) }]) {
    const h = harness(options);
    await assert.rejects(h.engine.tick(), /disappeared|empty|Manual approval/);
    assert.equal(h.calls.create.length + h.calls.close.length + h.calls.execute.length, 0);
  }
  assert.throws(() => harness({ fresh: true, config: { positionAddress: '', bootstrapWhenMissing: true } }), /manually created/);
  assert.throws(() => harness({ config: { executionMode: 'recreate', useWalletFunds: false } }), /native rebalancing/);
});

test('snapshot pool mismatch stops before funds or plan are requested', async () => {
  const h = harness({ snapshotPoolAddress: DEFAULT_POOL.address });
  await assert.rejects(h.engine.tick(), /selected pool/);
  assert.equal(h.calls.funded.length + h.calls.balances.length + h.calls.execute.length, 0);
});

test('canonical default-pool bootstrap confirms X creation then funds both sides in the same new account', async () => {
  const h = harness({ pool: DEFAULT_POOL, fresh: true, usdValuationReader: nativeUsdValuation,
    config: { positionAddress: '', bootstrapWhenMissing: true },
    world: { xRaw: 0n, yRaw: 1_000_000n, activePriceQ64Raw: String(PRICE_Q64 / 8n) } });
  await h.engine.tick();
  assert.equal(h.calls.create.length, 1); assert.equal(h.calls.create[0].side, 'SOL');
  assert.equal(h.calls.execute[0].side, 'X'); assert.equal(h.calls.execute[0].bootstrap, true);
  assert.equal(h.state.walletFundingActivated, false); assert.equal(h.state.pending, null);
  const created = h.state.positionAddress;
  await h.engine.tick();
  assert.equal(h.calls.create.length, 1); assert.equal(h.calls.close.length, 0);
  assert.equal(h.calls.funded.length, 1); assert.equal(h.calls.execute[1].side, 'BOTH');
  assert.equal(h.calls.execute[1].positionAddress, created); assert.equal(h.calls.execute[1].claimsFees, false);
  assert.equal(h.state.walletFundingActivated, true); assert.equal(h.state.positionAddress, created);
});

test('OFF holds fees with no compatible existing inactive bin and compounds after a natural exit', async () => {
  let quoteCalls = 0;
  const h = harness({ pool: nativeX, config: { width: 1, oneBinAssetPolicy: 'X', walletFundingLimit: 'positions_only' },
    state: { walletFundingActivated: true }, usdValuationReader: async input => { quoteCalls++; return nativeUsdValuation(input); },
    compoundError: Object.assign(new Error('No existing inactive bin can receive these fees.'), { code: 'COMPOUND_WAIT' }),
    world: { activeBin: 102, positions: [position({ minBinId: 102, maxBinId: 102, allocatedMinBinId: 102,
      allocatedMaxBinId: 102, fundedBinIds: [102], amountYRaw: '0', feeXRaw: '11000000' })] } });
  for (let i = 0; i < 3; i++) await h.engine.tick();
  assert.equal(quoteCalls, 3); assert.equal(h.calls.funded.length + h.calls.execute.length, 0);
  assert.equal(h.calls.compound.length, 3); assert.equal(h.calls.balances.length, 3);
  assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
  assert.equal(h.world.positions[0].feeXRaw, '11000000');
  assert.equal(h.calls.logs.filter(entry => entry.event === 'hold' && entry.reason === 'active_funded_bin').length, 1);
  assert.equal(h.calls.logs.filter(entry => entry.event === 'fee_compound_wait').length, 1);
  h.world.activeBin = 103;
  await h.engine.tick();
  assert.equal(h.calls.funded.length, 1); assert.equal(h.calls.funded[0].compoundFees, true);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw, 0n); assert.equal(h.calls.execute[0].authorizedWalletYRaw, 0n);
  assert.equal(h.calls.create.length + h.calls.close.length, 0);
});

test('an inactive gap between funded sides may compound even though active lies inside the min/max span', async () => {
  const h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' },
    usdValuationReader: nativeUsdValuation, state: { walletFundingActivated: true },
    world: { activeBin: 102, positions: [position({ maxBinId: 104, allocatedMaxBinId: 104,
      fundedBinIds: [101, 103, 104], feeXRaw: '11000000' })] } });
  await h.engine.tick();
  assert.equal(h.calls.funded.length, 1); assert.equal(h.calls.execute[0].claimsFees, true);
  assert.equal(h.calls.execute[0].fundedBinIds.includes(102), false);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw, 0n); assert.equal(h.calls.execute[0].authorizedWalletYRaw, 0n);
});

test('initial manual migration and later width changes hold funded active bins without clearing migration state', async () => {
  for (const [activated, width] of [[false, 1], [true, 5]]) {
    const h = harness({ config: { walletFundingLimit: 'positions_only', width, oneBinAssetPolicy: 'X' },
      state: { walletFundingActivated: activated }, world: { activeBin: 102 } });
    await h.engine.tick();
    assert.equal(h.calls.funded.length + h.calls.execute.length + h.calls.balances.length, 0);
    assert.equal(h.state.walletFundingActivated, activated); assert.equal(h.state.consecutiveFailures, 0);
    h.world.activeBin = 100;
    await h.engine.tick();
    assert.equal(h.calls.funded.length, 1); assert.equal(h.calls.funded[0].width, width);
    assert.equal(h.calls.execute[0].fundedBinIds.length, width); assert.equal(h.state.walletFundingActivated, true);
    assert.equal(h.calls.create.length + h.calls.close.length, 0);
  }
});

function manualRequest(h, changes = {}) {
  const now = Date.now();
  return { id: randomUUID(), owner: key(34), poolAddress: h.config.poolAddress, positionAddress: h.config.positionAddress,
    placement: 'active', state: 'claimed', requestedAtMs: now, expiresAtMs: now + 30_000, ...changes };
}

test('explicit manual placement can enter the funded active bin once, records receipt and preserves automatic target width', async () => {
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, world: { activeBin: 102 } });
  const request = manualRequest(h); let prepared;
  await h.engine.rebalanceActive(request, { onPrepared: details => { prepared = details; } });
  assert.equal(h.calls.manual.length, 1); assert.equal(h.calls.funded.length, 0);
  assert.deepEqual(h.calls.execute[0].fundedBinIds, [102]); assert.equal(h.config.width, 3);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw + h.calls.execute[0].authorizedWalletYRaw, 0n);
  assert.equal(prepared.manualActiveRequestId, request.id); assert.equal(prepared.manualActiveExpiresAtMs, request.expiresAtMs);
  assert.equal(h.state.lastManualActive.requestId, request.id); assert.equal(h.state.lastManualActive.signature, prepared.signature);
  await assert.rejects(h.engine.rebalanceActive(request), /already has a confirmed receipt/);
  assert.equal(h.calls.manual.length, 1);
  await h.engine.tick(); assert.equal(h.calls.funded.length, 0, 'automatic policy holds while the manually funded bin trades');
  h.world.activeBin = 100; await h.engine.tick(); assert.equal(h.calls.funded[0].width, 3);
});

test('manual authorization rejects expiry, foreign binding and unclaimed requests without building or executing', async () => {
  for (const change of [{ owner: key(3) }, { positionAddress: key(4) }, { poolAddress: DEFAULT_POOL.address }, { state: 'queued' },
    { requestedAtMs: Date.now() - 31_000, expiresAtMs: Date.now() - 1000 }]) {
    const h = harness({ config: { walletFundingLimit: 'positions_only' } });
    await assert.rejects(h.engine.rebalanceActive(manualRequest(h, change)));
    assert.equal(h.calls.manual.length + h.calls.execute.length, 0);
  }
});

test('manual plans cannot bypass single atomic active-bin proof or zero external funding', async () => {
  for (const override of [{ transactions: [{}, {}] }, { authorizedWalletYRaw: 1n }, { expectedActiveBin: 999 },
    { validateSimulationPosition: undefined }, { externalSwaps: true }]) {
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, manualPlanOverride: override });
    await assert.rejects(h.engine.rebalanceActive(manualRequest(h)));
    assert.equal(h.calls.execute.length, 0);
  }
});

test('failed durable manual submit update leaves the exact pending signature and never creates a final receipt', async () => {
  const h = harness({ config: { walletFundingLimit: 'positions_only' } });
  const request = manualRequest(h);
  await assert.rejects(h.engine.rebalanceActive(request, { onPrepared: () => { throw new Error('store busy'); } }), /store busy/);
  assert.equal(h.state.pending.manualActiveRequestId, request.id); assert.equal(h.state.lastManualActive, undefined);
  assert.equal(h.calls.execute.length, 1);
});

function activeMode(changes = {}) {
  return { id: randomUUID(), revision: 1, enabled: true, owner: key(34), poolAddress: PAIR.address, positionAddress: key(33),
    portfolioFingerprint: 'a'.repeat(64), placement: 'active-range', updatedAtMs: Date.now(), ...changes };
}

function equalActiveMode(changes = {}) {
  return activeMode({ strategyVersion: 5, distribution: 'equal-value', activeConversionPolicy: 'full', ...changes });
}

function shiftActiveMode(changes = {}) {
  return equalActiveMode({ strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge', ...changes });
}

function recycleActiveMode(changes = {}) {
  return activeMode({ strategyVersion: 7, distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step',
    activeConversionPolicy: 'recycled-only', feeDistribution: 'spot', ...changes });
}

function compatibleActiveMode(changes = {}) {
  return recycleActiveMode({ strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible',
    combinedFeeThresholdUsdMicro: '20000000', ...changes });
}

test('fees OFF leaves accrued fees and previously claimed credits alone while price is inside the range', async () => {
  const mode = compatibleActiveMode(); let valuations = 0, prepares = 0;
  const manager = { state: { positions: { [key(33)]: { xRaw: '11000000', yRaw: '22000000' } } },
    async prepare() { prepares++; throw Error('Fee credits must not be prepared for spending.'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, manageFees: false, positionResidualTracking: true },
    coherentSource: true, residualManager: manager, activeModeReader: () => mode,
    usdValuationReader: async () => { valuations++; throw Error('Fees OFF must skip USD quotes.'); },
    state: { walletFundingActivated: true }, world: { activeBin: 103,
      positions: [recycleSource(103, { feeXRaw: '100000000', feeYRaw: '200000000' })] } });
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 0); assert.equal(h.calls.activeRange.length, 0);
  assert.equal(valuations, 0); assert.equal(prepares, 0);
  assert.equal(h.world.positions[0].feeXRaw, '100000000'); assert.equal(h.world.positions[0].feeYRaw, '200000000');
  assert.equal(h.state.lastCompound, undefined); assert.equal(h.state.pausedReason, null);
});

test('fees OFF still rotates one endpoint without touching accrued fees or spending old fee credit', async () => {
  const mode = compatibleActiveMode(); let captured = 0;
  const manager = { state: { positions: { [key(33)]: { xRaw: '11', yRaw: '22' } } },
    async prepare(input) { assert.equal(input.useCredits, false); const result = leftoverReservation(input.pool, input.balances, input.positionAddress);
      result.positionCarry = null; result.intent.usedXRaw = '0'; result.intent.usedYRaw = '0'; return result; },
    async confirmed({ intent }) { captured++; assert.equal(intent.usedXRaw, '0'); assert.equal(intent.usedYRaw, '0'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, manageFees: false, positionResidualTracking: true }, coherentSource: true,
    residualManager: manager, activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 106, positions: [recycleSource(106, { feeXRaw: '100000000', feeYRaw: '200000000' })] } });
  const execute = h.engine.executor.execute;
  h.engine.executor.execute = async plan => { await execute(plan); return { status: 'confirmed' }; };
  const result = await h.engine.tick(), plan = h.calls.execute[0];
  assert.equal(plan.activeAction, 'recycle_up'); assert.equal(plan.claimsFees, false); assert.equal(plan.positionCarry, undefined);
  assert.equal(plan.claimedFeeXRaw + plan.claimedFeeYRaw, 0n);
  assert.equal(plan.grossAvailableXRaw + plan.grossAvailableYRaw, 100n);
  assert.equal(h.world.positions[0].feeXRaw, '100000000'); assert.equal(h.world.positions[0].feeYRaw, '200000000');
  assert.equal(h.state.lastCompound, undefined); assert.equal(captured, 1);
  assert.equal(result.status, 'confirmed'); assert.equal(result.retry.reason, 'confirmed_endpoint_step');
});

test('fees OFF also stops legacy SOL-threshold decisions and direct fee-only entry points', async () => {
  const h = harness({ pool: nativeY, config: { manageFees: false } });
  h.engine.usdValuationReader = async () => { throw Error('No fee quote is needed.'); };
  assert.equal((await h.engine.feePolicy(position({ feeXRaw: '1000000000', feeYRaw: '1000000000' }), h.world)).compoundFees, false);
  assert.equal(await h.engine.compoundFeesOnly(position(), h.world), false);
  for (const plan of [{ claimsFees: true }, { activeAction: 'compound_spot' }, { activeAction: 'reinvest_spot' }, { positionCarry: {} }]) {
    await assert.rejects(h.engine.execute(plan), error => error.code === 'FEE_MANAGEMENT_DISABLED');
  }
  assert.equal(h.calls.execute.length, 0);
});

test('Active v8 claims at $20 combined inside the range, including token-only fees, without withdrawing principal', async () => {
  for (const [feeXRaw, feeYRaw, claims] of [['10000000', '9999999', false], ['10000000', '10000000', true],
    ['20000000', '0', true], ['0', '20000000', true]]) {
    const mode = compatibleActiveMode();
    const original = recycleSource(103, { feeXRaw, feeYRaw });
    const h = harness({ pool: nativeY, config: { ...equalActiveConfig, minReserveLamports: 50000000n }, coherentSource: true,
      usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 103, positions: [original] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, Number(claims));
    if (!claims) continue;
    const plan = h.calls.execute[0];
    assert.equal(plan.activeAction, 'compound_spot'); assert.equal(plan.claimsFees, true);
    assert.equal(plan.principalWithdrawnXRaw + plan.principalWithdrawnYRaw, 0n);
    assert.equal(plan.positionCreditLedger.swap, undefined); assert(!plan.feeDepositBinIds.includes(103));
    assert.deepEqual(plan.fundedBinIds, original.fundedBinIds);
    assert.equal(h.state.lastCompound.totalFeeUsdMicro, '20000000');
    assert.equal(h.state.lastCompound.strategyVersion, 8);
    assert.equal(h.state.lastCompound.feeReinvestmentPolicy, 'no-swap-compatible');
    assert.equal(h.world.nativeLamports, 2000000000n, 'the fee plan cannot consume unrelated native wallet principal');
  }
});

test('Active v8 already-claimed credits reinvest without another $20 or an out-of-range move', async () => {
  const mode = compatibleActiveMode(); let captures = 0;
  const manager = { state: { positions: { [key(33)]: { xRaw: '11', yRaw: '22' } } },
    async prepare(input) { assert.equal(input.useCredits, true); return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed() { captures++; } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, coherentSource: true,
    residualManager: manager, activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 103, positions: [recycleSource(103)] } });
  await h.engine.tick();
  const plan = h.calls.execute[0];
  assert.equal(plan.activeAction, 'reinvest_spot'); assert.equal(plan.claimsFees, false);
  assert.equal(plan.claimedFeeXRaw + plan.claimedFeeYRaw + plan.principalWithdrawnXRaw + plan.principalWithdrawnYRaw, 0n);
  assert.equal(plan.grossAvailableXRaw, 11n); assert.equal(plan.grossAvailableYRaw, 22n);
  assert.equal(captures, 1); assert.equal(h.state.lastCompound, undefined);
  await h.engine.tick(); assert.equal(h.calls.execute.length, 1, 'do not churn queued rounding dust in an immediate retry');
});

test('Active v8 rotation cannot consume any deferred credit even while fee deposits are cooling down', async () => {
  const mode = compatibleActiveMode(); const used = [];
  const manager = { state: { positions: { [key(33)]: { xRaw: '11', yRaw: '22' } } },
    async prepare(input) { used.push(input.useCredits); const result = leftoverReservation(input.pool, input.balances, input.positionAddress);
      result.positionCarry = null; result.intent.usedXRaw = '0'; result.intent.usedYRaw = '0'; return result; },
    async confirmed({ intent }) { assert.equal(intent.creditXRaw, '11'); assert.equal(intent.usedXRaw, '0'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, coherentSource: true,
    residualManager: manager, activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 106, positions: [recycleSource(106)] } });
  h.engine.activeSpotRetryAt = Date.now() + 30000;
  await h.engine.tick();
  assert.deepEqual(used, [false]); const plan = h.calls.execute[0];
  assert.equal(plan.activeAction, 'recycle_up'); assert.equal(plan.positionCarry, undefined);
  assert.equal(plan.authorizedPositionCreditsXRaw, undefined); assert.equal(plan.claimsFees, false);
  assert.equal(plan.grossAvailableXRaw + plan.grossAvailableYRaw, 100n);
});

test('Active v8 claims both assets without a deposit when its only funded bin is active', async () => {
  const mode = compatibleActiveMode();
  const original = recycleSource(101, { width: 1, feeXRaw: '10000000', feeYRaw: '10000000' });
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, width: 1 }, coherentSource: true,
    usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 101, positions: [original] } });
  await h.engine.tick(); const plan = h.calls.execute[0];
  assert.equal(plan.activeAction, 'compound_spot'); assert.equal(plan.feeClaimOnly, true);
  assert.equal(plan.feeDepositedXRaw + plan.feeDepositedYRaw, 0n); assert.deepEqual(plan.feeDepositBinIds, []);
  assert.deepEqual(h.world.positions[0].sdkPosition.positionData.positionBinData, original.sdkPosition.positionData.positionBinData);
  assert.equal(h.world.positions[0].feeXRaw, '0'); assert.equal(h.world.positions[0].feeYRaw, '0');
  assert.equal(h.state.lastCompound.totalFeeUsdMicro, '20000000');
});

test('Active v8 defers already-claimed fees if the active-only range cannot accept either asset', async () => {
  const mode = compatibleActiveMode(); let captured = 0;
  const manager = { state: { positions: { [key(33)]: { xRaw: '11', yRaw: '22' } } },
    async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed() { captured++; } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, width: 1, positionResidualTracking: true }, coherentSource: true,
    residualManager: manager, activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 101, positions: [recycleSource(101, { width: 1 })] } });
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 0); assert.equal(captured, 0);
  assert.equal(h.state.pausedReason, null); assert.equal(manager.state.positions[key(33)].xRaw, '11');
});

test('unchanged post-tax dust does not repeatedly build fee transactions, while a new active bin gets a fresh chance', async () => {
  const mode = compatibleActiveMode(); let builds = 0;
  const manager = { state: { positions: { [key(33)]: { xRaw: '11', yRaw: '22' } } },
    async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed() {} };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, coherentSource: true,
    residualManager: manager, activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 103, positions: [recycleSource(103)] }, activeBuildHook(request) {
      if (request.activeAction === 'reinvest_spot') { builds++; throw Object.assign(Error('Post-tax dust cannot fund a Spot bin.'), { code: 'EQUAL_WAIT' }); }
    } });
  await h.engine.tick(); assert.equal(builds, 1); assert.equal(h.calls.execute.length, 0);
  h.engine.activeSpotRetryAt = 0;
  await h.engine.tick(); assert.equal(builds, 1, 'unchanged dust remains queued rather than paying for another quote');
  h.world.activeBin = 104;
  await h.engine.tick(); assert.equal(builds, 2, 'price movement immediately makes the deferred assets eligible for a fresh check');
  assert.equal(h.state.pending, null); assert.equal(h.state.pausedReason, null);
});

function recycleSource(activeBin, { minBinId = 101, width = 5, ...changes } = {}) {
  const records = Array.from({ length: width }, (_item, index) => ({ binId: minBinId + index,
    positionLiquidity: String(1000 + index),
    positionXAmount: minBinId + index < activeBin ? '0' : minBinId + index === activeBin ? '40' : '100',
    positionYAmount: minBinId + index > activeBin ? '0' : minBinId + index === activeBin ? '60' : '100' }));
  return position({ minBinId, maxBinId: minBinId + width - 1, allocatedMinBinId: minBinId, allocatedMaxBinId: minBinId + width - 1,
    fundedBinIds: records.map(bin => bin.binId), sdkPosition: { positionData: { positionBinData: records } },
    amountXRaw: String(records.reduce((sum, bin) => sum + BigInt(bin.positionXAmount), 0n)),
    amountYRaw: String(records.reduce((sum, bin) => sum + BigInt(bin.positionYAmount), 0n)), ...changes });
}

test('Active v7 rotates only the opposite endpoint while retaining every other principal share', async () => {
  for (const width of [1, 5, 10]) for (const direction of ['up', 'down']) {
    const min = 101, max = min + width - 1, activeBin = direction === 'up' ? max + 1 : min - 1;
    const mode = recycleActiveMode(), original = recycleSource(activeBin, { width });
    const h = harness({ pool: nativeY, config: { ...equalActiveConfig, width }, coherentSource: true,
      activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin, positions: [original] } });
    const result = await h.engine.tick(), plan = h.calls.execute[0];
    assert.equal(plan.activeAction, direction === 'up' ? 'recycle_up' : 'recycle_down');
    assert.equal(plan.outgoingBinId, direction === 'up' ? min : max);
    assert.equal(plan.newBinId, direction === 'up' ? max + 1 : min - 1);
    assert.equal(plan.fundedBinIds.length, width); assert.equal(plan.claimsFees, false);
    assert.equal(plan.principalWithdrawnXRaw + plan.principalWithdrawnYRaw, 100n);
    assert.equal(plan.grossAvailableXRaw + plan.grossAvailableYRaw, 100n, 'whole-position principal cannot enter the recycle budget');
    assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw, 0n);
    const finalRecords = h.world.positions[0].sdkPosition.positionData.positionBinData;
    for (const retained of original.sdkPosition.positionData.positionBinData.filter(bin => bin.binId !== plan.outgoingBinId)) {
      assert.deepEqual(finalRecords.find(bin => bin.binId === retained.binId), retained);
    }
    assert.equal(h.state.lastActiveFollow.strategyVersion, 7);
    assert.equal(h.state.lastActiveFollow.activeAction, plan.activeAction);
    assert.equal(result.retry.kind, 'active-recycle');
    assert.equal(h.calls.edgeRange.length + h.calls.close.length + h.calls.create.length + h.calls.funded.length, 0);
  }
});

test('Active v7 large gaps catch up through fresh one-bin steps rather than a whole-range rebuild', async () => {
  const activeBin = 108, mode = recycleActiveMode(), original = recycleSource(activeBin);
  const h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true, activeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin, positions: [original] } });
  for (const upper of [106, 107, 108]) {
    const result = await h.engine.tick(), plan = h.calls.execute.at(-1);
    assert.equal(plan.newBinId, upper); assert.equal(plan.outgoingBinId, upper - 5);
    assert.equal(plan.principalWithdrawnYRaw, 100n);
    assert.equal(result.retry.kind, 'active-recycle');
  }
  assert.equal(h.calls.execute.length, 3);
  assert.deepEqual(h.world.positions[0].fundedBinIds, [104, 105, 106, 107, 108]);
  const final = h.world.positions[0].sdkPosition.positionData.positionBinData;
  for (const bin of original.sdkPosition.positionData.positionBinData.filter(bin => bin.binId >= 104)) assert.deepEqual(final.find(item => item.binId === bin.binId), bin);
  await h.engine.tick(); assert.equal(h.calls.execute.length, 3, 'endpoint trading holds once the range catches up');
});

test('Active v7 holds both endpoints and refuses to repair a mismatched count or sparse layout by moving retained principal', async () => {
  for (const current of [recycleSource(101), recycleSource(105), recycleSource(106, { width: 3 }),
    recycleSource(106, { fundedBinIds: [101, 102, 104, 105], minBinId: 101, maxBinId: 105 })]) {
    const activeBin = current.fundedBinIds.length === 5 ? current.sdkPosition.positionData.positionBinData[0].positionXAmount === '40' ? 101 : 105 : 106;
    const mode = recycleActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true,
      activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin, positions: [current] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length + h.calls.activeRange.length + h.calls.funded.length, 0);
    assert.equal(h.state.pausedReason, null);
    if (current.fundedBinIds.length !== 5) assert(h.calls.logs.some(entry => entry.event === 'active_recycle_wait' && entry.reason === 'layout_mismatch'));
  }
});

test('Active v7 compounds both earned fee assets using a separate Spot action without withdrawing principal', async () => {
  for (const activeBin of [101, 103, 105, 106]) for (const feeYRaw of ['10000000', '10000001']) {
    const mode = recycleActiveMode(), original = recycleSource(activeBin, { feeXRaw: '7', feeYRaw });
    const h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true, usdValuationReader: nativeUsdValuation,
      activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin, positions: [original] } });
    await h.engine.tick();
    if (feeYRaw === '10000000' && activeBin <= 105) { assert.equal(h.calls.execute.length, 0); continue; }
    const plan = h.calls.execute[0];
    if (feeYRaw === '10000000') {
      assert.equal(plan.activeAction, 'recycle_up'); assert.equal(plan.claimsFees, false); assert.equal(h.world.positions[0].feeYRaw, feeYRaw); continue;
    }
    assert.equal(plan.activeAction, 'compound_spot'); assert.equal(plan.distribution, 'spot'); assert.equal(plan.feeDistribution, 'spot');
    assert.equal(plan.principalWithdrawnXRaw + plan.principalWithdrawnYRaw, 0n);
    assert.equal(plan.grossAvailableXRaw, 7n); assert.equal(plan.grossAvailableYRaw, 10000001n);
    assert.equal(plan.claimsFees, true); assert.equal(plan.claimedFeeXRaw, 7n);
    assert.equal(plan.outgoingBinId, null); assert.equal(plan.newBinId, null);
    assert.deepEqual(plan.fundedBinIds, original.fundedBinIds);
    const final = h.world.positions[0].sdkPosition.positionData.positionBinData;
    for (const bin of original.sdkPosition.positionData.positionBinData) assert(BigInt(final.find(item => item.binId === bin.binId).positionLiquidity) >= BigInt(bin.positionLiquidity));
    assert.equal(h.state.lastCompound.solFeeUsdMicro, '10000001');
    await h.engine.tick();
    assert.equal(h.calls.execute.filter(item => item.claimsFees).length, 1, 'claimed fees cannot be reinvested twice');
    if (activeBin > 105) assert.equal(h.calls.execute.at(-1).activeAction, 'recycle_up', 'rotation remains separate from fee additions');
  }
});

test('Active v7 uses only verified own carry alongside one outgoing bin and preserves wallet-floor binding', async () => {
  const mode = recycleActiveMode(); let captured = 0;
  const manager = { async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed({ intent }) { captured++; assert.equal(intent.usedXRaw, '11'); assert.equal(intent.usedYRaw, '22'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, coherentSource: true,
    residualManager: manager, activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin: 106, positions: [recycleSource(106)] } });
  await h.engine.tick(); const plan = h.calls.execute[0];
  assert.equal(plan.principalWithdrawnXRaw, 0n); assert.equal(plan.principalWithdrawnYRaw, 100n);
  assert.equal(plan.grossAvailableXRaw, 11n); assert.equal(plan.grossAvailableYRaw, 122n);
  assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw, 0n);
  assert.equal(plan.protectedWalletBalances.xRaw, '999989');
  assert.equal(plan.protectedWalletBalances.nativeLamports, '50000000');
  assert.equal(h.state.lastLeftoverReinvestment.xRaw, '11'); assert.equal(captured, 1);
});

test('a temporarily unavailable Spot fee add does not block an outside-range endpoint rotation or withdraw retained principal', async () => {
  const mode = recycleActiveMode(); let failFeeOnce = true;
  const h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true, usdValuationReader: nativeUsdValuation,
    activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 106, positions: [recycleSource(106, { feeXRaw: '7', feeYRaw: '10000001' })] },
    activeBuildHook: request => {
      if (request.activeAction === 'compound_spot' && failFeeOnce) { failFeeOnce = false; throw Object.assign(Error('Temporary Spot quote change'), { code: 'EQUAL_WAIT' }); }
    } });
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 0); assert.equal(h.state.consecutiveFailures, 0);
  await h.engine.tick();
  assert.equal(h.calls.execute[0].activeAction, 'recycle_up'); assert.equal(h.calls.execute[0].claimsFees, false);
  assert.equal(h.world.positions[0].feeYRaw, '10000001', 'rotation cannot claim or consume the pending fees');
  h.engine.activeSpotRetryAt = 0;
  await h.engine.tick();
  assert.equal(h.calls.execute.at(-1).activeAction, 'compound_spot');
  assert.equal(h.calls.execute.at(-1).principalWithdrawnXRaw + h.calls.execute.at(-1).principalWithdrawnYRaw, 0n);
});

test('Active v7 rejects whole-principal withdrawals, retained-share changes, fake Spot policies and mixed authorization', async () => {
  for (const override of [{ principalWithdrawnYRaw: 500n }, { grossAvailableYRaw: 500n }, { retainedBinShares: [] },
    { retainedBinShares: [102, 103, 104, 105].map(binId => ({ binId, liquidityShareRaw: '999' })) },
    { distribution: 'equal-value' }, { feeDistribution: 'curve' }, { movement: 'minimal-shift' }, { targetPolicy: 'post-swap-edge' },
    { activeConversionPolicy: 'full' }, { activeEqual: true }, { edgeFollow: false }, { edgeModeId: randomUUID() },
    { outgoingBinId: 105 }, { newBinId: 108 }, { retainedBinIds: [103, 104, 105] },
    { minBinId: 104, maxBinId: 108, fundedBinIds: [104, 105, 106, 107, 108] },
    { sourceFundedBinIds: [101, 102, 103, 103, 105] }, { sourceAllocatedMaxBinId: 106 },
    { claimsFees: true }, { claimedFeeYRaw: 1n }, { authorizedWalletYRaw: 1n }, { activeWidth: 3 },
    { validateSimulationState: undefined }, { validateSimulationPosition: undefined }, { simulationStateAccounts: [] }]) {
    const mode = recycleActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true,
      activeModeReader: () => mode, activePlanOverride: override, state: { walletFundingActivated: true },
      world: { activeBin: 106, positions: [recycleSource(106)] } });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
  }
});

test('Active v7 cannot act on another wallet or LP coherent snapshot and cancels post-conversion reentry', async () => {
  for (const coherentSourceOverride of [{ owner: key(35) }, { poolAddress: key(35) }, { positionAddress: key(35) }]) {
    const mode = recycleActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true, coherentSourceOverride,
      activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin: 106, positions: [recycleSource(106)] } });
    await assert.rejects(h.engine.tick(), /coherent source/); assert.equal(h.calls.execute.length, 0);
  }
  for (const expectedActiveBin of [105, 100]) {
    const mode = recycleActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true,
      activeModeReader: () => mode, activePlanOverride: { expectedActiveBin }, state: { walletFundingActivated: true },
      world: { activeBin: 106, positions: [recycleSource(106)] } });
    await h.engine.tick(); assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pausedReason, null);
    assert.equal(h.state.consecutiveFailures, 0);
  }
});

test('Active v7 mode changes before preparation cancel recycling without moving principal or claiming fees', async () => {
  for (const change of ['off', 'revision', 'policy']) {
    let mode = recycleActiveMode();
    const h = harness({ pool: nativeY, config: equalActiveConfig, coherentSource: true, activeModeReader: () => mode,
      executorBeforePrepare() { mode = change === 'off' ? { ...mode, enabled: false } : change === 'revision' ? { ...mode, revision: mode.revision + 1 }
        : { ...mode, strategyVersion: 6, distribution: 'equal-value', movement: 'minimal-shift', targetPolicy: 'post-swap-edge', activeConversionPolicy: 'full' }; },
      state: { walletFundingActivated: true }, world: { activeBin: 106, positions: [recycleSource(106)] } });
    await h.engine.tick(); assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
    assert.equal(h.state.pausedReason, null); assert.equal(h.state.consecutiveFailures, 0);
  }
});

function sourceRange(minBinId, width, changes = {}) {
  return position({ minBinId, maxBinId: minBinId + width - 1, allocatedMinBinId: minBinId,
    allocatedMaxBinId: minBinId + width - 1, fundedBinIds: Array.from({ length: width }, (_item, index) => minBinId + index), ...changes });
}

test('Active v6 shifts only far enough in either direction, including gaps and selected one/five/ten-bin widths', async () => {
  for (const width of [1, 5, 10]) for (const gap of [1, 7]) for (const direction of ['up', 'down']) {
    const current = sourceRange(100, width), activeBin = direction === 'up' ? current.maxBinId + gap : current.minBinId - gap;
    const mode = shiftActiveMode(), h = harness({ config: { ...equalActiveConfig, width }, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin, positions: [current] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 1); assert.equal(h.calls.activeRange.length, 1);
    const plan = h.calls.execute[0], expectedLower = direction === 'up' ? activeBin - width + 1 : activeBin;
    assert.equal(plan.minBinId, expectedLower); assert.equal(plan.maxBinId, expectedLower + width - 1);
    assert.equal(direction === 'up' ? plan.maxBinId : plan.minBinId, activeBin);
    assert.deepEqual(plan.fundedBinIds, Array.from({ length: width }, (_item, index) => expectedLower + index));
    assert.equal(plan.activeAction, `shift_${direction}`); assert.equal(plan.strategyVersion, 6);
    assert.equal(plan.movement, 'minimal-shift'); assert.equal(plan.targetPolicy, 'post-swap-edge');
    assert.equal(plan.distribution, 'equal-value'); assert.equal(typeof plan.validateSimulationState, 'function');
    assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw, 0n);
    assert.equal(h.calls.executorConfig.minReserveLamports, 50_000_000n);
    assert.equal(h.state.lastActiveFollow.strategyVersion, 6); assert.equal(h.state.lastActiveFollow.activeAction, `shift_${direction}`);
    assert.equal(h.calls.edgeRange.length + h.calls.funded.length + h.calls.create.length + h.calls.close.length, 0);
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 1, 'an active endpoint remains inside the rebuilt full range and must not shift again');
  }
});

test('Active v6 waits at both funded endpoints and never inherits the outer-twenty-percent Edge trigger', async () => {
  for (const activeBin of [100, 102, 104]) {
    const mode = shiftActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin, positions: [sourceRange(100, 5)] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length + h.calls.activeRange.length + h.calls.edgeRange.length, 0);
    assert(h.calls.logs.some(row => row.event === 'hold' && row.reason === 'active_range_contains_price'));
  }
});

test('Active v6 places the converted active price at the same crossed edge rather than freezing the pre-swap window', async () => {
  for (const [activeBin, expectedActiveBin, expected] of [[105, 108, [104, 105, 106, 107, 108]], [99, 96, [96, 97, 98, 99, 100]]]) {
    const mode = shiftActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, activePlanOverride: { expectedActiveBin },
      world: { activeBin, positions: [sourceRange(100, 5)] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 1);
    const plan = h.calls.execute[0];
    assert.equal(plan.sourceActiveBin, activeBin); assert.equal(plan.expectedActiveBin, expectedActiveBin);
    assert.deepEqual(plan.fundedBinIds, expected);
    assert.equal(activeBin > 104 ? plan.maxBinId : plan.minBinId, expectedActiveBin);
  }
});

test('Active v6 discards a conversion that reenters the old range or reverses the exit direction', async () => {
  for (const [activeBin, expectedActiveBin] of [[105, 104], [105, 99], [99, 100], [99, 105]]) {
    const mode = shiftActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, activePlanOverride: { expectedActiveBin },
      world: { activeBin, positions: [sourceRange(100, 5)] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
    assert.equal(h.state.pausedReason, null); assert.equal(h.state.consecutiveFailures, 0);
    assert(h.calls.logs.some(row => row.event === 'edge_range_wait'));
  }
});

test('Active v6 repairs a wrong width without recentering an already contained price', async () => {
  for (const [width, expected] of [[1, [102]], [2, [101, 102]], [5, [101, 102, 103, 104, 105]], [10, [101, 102, 103, 104, 105, 106, 107, 108, 109, 110]]]) {
    const mode = shiftActiveMode(), h = harness({ config: { ...equalActiveConfig, width }, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 102, positions: [sourceRange(101, 3)] } });
    await h.engine.tick();
    assert.equal(h.calls.execute[0].activeAction, 'resize');
    assert.deepEqual(h.calls.execute[0].fundedBinIds, expected);
  }
});

test('Active v6 SOL fees strictly over ten dollars compound in the existing window, including both endpoints', async () => {
  for (const activeBin of [100, 104]) for (const feeYRaw of ['10000000', '10000001']) {
    const mode = shiftActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig, usdValuationReader: nativeUsdValuation,
      activeModeReader: () => mode, state: { walletFundingActivated: true },
      world: { activeBin, positions: [sourceRange(100, 5, { feeXRaw: '7', feeYRaw })] } });
    await h.engine.tick();
    if (feeYRaw === '10000000') { assert.equal(h.calls.execute.length, 0); continue; }
    const plan = h.calls.execute[0];
    assert.equal(plan.activeAction, 'compound_equal'); assert.equal(plan.claimsFees, true);
    assert.deepEqual(plan.fundedBinIds, [100, 101, 102, 103, 104]);
    assert.equal(plan.claimedFeeXRaw, 7n); assert.equal(plan.claimedFeeYRaw, 10000001n);
    assert.equal(h.state.lastActiveFollow.strategyVersion, 6);
    assert.equal(h.state.lastCompound.solFeeUsdMicro, '10000001');
    await h.engine.tick(); assert.equal(h.calls.execute.length, 1, 'the same fee assets cannot compound twice');
  }
});

test('Active v6 retains isolated leftover funding and protected wallet balances during a minimum shift', async () => {
  const mode = shiftActiveMode(); let captures = 0;
  const manager = { async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed({ intent }) { captures++; assert.equal(intent.usedXRaw, '11'); assert.equal(intent.usedYRaw, '22'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, residualManager: manager,
    activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin: 105, positions: [sourceRange(100, 5)] } });
  await h.engine.tick();
  const plan = h.calls.execute[0];
  assert.deepEqual(plan.fundedBinIds, [101, 102, 103, 104, 105]);
  assert.equal(plan.positionCarry.positionAddress, key(33)); assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw, 0n);
  assert.equal(plan.authorizedPositionCreditsXRaw, 11n); assert.equal(plan.authorizedPositionCreditsYRaw, 22n);
  assert.equal(plan.grossAvailableXRaw, 10011n); assert.equal(plan.grossAvailableYRaw, 1022n);
  assert.equal(plan.protectedWalletBalances.xRaw, '999989'); assert.equal(plan.protectedWalletBalances.nativeLamports, '50000000');
  assert.equal(h.state.lastLeftoverReinvestment.xRaw, '11'); assert.equal(captures, 1);
});

test('Active v6 rejects centered targets, old policy reuse, changed source, wrong direction and width before execution', async () => {
  const centered = [103, 104, 105, 106, 107];
  for (const override of [
    { minBinId: 103, maxBinId: 107, fundedBinIds: centered,
      expectedSimulationPosition: { address: key(33), owner: key(34), poolAddress: PAIR.address, fundedBinIds: centered } },
    { strategyVersion: 5, movement: 'recenter', targetPolicy: 'post-swap-center' },
    { movement: 'recenter' }, { targetPolicy: 'post-swap-center' }, { activeAction: 'shift_down' }, { activeAction: 'recenter' },
    { sourceActiveBin: 104 }, { sourceFundedMinBinId: 99 }, { sourceFundedBinIds: [100, 101, 102, 102, 104] },
    { sourceAllocatedMaxBinId: 105 }, { activeWidth: 3 }, { fundedBinIds: [103, 104, 105] },
    { validateSimulationState: undefined }, { authorizedWalletYRaw: 1n }, { edgeFollow: true },
  ]) {
    const mode = shiftActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, activePlanOverride: override, world: { activeBin: 105, positions: [sourceRange(100, 5)] } });
    await assert.rejects(h.engine.tick());
    assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
  }
});

test('Active v6 authorization changes before preparation cancel the unsigned plan without counting a financial failure', async () => {
  for (const mutation of [mode => ({ ...mode, enabled: false }), mode => ({ ...mode, revision: 2 }),
    mode => ({ ...mode, strategyVersion: 5, movement: 'recenter', targetPolicy: 'post-swap-center' })]) {
    let mode = shiftActiveMode();
    const h = harness({ config: equalActiveConfig, activeModeReader: () => mode, state: { walletFundingActivated: true },
      world: { activeBin: 105, positions: [sourceRange(100, 5)] }, executorBeforePrepare: () => { mode = mutation(mode); } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
    assert.equal(h.state.pausedReason, null); assert.equal(h.state.consecutiveFailures, 0);
    assert(h.calls.logs.some(row => row.event === 'active_mode_changed'));
  }
});
const fiveBinPosition = changes => position({ minBinId: 101, maxBinId: 105,
  allocatedMinBinId: 101, allocatedMaxBinId: 105, fundedBinIds: [101, 102, 103, 104, 105], ...changes });
const equalActiveConfig = { width: 5, walletFundingLimit: 'positions_only', minReserveLamports: 50_000_000n };

function leftoverReservation(pool, balances, positionAddress, positive = true) {
  const positionCarry = positive ? { version: 1, receiptId: 'c'.repeat(64), owner: key(34), poolAddress: pool.address,
    positionAddress, xRaw: '11', yRaw: '22' } : null;
  return { positionCarry, balances: Object.fromEntries(['nativeLamports', 'xRaw', 'yRaw'].map(field => [field, String(balances[field])])),
    intent: { version: 1, owner: key(34), pool, positionAddress, stateRevision: 0,
      creditXRaw: positive ? '11' : '0', creditYRaw: positive ? '22' : '0', usedXRaw: positive ? '11' : '0', usedYRaw: positive ? '22' : '0' },
    assertAuthorized: async () => true };
}

test('Active rebalance uses verified own leftovers once, preserves zero spare-wallet funding and captures confirmation before clearing pending', async () => {
  const mode = equalActiveMode();
  let h, prepares = 0, captures = 0;
  const manager = { async prepare(input) { prepares++; return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed({ intent, signature }) {
      captures++; assert.equal(h.state.pending.signature, signature, 'the child barrier stays until root credit persistence succeeds');
      assert.equal(intent.usedXRaw, '11'); assert.equal(intent.usedYRaw, '22');
    } };
  h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, residualManager: manager,
    activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 100, positions: [fiveBinPosition()] } });
  await h.engine.tick();
  const plan = h.calls.execute[0];
  assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
  assert.equal(plan.grossAvailableXRaw, BigInt(fiveBinPosition().amountXRaw) + 11n);
  assert.equal(plan.grossAvailableYRaw, BigInt(fiveBinPosition().amountYRaw) + 22n);
  assert.equal(plan.claimsFees, false, 'already claimed leftovers do not bypass the unclaimed-SOL fee threshold');
  assert.equal(h.state.lastLeftoverReinvestment.xRaw, '11'); assert.equal(h.state.lastLeftoverReinvestment.yRaw, '22');
  assert.equal(h.state.pending, null); assert.equal(captures, 1); assert.equal(prepares, 1);
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 1, 'leftover handling must not cause endless rebuilds while price is inside');
  assert.equal(prepares, 1);
});

test('first tracked zero-credit rebalance records provenance without adopting preexisting wallet balances', async () => {
  const mode = equalActiveMode();
  let captures = 0;
  const manager = { async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress, false); },
    async confirmed({ intent }) { captures++; assert.equal(intent.creditXRaw, '0'); assert.equal(intent.usedYRaw, '0'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, residualManager: manager,
    activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] } });
  await h.engine.tick();
  assert.equal(h.calls.execute[0].positionCarry, undefined);
  assert.equal(h.calls.execute[0].protectedWalletBalances, undefined);
  assert.equal(h.calls.execute[0].grossAvailableXRaw, BigInt(fiveBinPosition().amountXRaw));
  assert.equal(h.state.lastLeftoverReinvestment, undefined); assert.equal(captures, 1);
});

test('coherent wallet baselines, carry callback, LP identity and gross carry amounts cannot be forged', async () => {
  for (const override of [
    { authorizedPositionCreditsXRaw: 12n },
    { grossAvailableXRaw: BigInt(fiveBinPosition().amountXRaw) + 22n },
    { assertPositionCarryAuthorized: async () => true },
    { positionCarry: { version: 1, receiptId: 'c'.repeat(64), owner: key(34), poolAddress: nativeY.address, positionAddress: key(35), xRaw: '11', yRaw: '22' } },
    { positionCreditLedger: { kind: 'external', fixture: true, positionAddress: key(33),
      walletBaseline: { xRaw: '999999', yRaw: '0', nativeLamports: '2000000000' } } },
    { positionCreditLedger: { kind: 'external', fixture: true, positionAddress: key(33),
      walletBaseline: { xRaw: '1000000', yRaw: '0', nativeLamports: '1999999999' } } },
  ]) {
    const mode = equalActiveMode();
    const manager = { async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress); },
      async confirmed() { assert.fail('a forged plan must never confirm'); } };
    const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, residualManager: manager,
      activeModeReader: () => mode, activePlanOverride: override,
      state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] } });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
  }
});

test('failed leftover capture keeps the exact signature pending, then recovery captures without another trade', async () => {
  const mode = equalActiveMode();
  let attempts = 0;
  const manager = { async prepare(input) { return leftoverReservation(input.pool, input.balances, input.positionAddress); },
    async confirmed() { if (++attempts === 1) throw Error('Synthetic root journal save failed'); } };
  const h = harness({ pool: nativeY, config: { ...equalActiveConfig, positionResidualTracking: true }, residualManager: manager,
    activeModeReader: () => mode, state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] } });
  await assert.rejects(h.engine.tick(), /root journal/);
  const pending = h.state.pending;
  assert.equal(pending.positionResidualCapture.usedXRaw, '11'); assert.equal(h.state.lastLeftoverReinvestment, undefined);
  h.engine.connection.getSignatureStatuses = async () => ({ value: [{ confirmationStatus: 'finalized', err: null }] });
  await h.engine.reconcilePending();
  assert.equal(attempts, 2); assert.equal(h.calls.execute.length, 1);
  assert.equal(h.state.pending, null); assert.equal(h.state.lastLeftoverReinvestment.signature, pending.signature);
});

test('equal Active mode holds at either outermost funded bin instead of taking the Edge trigger', async () => {
  for (const activeBin of [101, 103, 105]) {
    const h = harness({ config: equalActiveConfig, activeModeReader: () => equalActiveMode({ id: '00000000-0000-4000-8000-000000000501' }),
      state: { walletFundingActivated: true }, world: { activeBin, positions: [fiveBinPosition({ amountXRaw: '1000000000', amountYRaw: '1' })] } });
    await h.engine.tick();
    assert.equal(h.calls.activeRange.length + h.calls.edgeRange.length + h.calls.execute.length, 0);
    assert(h.calls.logs.some(entry => entry.event === 'hold' && entry.reason === 'active_range_contains_price'));
    assert.equal(h.state.pausedReason, null);
  }
});

test('equal Active mode rebuilds only its selected position after exiting either full range boundary', async () => {
  for (const activeBin of [100, 106]) {
    const mode = equalActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin, positions: [fiveBinPosition()] } });
    await h.engine.tick();
    assert.equal(h.calls.activeRange.length, 1); assert.equal(h.calls.execute.length, 1);
    assert.equal(h.calls.edgeRange.length + h.calls.compound.length + h.calls.funded.length + h.calls.create.length + h.calls.close.length, 0);
    const plan = h.calls.execute[0];
    assert.equal(plan.activeEqual, true); assert.equal(plan.activeAction, 'recenter');
    assert.equal(plan.strategyVersion, 5); assert.equal(plan.activeWidth, 5);
    assert.equal(plan.fundedBinIds.length, 5); assert.equal(plan.fundedBinIds[2], activeBin);
    assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw + plan.actualWalletXRaw + plan.actualWalletYRaw, 0n);
    assert.equal(h.calls.executorConfig.minReserveLamports, 50_000_000n, 'the engine forwards the configured floor to its executor');
    assert.equal(h.calls.activeRange[0].nativeWalletLamports, h.world.nativeLamports);
    assert.equal(h.calls.creditLedgers.length, 1); assert.equal(h.calls.creditLedgers[0].binding.positionAddress, key(33));
    assert.equal(h.state.lastActiveFollow.activeEqual, true); assert.equal(h.state.lastActiveFollow.strategyVersion, 5);
    const pending = h.calls.saves.find(saved => saved.pending)?.pending;
    assert.equal(pending.activeEqual, true); assert.equal(pending.activeWidth, 5);
    assert.equal(pending.edgeModeId, undefined); assert.equal(pending.edgeEqual, undefined);
  }
});

test('equal Active mode centers the proved post-swap price while retaining its original exit trigger', async () => {
  const mode = equalActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] },
    activePlanOverride: { expectedActiveBin: 120 } });
  await h.engine.tick();
  const plan = h.calls.execute[0];
  assert.equal(plan.sourceActiveBin, 100); assert.equal(plan.expectedActiveBin, 120);
  assert.deepEqual(plan.fundedBinIds, [118, 119, 120, 121, 122]);
  assert.equal(h.calls.activeRange[0].targetRange.fundedBinIds[2], 100, 'the builder starts from the source-authorized trigger');
});

test('equal Active initial width repair uses the equal builder without creating or closing the LP', async () => {
  const mode = equalActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 102, positions: [position()] } });
  await h.engine.tick();
  assert.equal(h.calls.activeRange.length, 1); assert.equal(h.calls.execute[0].activeAction, 'resize');
  assert.deepEqual(h.calls.execute[0].fundedBinIds, [100, 101, 102, 103, 104]);
  assert.equal(h.calls.create.length + h.calls.close.length + h.calls.edgeRange.length, 0);
});

test('equal Active SOL compounding strictly above ten dollars rebuilds the same window even at its end bins', async () => {
  for (const activeBin of [101, 105]) for (const feeYRaw of ['10000000', '10000001']) {
    const mode = equalActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig,
      usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin,
        positions: [fiveBinPosition({ feeXRaw: '7', feeYRaw })] } });
    await h.engine.tick();
    const due = feeYRaw === '10000001';
    assert.equal(h.calls.activeRange.length, due ? 1 : 0);
    assert.equal(h.calls.compound.length + h.calls.edgeRange.length + h.calls.funded.length, 0);
    if (!due) { assert.equal(h.calls.execute.length, 0); continue; }
    const plan = h.calls.execute[0];
    assert.equal(plan.activeAction, 'compound_equal'); assert.equal(plan.claimsFees, true);
    assert.deepEqual(plan.fundedBinIds, [101, 102, 103, 104, 105]);
    assert.equal(plan.minBinId, 101); assert.equal(plan.maxBinId, 105);
    assert.equal(plan.claimedFeeXRaw, 7n); assert.equal(plan.claimedFeeYRaw, 10000001n);
    assert.equal(plan.grossAvailableXRaw, BigInt(fiveBinPosition().amountXRaw) + 7n);
    assert.equal(h.state.lastActiveFollow.activeAction, 'compound_equal');
  }
});

test('eligible Active compounding explicitly requests a fresh tick after unsigned market-state waits', async () => {
  for (const code of ['STALE_PLAN', 'EQUAL_WAIT', 'SIMULATION_STATE_MISMATCH']) {
    const failure = Object.assign(new Error('The market changed before submission.'), { code,
      ...(code === 'STALE_PLAN' ? { replanReason: 'position_amounts_changed_before_submission' } : {}) });
    const mode = equalActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig,
      usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 103, positions: [fiveBinPosition({ feeYRaw: '10000001' })] },
      ...(code === 'SIMULATION_STATE_MISMATCH' ? { executorBeforePrepare: () => { throw failure; } }
        : { activeBuildHook: () => { throw failure; } }) });
    const result = await h.engine.tick();
    assert.equal(result.retry.kind, 'fee-compound');
    assert.equal(result.retry.reason, code === 'STALE_PLAN' ? failure.replanReason : code === 'EQUAL_WAIT' ? 'equal_quote_changed' : 'equal_state_changed');
    assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
    assert.equal(h.state.pausedReason, null); assert.equal(h.state.consecutiveFailures, 0);
    assert.equal(h.engine.walletFundingAuthorization, null, 'the retry cannot reuse the original financial authorization');
    assert.equal(h.engine.currentPlan, null, 'the original unsigned plan is discarded');
  }
});

test('a fresh Active compound retry rebuilds its own current fees and does not claim twice', async () => {
  const mode = equalActiveMode(); let attempts = 0;
  const h = harness({ pool: nativeY, config: equalActiveConfig, usdValuationReader: nativeUsdValuation,
    activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 103, positions: [fiveBinPosition({ feeYRaw: '10000001' })] },
    activeBuildHook: () => { if (++attempts === 1) throw Object.assign(new Error('Source changed.'), { code: 'STALE_PLAN' }); } });
  assert.equal((await h.engine.tick()).retry.kind, 'fee-compound');
  h.world.positions[0].feeYRaw = '12000000';
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 1); assert.equal(h.calls.execute[0].claimedFeeYRaw, 12000000n);
  assert.deepEqual(h.calls.execute[0].fundedBinIds, [101, 102, 103, 104, 105]);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw + h.calls.execute[0].authorizedWalletYRaw, 0n);
  assert.equal(h.calls.executorConfig.minReserveLamports, 50_000_000n);
  await h.engine.tick(); assert.equal(h.calls.execute.length, 1, 'already claimed fees must not trigger another deposit');
});

test('no quick compound hint is emitted for an ineligible claim, changed mode, Stop or unavailable fee proof', async t => {
  const make = (failure, options = {}) => {
    const mode = equalActiveMode();
    return harness({ pool: nativeY, config: equalActiveConfig, usdValuationReader: nativeUsdValuation,
      activeModeReader: () => mode, state: { walletFundingActivated: true },
      world: { activeBin: options.feeYRaw === '0' ? 100 : 103, positions: [fiveBinPosition({ feeYRaw: options.feeYRaw ?? '10000001' })] },
      activeBuildHook: () => { throw failure; }, ...options });
  };
  for (const [code, replanReason] of [['ACTIVE_MODE_CHANGED'], ['EDGE_MODE_CHANGED'], ['STOP_REQUESTED'],
    ['STALE_PLAN', 'fee_threshold_changed'], ['STALE_PLAN', 'fee_quote_expired']]) {
    const h = make(Object.assign(new Error('An unsigned action was canceled.'), { code, replanReason }));
    assert.equal(await h.engine.tick(), undefined); assert.equal(h.calls.execute.length, 0);
  }
  const ineligible = make(Object.assign(new Error('Source changed.'), { code: 'STALE_PLAN' }), { feeYRaw: '0' });
  assert.equal(await ineligible.engine.tick(), undefined); assert.equal(ineligible.calls.execute.length, 0);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'active-compound-stop-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('active-compound-stop-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const stopRequestFile = path.join(directory, 'stop');
  const stopped = make(null, { config: { ...equalActiveConfig, stopRequestFile }, activeBuildHook: () => {
    fs.writeFileSync(stopRequestFile, '{}'); throw Object.assign(new Error('Source changed as Stop arrived.'), { code: 'STALE_PLAN' });
  } });
  assert.equal(await stopped.engine.tick(), undefined); assert.equal(stopped.calls.execute.length, 0);
});

test('signed, failed, uncertain, pending and RPC outcomes never become fresh compound retry hints', async () => {
  const failures = [Object.assign(new Error('Signed outcome.'), { code: 'STALE_PLAN', signature: 'already-signed' }),
    Object.assign(new Error('Definite failed outcome.'), { code: 'EQUAL_WAIT', status: 'failed' }),
    new UncertainTransactionError('Uncertain packet.', { code: 'STALE_PLAN' }), new RpcRateLimitError(1000), new RpcUnavailableError(1000)];
  for (const failure of failures) {
    const mode = equalActiveMode(), h = harness({ pool: nativeY, config: equalActiveConfig, usdValuationReader: nativeUsdValuation,
      activeModeReader: () => mode, state: { walletFundingActivated: true },
      world: { activeBin: 103, positions: [fiveBinPosition({ feeYRaw: '10000001' })] },
      executorBeforePrepare: () => { throw failure; } });
    await assert.rejects(h.engine.tick(), error => error === failure);
    assert.equal(h.calls.execute.length, 0);
  }
  const mode = equalActiveMode(); let pending;
  const h = harness({ pool: nativeY, config: equalActiveConfig, usdValuationReader: nativeUsdValuation,
    activeModeReader: () => mode, state: { walletFundingActivated: true },
    world: { activeBin: 103, positions: [fiveBinPosition({ feeYRaw: '10000001' })] },
    executorBeforePrepare: () => { pending = { signature: 'durable-pending' }; h.state.pending = pending;
      throw Object.assign(new Error('Market changed after preparation.'), { code: 'STALE_PLAN' }); } });
  await assert.rejects(h.engine.tick(), { code: 'STALE_PLAN' }); assert.equal(h.state.pending, pending);
  assert.equal(h.calls.execute.length, 0);
});

test('equal Active plan cannot borrow Edge authorization, change width or spend unrelated capital', async () => {
  for (const override of [{ edgeFollow: false }, { edgeEqual: false }, { edgeModeId: randomUUID() },
    { strategyVersion: 4 }, { activeWidth: 3 }, { fundedBinIds: [100] }, { activeAction: 'resize' },
    { activeModeRevision: 99 }, { authorizedWalletXRaw: 1n }, { actualWalletYRaw: 1n },
    { grossAvailableXRaw: 10001n }, { sourceAllocatedMinBinId: 100 }, { sourceFundedBinIds: [101, 102, 103, 103, 105] }, { validateSimulationState: undefined },
    { finalEqualityPriceQ64Raw: '0' }, { positionCreditLedger: { kind: 'recycle', fixture: true, positionAddress: key(33) } }]) {
    const mode = equalActiveMode(), h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] }, activePlanOverride: override });
    await assert.rejects(h.engine.tick());
    assert.equal(h.calls.execute.length, 0);
  }
});

test('equal Active OFF or revision change during planning and before preparation cancels without a pause', async () => {
  for (const when of ['building', 'preparing']) for (const enabled of [false, true]) {
    let mode = equalActiveMode();
    const cancel = () => { mode = { ...mode, enabled, revision: mode.revision + 1 }; };
    const h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] },
      ...(when === 'building' ? { activeBuildHook: cancel } : { executorBeforePrepare: cancel }) });
    await h.engine.tick();
    assert.equal(h.calls.activeRange.length, 1); assert.equal(h.calls.execute.length, 0);
    assert.equal(h.state.pending, null); assert.equal(h.state.pausedReason, null); assert.equal(h.state.consecutiveFailures, 0);
    assert(h.calls.logs.some(entry => entry.event === 'active_mode_changed'));
  }
});

test('equal Active rejects a failing own-position credit ledger before any execution', async () => {
  const mode = equalActiveMode(); let validated = 0;
  const h = harness({ config: equalActiveConfig, activeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 100, positions: [fiveBinPosition()] },
    positionCreditLedgerValidator: (_plan, binding) => { validated++; assert.equal(binding.positionAddress, key(33)); throw new Error('Own-position credit proof failed.'); } });
  await assert.rejects(h.engine.tick(), /Own-position credit proof failed/);
  assert.equal(validated, 1); assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
});

test('in-range own fees strictly over ten USD compound without moving principal in ON and OFF modes', async () => {
  for (const enabled of [true, false]) for (const fees of [10_000_000n, 10_000_001n]) {
    const mode = activeMode({ enabled });
    const h = harness({ pool: nativeX, config: { width: 2, walletFundingLimit: 'positions_only' },
      usdValuationReader: nativeUsdValuation, activeModeReader: () => mode, state: { walletFundingActivated: true },
      world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102], feeXRaw: String(fees) })] } });
    const before = structuredClone(h.world.positions[0]);
    await h.engine.tick();
    assert.equal(h.calls.compound.length, fees > 10_000_000n ? 1 : 0);
    assert.equal(h.calls.activeRange.length + h.calls.funded.length + h.calls.create.length + h.calls.close.length, 0);
    assert.deepEqual(h.world.positions[0].fundedBinIds, before.fundedBinIds);
    if (fees > 10_000_000n) {
      const plan = h.calls.execute[0];
      assert.equal(plan.compoundOnly, true); assert.equal(plan.principalWithdrawalBps, 0);
      assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw, 0n);
      assert.equal(h.world.positions[0].amountXRaw, String(BigInt(before.amountXRaw) + fees));
      assert.equal(h.world.positions[0].amountYRaw, before.amountYRaw);
      assert.equal(h.world.positions[0].feeXRaw, '0');
      const pending = h.calls.saves.find(saved => saved.pending)?.pending;
      assert.equal(pending.compoundOnly, true); assert.deepEqual(pending.fundedBinIds, pending.previousFundedBinIds);
      assert(h.calls.logs.some(row => row.event === 'execute' && row.compoundOnly === true));
      await h.engine.tick();
      assert.equal(h.calls.compound.length, 1, 'claimed fees cannot compound again on the next hold');
      assert.equal(h.calls.execute.length, 1);
    }
    assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
  }
});

test('fees crossing ten USD compound on the next tick even when the active bin never moves', async () => {
  const mode = activeMode();
  const h = harness({ pool: nativeY, config: { width: 2, walletFundingLimit: 'positions_only' },
    state: { walletFundingActivated: true }, usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
    world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102],
      feeXRaw: '999999999', feeYRaw: '10000000' })] } });
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 0);
  h.world.positions[0].feeYRaw = '10000001';
  await h.engine.tick();
  assert.equal(h.world.activeBin, 102);
  assert.equal(h.calls.compound.length, 1);
  assert.equal(h.calls.execute[0].compoundOnly, true);
  assert.equal(h.calls.execute[0].claimedFeeYRaw, 10_000_001n);
  assert.equal(h.calls.execute[0].claimedFeeXRaw, 999_999_999n);
  assert.equal(h.calls.activeRange.length + h.calls.funded.length, 0);
  assert.deepEqual(h.world.positions[0].fundedBinIds, [101, 102]);
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 1, 'the same fees are not claimed twice');
});

test('SOL on Y alone controls in-range compounding while both eligible fee assets are reinvested', async () => {
  for (const solFees of [9_999_999n, 10_000_000n, 10_000_001n]) {
    const mode = activeMode();
    const h = harness({ pool: nativeY, config: { width: 2, walletFundingLimit: 'positions_only' },
      state: { walletFundingActivated: true }, usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
      world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102],
        feeXRaw: '999999999', feeYRaw: String(solFees) })] } });
    await h.engine.tick();
    const eligible = solFees > 10_000_000n;
    assert.equal(h.calls.compound.length, eligible ? 1 : 0);
    assert.equal(h.calls.execute.length, eligible ? 1 : 0);
    if (eligible) {
      assert.equal(h.calls.execute[0].claimedFeeXRaw, 999_999_999n);
      assert.equal(h.calls.execute[0].claimedFeeYRaw, solFees);
      assert.equal(h.calls.execute[0].grossTargetXRaw, 999_999_999n);
      assert.equal(h.calls.execute[0].grossTargetYRaw, solFees);
      assert.equal(h.calls.execute[0].authorizedWalletXRaw + h.calls.execute[0].authorizedWalletYRaw, 0n);
    }
    assert.equal(h.state.consecutiveFailures, 0);
    assert.equal(h.state.pausedReason, null);
  }
});

test('a non-SOL pair cannot compound despite large verified-dollar token fees', async () => {
  let quotes = 0;
  const h = harness({ pool: usdcX, config: { width: 2, walletFundingLimit: 'positions_only' },
    state: { walletFundingActivated: true }, activeModeReader: () => activeMode(),
    usdValuationReader: async input => { quotes++; return getUsdValuation(input); },
    world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102,
      fundedBinIds: [101, 102], feeXRaw: '999999999999', feeYRaw: '999999999999' })] } });
  await h.engine.tick();
  assert.equal(quotes, 0);
  assert.equal(h.calls.execute.length + h.calls.compound.length + h.calls.activeRange.length, 0);
  assert.equal(h.state.consecutiveFailures, 0);
});

test('other-token fees with zero SOL fees do not request a USD quote or trigger compounding', async () => {
  let quotes = 0;
  const h = harness({ pool: nativeY, config: { width: 2, walletFundingLimit: 'positions_only' },
    state: { walletFundingActivated: true }, activeModeReader: () => activeMode(),
    usdValuationReader: async () => { quotes++; return { available: false }; },
    world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102,
      fundedBinIds: [101, 102], feeXRaw: '999999999999', feeYRaw: '0' })] } });
  await h.engine.tick();
  assert.equal(quotes, 0);
  assert.equal(h.calls.execute.length + h.calls.compound.length + h.calls.activeRange.length, 0);
  assert.equal(h.state.consecutiveFailures, 0);
});

test('unsupported fee-only placement waits with own fees unclaimed instead of moving principal or counting a failure', async () => {
  const mode = activeMode();
  const h = harness({ pool: nativeX, config: { width: 2, walletFundingLimit: 'positions_only' },
    usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
    compoundError: Object.assign(new Error('The fee asset has no existing compatible inactive bin.'), { code: 'COMPOUND_WAIT' }),
    world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102], feeXRaw: '20000000' })] } });
  const before = structuredClone(h.world.positions);
  await h.engine.tick(); await h.engine.tick();
  assert.equal(h.calls.compound.length, 2); assert.equal(h.calls.execute.length + h.calls.funded.length + h.calls.activeRange.length, 0);
  assert.deepEqual(h.world.positions, before);
  assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
  assert.equal(h.calls.logs.filter(row => row.event === 'fee_compound_wait').length, 1);
});

test('in-range compounding still waits for fresh verified USD pricing and an available dedicated builder', async () => {
  for (const missingBuilder of [true, false]) {
    const mode = activeMode();
    const h = harness({ pool: nativeX, config: { width: 2, walletFundingLimit: 'positions_only' },
      ...(missingBuilder ? { usdValuationReader: nativeUsdValuation } : {}), activeModeReader: () => mode,
      world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102], feeXRaw: '20000000' })] } });
    if (missingBuilder) delete h.engine.adapter.buildFeeOnlyCompound;
    await h.engine.tick();
    assert.equal(h.calls.execute.length + h.calls.funded.length + h.calls.activeRange.length + h.calls.compound.length, 0);
    assert.equal(h.world.positions[0].feeXRaw, '20000000'); assert.equal(h.state.consecutiveFailures, 0);
    assert(h.calls.logs.some(row => row.event === (missingBuilder ? 'fee_compound_wait' : 'fee_valuation_unavailable')));
  }
});

test('fee-only plan validation rejects principal removal, wallet deposits, layout changes and missing simulation proofs', async () => {
  for (const override of [{ principalWithdrawalBps: 1 }, { actualWalletXRaw: 1n }, { actualWalletYRaw: 1n },
    { authorizedWalletXRaw: 1n }, { nativeDebitLamports: 1n }, { withdrawnPrincipalXRaw: 1n }, { withdrawnToWalletXRaw: 1n },
    { claimsFees: false }, { compoundOnly: false },
    { externalSwaps: true }, { allowsCompositionFee: false }, { transactions: [{}, {}] },
    { validateSimulationPosition: undefined }, { expectedSimulationPosition: undefined }, { fundedBinIds: [100, 102] },
    { grossTargetXRaw: 20_000_001n }, { claimedFeeXRaw: 20_000_001n }]) {
    const mode = activeMode();
    const h = harness({ pool: nativeX, config: { width: 2, walletFundingLimit: 'positions_only' },
      usdValuationReader: nativeUsdValuation, activeModeReader: () => mode, compoundPlanOverride: override,
      world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102], feeXRaw: '20000000' })] } });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
    assert.equal(h.world.positions[0].feeXRaw, '20000000');
  }
});

test('changing active mode during a fee-only build cancels the plan without claiming fees or counting financial failure', async () => {
  for (const enabled of [true, false]) {
    let mode = activeMode();
    const h = harness({ pool: nativeX, config: { width: 2, walletFundingLimit: 'positions_only' },
      usdValuationReader: nativeUsdValuation, activeModeReader: () => mode,
      compoundBuildHook: () => { mode = { ...mode, enabled, revision: mode.revision + 1 }; },
      world: { activeBin: 102, positions: [position({ minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102], feeXRaw: '20000000' })] } });
    await h.engine.tick(); assert.equal(h.calls.compound.length, 1); assert.equal(h.calls.execute.length, 0);
    assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
    assert.equal(h.world.positions[0].feeXRaw, '20000000');
    assert(h.calls.logs.some(row => row.event === 'active_mode_changed'));
  }
});

test('expired same-bin fee-only packets are reconciled without inferring confirmation from their unchanged layout', async () => {
  for (const confirmation of [null, { confirmationStatus: 'processed', err: null }]) {
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, state: { lastConfirmedSignature: 'previous-confirmation' } });
    const current = h.world.positions[0];
    h.state.pending = { kind: 'rebalance', compoundOnly: true, signature: 'fee-packet', lastValidBlockHeight: 100,
      positionAddress: current.address, minBinId: current.minBinId, maxBinId: current.maxBinId,
      fundedBinIds: [...current.fundedBinIds], previousMinBinId: current.minBinId, previousMaxBinId: current.maxBinId,
      previousFundedBinIds: [...current.fundedBinIds] };
    h.engine.connection.getSignatureStatuses = async () => ({ value: [confirmation] });
    h.engine.connection.getBlockHeight = async () => 101;
    assert.equal(await h.engine.reconcilePending(), confirmation === null);
    assert.equal(h.state.pending === null, confirmation === null);
    assert.equal(h.state.lastConfirmedSignature, 'previous-confirmation');
    assert.equal(h.calls.execute.length, 0);
    if (confirmation === null) assert(h.calls.logs.some(row => row.event === 'expired_fee_compound_reconciled'));
  }
});

test('an expired fee-only packet with an unexpected new layout retains its pending barrier for review', async () => {
  const h = harness({ config: { walletFundingLimit: 'positions_only' } });
  h.state.pending = { kind: 'rebalance', compoundOnly: true, signature: 'fee-packet', lastValidBlockHeight: 100,
    positionAddress: key(33), minBinId: 101, maxBinId: 102, fundedBinIds: [101, 102],
    previousMinBinId: 101, previousMaxBinId: 103, previousFundedBinIds: [101, 102, 103] };
  h.engine.connection.getSignatureStatuses = async () => ({ value: [null] });
  h.engine.connection.getBlockHeight = async () => 101;
  await assert.rejects(h.engine.reconcilePending(), /ambiguous position state/);
  assert.equal(h.state.pending.signature, 'fee-packet'); assert.equal(h.state.lastConfirmedSignature, undefined);
});

test('persistent ON immediately follows even an adjacent outside range, then holds without fee churn while price is funded', async () => {
  const mode = activeMode();
  const h = harness({ config: { width: 2, walletFundingLimit: 'positions_only' }, activeModeReader: () => mode,
    world: { activeBin: 100, positions: [position({ minBinId: 101, maxBinId: 102, allocatedMaxBinId: 102, fundedBinIds: [101, 102], feeXRaw: '999999999' })] } });
  await h.engine.tick();
  assert.equal(h.calls.activeRange.length, 1); assert.equal(h.calls.funded.length, 0);
  assert(h.calls.execute[0].fundedBinIds.includes(100)); assert.equal(h.calls.execute[0].fundedBinIds.length, 2);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw + h.calls.execute[0].authorizedWalletYRaw, 0n);
  assert.equal(h.state.lastActiveFollow.modeId, mode.id); assert.equal(h.state.lastActiveFollow.revision, 1);
  assert.equal(h.calls.saves.find(state => state.pending)?.pending.activeModePortfolioFingerprint, mode.portfolioFingerprint);
  h.world.positions[0].feeXRaw = '999999999999';
  await h.engine.tick(); await h.engine.tick();
  assert.equal(h.calls.activeRange.length, 1, 'already in range must hold even with a large pending fee amount');
  assert(h.calls.logs.some(row => row.reason === 'active_range_contains_price'));
  h.world.activeBin = 103; await h.engine.tick(); assert.equal(h.calls.activeRange.length, 2);
});

test('persistent ON repairs configured width while active, but OFF returns to ordinary funded-active holds', async () => {
  let mode = activeMode();
  const h = harness({ config: { width: 2, walletFundingLimit: 'positions_only' }, activeModeReader: () => mode, world: { activeBin: 102 } });
  await h.engine.tick(); assert.equal(h.calls.activeRange.length, 1); assert.equal(h.world.positions[0].fundedBinIds.length, 2);
  mode = { ...mode, revision: 2, enabled: false }; h.config.width = 3;
  await h.engine.tick(); assert.equal(h.calls.activeRange.length, 1); assert.equal(h.calls.funded.length, 0);
});

test('every main selector width works in active and adjacent mode using only the selected position', async () => {
  for (const width of NORMAL_BIN_WIDTHS) for (const active of [true, false]) {
    const mode = activeMode();
    const h = harness({ config: { width, walletFundingLimit: 'positions_only' },
      ...(active ? { activeModeReader: () => mode } : {}) });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 1, `${width} bins, active=${active}`);
    const plan = h.calls.execute[0];
    assert.equal(plan.fundedBinIds.length, width);
    assert.equal(plan.fundedBinIds.includes(h.world.activeBin), active);
    assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw, 0n);
    assert.equal(h.calls.close.length + h.calls.create.length + h.calls.edgeRange.length, 0);
  }
});

test('a previously managed wide adjacent range can resize back to one bin without a replacement', async () => {
  const old = planSplitTokenFunding({ activeBin: 100, width: 100, xRaw: 10000n, yRaw: 1000n, activePriceQ64: PRICE_Q64 });
  const h = harness({ config: { width: 1, walletFundingLimit: 'positions_only' }, state: { walletFundingActivated: true },
    world: { activeBin: 200, positions: [position({ ...old, allocatedMinBinId: old.minBinId, allocatedMaxBinId: old.maxBinId })] } });
  await h.engine.tick();
  assert.equal(h.calls.funded.length, 1); assert.equal(h.calls.execute[0].fundedBinIds.length, 1);
  assert.equal(h.calls.close.length + h.calls.create.length, 0);
});

test('wide normal ranges reject missing final proofs, extra transactions and spare wallet deposits', async () => {
  for (const override of [{ externalSwaps: true }, { transactions: [{}, {}] }, { expectedSimulationPosition: undefined },
    { validateSimulationPosition: undefined }, { actualWalletXRaw: 1n }, { actualWalletYRaw: 1n }, { nativeDebitLamports: 1n }]) {
    for (const active of [true, false]) {
      const mode = activeMode();
      const h = harness({ config: { width: 100, walletFundingLimit: 'positions_only' },
        ...(active ? { activeModeReader: () => mode, activePlanOverride: override }
          : { mutatePlan: plan => Object.assign(plan, override) }) });
      await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
    }
  }
});

test('SOL fees above ten dollars compound inside a funded hundred-bin normal active range', async () => {
  const width = 100, fundedBinIds = Array.from({ length: width }, (_, index) => index + 1), mode = activeMode();
  const h = harness({ pool: nativeX, config: { width, walletFundingLimit: 'positions_only' }, activeModeReader: () => mode,
    usdValuationReader: nativeUsdValuation, state: { walletFundingActivated: true },
    world: { activeBin: 50, positions: [position({ minBinId: 1, maxBinId: 100, allocatedMinBinId: 1, allocatedMaxBinId: 100,
      fundedBinIds, feeXRaw: '20000000' })] } });
  await h.engine.tick();
  assert.equal(h.calls.compound.length, 1); assert.equal(h.calls.activeRange.length + h.calls.edgeRange.length + h.calls.funded.length, 0);
  assert.equal(h.calls.execute[0].principalWithdrawalBps, 0);
  assert.deepEqual(h.calls.execute[0].fundedBinIds, fundedBinIds);
});

test('OFF or revision change during building invalidates the active plan without a financial failure', async () => {
  for (const disable of [true, false]) {
    let mode = activeMode();
    const h = harness({ config: { width: 2, walletFundingLimit: 'positions_only' }, activeModeReader: () => mode,
      activeBuildHook: () => { mode = { ...mode, enabled: !disable, revision: mode.revision + 1 }; } });
    await h.engine.tick(); assert.equal(h.calls.activeRange.length, 1); assert.equal(h.calls.execute.length, 0);
    assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
    assert(h.calls.logs.some(row => row.event === 'active_mode_changed'));
  }
});

test('active-mode plan metadata cannot authorize wallet deposits or an unexpected width', async () => {
  for (const override of [{ authorizedWalletXRaw: 1n }, { fundedBinIds: [100] }, { activeModeRevision: 99 }]) {
    const mode = activeMode();
    const h = harness({ config: { width: 2, walletFundingLimit: 'positions_only' }, activeModeReader: () => mode, activePlanOverride: override });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
  }
});

test('explicit active mode repairs a verified wider selected layout even after previous activation', async () => {
  const mode = activeMode();
  const h = harness({ config: { width: 2, walletFundingLimit: 'positions_only' }, activeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 102, positions: [position({ minBinId: 100, maxBinId: 105,
      allocatedMinBinId: 100, allocatedMaxBinId: 105, fundedBinIds: [100, 101, 102, 103, 104, 105] })] } });
  await h.engine.tick(); assert.equal(h.calls.activeRange.length, 1); assert.equal(h.world.positions[0].fundedBinIds.length, 2);
});

function edgeMode({ pool = PAIR, width = 20, ...changes } = {}) {
  return { id: randomUUID(), revision: 1, enabled: true, owner: key(34), poolAddress: pool.address,
    positionAddress: key(33), portfolioFingerprint: 'e'.repeat(64), placement: 'edge-range', edgeBps: 2000,
    conversionPolicy: 'full', width, updatedAtMs: Date.now(), strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center', ...changes };
}

function edgePosition(width = 20, changes = {}) {
  return position({ minBinId: 1, maxBinId: width, allocatedMinBinId: 1, allocatedMaxBinId: width,
    fundedBinIds: Array.from({ length: width }, (_, index) => index + 1), ...changes });
}

test('every Edge width prepares one bin early and creates a fresh funded plan only at the actual edge', async () => {
  for (const width of EDGE_BIN_COUNTS) for (const side of ['low', 'high']) {
    const edge = width / 5, activeBin = side === 'low' ? edge + 1 : width - edge;
    const triggerBinId = activeBin + (side === 'low' ? -1 : 1), mode = edgeMode({ width });
    const h = harness({ config: { width: 1, walletFundingLimit: 'positions_only' }, state: { walletFundingActivated: true },
      edgeModeReader: () => mode, world: { activeBin, positions: [edgePosition(width)] } });
    const beforeState = structuredClone(h.state), beforePosition = structuredClone(h.world.positions[0]);
    await h.engine.tick();
    assert.equal(h.calls.preparation.length, 1);
    const prepared = h.calls.preparation[0];
    assert.equal(prepared.position.address, beforePosition.address); assert.equal(prepared.side, side);
    assert.equal(prepared.triggerBinId, triggerBinId); assert.equal(prepared.edgeModeAuthorization.width, width);
    assert.equal(prepared.edgeModeAuthorization.id, mode.id); assert.equal(typeof prepared.assertEdgeModeAuthorized, 'function');
    assert.equal(prepared.assertEdgeModeAuthorized(), true);
    assert.equal(h.calls.edgeRange.length + h.calls.execute.length + h.calls.balances.length + h.calls.saves.length, 0);
    assert.deepEqual(h.state, beforeState); assert.deepEqual(h.world.positions[0], beforePosition);
    assert(h.calls.logs.some(row => row.event === 'edge_range_prepared' && row.side === side && row.triggerBinId === triggerBinId));
    h.world.activeBin = triggerBinId;
    h.world.positions[0] = { ...h.world.positions[0], amountXRaw: '12345', amountYRaw: '6789' };
    await h.engine.tick();
    assert.equal(h.calls.preparation.length, 1); assert.equal(h.calls.edgeRange.length, 1); assert.equal(h.calls.execute.length, 1);
    assert.equal(h.calls.edgeRange[0].position.amountXRaw, '12345'); assert.equal(h.calls.edgeRange[0].position.amountYRaw, '6789');
    assert.equal(h.calls.execute[0].sourceActiveBin, triggerBinId); assert.equal(h.calls.execute[0].edgeAction, 'recenter');
    assert.equal(h.calls.execute[0].fundedBinIds.length, width); assert.equal(h.engine.edgePreparation, null);
  }
});

test('successful early preparation coalesces for thirty seconds without changing durable position state', async () => {
  let now = 100_000;
  const mode = edgeMode(), h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    edgePreparationClock: () => now, state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] } });
  const before = structuredClone(h.state);
  await h.engine.tick(); await h.engine.tick(); now += 29_999; await h.engine.tick();
  assert.equal(h.calls.preparation.length, 1); assert.equal(h.calls.logs.filter(row => row.event === 'edge_range_prepared').length, 1);
  now++; await h.engine.tick(); assert.equal(h.calls.preparation.length, 2);
  assert.equal(h.calls.execute.length + h.calls.edgeRange.length + h.calls.saves.length, 0); assert.deepEqual(h.state, before);
});

test('preparation invalidates on center, direction, mode generation, selected width and funded allocation changes', async () => {
  let mode = edgeMode();
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    state: { walletFundingActivated: true }, edgePreparationClock: () => 100_000,
    world: { activeBin: 5, positions: [edgePosition()] } });
  await h.engine.tick(); assert.equal(h.calls.preparation.length, 1);
  h.world.activeBin = 10; await h.engine.tick(); assert.equal(h.engine.edgePreparation, null);
  assert(h.calls.logs.some(row => row.event === 'edge_range_preparation_cleared'));
  h.world.activeBin = 5; await h.engine.tick(); assert.equal(h.calls.preparation.length, 2);
  h.world.activeBin = 16; await h.engine.tick(); assert.equal(h.calls.preparation.length, 3);
  for (const change of [{ revision: 2 }, { id: randomUUID() }, { portfolioFingerprint: 'f'.repeat(64) }]) {
    mode = { ...mode, ...change }; const before = h.calls.preparation.length;
    await h.engine.tick(); assert.equal(h.calls.preparation.length, before + 1);
  }
  mode = { ...mode, width: 25 }; h.world.positions = [edgePosition(25)]; h.world.activeBin = 6;
  await h.engine.tick(); assert.equal(h.calls.preparation.length, 7);
  h.world.positions = [edgePosition(25, { allocatedMinBinId: -20, allocatedMaxBinId: 50 })];
  await h.engine.tick(); assert.equal(h.calls.preparation.length, 8);
  h.world.positions = [edgePosition(25, { minBinId: 51, maxBinId: 75, allocatedMinBinId: 51, allocatedMaxBinId: 75,
    fundedBinIds: Array.from({ length: 25 }, (_, i) => 51 + i) })]; h.world.activeBin = 56;
  await h.engine.tick(); assert.equal(h.calls.preparation.length, 9);
  mode = { ...mode, enabled: false, revision: 3 }; await h.engine.tick(); assert.equal(h.engine.edgePreparation, null);
  mode = { ...mode, enabled: true, revision: 4 }; await h.engine.tick(); assert.equal(h.calls.preparation.length, 10);
  assert.equal(h.calls.execute.length + h.calls.saves.length, 0);
});

test('qualifying own SOL fees bypass early preparation and immediately rebuild the existing equal-value window', async () => {
  const mode = edgeMode({ pool: nativeX }), h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' },
    edgeModeReader: () => mode, usdValuationReader: nativeUsdValuation, state: { walletFundingActivated: true },
    world: { activeBin: 5, positions: [edgePosition(20, { feeXRaw: '20000000', feeYRaw: '12345' })] } });
  await h.engine.tick();
  assert.equal(h.calls.preparation.length, 0); assert.equal(h.calls.edgeRange.length, 1); assert.equal(h.calls.execute.length, 1);
  assert.equal(h.calls.execute[0].edgeAction, 'compound_equal'); assert.equal(h.calls.execute[0].claimsFees, true);
  assert.deepEqual(h.calls.execute[0].fundedBinIds, edgePosition().fundedBinIds);
  assert.equal(h.calls.execute[0].claimedFeeXRaw, 20_000_000n); assert.equal(h.calls.execute[0].claimedFeeYRaw, 12_345n);
});

test('turning Edge mode OFF after preparation emits a fresh ordinary hold even at its previously logged active bin', async () => {
  let mode = edgeMode({ enabled: false });
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] } });
  await h.engine.tick();
  assert.equal(h.calls.logs.filter(row => row.event === 'hold' && row.reason === 'active_funded_bin').length, 1);
  mode = { ...mode, enabled: true, revision: 2 }; await h.engine.tick();
  assert.equal(h.calls.preparation.length, 1); assert.equal(h.engine.edgePreparation?.status, 'prepared');
  const preparedLogIndex = h.calls.logs.findIndex(row => row.event === 'edge_range_prepared');
  mode = { ...mode, enabled: false, revision: 3 }; await h.engine.tick();
  assert.equal(h.engine.edgePreparation, null); assert.equal(h.calls.preparation.length, 1);
  const ordinaryHolds = h.calls.logs.flatMap((row, index) => row.event === 'hold' && row.reason === 'active_funded_bin' ? [index] : []);
  assert.equal(ordinaryHolds.length, 2); assert(ordinaryHolds[1] > preparedLogIndex);
  assert.equal(h.calls.logs.at(-1).reason, 'active_funded_bin');
  assert.equal(h.calls.execute.length + h.calls.saves.length, 0);
});

test('ordinary preparation failures defer only warming, stay out of journals and do not block a fresh edge rebalance', async () => {
  let now = 100_000;
  const mode = edgeMode(), h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    edgePreparationClock: () => now, preparationError: new Error('https://private.invalid?api-key=synthetic-secret'),
    state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] } });
  await h.engine.tick(); await h.engine.tick(); now += 29_999; await h.engine.tick();
  assert.equal(h.calls.preparation.length, 1); assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
  assert.equal(h.calls.saves.length, 0); assert(h.calls.logs.some(row => row.event === 'edge_range_preparation_wait'));
  assert(!JSON.stringify(h.calls.logs).includes('synthetic-secret')); assert(!JSON.stringify(h.calls.logs).includes('private.invalid'));
  now++; await h.engine.tick(); assert.equal(h.calls.preparation.length, 2);
  h.world.activeBin = 4; await h.engine.tick(); assert.equal(h.calls.edgeRange.length, 1); assert.equal(h.calls.execute.length, 1);
  assert.equal(h.engine.edgePreparation, null); assert.equal(h.state.consecutiveFailures, 0);
});

test('preparation RPC limits and outages propagate to the shared backoff without financial failure counters', async () => {
  for (const error of [new RpcRateLimitError(1234), new RpcUnavailableError(2345)]) {
    const mode = edgeMode(), h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      preparationError: error, state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] } });
    await assert.rejects(h.engine.tick(), failure => failure === error);
    assert.equal(h.calls.preparation.length, 1); assert.equal(h.calls.saves.length + h.calls.execute.length, 0);
    assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null); assert.equal(h.state.pending, null);
    assert(h.calls.logs.some(row => row.event === (error.code === 'RPC_RATE_LIMITED' ? 'rpc_rate_limited' : 'rpc_unavailable')));
  }
});

test('mode OFF or global Stop during asynchronous preparation cancels readiness without publishing a ready event or trading', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-preparation-stop-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-preparation-stop-')); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const cancellation of ['mode', 'stop']) {
    const stopRequestFile = path.join(directory, `${cancellation}.json`);
    let mode = edgeMode(), release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const h = harness({ config: { walletFundingLimit: 'positions_only', stopRequestFile }, edgeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] },
      preparationHook: async request => { assert.equal(request.assertEdgeModeAuthorized(), true); entered();
        await new Promise(resolve => { release = resolve; }); } });
    const running = h.engine.tick(); await started;
    if (cancellation === 'mode') mode = { ...mode, enabled: false, revision: 2 };
    else fs.writeFileSync(stopRequestFile, '{}');
    release(); await running;
    assert.equal(h.engine.edgePreparation, null); assert.equal(h.calls.execute.length + h.calls.saves.length, 0);
    assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
    assert(!h.calls.logs.some(row => row.event === 'edge_range_prepared'));
    assert(h.calls.logs.some(row => row.event === (cancellation === 'mode' ? 'edge_mode_changed' : 'stop_requested_before_submission')));
  }
});

test('a Stop request invalidates cached readiness before its thirty-second reuse window ends', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-preparation-cached-stop-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-preparation-cached-stop-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const stopRequestFile = path.join(directory, 'stop.json'), mode = edgeMode();
  const h = harness({ config: { walletFundingLimit: 'positions_only', stopRequestFile }, edgeModeReader: () => mode,
    edgePreparationClock: () => 100_000, state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] } });
  await h.engine.tick(); assert.equal(h.engine.edgePreparation?.status, 'prepared');
  fs.writeFileSync(stopRequestFile, '{}'); await h.engine.tick();
  assert.equal(h.engine.edgePreparation, null); assert.equal(h.calls.preparation.length, 1);
  assert.equal(h.calls.execute.length + h.calls.saves.length, 0); assert.equal(h.state.consecutiveFailures, 0);
});

test('pending reconciliation clears cached preparation and prevents warming until its exact transaction barrier is resolved', async () => {
  const mode = edgeMode(), h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] } });
  await h.engine.tick(); assert.equal(h.calls.preparation.length, 1);
  const pending = { kind: 'rebalance', positionAddress: key(33), signature: 'existing-pending-packet' }; h.state.pending = pending;
  h.engine.reconcilePending = async () => false;
  await h.engine.tick(); assert.equal(h.engine.edgePreparation, null); assert.equal(h.calls.preparation.length, 1);
  assert.equal(h.state.pending, pending); assert.equal(h.calls.execute.length + h.calls.saves.length, 0);
  h.state.pending = null; h.engine.reconcilePending = async () => true;
  await h.engine.tick(); assert.equal(h.calls.preparation.length, 2); assert.equal(h.state.consecutiveFailures, 0);
});

test('a transaction becoming pending during preparation keeps its barrier and cancels unpublished readiness', async () => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const mode = edgeMode(), h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 5, positions: [edgePosition()] },
    preparationHook: async () => { entered(); await new Promise(resolve => { release = resolve; }); } });
  const running = h.engine.tick(); await started;
  const pending = { signature: 'newly-pending-packet' }; h.state.pending = pending; release();
  await assert.rejects(running, { code: 'EDGE_MODE_CHANGED' });
  assert.equal(h.state.pending, pending); assert.equal(h.engine.edgePreparation, null); assert.equal(h.state.consecutiveFailures, 0);
  assert.equal(h.calls.execute.length + h.calls.saves.length, 0);
  assert(!h.calls.logs.some(row => row.event === 'edge_range_prepared'));
});

test('edge swaps bind the approved tolerance to the encoded minimum and conservative credits', async () => {
  const quotedOutputNetRaw = 1001n;
  const minOutputNetRaw = 1000n; // ceil(1001 * 0.999), never floor to 999.
  const plan = { swapSlippageBps: 10,
    swapDetails: { swapSlippageBps: 10, quotedOutputNetRaw, minOutputNetRaw },
    positionCreditLedger: { fixture: true, positionAddress: key(33), swap: { minOutRaw: minOutputNetRaw } } };
  for (const change of [null,
    { swapSlippageBps: 0 }, { swapSlippageBps: 11 },
    { swapDetails: { ...plan.swapDetails, swapSlippageBps: 0 } },
    { swapDetails: { ...plan.swapDetails, minOutputNetRaw: 999n } },
    { swapDetails: { ...plan.swapDetails, minOutputNetRaw: 1001n } },
    { positionCreditLedger: { ...plan.positionCreditLedger, swap: { minOutRaw: 999n } } },
    { positionCreditLedger: { fixture: true, positionAddress: key(33) } },
    { swapDetails: { ...plan.swapDetails, quotedOutputNetRaw: undefined } }]) {
    const mode = edgeMode();
    const h = harness({ config: { walletFundingLimit: 'positions_only', edgeSwapSlippageBps: 10 },
      edgeModeReader: () => mode, edgePlanOverride: { ...plan, ...change },
      world: { activeBin: 1, positions: [edgePosition()] } });
    if (change === null) {
      await h.engine.tick(); assert.equal(h.calls.execute.length, 1);
    } else {
      await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
    }
  }
  assert.throws(() => harness({ config: { edgeSwapSlippageBps: 11 } }), /0 through 10/);
  const exactMode = edgeMode();
  const exact = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => exactMode,
    edgePlanOverride: { ...plan, swapSlippageBps: 0,
      swapDetails: { swapSlippageBps: 0, quotedOutputNetRaw, minOutputNetRaw: quotedOutputNetRaw },
      positionCreditLedger: { ...plan.positionCreditLedger, swap: { minOutRaw: quotedOutputNetRaw } } },
    world: { activeBin: 1, positions: [edgePosition()] } });
  await exact.engine.tick(); assert.equal(exact.calls.execute.length, 1);
});

test('twenty-bin edge mode recenters at bins 1-4 and 17-20 with no wallet capital or replacement', async () => {
  for (const activeBin of [0, 1, 2, 3, 4, 17, 18, 19, 20, 21]) {
    const mode = edgeMode();
    const h = harness({ config: { width: 2, walletFundingLimit: 'positions_only' },
      state: { walletFundingActivated: true }, edgeModeReader: () => mode, activeModeReader: () => activeMode(),
      world: { activeBin, nativeLamports: 600_000_000n, xRaw: 999_999n, yRaw: 888_888n, positions: [edgePosition()] } });
    await h.engine.tick();
    const plan = h.calls.execute[0];
    assert.equal(h.calls.edgeRange.length, 1); assert.equal(h.calls.activeRange.length + h.calls.funded.length, 0);
    assert.equal(plan.fundedBinIds.length, 20); assert.equal(plan.transactions.length, 1);
    assert.equal(plan.minBinId, activeBin <= 4 ? activeBin - 10 : activeBin - 9);
    assert.equal(plan.maxBinId, activeBin <= 4 ? activeBin + 9 : activeBin + 10);
    assert.equal(plan.edgeAction, 'recenter'); assert.equal(h.calls.creditLedgers.length, 1);
    assert.equal(plan.authorizedWalletXRaw + plan.authorizedWalletYRaw + plan.nativeDebitLamports, 0n);
    assert.equal(h.world.nativeLamports, 600_000_000n);
    assert.equal(h.calls.close.length + h.calls.create.length, 0);
    const pending = h.calls.saves.find(record => record.pending)?.pending;
    assert.equal(pending.edgeModeId, mode.id); assert.equal(pending.edgeModeRevision, 1);
    assert.equal(pending.edgeWidth, 20); assert.equal(pending.conversionPolicy, 'full');
    assert.deepEqual(pending.previousFundedBinIds, edgePosition().fundedBinIds);
    assert.deepEqual(h.state.lastEdgeFollow, { modeId: mode.id, revision: 1, portfolioFingerprint: mode.portfolioFingerprint,
      width: 20, signature: 'fixture-1', at: h.state.lastEdgeFollow.at,
      strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center', edgeAction: plan.edgeAction });
    await h.engine.tick(); assert.equal(h.calls.edgeRange.length, 1,
      'the unchanged price is centered and does not trigger another rebuild');
  }
});

test('historical edge account coverage is bound to the actual selected position allocation', async () => {
  const current = edgePosition(20, { allocatedMinBinId: -200, allocatedMaxBinId: 20 });
  for (const bounds of [{ sourceAllocatedMinBinId: -200, sourceAllocatedMaxBinId: 20 },
    { sourceAllocatedMinBinId: -201, sourceAllocatedMaxBinId: 20 }, { sourceAllocatedMinBinId: -200 },
    { sourceAllocatedMinBinId: -200, sourceAllocatedMaxBinId: 21 }]) {
    const mode = edgeMode();
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 1, positions: [current] }, edgePlanOverride: bounds });
    if (bounds.sourceAllocatedMinBinId === -200 && bounds.sourceAllocatedMaxBinId === 20) {
      await h.engine.tick(); assert.equal(h.calls.execute.length, 1); assert.equal(h.calls.creditLedgers.length, 1);
    } else {
      await assert.rejects(h.engine.tick(), /historical bin accounts/);
      assert.equal(h.calls.execute.length, 0); assert.equal(h.calls.creditLedgers.length, 0);
    }
  }
});

test('edge planning uses its coherent wallet source instead of a later independent balance read', async () => {
  for (const foreign of [false, true]) {
    const mode = edgeMode(), h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode });
    const original = h.engine.adapter.refresh.bind(h.engine.adapter);
    h.engine.adapter.refresh = async query => {
      assert.equal(query.equalSource, true);
      return { ...await original(query), edgeSourceBalances: { owner: key(foreign ? 35 : 34), poolAddress: PAIR.address,
        positionAddress: key(33), nativeLamports: 2000000000n, xRaw: 111n, yRaw: 222n } };
    };
    if (foreign) {
      await assert.rejects(h.engine.tick(), /coherent edge source wallet/);
      assert.equal(h.calls.edgeRange.length, 0);
    } else {
      await h.engine.tick();
      assert.equal(h.calls.edgeRange[0].nativeWalletLamports, 2000000000n);
      assert.equal(h.calls.edgeRange[0].walletXRaw, 111n);
      assert.equal(h.calls.edgeRange[0].walletYRaw, 222n);
      assert.equal(h.calls.execute[0].authorizedWalletXRaw, 0n);
      assert.equal(h.calls.execute[0].authorizedWalletYRaw, 0n);
    }
    assert.equal(h.calls.balances.length, 0);
  }
});

test('recycle source ranges must bind to the selected funded liquidity before ledger or executor access', async () => {
  const current = edgePosition(20);
  for (const kind of ['recycle', 'retain_active']) for (const offset of [0, 1]) {
    const mode = edgeMode(), min = current.minBinId + offset;
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 1, positions: [current] },
      edgePlanOverride: { positionCreditLedger: { fixture: true, positionAddress: current.address, kind,
        sourceMinBinId: min, sourceMaxBinId: current.maxBinId, ...(kind === 'recycle'
          ? { recycle: { minBinId: min, maxBinId: current.maxBinId } } : { retainActiveBinId: 1 }) } } });
    if (offset) {
      await assert.rejects(h.engine.tick(), /recycled liquidity/);
      assert.equal(h.calls.creditLedgers.length, 0); assert.equal(h.calls.execute.length, 0);
    } else {
      await h.engine.tick(); assert.equal(h.calls.execute.length, 1);
    }
  }
});

test('twenty-bin edge mode holds every inner bin 5-16 independently of the standard width', async () => {
  for (let activeBin = 5; activeBin <= 16; activeBin += 1) {
    const mode = edgeMode();
    const h = harness({ config: { width: 1, walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin, positions: [edgePosition()] } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length + h.calls.balances.length, 0);
    if (activeBin === 5 || activeBin === 16) {
      assert(h.calls.logs.some(row => row.event === 'edge_range_prepared' && row.edgeWidth === 20));
    } else assert(h.calls.logs.some(row => row.reason === 'edge_range_inner' && row.innerMinBinId === 5 && row.innerMaxBinId === 16));
  }
});

test('every authorized edge width rebuilds exactly and a manual 512-bin range can migrate without closing', async () => {
  for (const width of EDGE_BIN_COUNTS) {
    const mode = edgeMode({ width });
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      state: { walletFundingActivated: true }, world: { activeBin: 200,
        positions: [edgePosition(512)] } });
    await h.engine.tick();
    assert.equal(h.calls.preparation.length, 0, 'resizing must bypass advisory early preparation');
    assert.equal(h.calls.execute[0].fundedBinIds.length, width);
    assert.equal(h.calls.execute[0].maxBinId - h.calls.execute[0].minBinId + 1, width);
    assert.equal(h.calls.saves.find(record => record.pending)?.pending.previousFundedBinIds.length, 512);
  }
});

test('OFF, revision, width, identity and roster changes cancel edge plans before prepare without financial failure', async () => {
  for (const mutate of [mode => ({ ...mode, enabled: false, revision: 2 }), mode => ({ ...mode, revision: 2 }),
    mode => ({ ...mode, width: 25 }), mode => ({ ...mode, id: randomUUID() }), mode => ({ ...mode, portfolioFingerprint: 'f'.repeat(64) }),
    mode => ({ ...mode, conversionPolicy: 'invalid' })]) {
    let mode = edgeMode();
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      edgeBuildHook: () => { mode = mutate(mode); } });
    await h.engine.tick();
    assert.equal(h.calls.edgeRange.length, 1); assert.equal(h.calls.execute.length, 0);
    assert.equal(h.state.pending, null); assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
    assert(h.calls.logs.some(row => row.event === 'edge_mode_changed'));
  }
  let mode = edgeMode();
  const late = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    executorBeforePrepare: () => { mode = { ...mode, enabled: false, revision: 2 }; } });
  await late.engine.tick(); assert.equal(late.calls.execute.length, 0); assert.equal(late.state.pending, null);
  assert.equal(late.state.consecutiveFailures, 0);
});

test('edge plan guards reject wide layout, policy, atomicity, pool, proof and wallet-funding violations', async () => {
  const wrongCentered = centeredEdgeRange({ activeBin: 100, width: 20 });
  for (const override of [{ edgeFollow: false }, { placement: 'active-range' }, { edgeWidth: 25 }, { edgeWidth: 15 }, { width: 5 },
    { edgeModeRevision: 99 }, { edgeModePortfolioFingerprint: 'f'.repeat(64) }, { conversionPolicy: 'none' },
    { transactions: [{}, {}] }, { transactions: { length: 1 } }, { fundedBinIds: wrongCentered.fundedBinIds.slice(1) },
    { fundedBinIds: [...wrongCentered.fundedBinIds].reverse() }, { maxBinId: wrongCentered.maxBinId + 1 },
    { sourceActiveBin: 99 }, { expectedActiveBin: 1000, minBinId: wrongCentered.minBinId, maxBinId: wrongCentered.maxBinId, fundedBinIds: wrongCentered.fundedBinIds },
    { minBinId: 100, maxBinId: 119, fundedBinIds: Array.from({ length: 20 }, (_, i) => 100 + i) },
    { authorizedWalletXRaw: 1n }, { authorizedWalletYRaw: 1n }, { actualWalletXRaw: 1n }, { actualWalletYRaw: 1n },
    { nativeDebitLamports: 1n }, { grossAvailableXRaw: 10001n }, { grossAvailableYRaw: 1001n },
    { sourceFundedMinBinId: 0 }, { sourceFundedMaxBinId: 500 },
    { claimedFeeXRaw: 1n }, { externalSwaps: true }, { allowsCompositionFee: false }, { activeFollow: true },
    { activeModeId: randomUUID() }, { manualActiveRequestId: randomUUID() },
    { expectedSimulationPosition: undefined }, { validateSimulationPosition: undefined },
    { strategyVersion: 1 }, { strategyVersion: 2 }, { strategyVersion: 3 }, { targetPolicy: undefined }, { targetPolicy: 'source-center' },
    { distribution: 'spot' }, { movement: 'one-bin' }, { edgeEqual: false }, { edgeAction: 'slide_up' },
    { simulationStateAccounts: undefined }, { validateSimulationState: undefined }, { finalEqualityPriceQ64Raw: '0' }, { positionCreditLedger: undefined },
    { expectedSimulationPosition: { address: key(33), owner: key(34), poolAddress: key(35), fundedBinIds: wrongCentered.fundedBinIds } }]) {
    const mode = edgeMode();
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode, edgePlanOverride: override });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
  }
});

test('edge OFF preserves the normal hundred-bin layout bound and cannot authorize all-wallet funding', async () => {
  const mode = edgeMode({ enabled: false });
  const off = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    state: { walletFundingActivated: true }, world: { activeBin: 10, positions: [edgePosition(101)] } });
  await assert.rejects(off.engine.tick(), /tight supported/); assert.equal(off.calls.execute.length, 0);
  const active = harness({ config: { width: 2, walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    activeModeReader: () => activeMode(), state: { walletFundingActivated: true }, world: { activeBin: 10, positions: [edgePosition()] } });
  await active.engine.tick(); assert.equal(active.calls.activeRange.length, 1); assert.equal(active.calls.edgeRange.length, 0);
  const unrestricted = harness({ edgeModeReader: () => edgeMode() });
  await assert.rejects(unrestricted.engine.tick(), /positions-only/); assert.equal(unrestricted.calls.execute.length, 0);
});

test('malformed edge authorizations and non-whitelisted widths fail before requesting balances or building', async () => {
  for (const mutate of [mode => ({ ...mode, width: 16 }), mode => ({ ...mode, width: 101 }),
    mode => ({ ...mode, poolAddress: key(35) }), mode => ({ ...mode, owner: key(35) }),
    mode => ({ ...mode, positionAddress: key(35) }), mode => ({ ...mode, edgeBps: 1000 }),
    mode => ({ ...mode, enabled: 'true' }), mode => ({ ...mode, conversionPolicy: 'partial' })]) {
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mutate(edgeMode()) });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.balances.length + h.calls.edgeRange.length + h.calls.execute.length, 0);
  }
});

test('edge inner-zone SOL fees strictly over ten USD immediately rebuild the same equal-value window with both assets', async () => {
  for (const pool of [nativeX, nativeY]) for (const solFees of [10_000_000n, 10_000_001n]) {
    const mode = edgeMode({ pool });
    const nativeIsX = pool.tokenX === NATIVE_SOL_MINT;
    const current = edgePosition(20, { feeXRaw: String(nativeIsX ? solFees : 900_000_000n),
      feeYRaw: String(nativeIsX ? 900_000_000n : solFees) });
    const h = harness({ pool, config: { width: 2, walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      usdValuationReader: nativeUsdValuation, state: { walletFundingActivated: true }, world: { activeBin: 10, positions: [current] } });
    await h.engine.tick();
    assert.equal(h.calls.activeRange.length + h.calls.funded.length + h.calls.compound.length, 0);
    assert.equal(h.calls.edgeRange.length, solFees > 10_000_000n ? 1 : 0);
    if (solFees > 10_000_000n) {
      const plan = h.calls.execute[0]; assert.equal(plan.compoundOnly, undefined); assert.equal(plan.edgeAction, 'compound_equal');
      assert.equal(plan.edgeWidth, 20); assert.deepEqual(plan.fundedBinIds, current.fundedBinIds);
      assert.equal(plan.grossAvailableXRaw, BigInt(current.amountXRaw) + BigInt(current.feeXRaw));
      assert.equal(plan.grossAvailableYRaw, BigInt(current.amountYRaw) + BigInt(current.feeYRaw));
      assert.equal(h.world.positions[0].amountXRaw, String(BigInt(current.amountXRaw) + BigInt(current.feeXRaw)));
      assert.equal(h.state.lastEdgeFollow.width, 20);
    }
  }
});

test('edge compounding waits on unavailable USD prices and non-SOL pairs regardless of other-token fees', async () => {
  for (const pool of [PAIR, nativeX]) {
    const mode = edgeMode({ pool });
    const h = harness({ pool, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      world: { activeBin: 10, positions: [edgePosition(20, { feeXRaw: '999999999999', feeYRaw: '999999999999' })] } });
    await h.engine.tick(); assert.equal(h.calls.compound.length + h.calls.edgeRange.length + h.calls.execute.length, 0);
  }
});

test('edge equal fee rebuilds preserve the window and own funding, and OFF cancels an unsigned claim', async () => {
  for (const override of [{ compoundOnly: true }, { grossAvailableXRaw: 20_000_001n }, { edgeAction: 'resize' },
    { edgeFollow: false }, { edgeWidth: 5 }, { activeFollow: true }, { fundedBinIds: Array.from({ length: 20 }, (_, i) => i + 2), minBinId: 2, maxBinId: 21 }]) {
    const mode = edgeMode({ pool: nativeX });
    const h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      usdValuationReader: nativeUsdValuation, edgePlanOverride: override,
      world: { activeBin: 10, positions: [edgePosition(20, { feeXRaw: '20000000', feeYRaw: '12345' })] } });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
  }
  let mode = edgeMode({ pool: nativeX });
  const h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    usdValuationReader: nativeUsdValuation, edgeBuildHook: () => { mode = { ...mode, enabled: false, revision: 2 }; },
    world: { activeBin: 10, positions: [edgePosition(20, { feeXRaw: '20000000' })] } });
  await h.engine.tick(); assert.equal(h.calls.execute.length, 0); assert.equal(h.state.consecutiveFailures, 0);
  assert.equal(h.world.positions[0].feeXRaw, '20000000');
});

test('edge native conversion waits are unsigned retries and a full recenter compounds only eligible original fees', async () => {
  const mode = edgeMode({ pool: nativeX });
  const waiting = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    edgeError: Object.assign(new Error('Cannot safely fund centered bins yet.'), { code: 'EDGE_WAIT' }) });
  await waiting.engine.tick(); assert.equal(waiting.calls.execute.length, 0); assert.equal(waiting.state.consecutiveFailures, 0);
  assert(waiting.calls.logs.some(row => row.event === 'edge_range_wait'));
  const fees = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    usdValuationReader: nativeUsdValuation, world: { positions: [position({ feeXRaw: '20000000', feeYRaw: '12345' })] } });
  await fees.engine.tick(); const plan = fees.calls.execute[0];
  assert.equal(plan.claimedFeeXRaw, 20_000_000n); assert.equal(plan.claimedFeeYRaw, 12_345n);
  assert.equal(plan.grossAvailableXRaw, 20_010_000n); assert.equal(plan.grossAvailableYRaw, 13_345n);
});

test('edge pending packets reconcile after OFF and expired fee-only layout never creates a claim receipt', async () => {
  const mode = edgeMode({ enabled: false });
  for (const compoundOnly of [false, true]) {
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      state: { lastConfirmedSignature: 'previous-receipt' }, world: { activeBin: 10, positions: [edgePosition()] } });
    h.state.pending = { kind: 'rebalance', ...(compoundOnly ? { compoundOnly: true } : {}), signature: 'edge-packet',
      stepIndex: 0, totalSteps: 1, lastValidBlockHeight: 100, positionAddress: key(33), minBinId: 1, maxBinId: 20,
      fundedBinIds: edgePosition().fundedBinIds, previousMinBinId: 1, previousMaxBinId: 20,
      previousFundedBinIds: edgePosition().fundedBinIds, walletFundingActivated: true,
      edgeModeId: mode.id, edgeModeRevision: 1, edgeModePortfolioFingerprint: mode.portfolioFingerprint, edgeWidth: 20, conversionPolicy: 'full' };
    h.engine.connection.getSignatureStatuses = async () => ({ value: [null] });
    h.engine.connection.getBlockHeight = async () => 101;
    assert.equal(await h.engine.reconcilePending(), true); assert.equal(h.state.pending, null);
    assert.equal(h.state.lastEdgeFollow, undefined);
    assert.equal(h.state.lastConfirmedSignature, compoundOnly ? 'previous-receipt' : 'edge-packet');
  }
});

test('expired version-two same-window equal rebuild never infers swap or fee confirmation from unchanged bins', async () => {
  const mode = edgeMode({ enabled: false });
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    state: { lastConfirmedSignature: 'prior-confirmation' }, world: { activeBin: 10, positions: [edgePosition()] } });
  h.state.pending = { kind: 'rebalance', signature: 'equal-packet', stepIndex: 0, totalSteps: 1, lastValidBlockHeight: 100,
    positionAddress: key(33), minBinId: 1, maxBinId: 20, fundedBinIds: edgePosition().fundedBinIds,
    previousMinBinId: 1, previousMaxBinId: 20, previousFundedBinIds: edgePosition().fundedBinIds,
    walletFundingActivated: true, edgeModeId: mode.id, edgeModeRevision: 1, edgeModePortfolioFingerprint: mode.portfolioFingerprint,
    edgeWidth: 20, conversionPolicy: 'full', strategyVersion: 2, distribution: 'equal-value', movement: 'one-bin', edgeEqual: true,
    edgeAction: 'compound_equal', claimsFees: true, sourceActiveBin: 10, expectedActiveBin: 10 };
  h.engine.connection.getSignatureStatuses = async () => ({ value: [null] }); h.engine.connection.getBlockHeight = async () => 101;
  assert.equal(await h.engine.reconcilePending(), true); assert.equal(h.state.pending, null);
  assert.equal(h.state.lastConfirmedSignature, 'prior-confirmation'); assert.equal(h.state.lastEdgeFollow, undefined);
  assert(h.calls.logs.some(row => row.event === 'expired_edge_equal_reconciled'));
});

test('version-two builder may use a verified post-swap active price while source authorization remains fixed', async () => {
  const mode = edgeMode();
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    edgePlanOverride: { expectedActiveBin: 99, finalEqualityPriceQ64Raw: String(PRICE_Q64 - 1n) } });
  await h.engine.tick(); assert.equal(h.calls.execute.length, 1); assert.equal(h.calls.execute[0].sourceActiveBin, 100);
  assert.equal(h.calls.execute[0].expectedActiveBin, 99);
});

test('large price jumps recenter once around the actual active price', async () => {
  const mode = edgeMode();
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    world: { activeBin: 25, positions: [edgePosition()] } });
  await h.engine.tick(); assert.equal(h.calls.execute[0].minBinId, 16); assert.equal(h.calls.execute[0].maxBinId, 35);
  assert.equal(h.calls.execute[0].edgeAction, 'recenter'); assert.equal(h.calls.execute[0].expectedActiveBin, 25);
  await h.engine.tick(); assert.equal(h.calls.execute.length, 1);
});

test('recenter binds a new post-swap target and rejects an unchanged source target after price moves', async () => {
  for (const expectedActiveBin of [0, 1, 2, 10]) {
    const mode = edgeMode({ width: 30 });
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      world: { activeBin: 1, positions: [edgePosition(30)] }, edgePlanOverride: { expectedActiveBin } });
    await h.engine.tick(); assert.equal(h.calls.execute.length, 1);
    const plan = h.calls.execute[0];
    assert(Math.abs((expectedActiveBin - plan.minBinId) - (plan.maxBinId - expectedActiveBin)) <= 1);
    if (expectedActiveBin !== 1) {
      const invalid = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
        world: { activeBin: 1, positions: [edgePosition(30)] },
        edgePlanOverride: { expectedActiveBin, minBinId: -14, maxBinId: 15, fundedBinIds: Array.from({ length: 30 }, (_, i) => i - 14) } });
      await assert.rejects(invalid.engine.tick()); assert.equal(invalid.calls.execute.length, 0);
    }
  }
});

test('unsigned equal-state uncertainty replans without financial failure while invalid static proofs and signed outcomes remain blocked', async () => {
  const mode = edgeMode();
  const make = failure => harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    executorBeforePrepare: () => { throw failure; } });
  const waiting = make(Object.assign(new Error('Final values changed.'), { code: 'SIMULATION_STATE_MISMATCH' }));
  await waiting.engine.tick(); assert.equal(waiting.calls.execute.length, 0); assert.equal(waiting.state.pending, null);
  assert.equal(waiting.state.consecutiveFailures, 0); assert.equal(waiting.state.pausedReason, null);
  assert(waiting.calls.logs.some(row => row.event === 'edge_range_wait' && row.reason === 'equal_state_changed'));
  for (const code of ['SIMULATION_STATE_PROOF_INVALID', 'POSITION_CREDIT_LEDGER_INVALID']) {
    const invalid = make(Object.assign(new Error('Static proof invalid.'), { code }));
    await assert.rejects(invalid.engine.tick(), { code }); assert.equal(invalid.state.consecutiveFailures, 1);
  }
  const signed = make(Object.assign(new Error('Known signed failure.'), { code: 'SIMULATION_STATE_MISMATCH', signature: 'known-packet', status: 'failed' }));
  await assert.rejects(signed.engine.tick(), { code: 'SIMULATION_STATE_MISMATCH' });
  assert.equal(signed.state.consecutiveFailures, 1);
});

test('equal-mode residuals use only the verified ledger budget and survive prepared and confirmed journal recovery', t => {
  const mode = edgeMode(), signature = bs58.encode(new Uint8Array(64).fill(7));
  const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    executorResultOverride: { signature, blockhash: key(35) },
    positionCreditLedgerValidator: () => ({ residualXRaw: 3n, residualYRaw: 5n }),
    edgePlanOverride: { grossTargetXRaw: 9997n, grossTargetYRaw: 995n, withdrawnToWalletXRaw: 3n, withdrawnToWalletYRaw: 5n,
      returnedToWallet: { xRaw: '999999', yRaw: '999999' } } });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-equal-residual-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-equal-residual-')); fs.rmSync(directory, { recursive: true, force: true }); });
  return h.engine.tick().then(() => {
    const prepared = h.calls.saves.find(state => state.pending);
    assert.equal(prepared.pending.targetPolicy, 'post-swap-center');
    assert.deepEqual(prepared.pending.returnedToWallet, { xRaw: '3', yRaw: '5' });
    assert.deepEqual(h.calls.execute[0].returnedToWallet, { xRaw: '3', yRaw: '5' });
    assert.equal(h.state.lastReturnedToWallet.xRaw, '3'); assert.equal(h.state.lastReturnedToWallet.yRaw, '5');
    const journal = new Journal(path.join(directory, 'state.json'), key(34), PAIR.address);
    for (const state of [prepared, h.state]) {
      fs.writeFileSync(journal.file, JSON.stringify({ version: 1, owner: key(34), poolAddress: PAIR.address, ...state }));
      const recovered = journal.load();
      if (recovered.pending) assert.equal(recovered.pending.returnedToWallet.xRaw, '3');
      else assert.equal(recovered.lastReturnedToWallet.signature, signature);
    }
  });
});

test('equal-mode return metadata cannot invent residuals beyond the position-credit certificate', async () => {
  for (const budget of [undefined, { residualXRaw: -1n, residualYRaw: 0n }, { residualXRaw: 1n << 64n, residualYRaw: 0n },
    { residualXRaw: 3n, residualYRaw: 5n }]) {
    const mode = edgeMode();
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      positionCreditLedgerValidator: () => budget, edgePlanOverride: { withdrawnToWalletXRaw: 4n, withdrawnToWalletYRaw: 5n } });
    await assert.rejects(h.engine.tick()); assert.equal(h.calls.execute.length, 0);
  }
});

test('equal quote waits are retryable only before any prepared or signed outcome exists', async () => {
  const mode = edgeMode();
  const waiting = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    edgeError: Object.assign(new Error('Wait for supported quote liquidity.'), { code: 'EQUAL_WAIT' }) });
  await waiting.engine.tick(); assert.equal(waiting.state.consecutiveFailures, 0); assert.equal(waiting.state.pending, null);
  assert(waiting.calls.logs.some(row => row.event === 'edge_range_wait')); assert.equal(waiting.calls.execute.length, 0);
  const failed = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    edgeError: Object.assign(new Error('Known failed signed outcome.'), { code: 'EQUAL_WAIT', signature: 'signed', status: 'failed' }) });
  await assert.rejects(failed.engine.tick(), { code: 'EQUAL_WAIT' }); assert.equal(failed.state.consecutiveFailures, 1);
});

test('equal and edge wait logs preserve useful reasons while removing credentials, URLs and control characters', async () => {
  for (const code of ['EQUAL_WAIT', 'EDGE_WAIT']) {
    const mode = edgeMode();
    const reason = 'The 100-bin profile needs a larger lookup table.\nhttps://provider.invalid/path?api-key=private-value Bearer very-secret ' + 'x'.repeat(600);
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      edgeError: Object.assign(new Error(reason), { code }) });
    await h.engine.tick(); const wait = h.calls.logs.find(row => row.event === 'edge_range_wait');
    assert.match(wait.message, /100-bin profile needs a larger lookup table/); assert(wait.message.length <= 500);
    assert.equal(/[\x00-\x1f\x7f]/.test(wait.message), false);
    assert.equal(/provider\.invalid|private-value|very-secret|https:\/\//.test(wait.message), false);
    assert.equal(h.calls.execute.length, 0); assert.equal(h.state.consecutiveFailures, 0);
  }
});

test('equal fee plans refresh an expired pre-build USD quote without changing frozen claims or own-credit amounts', async () => {
  const mode = edgeMode({ pool: nativeX }); let quotes = 0, initial, refreshed, h;
  h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
    usdValuationReader: async input => {
      assert.equal(input.pool.address, nativeX.address); assert.equal(input.activePriceQ64Raw, String(PRICE_Q64));
      const quote = await getUsdValuation({ ...input, referencePriceReader: async () => ++quotes === 1 ? PRICE_Q64 : 2n * PRICE_Q64 });
      if (quotes === 1) initial = quote; else refreshed = quote;
      return quote;
    },
    edgeBuildHook: request => {
      request.usdValuation.asOfMs = Date.now() - 31_001;
      assert.throws(() => assertUsdValuation(request.usdValuation), /fresh verified/);
    },
    executorBeforePrepare: plan => {
      assert.equal(h.engine.walletFundingAuthorization.usdValuation, refreshed);
      assert.equal(plan.usdValuation, refreshed);
    }, world: { activeBin: 10, positions: [edgePosition(20, { feeXRaw: '20000000', feeYRaw: '12345' })] } });
  await h.engine.tick();
  assert.equal(quotes, 2); assert.equal(h.calls.execute.length, 1); assert.equal(h.state.consecutiveFailures, 0);
  const plan = h.calls.execute[0];
  assert.notEqual(plan.usdValuation, initial); assert.equal(plan.usdValuation.xUsdMicroPerRawQ64, 2n * PRICE_Q64);
  assert.equal(plan.claimedFeeXRaw, 20_000_000n); assert.equal(plan.claimedFeeYRaw, 12_345n);
  assert.equal(plan.grossAvailableXRaw, 20_010_000n); assert.equal(plan.grossAvailableYRaw, 13_345n);
  assert.equal(plan.feeQuoteUsdMicro, quoteTokenFeesUsdMicro({ feeXRaw: plan.claimedFeeXRaw, feeYRaw: plan.claimedFeeYRaw, valuation: refreshed }));
  assert.equal(plan.solFeeQuoteUsdMicro, quoteNativeSolFeesUsdMicro({ pool: nativeX, feeXRaw: plan.claimedFeeXRaw, feeYRaw: plan.claimedFeeYRaw, valuation: refreshed }));
});

test('equal fee refresh unavailable, stale, foreign or threshold-lowering quotes cancel unsigned plans without pausing', async () => {
  for (const condition of ['unavailable', 'stale', 'foreign', 'wrong-price', 'at-threshold', 'throws']) {
    let quotes = 0; const mode = edgeMode({ pool: nativeX });
    const h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      usdValuationReader: async input => {
        quotes += 1;
        if (quotes === 2 && condition === 'unavailable') return { available: false, reason: 'Reference unavailable.' };
        if (quotes === 2 && condition === 'throws') throw new Error('Provider unavailable.');
        const quote = await getUsdValuation({ ...input, referencePriceReader: async () =>
          quotes === 2 && condition === 'at-threshold' ? PRICE_Q64 / 2n : PRICE_Q64 });
        if (quotes === 2 && condition === 'stale') quote.asOfMs = Date.now() - 31_001;
        if (quotes === 2 && condition === 'foreign') quote.poolAddress = key(35);
        if (quotes === 2 && condition === 'wrong-price') quote.activePriceQ64Raw = String(PRICE_Q64 + 1n);
        return quote;
      }, world: { activeBin: 10, positions: [edgePosition(20, { feeXRaw: '20000000', feeYRaw: '12345' })] } });
    await h.engine.tick();
    assert.equal(quotes, 2); assert.equal(h.calls.execute.length, 0); assert.equal(h.state.pending, null);
    assert.equal(h.state.consecutiveFailures, 0); assert.equal(h.state.pausedReason, null);
    assert.equal(h.world.positions[0].feeXRaw, '20000000');
    const replan = h.calls.logs.find(row => row.event === 'replan');
    assert.equal(replan.reason, condition === 'at-threshold' ? 'fee_threshold_changed' : 'fee_quote_expired');
    assert.equal(/active bin changed/i.test(replan.message), false);
  }
});

test('equal fee refresh never reauthorizes a changed source price or enlarged claimed fee amount', async () => {
  for (const override of [{ activePriceQ64Raw: String(PRICE_Q64 + 1n) }, { claimedFeeXRaw: 20_000_001n }]) {
    let quotes = 0; const mode = edgeMode({ pool: nativeX });
    const h = harness({ pool: nativeX, config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode,
      usdValuationReader: async input => { quotes += 1; return nativeUsdValuation(input); }, edgePlanOverride: override,
      world: { activeBin: 10, positions: [edgePosition(20, { feeXRaw: '20000000' })] } });
    if (override.claimedFeeXRaw !== undefined) await assert.rejects(h.engine.tick(), /authorized selected-position fees/);
    else { await h.engine.tick(); assert(h.calls.logs.some(row => row.reason === 'fee_quote_source_changed')); }
    assert.equal(quotes, 1); assert.equal(h.calls.execute.length, 0);
  }
});

test('real executor-shaped confirmed edge results retain width in the durable receipt and legacy partial results use the matching plan', async () => {
  for (const executorResultOverride of [{}, { edgeWidth: undefined, conversionPolicy: undefined }]) {
    const mode = edgeMode({ width: 25 });
    const h = harness({ config: { walletFundingLimit: 'positions_only' }, edgeModeReader: () => mode, executorResultOverride });
    await h.engine.tick();
    const receipt = h.state.lastEdgeFollow;
    assert.equal(receipt.modeId, mode.id); assert.equal(receipt.width, 25);
    assert.equal(receipt.revision, 1); assert.equal(receipt.portfolioFingerprint, mode.portfolioFingerprint);
    assert.equal(JSON.parse(JSON.stringify(h.calls.saves.at(-1))).lastEdgeFollow.width, 25);
  }
  const h = harness();
  assert.throws(() => h.engine.applySuccess({ kind: 'rebalance', stepIndex: 0, totalSteps: 1,
    edgeModeId: randomUUID(), edgeModeRevision: 1, edgeModePortfolioFingerprint: 'e'.repeat(64), signature: 'fixture' }),
  /missing its authorized bin width/);
  assert.equal(h.state.lastEdgeFollow, undefined, 'a malformed receipt must not be written into restart state');
});

test('generic unsigned preview failures retain public program diagnostics without provider credentials or raw data', async () => {
  const programId = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
  const failure = Object.assign(new Error('Guarded preview failed.\nhttps://provider.invalid/private?api-key=private-value Bearer very-secret'), {
    code: 'SIMULATION_FAILED', simulationDiagnostics: {
      instructionIndex: 3, programId, customCode: 6001,
      rawAccountData: 'hidden-account-bytes', transaction: 'hidden-transaction',
      authorization: 'hidden-auth', providerBody: 'hidden-provider-body',
      logs: [
        'https://provider.invalid/private?api-key=private-value Bearer very-secret',
        `Program ${programId} invoke [1] https://provider.invalid/private?api-key=private-value`,
        'Program log: AnchorError caused by account: bin_array. Error Code: InvalidBinArray. Error Number: 6001. Bearer very-secret',
        `Program ${programId} failed: custom program error: 0x1771 https://provider.invalid/private?api-key=private-value`,
      ],
    },
  });
  const h = harness({ fundedError: failure });
  await assert.rejects(h.engine.tick(), error => error === failure);
  assert.equal(h.state.consecutiveFailures, 1); assert.equal(h.state.pending, null); assert.equal(h.state.pausedReason, null);
  assert.equal(h.state.lastExecutionError.code, 'SIMULATION_FAILED');
  const diagnostics = h.state.lastExecutionError.simulationDiagnostics;
  assert.equal(diagnostics.instructionIndex, 3); assert.equal(diagnostics.programId, programId);
  assert.equal(diagnostics.customCode, 6001); assert.equal(diagnostics.anchorError, 'InvalidBinArray');
  assert.equal(diagnostics.accountName, 'bin_array'); assert.equal(diagnostics.logs.length, 3);
  const logged = h.calls.logs.find(row => row.event === 'execution_error');
  assert.deepEqual(logged.simulationDiagnostics, diagnostics);
  assert.equal(h.calls.execute.length, 0);
  assert.equal(h.calls.logs.some(row => ['replan', 'edge_range_wait'].includes(row.event)), false);
  const publicOutput = JSON.stringify({ error: h.state.lastExecutionError, log: logged });
  assert.equal(/provider\.invalid|private-value|very-secret|hidden-account|hidden-transaction|hidden-auth|hidden-provider/.test(publicOutput), false);
  assert.equal(/[\x00-\x1f\x7f]/.test(h.state.lastExecutionError.message), false);
  assert.equal(h.state.lastExecutionError.message.length <= 1000, true);
});

test('malformed preview diagnostic fields cannot create public custom codes or log arbitrary provider text', async () => {
  const failure = Object.assign(new Error('Preview unavailable.'), { code: 'SIMULATION_FAILED', simulationDiagnostics: {
    instructionIndex: -1, programId: 'https://private.invalid/key=hidden', customCode: Number.MAX_SAFE_INTEGER,
    instructionError: 'hidden-secret', transactionError: 'AccountNotFound',
    anchorError: 'hidden-secret', accountName: 'hidden-secret', logs: [{ secret: 'hidden-secret' }, 'hidden-secret'],
  } });
  const h = harness({ fundedError: failure });
  await assert.rejects(h.engine.tick(), error => error === failure);
  assert.deepEqual(h.state.lastExecutionError.simulationDiagnostics, { transactionError: 'AccountNotFound', logs: [] });
  assert.equal(JSON.stringify(h.state.lastExecutionError).includes('hidden'), false);
  assert.equal(h.state.consecutiveFailures, 1);
});

test('diagnostic preservation does not turn a signed failed wait into an unsigned retry', async () => {
  const failure = Object.assign(new Error('A signed outcome failed.'), { code: 'EQUAL_WAIT', signature: 'known-packet', status: 'failed',
    simulationDiagnostics: { transactionError: 'BlockhashNotFound', logs: [] } });
  const h = harness({ fundedError: failure });
  await assert.rejects(h.engine.tick(), error => error === failure);
  assert.equal(h.state.consecutiveFailures, 1);
  assert.equal(h.state.lastExecutionError.code, 'EQUAL_WAIT');
  assert.equal(h.state.lastExecutionError.simulationDiagnostics.transactionError, 'BlockhashNotFound');
  assert.equal(h.calls.logs.some(row => ['replan', 'edge_range_wait'].includes(row.event)), false);
});

test('diagnostic logging cannot mask the original preview error or prevent its durable failure counter', async () => {
  const failure = Object.assign(new Error('Preview failed.'), { code: 'SIMULATION_FAILED',
    simulationDiagnostics: { transactionError: 'AccountNotFound', logs: [] } });
  const h = harness({ fundedError: failure });
  const logger = h.engine.logger;
  h.engine.logger = entry => { if (entry.event === 'execution_error') throw new Error('Diagnostic sink unavailable.'); logger(entry); };
  await assert.rejects(h.engine.tick(), error => error === failure);
  assert.equal(h.state.consecutiveFailures, 1);
  assert.equal(h.calls.saves.at(-1).lastExecutionError.code, 'SIMULATION_FAILED');
  assert.equal(h.calls.saves.at(-1).lastExecutionError.simulationDiagnostics.transactionError, 'AccountNotFound');
});
