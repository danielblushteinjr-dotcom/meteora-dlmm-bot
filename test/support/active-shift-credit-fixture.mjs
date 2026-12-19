import { Transaction } from '@solana/web3.js';
import { positionCreditFixture } from './position-credit-fixture.mjs';

/** Synthetic, fully encoded atomic credit flow with distinct Active v6 policy. */
export function activeShiftCreditFixture({ direction = 'up', compound = false, resize = false } = {}) {
  const f = positionCreditFixture(), modeId = f.plan.edgeModeId;
  for (const field of ['edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint',
    'edgeWidth', 'edgeAction', 'conversionPolicy', 'assertEdgeModeAuthorized']) delete f.plan[field];
  const sourceMin = 7, sourceMax = resize ? 12 : 11;
  const active = compound ? 9 : resize ? 10 : direction === 'up' ? 12 : 6;
  const targetMin = compound || resize ? 7 : direction === 'up' ? 8 : 6;
  Object.assign(f.plan, { activeEqual: true, activeFollow: true, placement: 'active-range', activeModeId: modeId,
    activeModeRevision: 3, activeModePortfolioFingerprint: 'a'.repeat(64), activeWidth: 5,
    activeAction: compound ? 'compound_equal' : resize ? 'resize' : direction === 'up' ? 'shift_up' : 'shift_down',
    activeConversionPolicy: 'full', strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge',
    sourceActiveBin: active, expectedActiveBin: active, sourceFundedMinBinId: sourceMin, sourceFundedMaxBinId: sourceMax,
    sourceFundedBinIds: Array.from({ length: sourceMax - sourceMin + 1 }, (_, i) => sourceMin + i),
    sourceAllocatedMinBinId: sourceMin, sourceAllocatedMaxBinId: sourceMax, claimsFees: compound,
    assertActiveModeAuthorized: () => true });
  f.plan.positionCreditLedger.sourceMinBinId = sourceMin;
  f.plan.positionCreditLedger.sourceMaxBinId = sourceMax;
  const setTarget = (min, max, expectedActive = f.plan.expectedActiveBin) => {
    f.plan.minBinId = min; f.plan.maxBinId = max; f.plan.expectedActiveBin = expectedActive;
    f.plan.fundedBinIds = Array.from({ length: max - min + 1 }, (_, i) => min + i);
    f.plan.expectedSimulationPosition.fundedBinIds = [...f.plan.fundedBinIds];
    const initial = { ...f.params, active_id: f.plan.sourceActiveBin, should_claim_fee: f.plan.claimsFees,
      removes: [{ ...f.params.removes[0], min_bin_id: sourceMin, max_bin_id: sourceMax }] };
    const deposit = { ...f.depositParams, active_id: expectedActive,
      adds: [{ ...f.add, min_delta_id: min - expectedActive, max_delta_id: max - expectedActive }] };
    const old = f.plan.transactions[0].instructions;
    f.plan.transactions = [new Transaction().add(
      f.encode('rebalance_liquidity', { params: initial, remaining_accounts_info: { slices: [] } }), old[1],
      f.encode('rebalance_liquidity', { params: deposit, remaining_accounts_info: { slices: [] } }), old[3])];
    f.refreshDigest();
  };
  setTarget(targetMin, targetMin + 4);
  return { ...f, setTarget };
}
