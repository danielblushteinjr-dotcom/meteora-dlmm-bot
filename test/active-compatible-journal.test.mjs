import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bs58 from 'bs58';
import { Journal } from '../src/journal.mjs';
import { activeCompatibleCreditFixture } from './support/active-compatible-credit-fixture.mjs';

function fixture(t, options) {
  const f = activeCompatibleCreditFixture(options), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-compatible-journal-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('meteora-compatible-journal-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const journal = new Journal(path.join(directory, 'state.json'), f.owner.toBase58(), f.pool.toBase58());
  const state = { ...journal.load(), positionAddress: f.position.toBase58(), walletFundingActivated: true };
  const p = f.plan, signature = bs58.encode(new Uint8Array(64).fill(9));
  const fields = ['activeRecycle', 'strategyVersion', 'distribution', 'movement', 'targetPolicy', 'activeWidth', 'activeAction', 'activeConversionPolicy',
    'feeDistribution', 'feeReinvestmentPolicy', 'combinedFeeThresholdUsdMicro', 'sourceActiveBin', 'expectedActiveBin', 'outgoingBinId', 'newBinId',
    'retainedBinIds', 'retainedBinShares', 'sourceFundedBinIds', 'feeDepositBinIds', 'feeDepositedXRaw', 'feeDepositedYRaw', 'feeClaimOnly'];
  const policy = Object.fromEntries(fields.filter(name => p[name] !== undefined).map(name => [name,
    typeof p[name] === 'bigint' ? String(p[name]) : p[name]]));
  const pending = { ...policy, kind: 'rebalance', positionAddress: p.positionAddress, walletFundingActivated: true,
    signature, blockhash: f.pool.toBase58(), lastValidBlockHeight: 100, stepIndex: 0, totalSteps: 1, side: 'BOTH',
    activeModeId: p.activeModeId, activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64),
    claimsFees: p.claimsFees, minBinId: p.minBinId, maxBinId: p.maxBinId, fundedBinIds: p.fundedBinIds,
    previousMinBinId: 7, previousMaxBinId: 11, previousFundedBinIds: [7, 8, 9, 10, 11],
    positionResidualCapture: { version: 1, owner: f.owner.toBase58(), pool: p.pool, positionAddress: p.positionAddress,
      stateRevision: 0, creditXRaw: '100', creditYRaw: '200', usedXRaw: String(p.authorizedPositionCreditsXRaw ?? 0n),
      usedYRaw: String(p.authorizedPositionCreditsYRaw ?? 0n), messageHash: 'b'.repeat(64) } };
  if (p.claimsFees) pending.compoundReceipt = { strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible',
    feeXRaw: String(p.claimedFeeXRaw), feeYRaw: String(p.claimedFeeYRaw), solFeeUsdMicro: '0', totalFeeUsdMicro: '20000000' };
  const write = changes => fs.writeFileSync(journal.file, JSON.stringify({ ...state, ...changes }));
  return { ...f, journal, state, pending, policy, signature, write };
}

test('v8 recovery preserves compatible partial, claim-only, carry retry and zero-credit rotation records', t => {
  for (const options of [{}, { claimOnly: true }, { tokenOnly: true }, { onlyY: true },
    { action: 'reinvest_spot', carry: true }, { action: 'recycle_up' }, { action: 'recycle_down' }]) {
    const f = fixture(t, options); f.write({ pending: f.pending });
    assert.deepEqual(f.journal.load().pending, f.pending);
    const lastCompound = f.pending.compoundReceipt ? { ...f.pending.compoundReceipt, signature: f.signature, at: '2026-11-20T00:10:00Z' } : undefined;
    f.write({ pending: null, ...(lastCompound ? { lastCompound } : {}), lastActiveFollow: { ...f.policy, modeId: f.plan.activeModeId,
      revision: 1, portfolioFingerprint: 'a'.repeat(64), signature: f.signature, at: '2026-11-20T00:10:00Z' } });
    assert.equal(f.journal.load().lastActiveFollow.strategyVersion, 8);
    if (lastCompound) assert.equal(f.journal.load().lastCompound.solFeeUsdMicro, '0');
  }
});

test('v8 recovery rejects missing provenance, swaps, active-bin fee coverage and under-threshold fresh receipts', t => {
  for (const mutate of [f => { delete f.pending.positionResidualCapture; }, f => { delete f.pending.compoundReceipt; },
    f => { f.pending.feeDepositBinIds.splice(2, 0, 9); }, f => { f.pending.feeClaimOnly = true; },
    f => { f.pending.feeReinvestmentPolicy = 'swap'; }, f => { f.pending.compoundReceipt.totalFeeUsdMicro = '19999999'; },
    f => { delete f.pending.compoundReceipt.feeReinvestmentPolicy; }]) {
    const f = fixture(t); mutate(f); f.write({ pending: f.pending }); assert.throws(() => f.journal.load());
  }
  const rotation = fixture(t, { action: 'recycle_up' }); rotation.pending.positionResidualCapture.usedXRaw = '1';
  rotation.write({ pending: rotation.pending }); assert.throws(() => rotation.journal.load(), /deferred-credit/);
  const retry = fixture(t, { action: 'reinvest_spot', carry: true }); retry.pending.positionResidualCapture.usedXRaw = '0'; retry.pending.positionResidualCapture.usedYRaw = '0';
  retry.write({ pending: retry.pending }); assert.throws(() => retry.journal.load(), /deferred-credit/);
});
