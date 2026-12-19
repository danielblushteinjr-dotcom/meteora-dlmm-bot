import assert from 'node:assert/strict';
import test from 'node:test';
import { SystemProgram } from '@solana/web3.js';
import { createSyncNativeInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { assertPositionCreditLedger, positionCreditBudget } from '../src/position-credit-ledger.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';
import { positionCarryFixture as carriedFixture } from './support/position-carry-fixture.mjs';

test('verified position leftovers extend only their own capped credits, exactly once', () => {
  for (const [xRaw, yRaw] of [[100n, 50n], [0n, 50n], [100n, 0n]]) {
    const f = carriedFixture({ xRaw, yRaw });
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), {
      creditXRaw: 500n + xRaw, creditYRaw: 1400n + yRaw, residualXRaw: 0n, residualYRaw: 0n });
    assert.equal(f.plan.positionCreditLedger.withdrawal.minXRaw, 1000n, 'carry is not counted in the new LP withdrawal minimum');
    assert.equal(f.plan.positionCreditLedger.withdrawal.minYRaw, 1000n);
    assert.equal(f.plan.authorizedWalletXRaw, 0n);
    assert.equal(f.plan.authorizedWalletYRaw, 0n);
    assert.equal(f.plan.nativeDebitLamports, 0n, 'only separately verified native position credit is wrapped');
  }
});

test('carry cannot borrow another position, lose provenance, weaken floors or authorize spare wallet capital', () => {
  for (const change of [
    f => { f.plan.positionCarry.receiptId = 'a'.repeat(64); },
    f => { f.plan.positionCreditLedger.positionCarry.receiptId = 'invalid'; },
    f => { f.plan.positionCarry.positionAddress = f.context.owner; f.plan.positionCreditLedger.positionCarry.positionAddress = f.context.owner; },
    f => { f.plan.positionCreditLedger.positionCarry.poolAddress = f.context.owner; },
    f => { f.plan.positionCreditLedger.positionCarry.xRaw = '0100'; },
    f => { f.plan.positionCreditLedger.positionCarry.xRaw = '18446744073709551616'; },
    f => { delete f.plan.assertPositionCarryAuthorized; },
    f => { f.plan.authorizedPositionCreditsYRaw++; },
    f => { f.plan.authorizedWalletXRaw = 1n; },
    f => { f.plan.positionCreditLedger.kind = 'internal'; },
    f => { f.plan.positionCreditLedger.walletBaseline.xRaw = '50'; },
    f => { f.plan.positionCreditLedger.walletBaseline.yRaw = '1'; },
    f => { f.plan.protectedWalletBalances.xRaw = '0'; },
    f => { f.plan.positionCreditLedger.protectedWalletBalances.nativeLamports = '50000000'; },
    f => { f.plan.protectedWalletBalances.nativeLamports = '49999999'; },
    f => { f.plan.positionCreditLedger.deposit.grossDebitXRaw++; },
  ]) {
    const f = carriedFixture(); change(f);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('native wrapping is exactly the authorized credit into this LP owner wrapped-SOL account', () => {
  for (const change of [
    f => { f.plan.transactions[0].instructions[0] = SystemProgram.transfer({ fromPubkey: f.owner, toPubkey: f.ataY, lamports: 51n }); },
    f => { f.plan.transactions[0].instructions[0] = SystemProgram.transfer({ fromPubkey: f.owner, toPubkey: f.ataX, lamports: 50n }); },
    f => { f.plan.transactions[0].instructions[1] = createSyncNativeInstruction(f.ataX, TOKEN_PROGRAM_ID); },
    f => { f.plan.positionCreditLedger.nativeCarryWrap.amountRaw = '51'; },
    f => { f.plan.positionCreditLedger.nativeCarryWrap.transferInstructionIndex = 1; },
    f => { f.plan.positionCreditLedger.nativeCarryWrap.syncInstructionIndex = 0; },
    f => { delete f.plan.positionCreditLedger.nativeCarryWrap; },
  ]) {
    const f = carriedFixture(); change(f); f.refreshDigest();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  const noNative = carriedFixture({ yRaw: 0n });
  noNative.plan.positionCreditLedger.nativeCarryWrap = { transferInstructionIndex: 0, syncInstructionIndex: 1, amountRaw: '0' };
  assert.throws(() => assertPositionCreditLedger(noNative.plan, noNative.context), /requires positive/);
});

test('removing, duplicating or moving the final protected token balance assertion is rejected', () => {
  for (const change of [
    f => { f.plan.transactions[0].instructions.splice(-2, 1); },
    f => { f.plan.transactions[0].instructions.splice(-1, 0, f.plan.transactions[0].instructions.at(-2)); },
    f => { f.plan.transactions[0].instructions.at(-2).data[1] ^= 1; },
    f => { f.plan.transactions[0].instructions.at(-2).keys[2].pubkey = f.ataY; },
  ]) {
    const f = carriedFixture(); change(f); f.refreshDigest();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('historical packets cannot smuggle carry fields into an ordinary zero-wallet ledger', () => {
  for (const patch of [{ authorizedPositionCreditsXRaw: 1n }, { protectedWalletBalances: {} },
    { positionCarry: { version: 1 } }, { assertPositionCarryAuthorized: () => true }]) {
    const f = positionCreditFixture(); Object.assign(f.plan, patch);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /carry-only fields/);
  }
  const f = carriedFixture();
  const conservative = structuredClone(f.plan.positionCreditLedger);
  conservative.deposit.grossDebitXRaw--;
  assert.equal(positionCreditBudget(conservative).residualXRaw, 1n);
});
