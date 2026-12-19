import { SystemProgram } from '@solana/web3.js';
import { createSyncNativeInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { buildPositionBalanceGuards } from '../../src/position-balance-guards.mjs';
import { positionCreditFixture } from './position-credit-fixture.mjs';

export function positionCarryFixture({ xRaw = 100n, yRaw = 50n } = {}) {
  const f = positionCreditFixture(), ledger = f.plan.positionCreditLedger;
  const baseline = { xRaw: '10000', yRaw: '0', nativeLamports: '1000000000' };
  const carry = { version: 1, receiptId: 'b'.repeat(64), owner: f.context.owner, poolAddress: f.context.poolAddress,
    positionAddress: f.context.positionAddress, xRaw: String(xRaw), yRaw: String(yRaw) };
  const protectedWalletBalances = { xRaw: String(BigInt(baseline.xRaw) - xRaw), yRaw: '0',
    nativeLamports: String(BigInt(baseline.nativeLamports) - yRaw - 100000n - 1000000n) };
  Object.assign(f.plan, { estimatedRentLamports: 1000000n, transactionFeeBudgetLamports: 100000n,
    positionCarry: { ...carry }, authorizedPositionCreditsXRaw: xRaw, authorizedPositionCreditsYRaw: yRaw,
    protectedWalletBalances, assertPositionCarryAuthorized: async () => true });
  Object.assign(ledger, { kind: 'external', positionCarry: { ...carry }, walletBaseline: baseline,
    protectedWalletBalances: { ...protectedWalletBalances } });
  const previous = f.plan.transactions[0].instructions;
  const wrap = yRaw ? [SystemProgram.transfer({ fromPubkey: f.owner, toPubkey: f.ataY, lamports: yRaw }),
    createSyncNativeInstruction(f.ataY, TOKEN_PROGRAM_ID)] : [];
  const xCap = 500n + xRaw, yCap = 1400n + yRaw;
  const deposit = f.encode('rebalance_liquidity', { params: { ...f.depositParams,
    max_deposit_x_amount: xCap, max_deposit_y_amount: yCap }, remaining_accounts_info: { slices: [] } });
  f.plan.transactions[0].instructions = [...wrap, previous[0], previous[1], deposit,
    ...buildPositionBalanceGuards({ owner: f.owner, pool: f.plan.pool, protectedWalletBalances }), previous[3]];
  ledger.withdrawal.instructionIndex = wrap.length;
  ledger.swap.instructionIndex = wrap.length + 1;
  Object.assign(ledger.deposit, { instructionIndex: wrap.length + 2, maxXRaw: xCap, maxYRaw: yCap,
    grossDebitXRaw: xCap, grossDebitYRaw: yCap });
  if (yRaw) ledger.nativeCarryWrap = { transferInstructionIndex: 0, syncInstructionIndex: 1, amountRaw: String(yRaw) };
  f.refreshDigest();
  return f;
}
