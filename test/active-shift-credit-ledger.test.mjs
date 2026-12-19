import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPositionCreditLedger } from '../src/position-credit-ledger.mjs';
import { activeShiftCreditFixture } from './support/active-shift-credit-fixture.mjs';

test('Active v6 ledger admits minimal upper/lower shifts with equal width and isolated credits', () => {
  for (const direction of ['up', 'down']) {
    const f = activeShiftCreditFixture({ direction });
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), { creditXRaw: 500n, creditYRaw: 1400n, residualXRaw: 0n, residualYRaw: 0n });
    assert.equal(f.plan.expectedActiveBin, direction === 'up' ? f.plan.maxBinId : f.plan.minBinId);
  }
});

test('Active v6 ledger rejects centered substitutes, source-inside triggers and post-swap reentry/reversal', () => {
  const centered = activeShiftCreditFixture(); centered.setTarget(10, 14);
  assert.throws(() => assertPositionCreditLedger(centered.plan, centered.context), /post-swap range/);
  const inside = activeShiftCreditFixture(); inside.plan.sourceActiveBin = 11;
  assert.throws(() => assertPositionCreditLedger(inside.plan, inside.context), /full-range exit/);
  const reentry = activeShiftCreditFixture(); reentry.setTarget(7, 11, 10);
  assert.throws(() => assertPositionCreditLedger(reentry.plan, reentry.context), /full-range exit/);
  const reversal = activeShiftCreditFixture(); reversal.setTarget(6, 10, 6);
  assert.throws(() => assertPositionCreditLedger(reversal.plan, reversal.context), /full-range exit/);
});

test('Active v6 resize keeps its nearest valid anchor while in-range fee compounding keeps the full source window', () => {
  for (const options of [{ resize: true }, { compound: true }]) {
    const f = activeShiftCreditFixture(options);
    assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context));
    assert.deepEqual(f.plan.fundedBinIds, [7, 8, 9, 10, 11]);
  }
  const noFee = activeShiftCreditFixture({ compound: true }); noFee.plan.claimsFees = false;
  assert.throws(() => assertPositionCreditLedger(noFee.plan, noFee.context), /compounding/);
});

test('Active v6 cannot masquerade as v5 centered policy, borrow Edge identity or add wallet capital', () => {
  for (const change of [{ movement: 'recenter' }, { targetPolicy: 'post-swap-center' }, { activeAction: 'recenter' },
    { edgeFollow: false }, { authorizedWalletXRaw: 1n }, { actualWalletYRaw: 1n }]) {
    const f = activeShiftCreditFixture(); Object.assign(f.plan, change);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context));
  }
  const oldPolicy = activeShiftCreditFixture({ resize: true });
  Object.assign(oldPolicy.plan, { strategyVersion: 5, movement: 'recenter', targetPolicy: 'post-swap-center' });
  assert.throws(() => assertPositionCreditLedger(oldPolicy.plan, oldPolicy.context), /center/);
});
