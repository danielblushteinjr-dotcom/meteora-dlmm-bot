import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import { centeredActiveEqualRangeForSource } from '../src/equal-bin-plan.mjs';

const address = value => new PublicKey(new Uint8Array(32).fill(value)).toBase58();
const signature = bs58.encode(new Uint8Array(64).fill(7));
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-active-equal-journal-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert(path.basename(directory).startsWith('meteora-active-equal-journal-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const journal = new Journal(path.join(directory, 'state.json'), address(1), address(2));
  const state = { ...journal.load(), positionAddress: address(3), walletFundingActivated: true };
  const packet = (width = 5) => {
    const target = centeredActiveEqualRangeForSource({ activeBin: 10, width, sourceMinBinId: 4, sourceMaxBinId: 8 });
    return { kind: 'rebalance', signature, blockhash: address(4), lastValidBlockHeight: 100,
      positionAddress: address(3), stepIndex: 0, totalSteps: 1, side: 'BOTH', walletFundingActivated: true,
      minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: target.fundedBinIds,
      previousMinBinId: 4, previousMaxBinId: 8, previousFundedBinIds: [4, 5, 6, 7, 8],
      activeModeId: randomUUID(), activeModeRevision: 2, activeModePortfolioFingerprint: 'a'.repeat(64),
      activeEqual: true, activeWidth: width, activeAction: width === 5 ? 'recenter' : 'resize', activeConversionPolicy: 'full',
      strategyVersion: 5, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center',
      sourceActiveBin: 10, expectedActiveBin: 10, claimsFees: false };
  };
  const write = changes => fs.writeFileSync(journal.file, JSON.stringify({ ...state, ...changes }));
  return { journal, state, packet, write };
}

test('Active equal pending packets recover every exact normal width including one through four', t => {
  const f = fixture(t);
  for (const width of NORMAL_BIN_WIDTHS) {
    const pending = f.packet(width); f.write({ pending });
    assert.deepEqual(f.journal.load().pending, pending);
  }
});

test('Active equality rejects partial, Edge-mixed and full-range-internal recenter authorization', t => {
  const f = fixture(t);
  for (const change of [{ activeEqual: undefined }, { activeEqual: false }, { activeWidth: undefined }, { activeWidth: 6 },
    { activeAction: 'slide_up' }, { activeConversionPolicy: undefined }, { strategyVersion: 4 }, { movement: 'one-bin' },
    { targetPolicy: 'source-center' }, { activeModeId: undefined }, { activeModeRevision: 0 },
    { activeModePortfolioFingerprint: undefined }, { edgeEqual: true }, { edgeModeId: randomUUID() }, { edgeWidth: 5 },
    { conversionPolicy: 'full' }, { edgeFollow: true }, { claimsFees: undefined }, { sourceActiveBin: 8 },
    { expectedActiveBin: 11 }, { totalSteps: 2 }, { compoundOnly: true },
    { manualActive: true }, { manualActive: false }, { manualActiveRequestId: randomUUID() }, { manualActiveExpiresAtMs: 1000 },
    { fundedBinIds: [8, 9, 10, 11] }, { previousFundedBinIds: [4, 6, 5, 7, 8] }]) {
    f.write({ pending: { ...f.packet(), ...change } });
    assert.throws(() => f.journal.load(), /invalid .*metadata/, JSON.stringify(change));
  }
});

test('Active equal claims keep the existing window even at its first or last bin', t => {
  const f = fixture(t);
  for (const active of [8, 12]) {
    const pending = { ...f.packet(), activeAction: 'compound_equal', claimsFees: true, sourceActiveBin: active,
      expectedActiveBin: active, previousMinBinId: 8, previousMaxBinId: 12, previousFundedBinIds: [8, 9, 10, 11, 12] };
    f.write({ pending }); assert.deepEqual(f.journal.load().pending, pending);
    for (const change of [{ claimsFees: false }, { sourceActiveBin: 13 }, { expectedActiveBin: 13 },
      { minBinId: 7, maxBinId: 11, fundedBinIds: [7, 8, 9, 10, 11] }]) {
      f.write({ pending: { ...pending, ...change } }); assert.throws(() => f.journal.load(), /invalid .*metadata/);
    }
  }
});

test('historical Active receipts and pending packets stay readable without being relabeled', t => {
  const f = fixture(t), pending = f.packet();
  for (const field of ['activeEqual', 'activeWidth', 'activeAction', 'activeConversionPolicy', 'strategyVersion', 'distribution', 'movement', 'targetPolicy', 'sourceActiveBin', 'expectedActiveBin', 'claimsFees']) delete pending[field];
  const receipt = { modeId: pending.activeModeId, revision: 1, portfolioFingerprint: 'a'.repeat(64), signature, at: '2026-11-19T20:00:00.000Z' };
  f.write({ pending, lastActiveFollow: receipt });
  assert.deepEqual(f.journal.load().pending, pending); assert.deepEqual(f.journal.load().lastActiveFollow, receipt);
  const equalReceipt = { ...receipt, activeEqual: true, activeWidth: 5, activeAction: 'recenter', activeConversionPolicy: 'full',
    strategyVersion: 5, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center' };
  f.write({ pending: null, lastActiveFollow: equalReceipt }); assert.deepEqual(f.journal.load().lastActiveFollow, equalReceipt);
  f.write({ pending: null, lastActiveFollow: { ...equalReceipt, activeWidth: 6 } }); assert.throws(() => f.journal.load(), /active receipt metadata/);
});
