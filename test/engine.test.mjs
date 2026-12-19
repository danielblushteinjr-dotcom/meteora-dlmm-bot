import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { BotEngine } from '../src/engine.mjs';
import { TransactionFailureError, UncertainTransactionError } from '../src/transactions.mjs';
import { RpcUnavailableError } from '../src/rpc.mjs';
import { PRICE_Q64, planSplitSpotFunding, quoteFeesUsdcMicro } from '../src/funding-strategy.mjs';

const funded = (address = 'managed-position', minBinId = 101, maxBinId = 103) => ({
  address, minBinId, maxBinId, hasLiquidity: true,
  fundedBinIds: Array.from({ length: maxBinId - minBinId + 1 }, (_, index) => minBinId + index),
  amountXRaw: '1000000000', amountYRaw: '0', feeXRaw: '0', feeYRaw: '0',
});

const pendingTransaction = (overrides = {}) => ({
  signature: 'prepared-signature', blockhash: 'prepared-blockhash',
  lastValidBlockHeight: 100, kind: 'rebalance', positionAddress: 'managed-position',
  stepIndex: 0, totalSteps: 1, minBinId: 102, maxBinId: 104,
  previousMinBinId: 101, previousMaxBinId: 103, side: 'USDC',
  ...overrides,
});

function harness(options = {}) {
  const owner = Keypair.generate().publicKey;
  const state = {
    phase: 'ready', positionAddress: null, nextSide: null, newPositionAddress: null,
    pending: null, consecutiveFailures: 0, pausedReason: null,
    ...options.state,
  };
  const config = {
    startingSide: 'SOL', width: 3, executionMode: 'rebalance', positionAddress: '',
    minReserveLamports: 500_000_000n, maxTxFeeLamports: 100_000n,
    executionBufferLamports: 10_000_000n, maxConsecutiveFailures: 3,
    ...options.config,
  };
  const world = {
    activeBin: options.activeBin ?? 100,
    positions: options.positions ?? [],
    nativeLamports: options.nativeLamports ?? 2_000_000_000n,
    usdcRaw: options.usdcRaw ?? 100_000_000n,
    signatureStatus: options.signatureStatus ?? null,
    blockHeight: options.blockHeight ?? 10,
  };
  const calls = { refresh: [], create: [], rebalance: [], funded: [], close: [], execute: [], saves: [], statuses: [], balances: 0 };
  const logs = [];
  const journal = {
    save(value) {
      if (options.saveFailure?.(value)) throw new Error('synthetic journal failure');
      calls.saves.push(structuredClone(value));
    },
  };
  const connection = {
    async getSignatureStatuses(signatures, params) {
      calls.statuses.push({ signatures, params });
      if (options.statusThrows) throw new Error('status lookup unavailable');
      return { value: [world.signatureStatus] };
    },
    async getBlockHeight() { return world.blockHeight; },
  };
  const adapter = {
    async refresh(query) {
      calls.refresh.push(query);
      return {
        activeBin: world.activeBin,
        activePriceQ64Raw: String(options.activePriceQ64 ?? PRICE_Q64 / 8n),
        positions: query.positionAddress
          ? world.positions.filter((position) => position.address === query.positionAddress)
          : query.discover ? world.positions : [],
      };
    },
    async estimateCreateRent(action) { return options.rentBySide?.[action.side] ?? options.rent ?? 50_000_000n; },
    async buildCreate(input) {
      calls.create.push(input);
      return {
        kind: 'create', transactions: [{}], positionAddress: input.positionKeypair.publicKey.toBase58(),
        side: input.side, minBinId: input.minBinId, maxBinId: input.maxBinId,
        amountRaw: input.amountRaw, claimsFees: false,
      };
    },
    async buildRebalance(input) {
      calls.rebalance.push(input);
      if (options.recreateRequired) {
        const error = new Error('historical fee range needs a new position');
        error.code = 'RECREATE_REQUIRED';
        throw error;
      }
      if (options.rebalanceBuildFailure) throw new Error('synthetic build error');
      return { kind: 'rebalance', transactions: [{}], positionAddress: input.position.address,
        side: input.side, minBinId: input.minBinId, maxBinId: input.maxBinId, claimsFees: false };
    },
    async buildFundedRebalance(input) {
      calls.funded.push(input);
      if (options.fundedRequiresRecreate) {
        const error = new Error('Funded rebalance needs another position');
        error.code = 'RECREATE_REQUIRED';
        throw error;
      }
      let walletX = input.walletNativeLamports > 560_100_000n ? input.walletNativeLamports - 560_100_000n : 0n;
      let walletY = input.walletUsdcRaw;
      if (input.maxWalletDepositXRaw !== undefined && walletX > input.maxWalletDepositXRaw) walletX = input.maxWalletDepositXRaw;
      if (input.maxWalletDepositYRaw !== undefined && walletY > input.maxWalletDepositYRaw) walletY = input.maxWalletDepositYRaw;
      const claimedX = input.compoundFees ? BigInt(input.position.feeXRaw) : 0n;
      const claimedY = input.compoundFees ? BigInt(input.position.feeYRaw) : 0n;
      const grossX = BigInt(input.position.amountXRaw) + walletX + claimedX;
      const grossY = BigInt(input.position.amountYRaw) + walletY + claimedY;
      const price = options.activePriceQ64 ?? PRICE_Q64 / 8n;
      const target = planSplitSpotFunding({ activeBin: world.activeBin, width: input.width,
        solLamports: grossX, usdcMicro: grossY, activePriceQ64: price, oneBinAssetPolicy: config.oneBinAssetPolicy });
      const usesX = target.deposits.some((entry) => entry.side === 'SOL');
      const usesY = target.deposits.some((entry) => entry.side === 'USDC');
      return {
        ...target, kind: 'rebalance', fundingMode: 'wallet', positionAddress: input.position.address,
        side: target.deposits.length === 2 ? 'BOTH' : target.deposits[0].side,
        transactions: Array.from({ length: options.fundedSteps ?? 1 }, () => ({})),
        claimsFees: input.compoundFees, authorizedWalletXRaw: usesX ? walletX : 0n, authorizedWalletYRaw: usesY ? walletY : 0n,
        claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY, grossTargetXRaw: usesX ? grossX : 0n, grossTargetYRaw: usesY ? grossY : 0n,
        unselectedWithdrawXRaw: usesX ? 0n : BigInt(input.position.amountXRaw) + claimedX,
        unselectedWithdrawYRaw: usesY ? 0n : BigInt(input.position.amountYRaw) + claimedY,
        unselectedWithdrawnXRaw: usesX ? 0n : BigInt(input.position.amountXRaw) + claimedX,
        unselectedWithdrawnYRaw: usesY ? 0n : BigInt(input.position.amountYRaw) + claimedY,
        withdrawnToWalletXRaw: usesX ? 0n : BigInt(input.position.amountXRaw) + claimedX,
        withdrawnToWalletYRaw: usesY ? 0n : BigInt(input.position.amountYRaw) + claimedY,
        activePriceQ64Raw: String(price),
        feeQuoteUsdcMicro: quoteFeesUsdcMicro({ feeSolLamports: claimedX, feeUsdcMicro: claimedY, activePriceQ64: price }),
        ...options.fundedPlanOverride,
      };
    },
    async buildClose(input) {
      calls.close.push(input);
      return { kind: 'close', transactions: Array.from({ length: options.closeSteps ?? 1 }, () => ({})),
        positionAddress: input.position.address, claimsFees: true };
    },
  };
  let callbacks;
  const executorFactory = (input) => {
    callbacks = input;
    return {
      async execute(plan) {
        calls.execute.push(plan);
        if (!input.live) return { status: 'dry-run', transactions: [] };
        for (let stepIndex = 0; stepIndex < plan.transactions.length; stepIndex++) {
          const details = {
            signature: `signature-${calls.execute.length}-${stepIndex}`, blockhash: 'blockhash',
            lastValidBlockHeight: 100, kind: plan.kind, positionAddress: plan.positionAddress,
            stepIndex, totalSteps: plan.transactions.length,
          };
          await input.onPrepared(details);
          if (options.executorUncertain) throw new UncertainTransactionError('synthetic unknown submission', details);
          if (plan.kind === 'close' && stepIndex === plan.transactions.length - 1) {
            world.positions = world.positions.filter((position) => position.address !== plan.positionAddress);
            // Claiming happens on close; the next new-position allocation sees it.
            world.nativeLamports += options.claimedSolLamports ?? 0n;
            world.usdcRaw += options.claimedUsdcRaw ?? 0n;
          } else if (plan.kind === 'create') {
            world.positions.push({ ...funded(plan.positionAddress, plan.minBinId, plan.maxBinId),
              ...(plan.bootstrap ? { amountXRaw: plan.side === 'SOL' ? String(plan.amountRaw) : '0',
                amountYRaw: plan.side === 'USDC' ? String(plan.amountRaw) : '0' } : {}),
            });
            if (plan.bootstrap) {
              if (plan.side === 'SOL') world.nativeLamports -= plan.amountRaw;
              else world.usdcRaw -= plan.amountRaw;
            }
          } else if (plan.kind === 'rebalance' && stepIndex === plan.transactions.length - 1) {
            world.positions = world.positions.map((position) => position.address === plan.positionAddress
              ? { ...funded(position.address, plan.minBinId, plan.maxBinId),
                ...(plan.fundedBinIds ? { fundedBinIds: plan.fundedBinIds } : {}),
                ...(plan.fundingMode === 'wallet' ? { amountXRaw: String(plan.grossTargetXRaw), amountYRaw: String(plan.grossTargetYRaw),
                  feeXRaw: plan.claimsFees ? '0' : position.feeXRaw, feeYRaw: plan.claimsFees ? '0' : position.feeYRaw } : {}),
              } : position);
            if (plan.fundingMode === 'wallet') {
              world.nativeLamports -= plan.authorizedWalletXRaw;
              world.usdcRaw -= plan.authorizedWalletYRaw;
              world.nativeLamports += plan.unselectedWithdrawXRaw ?? 0n;
              world.usdcRaw += plan.unselectedWithdrawYRaw ?? 0n;
            }
          }
          await input.onConfirmed({ ...details, status: 'confirmed', error: null });
        }
        return { status: 'confirmed', transactions: [] };
      },
    };
  };
  const engine = new BotEngine({
    connection, adapter, owner, config, journal, state, live: options.live ?? true,
    logger: (entry) => logs.push(entry), executorFactory,
    balanceReader: async () => {
      calls.balances++;
      return { nativeLamports: world.nativeLamports, usdcRaw: world.usdcRaw, wrappedSolRaw: 0n };
    },
  });
  return { engine, state, config, world, calls, callbacks, journal, logs };
}

test('positions-only policy retains real gas balance but authorizes no SOL or USDC wallet deposits', async () => {
  const h = harness({ positions: [funded()], state: { positionAddress: 'managed-position' },
    config: { positionAddress: 'managed-position', manageExistingOnly: true, useWalletFunds: true,
      twoSided: true, walletFundingLimit: 'positions_only' } });
  await h.engine.tick();
  assert.equal(h.calls.funded[0].walletNativeLamports, 2_000_000_000n);
  assert.equal(h.calls.funded[0].maxNativeDepositLamports, 0n);
  assert.equal(h.calls.funded[0].maxWalletDepositXRaw, 0n); assert.equal(h.calls.funded[0].maxWalletDepositYRaw, 0n);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw, 0n); assert.equal(h.calls.execute[0].authorizedWalletYRaw, 0n);
  assert.equal(h.calls.execute[0].grossTargetXRaw, 1_000_000_000n);
  assert.equal(h.calls.create.length + h.calls.close.length, 0);
});

test('positions-only rejects fresh creation and adapter wallet-cap overspend before execution', async () => {
  const fresh = harness({ config: { walletFundingLimit: 'positions_only' } });
  await assert.rejects(fresh.engine.tick(), /explicit existing position/);
  assert.equal(fresh.calls.create.length + fresh.calls.execute.length, 0);
  assert.throws(() => harness({ config: { walletFundingLimit: 'positions_only', bootstrapWhenMissing: true,
    manageExistingOnly: true, useWalletFunds: true, twoSided: true } }), /cannot bootstrap/);
  const malicious = harness({ positions: [funded()], state: { positionAddress: 'managed-position' },
    fundedPlanOverride: { authorizedWalletXRaw: 1n }, config: { positionAddress: 'managed-position',
      manageExistingOnly: true, useWalletFunds: true, twoSided: true, walletFundingLimit: 'positions_only' } });
  await assert.rejects(malicious.engine.tick(), /exceeds the observed/); assert.equal(malicious.calls.execute.length, 0);
});

test('unused one-bin principal is recorded only after final confirmation and never becomes a wallet funding allowance', async () => {
  const p = { ...funded(), amountYRaw: '500000000' };
  const config = { width: 1, oneBinAssetPolicy: 'SOL', positionAddress: 'managed-position', manageExistingOnly: true,
    useWalletFunds: true, twoSided: true, walletFundingLimit: 'positions_only' };
  const h = harness({ positions: [p], state: { positionAddress: 'managed-position' }, config, fundedSteps: 2 });
  await h.engine.tick();
  assert.deepEqual(h.calls.saves.find(s => s.pending?.returnedToWallet)?.pending.returnedToWallet, { xRaw: '0', yRaw: '500000000' });
  assert.equal(h.calls.saves.find(s => s.pending?.stepIndex === 0)?.pending.returnedToWallet, undefined);
  assert.equal(h.calls.saves.filter(s => s.lastReturnedToWallet).length, 1, 'bin-array setup confirmation is not a return credit');
  assert.equal(h.state.lastReturnedToWallet.yRaw, '500000000');
  const signature = h.state.lastReturnedToWallet.signature;
  h.world.activeBin = 98;
  await h.engine.tick();
  assert.equal(h.calls.execute[1].authorizedWalletYRaw, 0n, 'held returns never become spendable ledger funds');
  assert.equal(h.state.lastReturnedToWallet.signature, signature);
});

test('uncertain one-bin returns are recovered by exact final confirmed signature, not inferred expiry', async () => {
  const config = { width: 1, oneBinAssetPolicy: 'SOL', positionAddress: 'managed-position', manageExistingOnly: true,
    useWalletFunds: true, twoSided: true, walletFundingLimit: 'positions_only' };
  const h = harness({ positions: [{ ...funded(), amountYRaw: '500000000' }],
    state: { positionAddress: 'managed-position' }, config, executorUncertain: true });
  await assert.rejects(h.engine.tick(), UncertainTransactionError);
  assert.equal(h.state.lastReturnedToWallet, undefined);
  assert.deepEqual(h.state.pending.returnedToWallet, { xRaw: '0', yRaw: '500000000' });
  h.world.signatureStatus = { confirmationStatus: 'finalized', err: null };
  await h.engine.reconcilePending();
  assert.equal(h.state.lastReturnedToWallet.yRaw, '500000000'); assert.equal(h.state.pending, null);
  const expired = harness({ positions: [funded('managed-position', 99, 99)], blockHeight: 101,
    state: { positionAddress: 'managed-position', pending: pendingTransaction({ minBinId: 99, maxBinId: 99,
      walletFundingActivated: true, fundedBinIds: [99], returnedToWallet: { xRaw: '0', yRaw: '500000000' } }) }, config });
  await expired.engine.reconcilePending(); assert.equal(expired.state.lastReturnedToWallet, undefined);
});

test('returned-token journal records spendable proceeds after transfer tax without authorizing reinvestment', async () => {
  const config = { width: 1, oneBinAssetPolicy: 'SOL', positionAddress: 'managed-position', manageExistingOnly: true,
    useWalletFunds: true, twoSided: true, walletFundingLimit: 'positions_only' };
  const h = harness({ positions: [{ ...funded(), amountYRaw: '500000000' }], state: { positionAddress: 'managed-position' }, config,
    fundedPlanOverride: { netWithdrawnToWalletXRaw: 0n, netWithdrawnToWalletYRaw: 495000000n } });
  await h.engine.tick();
  assert.equal(h.state.lastReturnedToWallet.yRaw, '495000000');
  assert.equal(h.calls.execute[0].withdrawnToWalletYRaw, 500000000n, 'internal conservation retains the gross settlement');
  h.world.activeBin = 98;
  await h.engine.tick();
  assert.equal(h.calls.funded.at(-1).maxWalletDepositYRaw, 0n);
  const invalid = harness({ positions: [{ ...funded(), amountYRaw: '500000000' }], state: { positionAddress: 'managed-position' }, config,
    fundedPlanOverride: { netWithdrawnToWalletYRaw: 500000001n } });
  await assert.rejects(invalid.engine.tick(), /exceed the gross/);
  assert.equal(invalid.calls.execute.length, 0);
});

test('native relocation only recycles principal and does not invoke a fee-claiming close', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' } });
  await h.engine.tick();
  assert.equal(h.calls.rebalance.length, 1);
  assert.equal(h.calls.close.length, 0);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.balances, 0, 'ordinary relocation must not top up from wallet fees');
  assert.equal(h.calls.execute[0].claimsFees, false);
  assert.equal(h.state.positionAddress, 'managed-position');
  assert.equal(h.state.phase, 'ready');
});

test('recreate closes and claims first, then includes newly available SOL fees in the new position', async () => {
  const h = harness({
    activeBin: 99, positions: [funded()], claimedSolLamports: 20_000_000n,
    state: { positionAddress: 'managed-position' }, config: { executionMode: 'recreate' },
  });
  await h.engine.tick();
  assert.deepEqual(h.calls.execute.map((plan) => plan.kind), ['close']);
  assert.equal(h.calls.execute[0].claimsFees, true);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.state.phase, 'creating');
  assert.equal(h.state.nextSide, 'SOL');
  await h.engine.tick();
  assert.deepEqual(h.calls.execute.map((plan) => plan.kind), ['close', 'create']);
  assert.equal(h.calls.create[0].amountRaw, 1_459_900_000n);
  assert.notEqual(h.state.positionAddress, 'managed-position');
  assert.equal(h.state.nextSide, null);
});

test('USDC recreation includes claimed USDC without swapping the native reserve or other asset', async () => {
  const h = harness({
    activeBin: 105, positions: [funded()], claimedUsdcRaw: 7_000_000n,
    state: { positionAddress: 'managed-position' }, config: { executionMode: 'recreate' },
  });
  await h.engine.tick();
  await h.engine.tick();
  assert.equal(h.calls.create[0].side, 'USDC');
  assert.equal(h.calls.create[0].amountRaw, 107_000_000n);
  assert.equal(h.calls.create[0].minBinId, 102);
  assert.equal(h.calls.create[0].maxBinId, 104);
});

test('new-position fallback is limited to explicit RECREATE_REQUIRED capability errors', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' }, recreateRequired: true });
  await h.engine.tick();
  assert.equal(h.calls.rebalance.length, 1);
  assert.equal(h.calls.close.length, 1);
  const transient = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' }, rebalanceBuildFailure: true });
  await assert.rejects(transient.engine.tick(), /synthetic build error/);
  assert.equal(transient.calls.close.length, 0);
});

test('in-range partial conversions and an already-adjacent converted range cause no transaction', async () => {
  for (const activeBin of [100, 101, 102, 103, 104]) {
    const h = harness({ activeBin, positions: [funded()], state: { positionAddress: 'managed-position' } });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 0);
  }
});

test('unknown submission stores its exact pending signature and prevents the next new send', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' }, executorUncertain: true });
  await assert.rejects(h.engine.tick(), UncertainTransactionError);
  assert.equal(h.state.pending.signature, 'signature-1-0');
  assert.equal(h.state.pending.previousMinBinId, 101);
  assert.equal(h.state.pending.previousMaxBinId, 103);
  assert.equal(h.state.pending.minBinId, 102);
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 1);
  assert.equal(h.calls.statuses.length, 1);
});

test('a processed failure is not treated as a confirmed failure while the packet is valid', async () => {
  const h = harness({
    state: { positionAddress: 'managed-position', pending: pendingTransaction() },
    signatureStatus: { confirmationStatus: 'processed', err: { InstructionError: [0, 'x'] } },
    activeBin: 105, positions: [funded()],
  });
  await h.engine.tick();
  assert.ok(h.state.pending);
  assert.equal(h.calls.execute.length, 0);
});

test('unavailable signature lookup never clears pending or permits another execution', async () => {
  const h = harness({ state: { pending: pendingTransaction() }, statusThrows: true });
  await assert.rejects(h.engine.tick(), /lookup unavailable/);
  assert.ok(h.state.pending);
  assert.equal(h.calls.execute.length, 0);
});

test('malformed confirmation responses cannot clear recovery pending or mark a transaction confirmed', async () => {
  for (const response of [null, { value: [] }, { value: [undefined] },
    { value: [{ confirmationStatus: 'confirmed' }] },
    { value: [{ confirmationStatus: 'finalized', err: undefined }] },
    { value: [{ confirmationStatus: 'confirmed', err: null, slot: -1 }] },
    { value: [{ confirmationStatus: 'unexpected', err: null }] }]) {
    const pending = pendingTransaction();
    const h = harness({ state: { pending, consecutiveFailures: 2, lastConfirmedSignature: 'previous-receipt' } });
    h.engine.connection.getSignatureStatuses = async () => response;
    await assert.rejects(h.engine.tick(), /signature[- ]status/);
    assert.equal(h.state.pending, pending);
    assert.equal(h.state.lastConfirmedSignature, 'previous-receipt');
    assert.equal(h.state.consecutiveFailures, 2);
    assert.equal(h.state.pausedReason, null);
    assert.equal(h.calls.execute.length, 0);
    assert.equal(h.calls.saves.length, 0);
  }
});

test('processed signatures retain the pending barrier even when their packet height has expired', async () => {
  for (const err of [null, { InstructionError: [0, 'fixture-error'] }]) {
    const pending = pendingTransaction();
    const h = harness({ blockHeight: 101, positions: [funded()],
      state: { pending, positionAddress: 'managed-position' },
      signatureStatus: { confirmationStatus: 'processed', err } });
    await h.engine.tick();
    assert.equal(h.state.pending, pending);
    assert.equal(h.state.lastFailure, undefined);
    assert.equal(h.state.lastConfirmedSignature, undefined);
    assert.equal(h.calls.refresh.length, 0);
    assert.equal(h.calls.execute.length, 0);
    assert.equal(h.calls.saves.length, 0);
  }
});

test('confirmed pending creation is recovered without opening a duplicate', async () => {
  const pending = pendingTransaction({ kind: 'create', positionAddress: 'new-position', minBinId: 101, maxBinId: 103 });
  const h = harness({
    state: { phase: 'creating', pending, newPositionAddress: 'new-position' },
    positions: [funded('new-position')], signatureStatus: { confirmationStatus: 'confirmed', err: null },
  });
  await h.engine.tick();
  assert.equal(h.state.positionAddress, 'new-position');
  assert.equal(h.state.phase, 'ready');
  assert.equal(h.state.pending, null);
  assert.equal(h.calls.create.length, 0);
});

test('confirmed failure is cleared and recorded without pretending success', async () => {
  const h = harness({
    state: { positionAddress: 'managed-position', pending: pendingTransaction() },
    signatureStatus: { confirmationStatus: 'finalized', err: { InstructionError: [0, 'x'] } },
  });
  assert.equal(await h.engine.reconcilePending(), true);
  assert.equal(h.state.pending, null);
  assert.equal(h.state.lastFailure.signature, 'prepared-signature');
  assert.equal(h.state.lastConfirmedSignature, undefined);
});

test('expired unknown native rebalance reconciles only exact old or desired funded bounds', async () => {
  for (const [lower, upper] of [[101, 103], [102, 104]]) {
    const h = harness({
      state: { positionAddress: 'managed-position', pending: pendingTransaction() },
      positions: [funded('managed-position', lower, upper)], blockHeight: 101,
    });
    assert.equal(await h.engine.reconcilePending(), true);
    assert.equal(h.state.pending, null);
    assert.equal(h.calls.refresh[0].discover, false);
  }
  const unknown = harness({
    state: { positionAddress: 'managed-position', pending: pendingTransaction() },
    positions: [funded('managed-position', 110, 112)], blockHeight: 101,
  });
  await assert.rejects(unknown.engine.reconcilePending(), /ambiguous position state/);
  assert.ok(unknown.state.pending);
  assert.ok(unknown.state.pausedReason);
});

test('expired partial close reads the actual surviving account and rebuilds its remaining close', async () => {
  const h = harness({
    activeBin: 105, positions: [{ ...funded(), hasLiquidity: false, fundedBinIds: [] }],
    state: { phase: 'closing', positionAddress: 'managed-position', nextSide: 'USDC',
      pending: pendingTransaction({ kind: 'close', stepIndex: 0, totalSteps: 3 }) },
    blockHeight: 101,
  });
  await h.engine.tick();
  assert.equal(h.calls.close.length, 1);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.state.phase, 'creating');
  assert.equal(h.state.pending, null);
});

test('expired close with absent account advances to creation without replaying a withdrawal', async () => {
  const h = harness({
    state: { phase: 'closing', positionAddress: 'managed-position', nextSide: 'USDC',
      pending: pendingTransaction({ kind: 'close' }) }, blockHeight: 101,
  });
  await h.engine.tick();
  assert.equal(h.calls.close.length, 0);
  assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.create[0].side, 'USDC');
});

test('expired creation accepts exact funded target, closes an empty account, or resets an absent key', async () => {
  const createPending = pendingTransaction({ kind: 'create', positionAddress: 'staged-position', minBinId: 101, maxBinId: 103 });
  for (const entry of [
    { positions: [funded('staged-position')], expectedPhase: 'ready', expectedAddress: 'staged-position' },
    { positions: [{ ...funded('staged-position'), hasLiquidity: false }], expectedPhase: 'closing', expectedAddress: 'staged-position' },
    { positions: [], expectedPhase: 'creating', expectedAddress: null },
  ]) {
    const h = harness({ state: { phase: 'creating', pending: { ...createPending }, newPositionAddress: 'staged-position' }, blockHeight: 101, positions: entry.positions });
    await h.engine.reconcilePending();
    assert.equal(h.state.phase, entry.expectedPhase);
    assert.equal(h.state.positionAddress, entry.expectedAddress);
    assert.equal(h.state.pending, null);
  }
});

test('expired creation with an unexpected funded range pauses instead of silently adopting or closing', async () => {
  const h = harness({
    state: { phase: 'creating', pending: pendingTransaction({ kind: 'create', positionAddress: 'staged-position' }) },
    positions: [funded('staged-position', 110, 112)], blockHeight: 101,
  });
  await assert.rejects(h.engine.reconcilePending(), /unexpected funded range/);
  assert.ok(h.state.pausedReason);
  assert.equal(h.calls.execute.length, 0);
});

test('requires explicit adoption and never chooses another wallet position automatically', async () => {
  const unknown = harness({ positions: [funded('unmanaged-position')] });
  await assert.rejects(unknown.engine.tick(), /Set BOT_POSITION_ADDRESS explicitly/);
  assert.equal(unknown.calls.execute.length, 0);
  const adopted = harness({ positions: [funded('selected-position')], config: { positionAddress: 'selected-position' } });
  await adopted.engine.tick();
  assert.equal(adopted.state.positionAddress, 'selected-position');
  assert.equal(adopted.calls.execute.length, 0);
});

test('explicit adoption setting does not re-adopt the closed address during recreation', async () => {
  const h = harness({
    activeBin: 99, positions: [funded('selected-position')],
    config: { positionAddress: 'selected-position', executionMode: 'recreate' },
  });
  await h.engine.tick();
  assert.equal(h.state.phase, 'creating');
  await h.engine.tick();
  assert.deepEqual(h.calls.execute.map((plan) => plan.kind), ['close', 'create']);
  assert.notEqual(h.state.positionAddress, 'selected-position');
});

test('a managed account disappearing without a confirmed close pauses before any creation', async () => {
  const h = harness({ state: { positionAddress: 'managed-position' } });
  await assert.rejects(h.engine.tick(), /disappeared/);
  assert.ok(h.state.pausedReason);
  assert.equal(h.calls.execute.length, 0);
});

test('dry-run can simulate creation, native movement, and closing without saving trade state', async () => {
  for (const options of [
    {},
    { activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' } },
    { activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' }, config: { executionMode: 'recreate' } },
  ]) {
    const h = harness({ ...options, live: false });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 1);
    assert.equal(h.calls.saves.length, 0);
    assert.equal(h.state.pending, null);
    assert.equal(h.state.phase, 'ready');
  }
});

test('dry-run leaves a pending live transaction untouched rather than pretending to reconcile it', async () => {
  const h = harness({ live: false, state: { pending: pendingTransaction() } });
  await h.engine.tick();
  assert.equal(h.calls.statuses.length, 0);
  assert.equal(h.calls.execute.length, 0);
  assert.equal(h.calls.saves.length, 0);
  assert.ok(h.state.pending);
});

test('creation blocks reserve spending and does not create an empty zero-deposit position', async () => {
  const insufficient = harness({ nativeLamports: 550_000_000n });
  await assert.rejects(insufficient.engine.tick(), /Not enough native SOL/);
  assert.equal(insufficient.calls.create.length, 0);
  const zeroUsdc = harness({ config: { startingSide: 'USDC' }, usdcRaw: 0n });
  await zeroUsdc.engine.tick();
  assert.equal(zeroUsdc.calls.create.length, 0);
});

test('staged creation account recovery adopts funded or closes empty before making another account', async () => {
  for (const hasLiquidity of [true, false]) {
    const h = harness({
      state: { phase: 'creating', newPositionAddress: 'staged-position' },
      positions: [{ ...funded('staged-position'), hasLiquidity }],
    });
    await h.engine.tick();
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, hasLiquidity ? 0 : 1);
    if (hasLiquidity) assert.equal(h.state.positionAddress, 'staged-position');
  }
});

test('a missing staged creation account is discarded before planning a fresh position', async () => {
  const h = harness({ state: { phase: 'creating', newPositionAddress: 'absent-staged-position' } });
  await h.engine.tick();
  assert.equal(h.calls.refresh[0].positionAddress, 'absent-staged-position');
  assert.equal(h.calls.create.length, 1);
  assert.notEqual(h.state.positionAddress, 'absent-staged-position');
});

test('confirmed create setup step does not mark a multistep operation ready prematurely', () => {
  const h = harness({ state: { phase: 'creating', newPositionAddress: 'staged-position' } });
  h.engine.applySuccess(pendingTransaction({ kind: 'create', positionAddress: 'staged-position', stepIndex: 0, totalSteps: 2 }));
  assert.equal(h.state.positionAddress, null);
  assert.equal(h.state.phase, 'creating');
  h.engine.applySuccess(pendingTransaction({ kind: 'create', positionAddress: 'staged-position', stepIndex: 1, totalSteps: 2 }));
  assert.equal(h.state.positionAddress, 'staged-position');
  assert.equal(h.state.phase, 'ready');
});

test('post-submission journal failure retains pending as an in-process reconciliation barrier', async () => {
  const h = harness({
    activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' },
    saveFailure: (state) => state.pending === null && state.lastConfirmedSignature,
  });
  await assert.rejects(h.engine.tick(), /journal failure/);
  assert.ok(h.state.pending);
  assert.equal(h.calls.execute.length, 1);
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 1);
});

test('repeated definite errors pause execution, while pending uncertainty does not consume failure count', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' }, rebalanceBuildFailure: true });
  for (let i = 0; i < 3; i++) await assert.rejects(h.engine.tick());
  assert.ok(h.state.pausedReason);
  assert.equal(h.state.consecutiveFailures, 3);
  const uncertain = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' }, executorUncertain: true });
  await assert.rejects(uncertain.engine.tick());
  assert.equal(uncertain.state.consecutiveFailures, 0);
});

test('one-off initial SOL deposit uses exactly the requested principal in live and dry-run modes', async () => {
  for (const live of [false, true]) {
    const h = harness({ live, config: { initialDepositLamports: 1_000_000_000n } });
    await h.engine.tick();
    assert.equal(h.calls.create.length, 1);
    assert.equal(h.calls.create[0].side, 'SOL');
    assert.equal(h.calls.create[0].amountRaw, 1_000_000_000n);
    assert.equal(h.calls.execute[0].amountRaw, 1_000_000_000n);
    assert.equal(h.calls.rebalance.length, 0);
    assert.equal(h.calls.close.length, 0);
    if (!live) assert.equal(h.calls.saves.length, 0);
  }
});

test('initial SOL deposit fails rather than shrinking when reserve and costs leave too little', async () => {
  const insufficient = harness({ nativeLamports: 1_560_099_999n, config: { initialDepositLamports: 1_000_000_000n } });
  await assert.rejects(insufficient.engine.tick(), /requested initial SOL deposit exceeds available SOL/);
  assert.equal(insufficient.calls.create.length, 0);
  assert.equal(insufficient.calls.execute.length, 0);
  assert.equal(insufficient.state.positionAddress, null);
  assert.equal(insufficient.state.newPositionAddress, null);
  const exact = harness({ nativeLamports: 1_560_100_000n, config: { initialDepositLamports: 1_000_000_000n } });
  await exact.engine.tick();
  assert.equal(exact.calls.create[0].amountRaw, 1_000_000_000n);
});

test('initial deposit override rejects USDC and invalid amounts before any plan', async () => {
  const usdc = harness({ config: { startingSide: 'USDC', initialDepositLamports: 1_000_000_000n } });
  await assert.rejects(usdc.engine.tick(), /only for a new SOL position/);
  assert.equal(usdc.calls.refresh.length, 0);
  assert.equal(usdc.calls.create.length, 0);
  assert.equal(usdc.calls.execute.length, 0);
  for (const amount of [null, 0n, -1n, 1, '1000000000', true]) {
    const invalid = harness({ config: { initialDepositLamports: amount } });
    await assert.rejects(invalid.engine.tick(), /positive BigInt lamport amount/);
    assert.equal(invalid.calls.refresh.length, 0);
    assert.equal(invalid.calls.execute.length, 0);
  }
});

test('initial deposit override never manages an existing tracked or untracked position', async () => {
  for (const live of [false, true]) {
    for (const executionMode of ['rebalance', 'recreate']) {
      for (const state of [{}, { positionAddress: 'managed-position' }]) {
        const h = harness({ live, activeBin: 105, positions: [funded()], state,
          config: { executionMode, initialDepositLamports: 1_000_000_000n } });
        await assert.rejects(h.engine.tick(), /requires a first position/);
        assert.equal(h.calls.rebalance.length, 0);
        assert.equal(h.calls.close.length, 0);
        assert.equal(h.calls.create.length, 0);
        assert.equal(h.calls.execute.length, 0);
        assert.equal(h.calls.statuses.length, 0);
        if (!live) assert.equal(h.calls.saves.length, 0);
      }
    }
  }
});

test('initial deposit override rejects adoption, staged accounts and pending transactions before reconciliation', async () => {
  const entries = [
    { config: { positionAddress: 'selected-position' } },
    { state: { newPositionAddress: 'staged-position' } },
    { state: { pending: pendingTransaction() } },
    { state: { phase: 'creating' } },
    { state: { phase: 'closing' } },
    { state: { nextSide: 'SOL' } },
  ];
  for (const entry of entries) {
    const h = harness({ ...entry, config: { ...entry.config, initialDepositLamports: 1_000_000_000n } });
    await assert.rejects(h.engine.tick(), /requires a first position/);
    assert.equal(h.calls.statuses.length, 0);
    assert.equal(h.calls.refresh.length, 0);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('a completed capped creation cannot be followed by another capped creation or range management', async () => {
  const h = harness({ config: { initialDepositLamports: 1_000_000_000n } });
  await h.engine.tick();
  h.world.activeBin = 105;
  await assert.rejects(h.engine.tick(), /requires a first position/);
  assert.equal(h.calls.execute.length, 1);
  assert.equal(h.calls.rebalance.length, 0);
  assert.equal(h.calls.close.length, 0);
});

test('without the one-off override, initial creation still deploys the full available SOL amount', async () => {
  const h = harness();
  await h.engine.tick();
  assert.equal(h.calls.create[0].amountRaw, 1_439_900_000n);
});

test('existing-position-only mode holds and natively rebalances only the selected principal', async () => {
  for (const activeBin of [100, 102, 104, 105]) {
    const h = harness({ activeBin, positions: [funded()], nativeLamports: 9_000_000_000n,
      state: { positionAddress: 'managed-position' },
      config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
    await h.engine.tick();
    assert.equal(h.calls.rebalance.length, activeBin === 105 ? 1 : 0);
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, 0);
    assert.equal(h.calls.balances, 0, 'wallet capital must not be allocated to the existing position');
    assert.equal(h.state.positionAddress, 'managed-position');
    assert.equal(h.state.pausedReason, null);
    if (activeBin === 105) assert.equal(h.calls.execute[0].claimsFees, false);
  }
});

test('existing-position-only mode adopts only its explicit selected position', async () => {
  const selected = harness({ positions: [funded()], config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  await selected.engine.tick();
  assert.equal(selected.state.positionAddress, 'managed-position');
  assert.equal(selected.calls.execute.length, 0);
  for (const options of [
    {},
    { positions: [funded('foreign-position')], config: { positionAddress: 'managed-position' } },
    { state: { positionAddress: 'foreign-position' }, config: { positionAddress: 'managed-position' } },
    { state: { positionAddress: 'managed-position' } }, // Account disappeared.
  ]) {
    const h = harness({ ...options, config: { ...options.config, manageExistingOnly: true } });
    await assert.rejects(h.engine.tick(), /position/i);
    assert.ok(h.state.pausedReason);
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, 0);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('existing-position-only mode pauses on recreation requirements or an empty position', async () => {
  for (const options of [
    { recreateRequired: true, positions: [funded()] },
    { positions: [{ ...funded(), hasLiquidity: false, fundedBinIds: [] }] },
  ]) {
    const h = harness({ ...options, activeBin: 105, state: { positionAddress: 'managed-position' },
      config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
    await assert.rejects(h.engine.tick(), /Manual approval is required/);
    assert.ok(h.state.pausedReason);
    assert.equal(h.state.phase, 'ready');
    assert.equal(h.state.positionAddress, 'managed-position');
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, 0);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('existing-position-only mode rejects recreate configuration and unfinished create/close state', async () => {
  for (const entry of [
    { config: { executionMode: 'recreate' } },
    { config: { initialDepositLamports: 1_000_000_000n } },
    { state: { phase: 'closing' } },
    { state: { phase: 'creating', newPositionAddress: 'staged-position' } },
  ]) {
    const h = harness({ ...entry, state: { positionAddress: 'managed-position', ...entry.state },
      config: { manageExistingOnly: true, positionAddress: 'managed-position', ...entry.config } });
    await assert.rejects(h.engine.tick(), /Existing-position-only/);
    assert.ok(h.state.pausedReason);
    assert.equal(h.calls.refresh.length, 0);
    assert.equal(h.calls.statuses.length, 0);
    assert.equal(h.calls.execute.length, 0);
  }
  assert.throws(() => harness({ config: { manageExistingOnly: 'true' } }), /must be a boolean/);
});

test('existing-position-only mode reconciles its pending rebalance and blocks other pending operations', async () => {
  const waiting = harness({ state: { positionAddress: 'managed-position', pending: pendingTransaction() },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  await waiting.engine.tick();
  assert.equal(waiting.calls.statuses.length, 1);
  assert.ok(waiting.state.pending);
  assert.equal(waiting.state.pausedReason, null);
  assert.equal(waiting.calls.execute.length, 0);
  const confirmed = harness({ activeBin: 105, positions: [funded('managed-position', 102, 104)],
    state: { positionAddress: 'managed-position', pending: pendingTransaction() },
    signatureStatus: { confirmationStatus: 'confirmed', err: null },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  await confirmed.engine.tick();
  assert.equal(confirmed.state.pending, null);
  assert.equal(confirmed.calls.execute.length, 0);
  for (const pending of [pendingTransaction({ kind: 'create' }), pendingTransaction({ kind: 'close' }),
    pendingTransaction({ positionAddress: 'foreign-position' })]) {
    const h = harness({ state: { positionAddress: 'managed-position', pending },
      config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
    await assert.rejects(h.engine.tick(), /Manual approval is required/);
    assert.ok(h.state.pending);
    assert.ok(h.state.pausedReason);
    assert.equal(h.calls.statuses.length, 0);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('existing-position-only final execution barrier rejects fee claims and any other position or operation', async () => {
  for (const invalid of [{ kind: 'create' }, { kind: 'close' }, { claimsFees: true }, { positionAddress: 'foreign-position' }]) {
    const h = harness({ state: { positionAddress: 'managed-position' },
      config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
    await assert.rejects(h.engine.execute({ kind: 'rebalance', claimsFees: false, positionAddress: 'managed-position', ...invalid }), /Manual approval is required/);
    assert.equal(h.calls.execute.length, 0);
  }
  const directCreate = harness({ state: { positionAddress: 'managed-position' },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  await assert.rejects(directCreate.engine.create({ activeBin: 100 }), /cannot create or fund a new position/);
  assert.equal(directCreate.calls.create.length, 0);
  assert.equal(directCreate.calls.balances, 0);
});

test('repeated pre-submission stale plans replan without consuming or resetting real failure counts', async () => {
  const h = harness({ activeBin: 105, positions: [funded()],
    state: { positionAddress: 'managed-position', consecutiveFailures: 2 },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  h.engine.adapter.buildRebalance = async () => {
    const error = new Error('The active bin changed during SDK simulation.');
    error.code = 'STALE_PLAN';
    throw error;
  };
  for (let attempt = 0; attempt < 3; attempt++) await h.engine.tick();
  assert.equal(h.state.consecutiveFailures, 2);
  assert.equal(h.state.pausedReason, null);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.close.length, 0);
  assert.equal(h.calls.execute.length, 0);
  assert.equal(h.calls.saves.length, 0);
  assert.equal(h.logs.filter((entry) => entry.event === 'replan').length, 3);
  h.engine.adapter.buildRebalance = async () => { throw new Error('A definite build error'); };
  await assert.rejects(h.engine.tick(), /definite build error/);
  assert.equal(h.state.consecutiveFailures, 3);
  assert.ok(h.state.pausedReason);
});

test('unsigned stale-bin transaction simulation errors permit a fresh next tick', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  h.engine.executor.execute = async () => {
    throw new TransactionFailureError('Unsigned simulation found a moved active bin.', { code: 'STALE_PLAN' });
  };
  await h.engine.tick();
  assert.equal(h.state.pending, null);
  assert.equal(h.state.consecutiveFailures, 0);
  assert.equal(h.state.pausedReason, null);
  assert.ok(h.logs.some((entry) => entry.event === 'replan'));
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.close.length, 0);
});

test('a stale-labelled error cannot clear a pending barrier or cause another send', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  h.engine.executor.execute = async (plan) => {
    h.calls.execute.push(plan);
    await h.callbacks.onPrepared(pendingTransaction());
    const error = new Error('Synthetic stale label after preparation');
    error.code = 'STALE_PLAN';
    throw error;
  };
  await assert.rejects(h.engine.tick(), /after preparation/);
  assert.equal(h.state.pending.signature, 'prepared-signature');
  assert.equal(h.state.consecutiveFailures, 0);
  assert.equal(h.logs.filter((entry) => entry.event === 'replan').length, 0);
  await h.engine.tick();
  assert.equal(h.calls.execute.length, 1);
  assert.equal(h.calls.statuses.length, 1);
  assert.ok(h.state.pending);
});

test('unknown or on-chain outcomes are never treated as unsigned stale-plan replanning', async () => {
  for (const error of [
    new UncertainTransactionError('Unknown outcome', { code: 'STALE_PLAN' }),
    new TransactionFailureError('Known failed transaction', { code: 'STALE_PLAN', status: 'failed' }),
    new TransactionFailureError('Submitted transaction', { code: 'STALE_PLAN', signature: 'submitted-signature' }),
  ]) {
    const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' },
      config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
    h.engine.adapter.buildRebalance = async () => { throw error; };
    await assert.rejects(h.engine.tick(), (received) => received === error);
    assert.equal(h.logs.filter((entry) => entry.event === 'replan').length, 0);
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, 0);
    if (!(error instanceof UncertainTransactionError)) assert.equal(h.state.consecutiveFailures, 1);
  }
});

const walletFundingConfig = (overrides = {}) => ({ manageExistingOnly: true, positionAddress: 'managed-position',
  useWalletFunds: true, twoSided: true, compoundThresholdUsdcMicro: 10_000_000n, ...overrides });

test('authorized wallet funding migrates the existing position once even while its active bin is inside', async () => {
  const h = harness({ activeBin: 102, positions: [{ ...funded(), feeXRaw: '10000000', feeYRaw: '3000000' }],
    nativeLamports: 9_000_000_000n, state: { positionAddress: 'managed-position' }, config: walletFundingConfig() });
  await h.engine.tick();
  assert.equal(h.calls.funded.length, 1);
  assert.equal(h.calls.funded[0].walletNativeLamports, 9_000_000_000n);
  assert.equal(h.calls.funded[0].walletUsdcRaw, 100_000_000n);
  const plan = h.calls.execute[0];
  assert.equal(plan.authorizedWalletXRaw, 8_439_900_000n);
  assert.equal(plan.authorizedWalletYRaw, 100_000_000n);
  assert.equal(plan.grossTargetXRaw, 9_439_900_000n, 'sub-threshold SOL fees remain outside principal');
  assert.equal(plan.grossTargetYRaw, 100_000_000n, 'sub-threshold USDC fees remain unclaimed');
  assert.equal(plan.claimsFees, false);
  assert.equal(plan.side, 'BOTH');
  assert.equal(plan.fundedBinIds.length, 3);
  assert.ok(!plan.fundedBinIds.includes(102));
  assert.equal(h.state.walletFundingActivated, true);
  assert.equal(h.state.positionAddress, 'managed-position');
  assert.ok(h.world.nativeLamports >= 500_000_000n);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.close.length, 0);
  assert.equal(h.calls.rebalance.length, 0);
  await h.engine.tick();
  assert.equal(h.calls.funded.length, 1, 'migration completion must prevent repeated wallet sweeping while holding');
});

test('every later range relocation includes current wallet capital without creating or closing positions', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], nativeLamports: 5_000_000_000n, usdcRaw: 200_000_000n,
    state: { positionAddress: 'managed-position', walletFundingActivated: true }, config: walletFundingConfig() });
  await h.engine.tick();
  assert.equal(h.calls.funded[0].walletNativeLamports, 5_000_000_000n);
  assert.equal(h.calls.funded[0].walletUsdcRaw, 200_000_000n);
  assert.equal(h.calls.execute[0].authorizedWalletXRaw, 4_439_900_000n);
  assert.equal(h.calls.execute[0].authorizedWalletYRaw, 200_000_000n);
  assert.equal(h.calls.execute[0].claimsFees, false);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.close.length, 0);
  assert.equal(h.calls.rebalance.length, 0);
});

test('SOL fees strictly above threshold compound in an inactive in-range gap while other fees cannot trigger', async () => {
  for (const entry of [
    { feeXRaw: '0', feeYRaw: '9999999', expected: false },
    { feeXRaw: '0', feeYRaw: '10000000', expected: false },
    { feeXRaw: '80000000', feeYRaw: '0', expected: false },
    { feeXRaw: '1', feeYRaw: '10000000', expected: false },
    { feeXRaw: '0', feeYRaw: '10000001', expected: false },
    { feeXRaw: '80000001', feeYRaw: '0', expected: true },
    { feeXRaw: '80000001', feeYRaw: '100000000', expected: true },
    { feeXRaw: '0', feeYRaw: '100000000', threshold: undefined, expected: false },
  ]) {
    const h = harness({ activeBin: 102, positions: [{ ...funded('managed-position', 101, 104), fundedBinIds: [101, 103, 104], feeXRaw: entry.feeXRaw, feeYRaw: entry.feeYRaw }],
      state: { positionAddress: 'managed-position', walletFundingActivated: true },
      config: walletFundingConfig('threshold' in entry ? { compoundThresholdUsdcMicro: entry.threshold } : {}) });
    await h.engine.tick();
    assert.equal(h.calls.funded.length, entry.expected ? 1 : 0);
    assert.equal(h.calls.balances, entry.expected ? 1 : 0);
    if (entry.expected) {
      assert.equal(h.calls.funded[0].compoundFees, true);
      assert.equal(h.calls.execute[0].claimsFees, true);
      assert.equal(h.calls.execute[0].claimedFeeXRaw, BigInt(entry.feeXRaw));
      assert.equal(h.calls.execute[0].claimedFeeYRaw, BigInt(entry.feeYRaw));
    }
    assert.equal(h.calls.close.length, 0);
    assert.equal(h.calls.create.length, 0);
  }
});

test('funded plan validation rejects unauthorized claims, insufficient claim proof and wallet-cap excess before execution', async () => {
  for (const override of [
    { claimedFeeXRaw: 0n, claimedFeeYRaw: 10_000_000n },
    { authorizedWalletXRaw: 3_000_000_000n },
    { authorizedWalletYRaw: 100_000_001n },
    { fundedBinIds: [99, 100, 101, 102] },
  ]) {
    const h = harness({ activeBin: 102, positions: [{ ...funded('managed-position', 101, 104), fundedBinIds: [101, 103, 104], feeXRaw: '80000001', feeYRaw: '10000000' }],
      state: { positionAddress: 'managed-position', walletFundingActivated: true },
      config: walletFundingConfig(), fundedPlanOverride: override });
    await assert.rejects(h.engine.tick());
    assert.equal(h.calls.execute.length, 0);
    assert.equal(h.calls.close.length, 0);
    assert.equal(h.calls.create.length, 0);
    assert.ok(h.state.pausedReason);
  }
  for (const config of [walletFundingConfig(), walletFundingConfig({ compoundThresholdUsdcMicro: undefined })]) {
    const h = harness({ activeBin: 102, positions: [funded()], state: { positionAddress: 'managed-position' },
      config, fundedPlanOverride: { claimsFees: true, claimedFeeYRaw: 20_000_000n } });
    await assert.rejects(h.engine.tick(), /disabled|does not match/);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('wallet-funded activation is persisted only after final confirmation, with exact pending funded-bin metadata', async () => {
  const h = harness({ activeBin: 102, positions: [funded()], fundedSteps: 2,
    state: { positionAddress: 'managed-position' }, config: walletFundingConfig() });
  await h.engine.tick();
  assert.equal(h.calls.saves.length, 4);
  for (const prepared of h.calls.saves.filter((state) => state.pending)) {
    assert.equal(prepared.walletFundingActivated, undefined);
    assert.equal(prepared.pending.walletFundingActivated, true);
    assert.equal(prepared.pending.side, 'BOTH');
    assert.deepEqual(prepared.pending.fundedBinIds, h.calls.execute[0].fundedBinIds);
    assert.deepEqual(prepared.pending.previousFundedBinIds, [101, 102, 103]);
  }
  assert.ok(h.calls.saves.slice(0, -1).every((state) => state.walletFundingActivated !== true));
  assert.equal(h.calls.saves.at(-1).walletFundingActivated, true);
  const interim = harness({ config: walletFundingConfig() });
  interim.engine.applySuccess(pendingTransaction({ walletFundingActivated: true, stepIndex: 0, totalSteps: 2 }));
  assert.equal(interim.state.walletFundingActivated, undefined);
  interim.engine.applySuccess(pendingTransaction({ walletFundingActivated: true, stepIndex: 1, totalSteps: 2 }));
  assert.equal(interim.state.walletFundingActivated, true);
});

test('confirmed funded rebalance recovery activates migration without sweeping again', async () => {
  const position = { ...funded('managed-position', 99, 102), fundedBinIds: [99, 101, 102] };
  const pending = pendingTransaction({ side: 'BOTH', minBinId: 99, maxBinId: 102,
    fundedBinIds: [99, 101, 102], previousFundedBinIds: [101, 102, 103], walletFundingActivated: true });
  const h = harness({ positions: [position], state: { positionAddress: 'managed-position', pending },
    signatureStatus: { confirmationStatus: 'confirmed', err: null }, config: walletFundingConfig() });
  await h.engine.tick();
  assert.equal(h.state.walletFundingActivated, true);
  assert.equal(h.state.pending, null);
  assert.equal(h.calls.funded.length, 0);
  assert.equal(h.calls.balances, 0);
});

test('expired funded rebalances require exact funded IDs, rather than merely matching outer bounds', async () => {
  const h = harness({ positions: [{ ...funded('managed-position', 99, 102), fundedBinIds: [99, 100, 102] }],
    state: { positionAddress: 'managed-position', pending: pendingTransaction({ side: 'BOTH', minBinId: 99, maxBinId: 102,
      fundedBinIds: [99, 101, 102], previousFundedBinIds: [101, 102, 103], walletFundingActivated: true }) },
    blockHeight: 101, config: walletFundingConfig() });
  await assert.rejects(h.engine.tick(), /ambiguous position state/);
  assert.ok(h.state.pending);
  assert.equal(h.state.walletFundingActivated, undefined);
  assert.equal(h.calls.execute.length, 0);
});

test('two-sided positions permit one historical empty gap and reject wider, duplicated or excessive funded bins', async () => {
  for (const entry of [
    { position: { ...funded('managed-position', 99, 102), fundedBinIds: [99, 101, 102] }, activeBin: 101, width: 3 },
    { position: { ...funded('managed-position', 98, 102), fundedBinIds: [98, 99, 101, 102] }, activeBin: 101, width: 4 },
  ]) {
    const h = harness({ positions: [entry.position], activeBin: entry.activeBin,
      state: { positionAddress: 'managed-position', walletFundingActivated: true }, config: walletFundingConfig({ width: entry.width }) });
    await h.engine.tick();
    assert.equal(h.calls.execute.length, 0);
    assert.equal(h.state.pausedReason, null);
  }
  for (const position of [
    { ...funded('managed-position', 97, 101), fundedBinIds: [97, 99, 101] },
    funded('managed-position', 99, 104),
    { ...funded('managed-position', 101, 103), fundedBinIds: [101, 101, 103] },
  ]) {
    const h = harness({ positions: [position], state: { positionAddress: 'managed-position', walletFundingActivated: true }, config: walletFundingConfig() });
    await assert.rejects(h.engine.tick(), /funded bin layout/);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('wallet-funded capability failures pause without fallback and dry-run never activates migration', async () => {
  const incapable = harness({ activeBin: 102, positions: [funded()], fundedRequiresRecreate: true,
    state: { positionAddress: 'managed-position' }, config: walletFundingConfig() });
  await assert.rejects(incapable.engine.tick(), /Manual approval is required/);
  assert.equal(incapable.calls.close.length, 0);
  assert.equal(incapable.calls.create.length, 0);
  const dry = harness({ live: false, activeBin: 102, positions: [funded()],
    state: { positionAddress: 'managed-position' }, config: walletFundingConfig() });
  await dry.engine.tick();
  assert.equal(dry.calls.execute.length, 1);
  assert.equal(dry.state.walletFundingActivated, undefined);
  assert.equal(dry.calls.saves.length, 0);
  assert.throws(() => harness({ config: { useWalletFunds: true } }), /two-sided native rebalance/);
  assert.throws(() => harness({ config: { useWalletFunds: 'true' } }), /must be booleans/);
});

test('changing the selected width repairs the existing funded count for every width one through five', async () => {
  for (let width = 1; width <= 5; width++) {
    const oldCount = width === 3 ? 5 : 3;
    const h = harness({ activeBin: 102, positions: [funded('managed-position', 101, 100 + oldCount)],
      state: { positionAddress: 'managed-position', walletFundingActivated: true }, config: walletFundingConfig({ width }) });
    await h.engine.tick();
    assert.equal(h.calls.funded.length, 1);
    const plan = h.calls.execute[0];
    assert.equal(plan.fundedBinIds.length, width);
    assert.ok(!plan.fundedBinIds.includes(102));
    assert.equal(plan.positionAddress, 'managed-position');
    assert.equal(h.state.positionAddress, 'managed-position');
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, 0);
    if (width === 1) {
      assert.equal(plan.side, 'SOL');
      assert.equal(plan.minBinId, plan.maxBinId);
      assert.equal(plan.authorizedWalletYRaw, 0n);
      assert.equal(h.world.usdcRaw, 100_000_000n, 'unselected USDC remains in the wallet');
    } else {
      assert.equal(plan.side, 'BOTH');
      assert.equal(plan.maxBinId - plan.minBinId + 1, width + 1);
    }
    assert.ok(h.world.nativeLamports >= 500_000_000n);
  }
});

test('old five-bin positions spanning a historical gap can shrink to one and one-bin positions can grow to five', async () => {
  for (const entry of [
    { width: 1, position: { ...funded('managed-position', 98, 103), fundedBinIds: [98, 99, 101, 102, 103] } },
    { width: 5, position: funded('managed-position', 101, 101) },
  ]) {
    const h = harness({ activeBin: 101, positions: [entry.position],
      state: { positionAddress: 'managed-position', walletFundingActivated: true },
      config: walletFundingConfig({ width: entry.width }) });
    await h.engine.tick();
    assert.equal(h.calls.execute[0].fundedBinIds.length, entry.width);
    assert.equal(h.state.pausedReason, null);
    assert.equal(h.state.positionAddress, 'managed-position');
  }
});

test('a fixed one-bin USDC policy withdraws old SOL principal and leaves wallet SOL undeployed', async () => {
  const h = harness({ activeBin: 102, positions: [funded()],
    state: { positionAddress: 'managed-position', walletFundingActivated: true },
    config: walletFundingConfig({ width: 1, oneBinAssetPolicy: 'USDC' }) });
  await h.engine.tick();
  const plan = h.calls.execute[0];
  assert.equal(plan.side, 'USDC');
  assert.deepEqual(plan.fundedBinIds, [101]);
  assert.equal(plan.authorizedWalletXRaw, 0n);
  assert.equal(plan.authorizedWalletYRaw, 100_000_000n);
  assert.equal(h.world.nativeLamports, 3_000_000_000n, 'unselected old SOL principal returns to the unchanged wallet SOL');
  assert.equal(h.world.positions[0].amountXRaw, '0');
  assert.equal(h.world.positions[0].amountYRaw, '100000000');
});

test('one-bin management fails safely when a fixed selected asset is unavailable or a plan claims both sides', async () => {
  const unavailable = harness({ activeBin: 102,
    positions: [{ ...funded(), amountXRaw: '0', amountYRaw: '100000000' }], nativeLamports: 560_100_000n,
    state: { positionAddress: 'managed-position', walletFundingActivated: true },
    config: walletFundingConfig({ width: 1, oneBinAssetPolicy: 'SOL' }) });
  await assert.rejects(unavailable.engine.tick(), (error) => error.code === 'INSUFFICIENT_BIN_FUNDING');
  assert.equal(unavailable.calls.execute.length, 0);
  assert.equal(unavailable.state.positionAddress, 'managed-position');
  assert.equal(unavailable.world.nativeLamports, 560_100_000n);
  assert.equal(unavailable.world.usdcRaw, 100_000_000n);
  const invalidPlan = harness({ activeBin: 102, positions: [funded()],
    state: { positionAddress: 'managed-position', walletFundingActivated: true },
    config: walletFundingConfig({ width: 1 }), fundedPlanOverride: { side: 'BOTH' } });
  await assert.rejects(invalidPlan.engine.tick(), /tight funded bins/);
  assert.equal(invalidPlan.calls.execute.length, 0);
});

const bootstrapConfig = (overrides = {}) => walletFundingConfig({ width: 2, positionAddress: '', bootstrapWhenMissing: true, ...overrides });

test('explicit bootstrap creates once with future-step headroom then funds the same new position', async () => {
  const h = harness({ config: bootstrapConfig() });
  await h.engine.tick();
  assert.equal(h.calls.create.length, 1);
  const create = h.calls.execute[0];
  assert.equal(create.bootstrap, true);
  assert.equal(create.side, 'SOL');
  assert.equal(create.amountRaw, 1_389_800_000n);
  assert.equal(create.bootstrapHeadroomLamports, 50_000_000n);
  assert.equal(create.claimsFees, false);
  assert.equal(h.state.phase, 'ready');
  assert.equal(h.state.positionAddress, create.positionAddress);
  assert.equal(h.state.walletFundingActivated, false);
  const prepared = h.calls.saves.find((state) => state.pending?.kind === 'create');
  assert.equal(prepared.pending.bootstrap, true);
  assert.equal(prepared.walletFundingActivated, undefined);
  await h.engine.tick();
  assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.funded.length, 1);
  assert.equal(h.calls.execute[1].positionAddress, create.positionAddress);
  assert.equal(h.state.walletFundingActivated, true);
  assert.equal(h.calls.close.length, 0);
  for (const state of h.calls.saves.filter((item) => item.pending?.kind === 'rebalance')) {
    assert.equal(Object.hasOwn(state.pending, 'bootstrap'), false);
  }
  assert.ok(h.world.nativeLamports >= 500_000_000n);
});

test('bootstrap chooses eligible USD value after conservative rent and respects fixed one-bin policy', async () => {
  for (const entry of [
    { usdcRaw: 500_000_000n, side: 'USDC' },
    { nativeLamports: 610_200_000n, side: 'USDC' },
    { usdcRaw: 0n, side: 'SOL' },
    { usdcRaw: 1_000_000n, config: { width: 1, oneBinAssetPolicy: 'USDC' }, side: 'USDC' },
  ]) {
    const h = harness({ ...entry, config: bootstrapConfig(entry.config) });
    await h.engine.tick();
    assert.equal(h.calls.create[0].side, entry.side);
    assert.equal(h.calls.create[0].maxBinId - h.calls.create[0].minBinId + 1, h.config.width);
  }
  const expensive = harness({ config: bootstrapConfig(), rentBySide: { SOL: 50_000_000n, USDC: 70_000_000n } });
  await expensive.engine.tick();
  assert.equal(expensive.calls.create[0].amountRaw, 1_349_800_000n);
  const minimum = harness({ config: bootstrapConfig(), rent: 5_000_000n });
  await minimum.engine.tick();
  assert.equal(minimum.calls.execute[0].bootstrapHeadroomLamports, 20_000_000n);
  assert.equal(minimum.calls.create[0].amountRaw, 1_464_800_000n);
});

test('unsubmitted bootstrap stale/stop failures verify absence, restore ready state and preserve real error counts', async () => {
  for (const code of ['STALE_PLAN', 'STOP_REQUESTED']) {
    const h = harness({ state: { consecutiveFailures: 2 }, config: bootstrapConfig() });
    const original = h.engine.executor.execute;
    let fail = true;
    h.engine.executor.execute = async (plan) => {
      if (fail) { fail = false; throw new TransactionFailureError('Unsigned synthetic failure', { code }); }
      return original(plan);
    };
    await h.engine.tick();
    const first = h.calls.create[0].positionKeypair.publicKey.toBase58();
    assert.ok(h.calls.refresh.some((query) => query.positionAddress === first && query.discover === false));
    assert.equal(h.state.phase, 'ready');
    assert.equal(h.state.newPositionAddress, null);
    assert.equal(h.state.positionAddress, null);
    assert.equal(h.state.pending, null);
    assert.equal(h.state.consecutiveFailures, 2);
    assert.equal(h.state.pausedReason, null);
    assert.equal(h.logs.some((entry) => entry.event === (code === 'STALE_PLAN' ? 'replan' : 'stop_requested_before_submission')), true);
    await h.engine.tick();
    assert.equal(h.calls.create.length, 2);
    assert.notEqual(h.state.positionAddress, first);
    assert.equal(h.world.positions.length, 1);
  }
  const definite = harness({ config: bootstrapConfig() });
  definite.engine.executor.execute = async () => { throw new TransactionFailureError('Unsigned failure'); };
  await assert.rejects(definite.engine.tick(), /Unsigned failure/);
  assert.equal(definite.state.phase, 'ready');
  assert.equal(definite.state.newPositionAddress, null);
  assert.equal(definite.state.consecutiveFailures, 1);
});

test('unknown bootstrap submission retains the exact pending creation and prevents any duplicate creation', async () => {
  const h = harness({ config: bootstrapConfig(), executorUncertain: true });
  await assert.rejects(h.engine.tick(), UncertainTransactionError);
  const staged = h.state.newPositionAddress;
  assert.equal(h.state.pending.bootstrap, true);
  assert.equal(h.state.pending.positionAddress, staged);
  assert.equal(h.state.phase, 'creating');
  await h.engine.tick();
  assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.execute.length, 1);
  assert.equal(h.state.newPositionAddress, staged);
  assert.ok(h.state.pending);
  assert.equal(h.state.consecutiveFailures, 0);
});

test('bootstrap recovers confirmed or funded staged creation without opening another position', async () => {
  for (const confirmed of [false, true]) {
    const pending = confirmed ? pendingTransaction({ kind: 'create', side: 'SOL', bootstrap: true,
      positionAddress: 'staged-position', minBinId: 101, maxBinId: 102 }) : null;
    const h = harness({ config: bootstrapConfig(), positions: [funded('staged-position', 101, 102)],
      state: { phase: 'creating', newPositionAddress: 'staged-position', pending },
      signatureStatus: confirmed ? { confirmationStatus: 'confirmed', err: null } : undefined });
    await h.engine.tick();
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.funded.length, 1);
    assert.equal(h.state.positionAddress, 'staged-position');
    assert.equal(h.state.newPositionAddress, null);
    assert.equal(h.state.walletFundingActivated, true);
  }
  const partial = harness({ config: bootstrapConfig(), state: { phase: 'creating', newPositionAddress: 'staged-position' } });
  partial.engine.currentPlan = { bootstrap: true };
  partial.engine.applySuccess(pendingTransaction({ kind: 'create', bootstrap: true, positionAddress: 'staged-position', stepIndex: 0, totalSteps: 2 }));
  assert.equal(partial.state.positionAddress, null);
  assert.equal(partial.state.walletFundingActivated, undefined);
  partial.engine.applySuccess(pendingTransaction({ kind: 'create', bootstrap: true, positionAddress: 'staged-position', stepIndex: 1, totalSteps: 2 }));
  assert.equal(partial.state.positionAddress, 'staged-position');
  assert.equal(partial.state.walletFundingActivated, false);
});

test('empty staged bootstrap accounts pause for inspection without closing or replacing them', async () => {
  for (const expired of [false, true]) {
    const pending = expired ? pendingTransaction({ kind: 'create', side: 'SOL', bootstrap: true,
      positionAddress: 'staged-position', minBinId: 101, maxBinId: 102 }) : null;
    const h = harness({ config: bootstrapConfig(), blockHeight: 101,
      state: { phase: 'creating', newPositionAddress: 'staged-position', pending },
      positions: [{ ...funded('staged-position', 101, 102), hasLiquidity: false, fundedBinIds: [] }] });
    await assert.rejects(h.engine.tick(), /staged bootstrap position is empty/);
    assert.ok(h.state.pausedReason);
    assert.equal(h.calls.create.length, 0);
    assert.equal(h.calls.close.length, 0);
    assert.equal(h.calls.execute.length, 0);
  }
});

test('absent staged bootstrap is independently checked and rediscovered before a fresh attempt', async () => {
  const h = harness({ config: bootstrapConfig(), state: { phase: 'creating', newPositionAddress: 'absent-position' } });
  await h.engine.tick();
  assert.deepEqual(h.calls.refresh.slice(0, 2), [
    { positionAddress: 'absent-position', discover: false }, { positionAddress: null, discover: true },
  ]);
  assert.equal(h.calls.create.length, 1);
  const unexpected = harness({ config: bootstrapConfig(), positions: [funded('other-position')],
    state: { phase: 'creating', newPositionAddress: 'absent-position' } });
  await assert.rejects(unexpected.engine.tick(), /instead of creating a duplicate/);
  assert.equal(unexpected.calls.create.length, 0);
});

test('bootstrap never replaces a previously tracked missing position or accepts an unauthorized create', async () => {
  const tracked = harness({ config: bootstrapConfig(), state: { positionAddress: 'previous-position' } });
  await assert.rejects(tracked.engine.tick(), /disappeared/);
  assert.equal(tracked.calls.create.length, 0);
  const unauthorized = harness({ config: bootstrapConfig() });
  await assert.rejects(unauthorized.engine.execute({ kind: 'create', bootstrap: true, claimsFees: false,
    positionAddress: 'unapproved-position' }), /does not match the explicit bootstrap/);
  assert.equal(unauthorized.calls.execute.length, 0);
  assert.throws(() => harness({ config: { bootstrapWhenMissing: true } }), /Bootstrap requires/);
  assert.throws(() => harness({ config: bootstrapConfig({ positionAddress: 'old-position' }) }), /blank selected position/);
});

test('dry-run bootstrap simulates creation without staging, activating or saving a trade', async () => {
  const h = harness({ live: false, config: bootstrapConfig() });
  await h.engine.tick();
  assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.execute[0].bootstrap, true);
  assert.equal(h.calls.saves.length, 0);
  assert.equal(h.state.positionAddress, null);
  assert.equal(h.state.newPositionAddress, null);
  assert.equal(h.state.phase, 'ready');
  assert.equal(h.state.walletFundingActivated, undefined);
});

const rateLimited = () => Object.assign(new Error('429 Too Many Requests'), { code: 'RPC_RATE_LIMITED', retryAfterMs: 15_000 });

test('three genuine unsigned simulation failures persist a bounded public cause in the visible pause reason', async () => {
  const h = harness({ activeBin: 99, positions: [funded()], state: { positionAddress: 'managed-position' },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  const message = 'Guarded transaction simulation failed; nothing was submitted. Instruction 5 (Meteora DLMM): Custom 3012, AccountNotInitialized (bitmap_extension).';
  h.engine.executor.execute = async () => { throw new TransactionFailureError(message, { code: 'SIMULATION_FAILED' }); };
  for (let i = 0; i < 3; i++) await assert.rejects(h.engine.tick(), /Custom 3012/);
  assert.equal(h.state.consecutiveFailures, 3);
  assert.equal(h.state.lastExecutionError.message, message);
  assert.equal(new Date(h.state.lastExecutionError.at).toISOString(), h.state.lastExecutionError.at);
  assert.match(h.state.pausedReason, /Repeated execution errors\. Last error:.*Custom 3012.*AccountNotInitialized/);
  assert.equal(h.state.pending, null); assert.equal(h.calls.close.length + h.calls.create.length, 0);
});

test('persisted execution errors redact endpoint URLs and bearer credentials and have a fixed message bound', async () => {
  const h = harness({ activeBin: 99, positions: [funded()], state: { positionAddress: 'managed-position' } });
  h.engine.executor.execute = async () => { throw new Error('Provider https://other-rpc.invalid/path?key=private-secret Authorization: Bearer private-secret ' + 'x'.repeat(5000)); };
  await assert.rejects(h.engine.tick());
  assert(h.state.lastExecutionError.message.length <= 1000);
  assert.equal(JSON.stringify(h.state.lastExecutionError).includes('private-secret'), false);
  assert.equal(JSON.stringify(h.state.lastExecutionError).includes('https://'), false);
});

test('replan, Stop, RPC cooldown and unknown submission do not replace the genuine execution error history', async () => {
  const previous = { at: '2026-10-28T12:00:00.000Z', message: 'Previous genuine failure' };
  for (const error of [Object.assign(new Error('price moved'), { code: 'STALE_PLAN' }),
    Object.assign(new Error('Stop requested'), { code: 'STOP_REQUESTED' }), rateLimited(), new UncertainTransactionError('Unknown outcome')]) {
    const h = harness({ activeBin: 99, positions: [funded()],
      state: { positionAddress: 'managed-position', lastExecutionError: structuredClone(previous) } });
    h.engine.executor.execute = async () => { throw error; };
    try { await h.engine.tick(); } catch (actual) { assert.equal(actual, error); }
    assert.deepEqual(h.state.lastExecutionError, previous); assert.equal(h.state.consecutiveFailures, 0);
  }
});

test('unsigned amount-slippage replans retain the real failure count and identify composition drift', async () => {
  const h = harness({ activeBin: 99, positions: [funded()], state: { positionAddress: 'managed-position', consecutiveFailures: 2 } });
  h.engine.executor.execute = async () => { throw new TransactionFailureError('The position amounts changed before submission.',
    { code: 'STALE_PLAN', replanReason: 'position_amounts_changed_before_submission', simulationDiagnostics: { customCode: 6003 } }); };
  for (let i = 0; i < 3; i++) await h.engine.tick();
  assert.equal(h.state.consecutiveFailures, 2); assert.equal(h.state.pausedReason, null); assert.equal(h.state.pending, null);
  assert(h.logs.some(entry => entry.event === 'replan' && entry.reason === 'position_amounts_changed_before_submission'));
  assert.equal(h.calls.close.length + h.calls.create.length, 0);
});

test('unsigned swap quote changes replan without hiding earlier financial failures or misreporting bin drift', async () => {
  const h = harness({ activeBin: 99, positions: [funded()], state: { positionAddress: 'managed-position', consecutiveFailures: 2 } });
  h.engine.executor.execute = async () => { throw new TransactionFailureError('The pool swap quote changed before submission.',
    { code: 'STALE_PLAN', replanReason: 'swap_quote_changed_before_submission', simulationDiagnostics: { customCode: 6039 } }); };
  for (let i = 0; i < 3; i++) await h.engine.tick();
  assert.equal(h.state.consecutiveFailures, 2);
  assert.equal(h.state.pausedReason, null); assert.equal(h.state.pending, null);
  const replans = h.logs.filter(entry => entry.event === 'replan');
  assert.equal(replans.length, 3);
  assert(replans.every(entry => entry.reason === 'swap_quote_changed_before_submission' && /swap quote/.test(entry.message)));
  assert.equal(h.calls.close.length + h.calls.create.length, 0);
});

test('a verified unsent preflight cancellation preserves paid-failure history and never applies LP success', async () => {
  const previous = { signature: 'previous-paid-failure', at: '2026-10-30T19:53:37Z' };
  const h = harness({ state: { consecutiveFailures: 2, lastFailure: previous, lastConfirmedSignature: 'previous-success' } });
  const pending = pendingTransaction();
  await h.callbacks.onPrepared(pending);
  await h.callbacks.onConfirmed({ ...pending, status: 'canceled', error: 'PREFLIGHT_REJECTED', feeLamports: 0n,
    submitted: false, preflightRejected: true });
  assert.equal(h.state.pending, null);
  assert.equal(h.state.consecutiveFailures, 2);
  assert.deepEqual(h.state.lastFailure, previous);
  assert.equal(h.state.lastConfirmedSignature, 'previous-success');
  assert.equal(h.state.lastEdgeFollow, undefined);
  assert.equal(h.state.lastUnsentCancellation.signature, pending.signature);
  assert.equal(h.calls.saves.at(-1).pending, null);
});

test('an unsent preflight cancellation that cannot be saved retains its exact pending barrier', async () => {
  let savingCancellation = false;
  const h = harness({ saveFailure: () => savingCancellation, state: { consecutiveFailures: 2 } });
  const pending = pendingTransaction();
  await h.callbacks.onPrepared(pending);
  savingCancellation = true;
  await assert.rejects(h.callbacks.onConfirmed({ ...pending, status: 'canceled', error: 'PREFLIGHT_REJECTED',
    feeLamports: 0n, submitted: false, preflightRejected: true }));
  assert.equal(h.state.pending.signature, pending.signature);
  assert.equal(h.state.consecutiveFailures, 2);
});

test('repeated RPC throttling after bootstrap does not consume or reset financial failure counts', async () => {
  const h = harness({ activeBin: 102, positions: [funded()], config: walletFundingConfig(),
    state: { positionAddress: 'managed-position', walletFundingActivated: false, consecutiveFailures: 2 } });
  const error = rateLimited();
  h.engine.balanceReader = async () => { throw error; };
  for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(h.engine.tick(), (received) => received === error);
  assert.equal(h.state.consecutiveFailures, 2);
  assert.equal(h.state.pausedReason, null);
  assert.equal(h.state.walletFundingActivated, false);
  assert.equal(h.calls.saves.length, 0);
  assert.equal(h.calls.execute.length, 0);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.close.length, 0);
  const logs = h.logs.filter((entry) => entry.event === 'rpc_rate_limited');
  assert.equal(logs.length, 5);
  assert.ok(logs.every((entry) => entry.retryAfterMs === 15_000));
  h.engine.balanceReader = async () => { throw new Error('A definite non-rate-limit error'); };
  await assert.rejects(h.engine.tick(), /definite non-rate-limit error/);
  assert.equal(h.state.consecutiveFailures, 3);
  assert.ok(h.state.pausedReason);
});

test('SDK-wrapped HTTP 429 errors remain retryable without leaking provider URLs into engine logs', async () => {
  for (const error of [new Error('failed to get balance: 429 Too Many Requests at https://rpc.invalid/?api-key=synthetic-private'),
    '429 Too Many Requests']) {
    const h = harness({ state: { positionAddress: 'managed-position' } });
    h.engine.adapter.refresh = async () => { throw error; };
    await assert.rejects(h.engine.tick(), (received) => received === error);
    assert.equal(h.state.consecutiveFailures, 0);
    assert.equal(h.state.pausedReason, null);
    assert.ok(h.logs.some((entry) => entry.event === 'rpc_rate_limited'));
    assert.ok(!JSON.stringify(h.logs).includes('synthetic-private'));
  }
});

test('rate-limited confirmation reads retain the pending barrier and never permit another send', async () => {
  const pending = pendingTransaction();
  const h = harness({ state: { positionAddress: 'managed-position', pending, consecutiveFailures: 2 },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  const error = rateLimited();
  h.engine.connection.getSignatureStatuses = async () => { throw error; };
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(h.engine.tick(), (received) => received === error);
  assert.equal(h.state.pending, pending);
  assert.equal(h.state.consecutiveFailures, 2);
  assert.equal(h.state.pausedReason, null);
  assert.equal(h.calls.execute.length, 0);
  assert.equal(h.calls.saves.length, 0);
  assert.equal(h.logs.filter((entry) => entry.event === 'pending_confirmation').length, 3);
  assert.equal(h.logs.filter((entry) => entry.event === 'rpc_rate_limited').length, 0);
});

test('rate-limit labels cannot suppress unknown submission or confirmed failed transaction handling', async () => {
  const unknown = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' } });
  const uncertain = new UncertainTransactionError('429 Too Many Requests', { code: 'RPC_RATE_LIMITED', retryAfterMs: 15_000 });
  unknown.engine.adapter.buildRebalance = async () => { throw uncertain; };
  await assert.rejects(unknown.engine.tick(), (received) => received === uncertain);
  assert.equal(unknown.logs.filter((entry) => entry.event === 'rpc_rate_limited').length, 0);
  assert.equal(unknown.logs.at(-1).event, 'pending_confirmation');
  const paid = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' } });
  const failed = new TransactionFailureError('429 Too Many Requests', { code: 'RPC_RATE_LIMITED', status: 'failed', signature: 'confirmed-failed-signature' });
  paid.engine.adapter.buildRebalance = async () => { throw failed; };
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(paid.engine.tick(), (received) => received === failed);
  assert.equal(paid.state.consecutiveFailures, 3);
  assert.ok(paid.state.pausedReason);
  assert.equal(paid.logs.filter((entry) => entry.event === 'rpc_rate_limited').length, 0);
});

test('rate-limited unsigned bootstrap retains its stage for a backed-off verified recovery without duplicate accounts', async () => {
  const h = harness({ config: bootstrapConfig(), state: { consecutiveFailures: 2 } });
  const execute = h.engine.executor.execute;
  const error = rateLimited();
  h.engine.executor.execute = async () => { throw error; };
  await assert.rejects(h.engine.tick(), (received) => received === error);
  const staged = h.state.newPositionAddress;
  assert.ok(staged);
  assert.equal(h.state.phase, 'creating');
  assert.equal(h.state.pending, null);
  assert.equal(h.state.pausedReason, null);
  assert.equal(h.state.consecutiveFailures, 2);
  assert.equal(h.calls.refresh.length, 1, 'do not make another immediate verification request after throttling');
  h.engine.executor.execute = execute;
  await h.engine.tick();
  assert.notEqual(h.state.positionAddress, staged);
  assert.equal(h.world.positions.length, 1);
  assert.equal(h.calls.create.length, 2);
  assert.ok(h.calls.refresh.some((query) => query.positionAddress === staged && query.discover === false));
});

test('429 during unsigned bootstrap absence verification preserves the staged account without pausing', async () => {
  const h = harness({ config: bootstrapConfig() });
  const refresh = h.engine.adapter.refresh;
  const execute = h.engine.executor.execute;
  const error = rateLimited();
  h.engine.adapter.refresh = async (query) => {
    if (query.positionAddress) throw error;
    return refresh(query);
  };
  h.engine.executor.execute = async () => { throw new TransactionFailureError('Unsigned synthetic failure'); };
  await assert.rejects(h.engine.tick(), (received) => received === error);
  assert.ok(h.state.newPositionAddress);
  assert.equal(h.state.phase, 'creating');
  assert.equal(h.state.pausedReason, null);
  assert.equal(h.state.consecutiveFailures, 0);
  h.engine.adapter.refresh = refresh;
  h.engine.executor.execute = execute;
  await h.engine.tick();
  assert.equal(h.world.positions.length, 1);
  assert.equal(h.calls.close.length, 0);
});

test('repeated temporary transport outages preserve financial error history and recover without pausing', async () => {
  const previous = { at: '2026-10-28T12:00:00.000Z', message: 'Previous genuine failure' };
  const h = harness({ activeBin: 100, positions: [funded()],
    state: { positionAddress: 'managed-position', consecutiveFailures: 2, lastExecutionError: previous } });
  const refresh = h.engine.adapter.refresh;
  h.engine.adapter.refresh = async () => { throw new RpcUnavailableError(1000); };
  for (let n = 0; n < 6; n++) await assert.rejects(h.engine.tick(), RpcUnavailableError);
  assert.equal(h.state.consecutiveFailures, 2); assert.equal(h.state.pausedReason, null);
  assert.deepEqual(h.state.lastExecutionError, previous); assert.equal(h.calls.execute.length, 0);
  assert.equal(h.calls.saves.length, 0);
  assert.equal(h.logs.filter(event => event.event === 'rpc_unavailable').length, 6);
  h.engine.adapter.refresh = refresh;
  await h.engine.tick();
  assert.equal(h.state.pausedReason, null);
});

test('unavailable confirmation reads retain the exact pending signature without permitting another send', async () => {
  const pending = pendingTransaction();
  const h = harness({ state: { positionAddress: 'managed-position', pending, consecutiveFailures: 2 },
    config: { manageExistingOnly: true, positionAddress: 'managed-position' } });
  h.engine.connection.getSignatureStatuses = async () => { throw new RpcUnavailableError(); };
  for (let n = 0; n < 4; n++) await assert.rejects(h.engine.tick(), RpcUnavailableError);
  assert.equal(h.state.pending, pending); assert.equal(h.state.consecutiveFailures, 2);
  assert.equal(h.state.pausedReason, null); assert.equal(h.calls.execute.length, 0); assert.equal(h.calls.saves.length, 0);
});

test('a network label cannot hide a confirmed paid transaction failure', async () => {
  const h = harness({ activeBin: 105, positions: [funded()], state: { positionAddress: 'managed-position' } });
  const failure = new TransactionFailureError('RPC unavailable', { code: 'RPC_UNAVAILABLE', status: 'failed', signature: 'paid-failure' });
  h.engine.adapter.buildRebalance = async () => { throw failure; };
  for (let n = 0; n < 3; n++) await assert.rejects(h.engine.tick(), error => error === failure);
  assert.equal(h.state.consecutiveFailures, 3); assert(h.state.pausedReason);
  assert.equal(h.logs.filter(event => event.event === 'rpc_unavailable').length, 0);
});
