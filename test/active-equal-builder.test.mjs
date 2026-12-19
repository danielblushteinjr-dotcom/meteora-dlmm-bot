import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { equalActiveWindowTarget, equalActiveShiftWindowTarget } from '../src/equal-bin-plan.mjs';
import { buildEqualActiveRange } from '../src/equal-edge-adapter.mjs';

function fixture() {
  const owner = fixturePublicKey(2);
  const position = fixturePublicKey(3).toBase58();
  let reads = 0, checks = 0;
  const pool = { pubkey: new PublicKey(DEFAULT_POOL.address), program: { programId: new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo') },
    lbPair: { activeId: 105, reserveX: fixturePublicKey(4), reserveY: fixturePublicKey(5) } };
  const current = { address: position, hasLiquidity: true, fundedBinIds: [100, 101, 102, 103, 104], minBinId: 100, maxBinId: 104,
    allocatedMinBinId: 100, allocatedMaxBinId: 104 };
  const mode = { id: '11111111-1111-4111-8111-111111111111', revision: 2, enabled: true, updatedAtMs: Date.now(),
    owner: owner.toBase58(), positionAddress: position, poolAddress: DEFAULT_POOL.address, placement: 'active-range',
    portfolioFingerprint: 'a'.repeat(64), strategyVersion: 5, distribution: 'equal-value', activeConversionPolicy: 'full' };
  const targetRange = { ...equalActiveWindowTarget({ activeBin: 105, fundedBinIds: current.fundedBinIds, width: 5 }), targetPolicy: 'post-swap-center' };
  return { owner, descriptor: DEFAULT_POOL, pool, current, config: { width: 5, minReserveLamports: 50_000_000n,
    walletFundingLimit: 'positions_only', manageExistingOnly: true, twoSided: true, edgeSwapSlippageBps: 10 },
    connection: { getMultipleAccountsInfo() { reads++; throw Error('Unexpected RPC read.'); } },
    args: { width: 5, activeModeAuthorization: mode, activeAction: targetRange.action, targetRange, compoundFees: false,
      requireCoherentSource: true, nativeWalletLamports: 1_000_000_000n },
    assertActiveModeAuthorized: () => { checks++; return true; }, counts: () => ({ reads, checks }) };
}

test('Active equality requires explicit selected policy and a fresh coherent account source', async () => {
  const f = fixture();
  await assert.rejects(buildEqualActiveRange(f), error => error.code === 'STALE_PLAN' && /coherent source/i.test(error.message));
  assert.deepEqual(f.counts(), { reads: 0, checks: 1 });
});

test('Active equality never accepts Edge shadow authorization or an unrelated bin width', async () => {
  for (const patch of [{ width: 3 }, { edgeModeAuthorization: {} }, { activeModeAuthorization: { ...fixture().args.activeModeAuthorization, strategyVersion: 4 } }]) {
    const f = fixture();
    await assert.rejects(buildEqualActiveRange({ ...f, args: { ...f.args, ...patch } }), /explicit conversion policy|selected width/);
    assert.equal(f.counts().reads, 0);
  }
});

test('a caller cannot force an Active equality recenter at the outermost funded bin', async () => {
  const f = fixture(); f.pool.lbPair.activeId = 104;
  await assert.rejects(buildEqualActiveRange(f), error => error.code === 'STALE_PLAN' && /window action changed/.test(error.message));
  assert.equal(f.counts().reads, 0);
});

test('Active authorization cancellation occurs before quote/account work', async () => {
  const f = fixture();
  await assert.rejects(buildEqualActiveRange({ ...f, assertActiveModeAuthorized: () => false }), error => error.code === 'ACTIVE_MODE_CHANGED');
  assert.equal(f.counts().reads, 0);
});

test('Active carry requires this exact LP provenance and a current reservation before any RPC work', async () => {
  const validCarry = f => ({ version: 1, receiptId: 'b'.repeat(64), owner: f.owner.toBase58(), poolAddress: f.descriptor.address,
    positionAddress: f.current.address, xRaw: '1', yRaw: '0' });
  for (const patch of [{ receiptId: 'invalid' }, { positionAddress: PublicKey.default.toBase58() },
    { owner: PublicKey.default.toBase58() }, { xRaw: '-1' }, { xRaw: '01' }, { xRaw: '0' }]) {
    const f = fixture();
    f.args.positionCarry = { ...validCarry(f), ...patch };
    f.args.assertPositionCarryAuthorized = async () => true;
    await assert.rejects(buildEqualActiveRange(f), /verified credits/);
    assert.equal(f.counts().reads, 0);
  }
  for (const authorized of [undefined, async () => false]) {
    const f = fixture(); f.args.positionCarry = validCarry(f); f.args.assertPositionCarryAuthorized = authorized;
    await assert.rejects(buildEqualActiveRange(f), error => error.code === 'STALE_PLAN' && /carry reservation/.test(error.message));
    assert.equal(f.counts().reads, 0);
  }
  const valid = fixture(); let carryChecks = 0;
  valid.args.positionCarry = validCarry(valid);
  valid.args.assertPositionCarryAuthorized = async () => { carryChecks++; return true; };
  await assert.rejects(buildEqualActiveRange(valid), /coherent source/);
  assert.equal(carryChecks, 1);
  assert.equal(valid.counts().reads, 0);
});

test('Active v6 accepts the authorized minimum shift and still requires a coherent position source', async () => {
  for (const activeBin of [99, 105]) {
    const f = fixture(); f.pool.lbPair.activeId = activeBin;
    f.args.activeModeAuthorization = { ...f.args.activeModeAuthorization, strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge' };
    f.args.targetRange = equalActiveShiftWindowTarget({ activeBin, fundedBinIds: f.current.fundedBinIds, width: 5 });
    f.args.activeAction = activeBin === 99 ? 'shift_down' : 'shift_up';
    await assert.rejects(buildEqualActiveRange(f), error => error.code === 'STALE_PLAN' && /coherent source/.test(error.message));
    assert.deepEqual(f.counts(), { reads: 0, checks: 1 });
  }
});

test('Active v6 cannot reuse a centered target or force a shift while still inside the full range', async () => {
  const centered = fixture();
  centered.args.activeModeAuthorization = { ...centered.args.activeModeAuthorization, strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge' };
  await assert.rejects(buildEqualActiveRange(centered), error => error.code === 'STALE_PLAN' && /window action changed/.test(error.message));
  for (const activeBin of [100, 104]) {
    const f = fixture(); f.pool.lbPair.activeId = activeBin;
    f.args.activeModeAuthorization = { ...f.args.activeModeAuthorization, strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge' };
    await assert.rejects(buildEqualActiveRange(f), error => error.code === 'STALE_PLAN' && /window action changed/.test(error.message));
    assert.equal(f.counts().reads, 0);
  }
});

test('Active v6 rejects malformed movement policy before touching accounts or funding', async () => {
  for (const patch of [{ movement: 'recenter' }, { targetPolicy: 'post-swap-center' }, { movement: undefined }]) {
    const f = fixture();
    f.args.activeModeAuthorization = { ...f.args.activeModeAuthorization, strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge', ...patch };
    await assert.rejects(buildEqualActiveRange(f), /authorized strategy/);
    assert.equal(f.counts().reads, 0);
  }
});
