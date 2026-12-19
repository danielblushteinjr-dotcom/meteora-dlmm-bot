import { Transaction, SystemProgram } from '@solana/web3.js';
import { createSyncNativeInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { activeRecycleCreditFixture, activeRecycleCarryFixture } from './active-recycle-credit-fixture.mjs';
import { buildPositionBalanceGuards } from '../../src/position-balance-guards.mjs';

export function activeCompatibleCreditFixture({ action = 'compound_spot', carry = false, claimOnly = false, onlyY = false, tokenOnly = false } = {}) {
  const feeAction = ['compound_spot', 'reinvest_spot'].includes(action), claim = action === 'compound_spot';
  const f = carry ? activeRecycleCarryFixture({ compound: true }) : activeRecycleCreditFixture({ compound: feeAction, direction: action === 'recycle_down' ? 'down' : 'up' });
  const p = f.plan, ledger = p.positionCreditLedger;
  Object.assign(p, { strategyVersion: 8, activeAction: action, feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' });
  ledger.strategyVersion = 8;
  if (!feeAction) return f;
  const fees = { X: claim ? 1000n : 0n, Y: claim && !tokenOnly ? 1000n : 0n };
  const used = { X: carry ? 100n : 0n, Y: carry ? 200n : 0n };
  const net = { X: claimOnly || onlyY ? 0n : claim ? 400n : used.X, Y: claimOnly || tokenOnly ? 0n : claim ? 400n : used.Y };
  Object.assign(p, { claimsFees: claim, claimedFeeXRaw: fees.X, claimedFeeYRaw: fees.Y,
    grossAvailableXRaw: fees.X + used.X, grossAvailableYRaw: fees.Y + used.Y,
    feeQuoteUsdMicro: claim ? 20000000n : null, feeDepositedXRaw: net.X, feeDepositedYRaw: net.Y,
    feeClaimOnly: claimOnly, feeDepositBinIds: [...(net.Y ? [7, 8] : []), ...(net.X ? [10, 11] : [])], allowsCompositionFee: false });
  f.withdrawal.should_claim_fee = claim;
  f.withdrawal.min_withdraw_x_amount = fees.X; f.withdrawal.min_withdraw_y_amount = fees.Y;
  f.deposit.shrink_mode = claim ? 0 : 3;
  f.deposit.max_deposit_x_amount = net.X; f.deposit.max_deposit_y_amount = net.Y;
  f.deposit.adds = [
    ...(net.Y ? [{ ...f.spot, min_delta_id: -2, max_delta_id: -1, x0: 0n, y0: net.Y / 2n, favor_x_in_active_id: false }] : []),
    ...(net.X ? [{ ...f.spot, min_delta_id: 1, max_delta_id: 2, x0: net.X / 2n, y0: 0n, favor_x_in_active_id: false }] : []),
  ];
  const close = p.transactions[0].instructions.at(-1);
  ledger.kind = 'active_spot'; ledger.swap = null;
  ledger.withdrawal = { instructionIndex: carry ? 2 : 0, minXRaw: fees.X, minYRaw: fees.Y, ranges: [] };
  ledger.deposit = claimOnly ? null : { instructionIndex: carry ? 3 : 1, maxXRaw: net.X, maxYRaw: net.Y,
    grossDebitXRaw: net.X, grossDebitYRaw: net.Y, capSemantics: 'gross' };
  const rebuild = () => {
    const prefix = carry ? [SystemProgram.transfer({ fromPubkey: f.owner, toPubkey: f.ataY, lamports: used.Y }), createSyncNativeInstruction(f.ataY, TOKEN_PROGRAM_ID)] : [];
    p.transactions = [new Transaction().add(...prefix,
      f.encode('rebalance_liquidity', { params: f.withdrawal, remaining_accounts_info: { slices: [] } }),
      ...(!claimOnly ? [f.encode('rebalance_liquidity', { params: f.deposit, remaining_accounts_info: { slices: [] } })] : []),
      ...(carry ? buildPositionBalanceGuards({ owner: f.owner, pool: p.pool, protectedWalletBalances: p.protectedWalletBalances }) : []), close)];
    f.refreshDigest();
  };
  rebuild(); return { ...f, rebuild };
}
