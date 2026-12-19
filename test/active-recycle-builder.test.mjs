import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { activeRecycleWindowTarget } from '../src/active-recycle-plan.mjs';
import { buildActiveRecycleRange } from '../src/active-recycle-adapter.mjs';

function fixture() {
  const owner = fixturePublicKey(2), address = fixturePublicKey(3).toBase58();
  let reads = 0, checks = 0;
  const pool = { pubkey: new PublicKey(DEFAULT_POOL.address), program: { programId: new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo') },
    lbPair: { activeId: 105, reserveX: fixturePublicKey(4), reserveY: fixturePublicKey(5) } };
  const current = { address, hasLiquidity: true, fundedBinIds: [100, 101, 102, 103, 104], minBinId: 100, maxBinId: 104,
    allocatedMinBinId: 100, allocatedMaxBinId: 104 };
  const mode = { id: '11111111-1111-4111-8111-111111111111', revision: 2, enabled: true,
    owner: owner.toBase58(), positionAddress: address, poolAddress: DEFAULT_POOL.address, placement: 'active-range',
    portfolioFingerprint: 'a'.repeat(64), strategyVersion: 7, distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step',
    activeConversionPolicy: 'recycled-only', feeDistribution: 'spot' };
  const targetRange = activeRecycleWindowTarget({ activeBin: 105, fundedBinIds: current.fundedBinIds, width: 5 });
  return { owner, descriptor: DEFAULT_POOL, pool, current, config: { width: 5, minReserveLamports: 50_000_000n,
    walletFundingLimit: 'positions_only', manageExistingOnly: true, twoSided: true, edgeSwapSlippageBps: 10 },
    connection: { getMultipleAccountsInfo() { reads++; throw Error('Unexpected RPC read.'); } },
    args: { width: 5, activeModeAuthorization: mode, activeAction: targetRange.action, targetRange, compoundFees: false,
      requireCoherentSource: true, nativeWalletLamports: 1_000_000_000n },
    assertActiveModeAuthorized: () => { checks++; return true; }, counts: () => ({ reads, checks }) };
}

test('Active recycling requires real coherent source before constructing financial instructions', async () => {
  const f = fixture();
  await assert.rejects(buildActiveRecycleRange(f), error => error.code === 'STALE_PLAN' && /coherent source/.test(error.message));
  assert.deepEqual(f.counts(), { reads: 0, checks: 1 });
});

test('old equal-value/full-conversion authorization cannot request selective bin recycling', async () => {
  for (const patch of [{ strategyVersion: 6 }, { distribution: 'equal-value' }, { activeConversionPolicy: 'full' },
    { feeDistribution: undefined }, { movement: 'minimal-shift' }, { targetPolicy: 'post-swap-edge' }]) {
    const f = fixture(); Object.assign(f.args.activeModeAuthorization, patch);
    await assert.rejects(buildActiveRecycleRange(f), /exact selected Spot policy/); assert.equal(f.counts().reads, 0);
  }
});

test('an in-range endpoint hold or sparse-width layout cannot be turned into a forced principal rebuild', async () => {
  for (const patch of [{ activeId: 104 }, { activeId: 100 }]) {
    const f = fixture(); Object.assign(f.pool.lbPair, patch);
    await assert.rejects(buildActiveRecycleRange(f), error => error.code === 'STALE_PLAN'); assert.equal(f.counts().reads, 0);
  }
  const f = fixture(); f.current.fundedBinIds = [100, 102, 104];
  await assert.rejects(buildActiveRecycleRange(f), error => error.code === 'STALE_PLAN'); assert.equal(f.counts().reads, 0);
});

test('rotation cannot combine a fee claim or switch to an unrelated carry', async () => {
  const forcedFee = fixture(); forcedFee.args.compoundFees = true;
  await assert.rejects(buildActiveRecycleRange(forcedFee), error => error.code === 'STALE_PLAN');
  const f = fixture(); f.args.positionCarry = { version: 1, receiptId: 'b'.repeat(64), owner: f.owner.toBase58(), poolAddress: DEFAULT_POOL.address,
    positionAddress: PublicKey.default.toBase58(), xRaw: '1', yRaw: '0' };
  await assert.rejects(buildActiveRecycleRange(f), /verified proceeds/); assert.equal(f.counts().reads, 0);
});

test('mode cancellation happens before any quote or source work', async () => {
  const f = fixture(); f.assertActiveModeAuthorized = () => false;
  await assert.rejects(buildActiveRecycleRange(f), error => error.code === 'ACTIVE_MODE_CHANGED');
  assert.equal(f.counts().reads, 0);
});

function v8Fixture({ reinvestFees = false, compoundFees = false } = {}) {
  const value = fixture();
  Object.assign(value.args.activeModeAuthorization, { strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' });
  Object.assign(value.args, { reinvestFees, compoundFees });
  value.args.targetRange = activeRecycleWindowTarget({ activeBin: value.pool.lbPair.activeId, fundedBinIds: value.current.fundedBinIds,
    width: 5, strategyVersion: 8, reinvestFees, compoundFees });
  value.args.activeAction = value.args.targetRange.action;
  return value;
}

test('v8 requires its exact no-swap combined-$20 authorization before any financial read', async () => {
  for (const patch of [{ feeReinvestmentPolicy: undefined }, { feeReinvestmentPolicy: 'full-conversion' },
    { combinedFeeThresholdUsdMicro: '10000000' }, { combinedFeeThresholdUsdMicro: 20000000 }]) {
    const value = v8Fixture(); Object.assign(value.args.activeModeAuthorization, patch);
    await assert.rejects(buildActiveRecycleRange(value), /exact selected Spot policy/); assert.equal(value.counts().reads, 0);
  }
});

test('v8 rotations never accept carry that could contain deferred fees', async () => {
  const value = v8Fixture();
  value.args.positionCarry = { version: 1, receiptId: 'c'.repeat(64), owner: value.owner.toBase58(), poolAddress: DEFAULT_POOL.address,
    positionAddress: value.current.address, xRaw: '100', yRaw: '200' };
  value.args.assertPositionCarryAuthorized = () => true;
  await assert.rejects(buildActiveRecycleRange(value), /rotations cannot consume deferred fee/); assert.equal(value.counts().reads, 0);
});

test('v8 deferred Spot action requires verified existing credit without claiming new fees', async () => {
  const empty = v8Fixture({ reinvestFees: true });
  await assert.rejects(buildActiveRecycleRange(empty), error => error.code === 'EQUAL_WAIT' && /verified same-position credits/.test(error.message));
  const value = v8Fixture({ reinvestFees: true });
  value.args.positionCarry = { version: 1, receiptId: 'c'.repeat(64), owner: value.owner.toBase58(), poolAddress: DEFAULT_POOL.address,
    positionAddress: value.current.address, xRaw: '100', yRaw: '200' };
  value.args.assertPositionCarryAuthorized = () => true;
  await assert.rejects(buildActiveRecycleRange(value), error => error.code === 'STALE_PLAN' && /coherent source/.test(error.message));
  assert.equal(value.counts().reads, 0);
});
