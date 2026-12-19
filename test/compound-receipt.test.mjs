import assert from 'node:assert/strict';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { BotEngine } from '../src/engine.mjs';
import { DEFAULT_POOL } from '../src/pool-config.mjs';

const owner = PublicKey.default;
const positionAddress = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
const signature = bs58.encode(new Uint8Array(64).fill(5));
const amounts = { feeXRaw: '200000000', feeYRaw: '7', solFeeUsdMicro: '15000000', totalFeeUsdMicro: '18000000' };
const packet = { kind: 'rebalance', positionAddress, signature, blockhash: owner.toBase58(),
  lastValidBlockHeight: 100, stepIndex: 0, totalSteps: 1 };
const activePlan = () => ({ kind: 'rebalance', positionAddress, claimsFees: true, fundingMode: 'wallet',
  activeFollow: true, activeEqual: true, strategyVersion: 5, activeModeId: '00000000-0000-4000-8000-000000000001',
  activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64), activeWidth: 5, activeAction: 'compound_equal',
  activeConversionPolicy: 'full', distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center',
  sourceActiveBin: 100, expectedActiveBin: 100, minBinId: 98, maxBinId: 102, fundedBinIds: [98, 99, 100, 101, 102],
  claimedFeeXRaw: 200000000n, claimedFeeYRaw: 7n, solFeeQuoteUsdMicro: 15000000n, feeQuoteUsdMicro: 18000000n });

function fixture({ status = { confirmationStatus: 'finalized', err: null } } = {}) {
  const state = { phase: 'ready', positionAddress, pending: null }, saves = [], logs = [];
  let callbacks;
  const engine = new BotEngine({ owner, wallet: null, adapter: {}, live: true, state,
    config: { pool: DEFAULT_POOL, poolAddress: DEFAULT_POOL.address, positionAddress,
      executionMode: 'rebalance', manageExistingOnly: true, useWalletFunds: true, twoSided: true,
      walletFundingLimit: 'positions_only', minReserveLamports: 50_000_000n },
    connection: { getSignatureStatuses: async () => ({ value: [status] }), getBlockHeight: async () => 50 },
    journal: { save: value => saves.push(structuredClone(value)) }, logger: value => logs.push(value),
    executorFactory: input => { callbacks = input; return {}; } });
  engine.currentPlan = activePlan();
  return { engine, state, saves, logs, get callbacks() { return callbacks; } };
}

test('compounding receipt appears only after final confirmation, and survives a fresh recovery process', async () => {
  const h = fixture();
  await h.callbacks.onPrepared(packet);
  assert.deepEqual(h.state.pending.compoundReceipt, amounts);
  assert.equal(h.state.lastCompound, undefined);
  assert.equal(h.logs.some(entry => entry.event === 'fees_compounded'), false);

  // Restart after submission: the exact stored packet, not a transient plan,
  // supplies receipt metadata when the signature is confirmed.
  const recovered = fixture();
  recovered.engine.currentPlan = null;
  recovered.state.pending = structuredClone(h.state.pending);
  await recovered.engine.reconcilePending();
  assert.deepEqual(Object.fromEntries(Object.keys(amounts).map(key => [key, recovered.state.lastCompound[key]])), amounts);
  assert.equal(recovered.state.lastCompound.signature, signature);
  assert.equal(recovered.state.pending, null);
  assert.equal(recovered.logs.filter(entry => entry.event === 'fees_compounded').length, 1);
  assert.equal(recovered.saves.at(-1).lastCompound.signature, signature);
});

test('live confirmed receipt uses only this plan and does not label setup steps as reinvestment', async () => {
  const h = fixture();
  await h.callbacks.onPrepared({ ...packet, totalSteps: 2 });
  assert.equal(h.state.pending.compoundReceipt, undefined);
  await h.callbacks.onConfirmed({ ...packet, totalSteps: 2, status: 'confirmed' });
  assert.equal(h.state.lastCompound, undefined);
  const final = { ...packet, stepIndex: 1, totalSteps: 2 };
  await h.callbacks.onPrepared(final);
  assert.equal(h.state.pending.compoundReceipt, undefined, 'historical multi-packet plans do not invent an atomic fee receipt');
  await h.callbacks.onConfirmed({ ...final, status: 'confirmed' });
  assert.equal(h.state.lastCompound, undefined);
  await h.callbacks.onPrepared(packet);
  await h.callbacks.onConfirmed({ ...packet, status: 'confirmed' });
  assert.equal(h.state.lastCompound.signature, signature);
  assert.equal(h.state.lastCompound.solFeeUsdMicro, '15000000');
});

test('canceled, failed, unknown and historical no-metadata packets cannot invent successful compounding', async () => {
  for (const result of [{ status: 'canceled', error: 'PREFLIGHT_REJECTED', submitted: false, preflightRejected: true, feeLamports: 0n },
    { status: 'failed' }]) {
    const h = fixture();
    await h.callbacks.onPrepared(packet);
    await h.callbacks.onConfirmed({ ...packet, ...result });
    assert.equal(h.state.lastCompound, undefined);
    assert.equal(h.logs.some(entry => entry.event === 'fees_compounded'), false);
  }
  const unknown = fixture({ status: null });
  unknown.state.pending = { ...packet, compoundReceipt: amounts };
  assert.equal(await unknown.engine.reconcilePending(), false);
  assert.equal(unknown.state.lastCompound, undefined);
  const historical = fixture();
  historical.engine.currentPlan = null;
  historical.state.pending = { ...packet };
  await historical.engine.reconcilePending();
  assert.equal(historical.state.lastCompound, undefined);
});

test('ordinary rebalances and missing valuation cannot be displayed as confirmed automatic compounding', async () => {
  for (const change of [{ claimsFees: false }, { solFeeQuoteUsdMicro: null }, { feeQuoteUsdMicro: undefined },
    { solFeeQuoteUsdMicro: 0n }, { feeQuoteUsdMicro: 1n }]) {
    const h = fixture();
    Object.assign(h.engine.currentPlan, change);
    await h.callbacks.onPrepared(packet);
    assert.equal(h.state.pending.compoundReceipt, undefined);
    await h.callbacks.onConfirmed({ ...packet, status: 'confirmed' });
    assert.equal(h.state.lastCompound, undefined);
  }
});

test('receipt logging failure cannot interrupt durable transaction confirmation', async () => {
  const h = fixture();
  h.engine.logger = () => { throw new Error('Synthetic logging failure'); };
  await h.callbacks.onPrepared(packet);
  await h.callbacks.onConfirmed({ ...packet, status: 'confirmed' });
  assert.equal(h.state.pending, null);
  assert.equal(h.saves.at(-1).lastCompound.signature, signature);
});
