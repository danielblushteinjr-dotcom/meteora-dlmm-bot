import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPositionCreditLedger } from '../src/position-credit-ledger.mjs';
import { activeRecycleCreditFixture, activeRecycleCarryFixture } from './support/active-recycle-credit-fixture.mjs';

test('v7 rotates only the opposite endpoint and funds the new endpoint with isolated proceeds', () => {
  for (const direction of ['up', 'down']) {
    const f = activeRecycleCreditFixture({ direction });
    const result = assertPositionCreditLedger(f.plan, f.context);
    assert.equal(result.residualXRaw, 0n); assert.equal(result.residualYRaw, 0n);
    assert.equal(f.plan.retainedBinIds.length, 4);
    f.plan.retainedBinShares.forEach(item => { item.liquidityShareRaw = String(1n << 100n); });
    assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context), 'LP shares use u128 even when token amounts use u64');
  }
});

test('v7 Spot compounding claims fees separately, keeps every current bin and withdraws no principal', () => {
  const f = activeRecycleCreditFixture({ compound: true });
  assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context));
  assert.deepEqual(f.withdrawal.removes, []); assert.equal(f.plan.principalWithdrawnXRaw, 0n);
  f.withdrawal.removes = [{ min_bin_id: 7, max_bin_id: 7, bps: 1, padding: Array(16).fill(0) }]; f.rebuild();
  assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /retained principal/);
});

test('Spot compounding claims all allocated fees using only zero-amount coverage', () => {
  for (const mutate of [f => { f.withdrawal.adds = []; }, f => { f.withdrawal.adds[0].min_delta_id++; },
    f => { f.withdrawal.adds[0].x0 = 1n; }, f => { f.withdrawal.adds[0].favor_x_in_active_id = true; }]) {
    const f = activeRecycleCreditFixture({ compound: true }); mutate(f); f.rebuild();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /retained principal/);
  }
});

test('v7 rejects extra principal removals, deposits into retained bins and non-Spot slopes', () => {
  for (const mutate of [
    f => { f.withdrawal.removes[0].max_bin_id = 8; },
    f => { f.withdrawal.removes[0].bps = 9999; },
    f => { f.deposit.removes = f.withdrawal.removes; },
    f => { f.spot.min_delta_id = -1; },
    f => { f.spot.delta_x = 1n; },
    f => { f.spot.bit_flag = 1; },
    f => { f.withdrawal.should_claim_fee = true; },
  ]) {
    const f = activeRecycleCreditFixture(); mutate(f); f.rebuild();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context));
  }
});

test('v7 cannot borrow an old mode, another LP, a full principal budget, or spare wallet tokens', () => {
  for (const change of [{ activeEqual: true }, { edgeEqual: false }, { distribution: 'equal-value' }, { targetPolicy: 'post-swap-edge' },
    { movement: 'minimal-shift' }, { activeConversionPolicy: 'full' }, { strategyVersion: 6 }, { feeDistribution: 'bid-ask' },
    { activeAction: 'resize' }, { authorizedWalletXRaw: 1n }, { principalWithdrawnXRaw: 1n }, { grossAvailableYRaw: 5000n },
    { outgoingBinId: 8 }, { newBinId: 13 }, { retainedBinIds: [8, 9, 10] }]) {
    const f = activeRecycleCreditFixture(); Object.assign(f.plan, change);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context));
  }
});

test('v7 enforces cap and swap guarantees and requires actual positive investment', () => {
  const tooMuch = activeRecycleCreditFixture(); tooMuch.plan.positionCreditLedger.deposit.grossDebitXRaw += 1n;
  assert.throws(() => assertPositionCreditLedger(tooMuch.plan, tooMuch.context));
  const zero = activeRecycleCreditFixture({ compound: true }); zero.spot.x0 = 0n; zero.spot.y0 = 0n; zero.rebuild();
  assert.throws(() => assertPositionCreditLedger(zero.plan, zero.context), /invest nothing/);
  const extra = activeRecycleCreditFixture(); extra.swap.amount_in = 1001n; extra.plan.positionCreditLedger.swap.amountInRaw = 1001n; extra.rebuild();
  assert.throws(() => assertPositionCreditLedger(extra.plan, extra.context), /proceeds/);
});

test('v7 retains unclaimed historical fee bins until a separate claim covers their full allocation', () => {
  for (const compound of [false, true]) {
    const f = activeRecycleCreditFixture({ compound });
    f.deposit.shrink_mode = compound ? 3 : 0; f.rebuild();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /removal policy/);
  }
});

test('v7 credits own leftovers once and enforces native wrapping plus unrelated-wallet floors', () => {
  for (const compound of [false, true]) {
    const f = activeRecycleCarryFixture({ compound });
    assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context));
    assert.equal(assertPositionCreditLedger(f.plan, f.context).residualXRaw, 0n);
  }
  for (const mutate of [f => { f.plan.positionCarry.positionAddress = f.pool.toBase58(); },
    f => { f.plan.authorizedPositionCreditsXRaw = 101n; }, f => { f.plan.assertPositionCarryAuthorized = undefined; },
    f => { f.plan.protectedWalletBalances.xRaw = '899'; }, f => { f.plan.positionCreditLedger.nativeCarryWrap.amountRaw = '201'; },
    f => { f.plan.transactions[0].instructions.splice(-2, 1); f.refreshDigest(); }]) {
    const f = activeRecycleCarryFixture(); mutate(f); assert.throws(() => assertPositionCreditLedger(f.plan, f.context));
  }
});
