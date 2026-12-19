import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { Journal } from '../src/journal.mjs';
import { DEFAULT_POOL } from '../src/pool-config.mjs';

const address = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();
const signature = number => bs58.encode(new Uint8Array(64).fill(number));
const amounts = { feeXRaw: '123', feeYRaw: '176825125', solFeeUsdMicro: '12818456', totalFeeUsdMicro: '30913557' };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-compound-receipt-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('meteora-compound-receipt-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const journal = new Journal(path.join(directory, 'state.json'), address(1), address(2));
  const state = { ...journal.load(), positionAddress: address(3), walletFundingActivated: true };
  const common = { signature: signature(4), blockhash: address(4), lastValidBlockHeight: 100, kind: 'rebalance',
    positionAddress: address(3), stepIndex: 0, totalSteps: 1, side: 'BOTH', walletFundingActivated: true,
    minBinId: 8, maxBinId: 12, fundedBinIds: [8, 9, 10, 11, 12],
    previousMinBinId: 8, previousMaxBinId: 12, previousFundedBinIds: [8, 9, 10, 11, 12], claimsFees: true };
  const active = { ...common, activeModeId: randomUUID(), activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64),
    activeEqual: true, activeWidth: 5, activeAction: 'compound_equal', activeConversionPolicy: 'full',
    strategyVersion: 5, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center',
    sourceActiveBin: 8, expectedActiveBin: 8 };
  const edge = { ...common, edgeModeId: randomUUID(), edgeModeRevision: 1, edgeModePortfolioFingerprint: 'a'.repeat(64),
    edgeEqual: true, edgeWidth: 5, edgeAction: 'compound_equal', conversionPolicy: 'full',
    strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center',
    sourceActiveBin: 10, expectedActiveBin: 10 };
  const feeOnly = { ...common, compoundOnly: true };
  const final = { ...amounts, signature: signature(4), at: '2026-11-19T21:20:05.000Z' };
  const write = changes => fs.writeFileSync(journal.file, JSON.stringify({ ...state, ...changes }));
  return { journal, state, common, active, edge, feeOnly, final, write };
}

test('Active v6 recovery binds full-range exit direction and minimal post-swap edge while preserving fee windows', t => {
  const f = fixture(t);
  const shift = (up = true) => ({ ...f.active, strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge',
    activeAction: up ? 'shift_up' : 'shift_down', claimsFees: false,
    sourceActiveBin: up ? 13 : 7, expectedActiveBin: up ? 13 : 7,
    minBinId: up ? 9 : 7, maxBinId: up ? 13 : 11, fundedBinIds: up ? [9, 10, 11, 12, 13] : [7, 8, 9, 10, 11] });
  for (const up of [false, true]) {
    const pending = shift(up); f.write({ pending });
    assert.deepEqual(f.journal.load().pending, pending);
  }
  const resize = { ...shift(), activeAction: 'resize', sourceActiveBin: 9, expectedActiveBin: 9,
    minBinId: 8, maxBinId: 12, fundedBinIds: [8, 9, 10, 11, 12],
    previousMinBinId: 8, previousMaxBinId: 13, previousFundedBinIds: [8, 9, 10, 11, 12, 13] };
  f.write({ pending: resize }); assert.deepEqual(f.journal.load().pending, resize);
  const compound = { ...f.active, strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge' };
  f.write({ pending: { ...compound, compoundReceipt: amounts } });
  assert.deepEqual(f.journal.load().pending.compoundReceipt, amounts);
  for (const change of [{ sourceActiveBin: 12 }, { expectedActiveBin: 12 }, { activeAction: 'shift_down' },
    { minBinId: 11, maxBinId: 15, fundedBinIds: [11, 12, 13, 14, 15] },
    { strategyVersion: 5 }, { movement: 'recenter' }, { targetPolicy: 'post-swap-center' }]) {
    f.write({ pending: { ...shift(), ...change } });
    assert.throws(() => f.journal.load());
  }
  f.write({ pending: null, lastActiveFollow: { modeId: f.active.activeModeId, revision: 1,
    portfolioFingerprint: 'a'.repeat(64), signature: signature(4), at: f.final.at,
    activeEqual: true, strategyVersion: 6, activeWidth: 5, activeAction: 'shift_up',
    activeConversionPolicy: 'full', distribution: 'equal-value', movement: 'minimal-shift', targetPolicy: 'post-swap-edge' } });
  assert.equal(f.journal.load().lastActiveFollow.strategyVersion, 6);
});

test('tracked leftover capture retains exact stock, consumption and message binding across journal recovery', t => {
  const f = fixture(t);
  const capture = { version: 1, owner: address(1), pool: { ...DEFAULT_POOL, address: address(2) }, positionAddress: address(3),
    stateRevision: 0, creditXRaw: '5', creditYRaw: '7', usedXRaw: '2', usedYRaw: '3', messageHash: 'c'.repeat(64) };
  for (const packet of [f.active, f.edge]) {
    f.write({ pending: { ...packet, positionResidualCapture: capture } });
    assert.deepEqual(f.journal.load().pending.positionResidualCapture, capture);
  }
  for (const change of [{ owner: address(9) }, { positionAddress: address(9) }, { pool: DEFAULT_POOL },
    { stateRevision: -1 }, { usedXRaw: '6' }, { messageHash: 'not-a-message-hash' }, { usedYRaw: '-1' }, { extra: true }]) {
    f.write({ pending: { ...f.active, positionResidualCapture: { ...capture, ...change } } });
    assert.throws(() => f.journal.load());
  }
  f.write({ pending: { ...f.feeOnly, positionResidualCapture: capture } });
  assert.throws(() => f.journal.load(), /leftover/);
  f.write({ pending: null, lastLeftoverReinvestment: { xRaw: '2', yRaw: '3', signature: signature(4), at: f.final.at } });
  assert.equal(f.journal.load().lastLeftoverReinvestment.xRaw, '2');
  f.write({ pending: null, positionResiduals: { version: 1, owner: address(9), revision: 0, positions: {}, checkpoints: {} } });
  assert.throws(() => f.journal.load());
});

test('fee-compounding receipts survive recovery for exact Active, Edge and fee-only claims', t => {
  const f = fixture(t);
  for (const packet of [f.active, f.edge, f.feeOnly]) {
    const pending = { ...packet, compoundReceipt: { ...amounts } };
    f.write({ pending });
    assert.deepEqual(f.journal.load().pending, pending);
    f.write({ pending: null, lastCompound: f.final });
    assert.deepEqual(f.journal.load().lastCompound, f.final);
  }
});

test('historical claims without receipts and later nonclaim transactions remain readable', t => {
  const f = fixture(t);
  for (const pending of [f.active, f.edge, f.feeOnly, { ...f.common, compoundOnly: true, claimsFees: undefined }]) {
    f.write({ pending });
    assert.equal(f.journal.load().lastCompound, undefined);
    assert.equal(f.journal.load().pending.compoundReceipt, undefined);
  }
  const pending = { ...f.active, signature: signature(5), claimsFees: false, activeAction: 'recenter', sourceActiveBin: 7,
    expectedActiveBin: 10 };
  f.write({ pending, lastConfirmedSignature: signature(6), lastCompound: f.final });
  assert.deepEqual(f.journal.load().lastCompound, f.final, 'a later signature must not invalidate the previous completed compound');
});

test('compound receipt amounts require canonical bounded integers and coherent SOL valuation', t => {
  const f = fixture(t);
  const changes = [null, [], {}, { ...amounts, feeXRaw: 123 }, { ...amounts, feeYRaw: '-1' },
    { ...amounts, feeXRaw: '00' }, { ...amounts, feeXRaw: '01' }, { ...amounts, feeYRaw: '1.5' },
    { ...amounts, feeXRaw: ((1n << 64n)).toString() }, { ...amounts, feeYRaw: ((1n << 64n)).toString() },
    { ...amounts, feeXRaw: '0', feeYRaw: '0' }, { ...amounts, solFeeUsdMicro: '0' },
    { ...amounts, totalFeeUsdMicro: '12818455' }, { ...amounts, solFeeUsdMicro: null },
    { ...amounts, totalFeeUsdMicro: '1e9' }, { ...amounts, totalFeeUsdMicro: (1n << 128n).toString() },
    { ...amounts, feeXRaw: '9'.repeat(1000) }, { ...amounts, claimsFees: false }];
  for (const compoundReceipt of changes) {
    f.write({ pending: { ...f.feeOnly, compoundReceipt } });
    assert.throws(() => f.journal.load(), /pending fee-compounding receipt metadata/);
  }
  for (const field of Object.keys(amounts)) {
    const compoundReceipt = { ...amounts }; delete compoundReceipt[field];
    f.write({ pending: { ...f.feeOnly, compoundReceipt } });
    assert.throws(() => f.journal.load(), /pending fee-compounding receipt metadata/);
  }
  const maximum = { feeXRaw: ((1n << 64n) - 1n).toString(), feeYRaw: '0',
    solFeeUsdMicro: ((1n << 128n) - 1n).toString(), totalFeeUsdMicro: ((1n << 128n) - 1n).toString() };
  f.write({ pending: { ...f.feeOnly, compoundReceipt: maximum } });
  assert.deepEqual(f.journal.load().pending.compoundReceipt, maximum);
});

test('pending receipt cannot relabel a nonclaim, manual request, generic rebalance or historical Edge policy', t => {
  const f = fixture(t);
  const packets = [{ ...f.feeOnly, claimsFees: false }, { ...f.feeOnly, claimsFees: undefined },
    { ...f.feeOnly, manualActive: false }, { ...f.feeOnly, manualActive: true },
    { ...f.feeOnly, totalSteps: 2 }, { ...f.feeOnly, walletFundingActivated: false },
    { ...f.feeOnly, kind: 'close' }, { ...f.common, side: 'X', minBinId: 8, maxBinId: 8, fundedBinIds: [8] },
    { ...f.edge, strategyVersion: 3, targetPolicy: undefined },
    { ...f.feeOnly, compoundOnly: undefined, activeModeId: randomUUID(), activeModeRevision: 1,
      activeModePortfolioFingerprint: 'a'.repeat(64) }];
  for (const packet of packets) {
    f.write({ pending: { ...packet, compoundReceipt: { ...amounts } } });
    assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
});

test('completed compounding receipt is signature-bound and rejects partial or malformed metadata', t => {
  const f = fixture(t);
  for (const lastCompound of [null, [], {}, { ...f.final, signature: 'invalid' }, { ...f.final, signature: address(4) },
    { ...f.final, at: 'invalid' }, { ...f.final, at: 123 }, { ...f.final, at: 'a'.repeat(65) },
    { ...f.final, feeXRaw: '-1' }, { ...f.final, feeYRaw: 10 }, { ...f.final, claimsFees: false },
    { ...f.final, totalFeeUsdMicro: '0' }]) {
    f.write({ lastCompound });
    assert.throws(() => f.journal.load(), /fee-compounding receipt metadata/);
  }
  for (const field of Object.keys(f.final)) {
    const lastCompound = { ...f.final }; delete lastCompound[field]; f.write({ lastCompound });
    assert.throws(() => f.journal.load(), /fee-compounding receipt metadata/);
  }
});
