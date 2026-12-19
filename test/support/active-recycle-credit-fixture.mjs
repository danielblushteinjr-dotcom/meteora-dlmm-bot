import { Transaction, SystemProgram } from '@solana/web3.js';
import { createSyncNativeInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { positionCreditFixture } from './position-credit-fixture.mjs';
import { buildPositionBalanceGuards } from '../../src/position-balance-guards.mjs';

export function activeRecycleCreditFixture({ direction = 'up', compound = false } = {}) {
  const f = positionCreditFixture(), modeId = f.plan.edgeModeId;
  for (const name of ['edgeFollow', 'edgeEqual', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction', 'conversionPolicy', 'assertEdgeModeAuthorized']) delete f.plan[name];
  const ids = [7, 8, 9, 10, 11], up = direction === 'up', active = compound ? 9 : up ? 12 : 6;
  const removed = compound ? null : up ? 7 : 11, added = compound ? null : up ? 12 : 6;
  const target = compound ? ids : up ? [8, 9, 10, 11, 12] : [6, 7, 8, 9, 10];
  const principal = compound ? { X: 0n, Y: 0n } : up ? { X: 0n, Y: 1000n } : { X: 1000n, Y: 0n };
  const fees = compound ? { X: 1000n, Y: 1000n } : { X: 0n, Y: 0n };
  const credit = { X: principal.X + fees.X, Y: principal.Y + fees.Y };
  const inputSide = compound || !up ? 'X' : 'Y';
  const caps = { ...credit }; caps[inputSide] -= 500n; caps[inputSide === 'X' ? 'Y' : 'X'] += 400n;
  Object.assign(f.plan, { activeRecycle: true, activeFollow: true, placement: 'active-range', activeModeId: modeId, activeModeRevision: 2,
    activeModePortfolioFingerprint: 'a'.repeat(64), strategyVersion: 7, activeWidth: 5, activeAction: compound ? 'compound_spot' : up ? 'recycle_up' : 'recycle_down',
    distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step', activeConversionPolicy: 'recycled-only', feeDistribution: 'spot',
    sourceActiveBin: active, expectedActiveBin: active, sourceFundedMinBinId: 7, sourceFundedMaxBinId: 11, sourceFundedBinIds: ids,
    sourceAllocatedMinBinId: 7, sourceAllocatedMaxBinId: 11, minBinId: target[0], maxBinId: target.at(-1), fundedBinIds: target,
    outgoingBinId: removed, newBinId: added, retainedBinIds: compound ? ids : ids.filter(id => id !== removed), claimsFees: compound,
    principalWithdrawnXRaw: principal.X, principalWithdrawnYRaw: principal.Y, claimedFeeXRaw: fees.X, claimedFeeYRaw: fees.Y,
    grossAvailableXRaw: credit.X, grossAvailableYRaw: credit.Y, assertActiveModeAuthorized: () => true });
  f.plan.retainedBinShares = f.plan.retainedBinIds.map(binId => ({ binId, liquidityShareRaw: '1000' }));
  f.plan.expectedSimulationPosition.fundedBinIds = target;
  const withdrawal = { ...f.params, active_id: active, min_withdraw_x_amount: credit.X, min_withdraw_y_amount: credit.Y,
    should_claim_fee: compound, removes: compound ? [] : [{ ...f.params.removes[0], min_bin_id: removed, max_bin_id: removed }],
    adds: compound ? [{ ...f.add, min_delta_id: 7 - active, max_delta_id: 11 - active, x0: 0n, y0: 0n,
      delta_x: 0n, delta_y: 0n, bit_flag: 0, favor_x_in_active_id: false }] : [] };
  const spot = { ...f.add, min_delta_id: (compound ? target[0] : added) - active,
    max_delta_id: (compound ? target.at(-1) : added) - active, delta_x: 0n, delta_y: 0n, bit_flag: 0 };
  const deposit = { ...f.depositParams, active_id: active, shrink_mode: compound ? 0 : 3, max_deposit_x_amount: caps.X, max_deposit_y_amount: caps.Y,
    removes: [], adds: [spot] };
  const swap = { amount_in: 500n, min_amount_out: 400n, remaining_accounts_info: { slices: [] } };
  const close = f.plan.transactions[0].instructions.at(-1);
  const rebuild = () => {
    f.plan.transactions = [new Transaction().add(f.encode('rebalance_liquidity', { params: withdrawal, remaining_accounts_info: { slices: [] } }),
      f.encode('swap2', swap, { user_token_in: inputSide === 'X' ? f.ataX : f.ataY, user_token_out: inputSide === 'X' ? f.ataY : f.ataX }),
      f.encode('rebalance_liquidity', { params: deposit, remaining_accounts_info: { slices: [] } }), close)];
    f.refreshDigest();
  };
  Object.assign(f.plan.positionCreditLedger, { kind: compound ? 'active_spot' : 'active_recycle',
    withdrawal: { instructionIndex: 0, minXRaw: credit.X, minYRaw: credit.Y, ranges: compound ? [] : [{ minBinId: removed, maxBinId: removed }] },
    swap: { instructionIndex: 1, inputSide, amountInRaw: 500n, minOutRaw: 400n },
    deposit: { instructionIndex: 2, maxXRaw: caps.X, maxYRaw: caps.Y, grossDebitXRaw: caps.X, grossDebitYRaw: caps.Y, capSemantics: 'gross' } });
  rebuild();
  return { ...f, withdrawal, deposit, spot, swap, rebuild };
}

export function activeRecycleCarryFixture(options) {
  const f = activeRecycleCreditFixture(options), p = f.plan, ledger = p.positionCreditLedger;
  const carry = { version: 1, receiptId: 'c'.repeat(64), owner: f.owner.toBase58(), poolAddress: f.pool.toBase58(),
    positionAddress: f.position.toBase58(), xRaw: '100', yRaw: '200' };
  const floors = { xRaw: '900', yRaw: '0', nativeLamports: '999899800' };
  Object.assign(p, { positionCarry: carry, authorizedPositionCreditsXRaw: 100n, authorizedPositionCreditsYRaw: 200n,
    protectedWalletBalances: floors, assertPositionCarryAuthorized: async () => true, estimatedRentLamports: 0n, transactionFeeBudgetLamports: 100000n,
    grossAvailableXRaw: p.grossAvailableXRaw + 100n, grossAvailableYRaw: p.grossAvailableYRaw + 200n });
  Object.assign(ledger, { positionCarry: carry, protectedWalletBalances: floors,
    walletBaseline: { xRaw: '1000', yRaw: '0', nativeLamports: '1000000000' },
    nativeCarryWrap: { transferInstructionIndex: 0, syncInstructionIndex: 1, amountRaw: '200' } });
  f.deposit.max_deposit_x_amount = BigInt(ledger.deposit.maxXRaw) + 100n;
  f.deposit.max_deposit_y_amount = BigInt(ledger.deposit.maxYRaw) + 200n;
  ledger.deposit.maxXRaw = ledger.deposit.grossDebitXRaw = f.deposit.max_deposit_x_amount;
  ledger.deposit.maxYRaw = ledger.deposit.grossDebitYRaw = f.deposit.max_deposit_y_amount;
  const baseRebuild = f.rebuild;
  const rebuild = () => {
    baseRebuild(); const [a, swap, b, close] = p.transactions[0].instructions;
    p.transactions = [new Transaction().add(SystemProgram.transfer({ fromPubkey: f.owner, toPubkey: f.ataY, lamports: 200n }),
      createSyncNativeInstruction(f.ataY, TOKEN_PROGRAM_ID), a, swap, b,
      ...buildPositionBalanceGuards({ owner: f.owner, pool: p.pool, protectedWalletBalances: floors }), close)];
    ledger.withdrawal.instructionIndex = 2; ledger.swap.instructionIndex = 3; ledger.deposit.instructionIndex = 4;
    f.refreshDigest();
  };
  rebuild(); return { ...f, rebuild };
}
