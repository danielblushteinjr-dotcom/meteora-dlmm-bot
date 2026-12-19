import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPositionCreditLedger, positionCreditBudget } from '../src/position-credit-ledger.mjs';
import { activeCompatibleCreditFixture } from './support/active-compatible-credit-fixture.mjs';
import { activeRecycleCarryFixture } from './support/active-recycle-credit-fixture.mjs';

test('v8 claims at least $20 combined and adds each asset only to its compatible Spot side without swaps', () => {
  for (const options of [{}, { onlyY: true }, { tokenOnly: true }]) {
    const f = activeCompatibleCreditFixture(options), result = assertPositionCreditLedger(f.plan, f.context);
    assert.equal(f.plan.positionCreditLedger.swap, null);
    assert.equal(result.residualXRaw, options.onlyY ? 1000n : 600n);
    assert.equal(result.residualYRaw, options.tokenOnly ? 0n : 600n);
    f.plan.feeQuoteUsdMicro = 19999999n;
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /at least \$20/);
  }
});

test('v8 may claim both assets and defer everything when the current range has no compatible deposit', () => {
  const f = activeCompatibleCreditFixture({ claimOnly: true });
  assert.equal(assertPositionCreditLedger(f.plan, f.context).residualXRaw, 1000n);
  assert.equal(positionCreditBudget(f.plan.positionCreditLedger).residualYRaw, 1000n);
  for (const change of [{ feeClaimOnly: false }, { feeDepositedXRaw: 1n }, { activeAction: 'reinvest_spot', claimsFees: false }]) {
    const invalid = activeCompatibleCreditFixture({ claimOnly: true }); Object.assign(invalid.plan, change);
    assert.throws(() => assertPositionCreditLedger(invalid.plan, invalid.context));
  }
  const legacy = activeCompatibleCreditFixture({ claimOnly: true }); legacy.plan.positionCreditLedger.strategyVersion = 7;
  assert.throws(() => positionCreditBudget(legacy.plan.positionCreditLedger));
});

test('v8 retries previously verified deferred credit independently of newly earned fees or the $20 threshold', () => {
  const f = activeCompatibleCreditFixture({ action: 'reinvest_spot', carry: true });
  const result = assertPositionCreditLedger(f.plan, f.context);
  assert.equal(result.residualXRaw, 0n); assert.equal(result.residualYRaw, 0n);
  assert.equal(f.plan.claimedFeeXRaw, 0n); assert.equal(f.plan.feeQuoteUsdMicro, null);
  assert.equal(f.withdrawal.should_claim_fee, false);
  f.plan.claimedFeeXRaw = 1n; assert.throws(() => assertPositionCreditLedger(f.plan, f.context));
});

test('v8 rotations use only the outgoing endpoint and never spend deferred position credits', () => {
  for (const action of ['recycle_up', 'recycle_down']) {
    const f = activeCompatibleCreditFixture({ action });
    assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context));
  }
  const legacy = activeRecycleCarryFixture();
  Object.assign(legacy.plan, { strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' });
  legacy.plan.positionCreditLedger.strategyVersion = 8;
  assert.throws(() => assertPositionCreditLedger(legacy.plan, legacy.context), /never consume deferred/);
});

test('v8 rejects swap injections, active-bin deposits, incompatible assets, principal removals and unrelated capital', () => {
  for (const mutate of [f => { f.plan.positionCreditLedger.swap = { instructionIndex: 1 }; },
    f => { f.deposit.adds[0].max_delta_id = 0; }, f => { f.deposit.adds[0].x0 = 1n; },
    f => { f.deposit.adds[0].delta_y = 1n; }, f => { f.deposit.adds[0].min_delta_id = -1; },
    f => { f.withdrawal.removes = [{ min_bin_id: 7, max_bin_id: 7, bps: 10000, padding: Array(16).fill(0) }]; },
    f => { f.plan.authorizedWalletXRaw = 1n; }, f => { f.plan.allowsCompositionFee = true; },
    f => { f.plan.feeReinvestmentPolicy = 'swap'; }, f => { f.plan.combinedFeeThresholdUsdMicro = '10000000'; }]) {
    const f = activeCompatibleCreditFixture(); mutate(f); f.rebuild(); assert.throws(() => assertPositionCreditLedger(f.plan, f.context));
  }
});
