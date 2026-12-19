import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bs58 from 'bs58';
import { Journal } from '../src/journal.mjs';
import { activeRecycleCreditFixture } from './support/active-recycle-credit-fixture.mjs';

function fixture(t, options) {
  const f = activeRecycleCreditFixture(options), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-recycle-journal-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('meteora-recycle-journal-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const journal = new Journal(path.join(directory, 'state.json'), f.owner.toBase58(), f.pool.toBase58());
  const state = { ...journal.load(), positionAddress: f.position.toBase58(), walletFundingActivated: true };
  const p = f.plan, signature = bs58.encode(new Uint8Array(64).fill(9));
  const policy = Object.fromEntries(['activeRecycle', 'strategyVersion', 'distribution', 'movement', 'targetPolicy', 'activeWidth', 'activeAction',
    'activeConversionPolicy', 'feeDistribution', 'sourceActiveBin', 'expectedActiveBin', 'outgoingBinId', 'newBinId', 'retainedBinIds', 'retainedBinShares', 'sourceFundedBinIds'].map(name => [name, p[name]]));
  const pending = { ...policy, kind: 'rebalance', positionAddress: p.positionAddress, walletFundingActivated: true,
    signature, blockhash: f.pool.toBase58(), lastValidBlockHeight: 100, stepIndex: 0, totalSteps: 1, side: 'BOTH',
    activeModeId: p.activeModeId, activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64),
    claimsFees: p.claimsFees, minBinId: p.minBinId, maxBinId: p.maxBinId, fundedBinIds: p.fundedBinIds,
    previousMinBinId: 7, previousMaxBinId: 11, previousFundedBinIds: [7, 8, 9, 10, 11] };
  const write = changes => fs.writeFileSync(journal.file, JSON.stringify({ ...state, ...changes }));
  return { ...f, journal, state, pending, policy, signature, write };
}

test('v7 pending rotation and Spot compounding retain exact source/retained transition and optional capture receipts', t => {
  for (const options of [{}, { direction: 'down' }, { compound: true }]) {
    const f = fixture(t, options);
    f.pending.positionResidualCapture = { version: 1, owner: f.owner.toBase58(), pool: f.plan.pool, positionAddress: f.plan.positionAddress,
      stateRevision: 0, creditXRaw: '0', creditYRaw: '0', usedXRaw: '0', usedYRaw: '0', messageHash: 'b'.repeat(64) };
    if (options.compound) f.pending.compoundReceipt = { feeXRaw: '1000', feeYRaw: '1000', solFeeUsdMicro: '11000000', totalFeeUsdMicro: '20000000' };
    f.write({ pending: f.pending }); assert.deepEqual(f.journal.load().pending, f.pending);
    f.write({ pending: null, lastActiveFollow: { ...f.policy, modeId: f.plan.activeModeId, revision: 1,
      portfolioFingerprint: 'a'.repeat(64), signature: f.signature, at: '2026-11-19T22:30:00Z' } });
    assert.equal(f.journal.load().lastActiveFollow.strategyVersion, 7);
  }
});

test('v7 recovery rejects full rebuild substitutes, missing retained shares and shifted fee windows', t => {
  const changes = [{ activeEqual: true }, { movement: 'minimal-shift' }, { targetPolicy: 'post-swap-edge' },
    { distribution: 'equal-value' }, { activeConversionPolicy: 'full' }, { activeAction: 'resize' },
    { claimsFees: true }, { outgoingBinId: 8 }, { newBinId: 13 }, { retainedBinShares: [] },
    { fundedBinIds: [9, 10, 11, 12, 13], minBinId: 9, maxBinId: 13 }, { sourceActiveBin: 10 }];
  for (const change of changes) {
    const f = fixture(t); f.write({ pending: { ...f.pending, ...change } }); assert.throws(() => f.journal.load());
  }
  const compound = fixture(t, { compound: true }); compound.pending.minBinId++;
  compound.write({ pending: compound.pending }); assert.throws(() => compound.journal.load());
});
