import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { randomUUID } from 'node:crypto';
import { Journal } from '../src/journal.mjs';
import { EDGE_BIN_COUNTS, centeredEdgeRange, centeredEdgeRangeForSource } from '../src/edge-range.mjs';

const address = value => new PublicKey(new Uint8Array(32).fill(value)).toBase58();
const signature = bs58.encode(new Uint8Array(64).fill(4));
const ids = (width, lower = -100) => Array.from({ length: width }, (_, index) => lower + index);
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-edge-journal-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-edge-journal-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const journal = new Journal(path.join(directory, 'state.json'), address(1), address(2));
  const state = { ...journal.load(), positionAddress: address(3), walletFundingActivated: true };
  const base = width => ({ kind: 'rebalance', signature, blockhash: address(4), lastValidBlockHeight: 100,
    positionAddress: address(3), stepIndex: 0, totalSteps: 1, side: 'BOTH', walletFundingActivated: true,
    minBinId: -100, maxBinId: -101 + width, fundedBinIds: ids(width),
    previousMinBinId: -100, previousMaxBinId: -98, previousFundedBinIds: [-100, -99, -98],
    edgeModeId: randomUUID(), edgeModeRevision: 1, edgeModePortfolioFingerprint: 'a'.repeat(64),
    edgeWidth: width, conversionPolicy: 'full' });
  const write = changes => fs.writeFileSync(journal.file, JSON.stringify({ ...state, ...changes }));
  return { journal, state, base, write };
}

test('only fully bound atomic edge packets permit dense widths through one hundred bins', t => {
  const f = fixture(t);
  for (const width of EDGE_BIN_COUNTS) for (const side of ['X', 'Y', 'BOTH']) {
    const pending = { ...f.base(width), side };
    f.write({ pending });
    assert.deepEqual(f.journal.load().pending, pending);
  }
});

test('every partial or mixed edge authorization is rejected before wide recovery', t => {
  const f = fixture(t), base = f.base(20);
  const changes = [
    { edgeModeId: undefined }, { edgeModeId: 'invalid' }, { edgeModeRevision: undefined }, { edgeModeRevision: 0 },
    { edgeModePortfolioFingerprint: undefined }, { edgeModePortfolioFingerprint: 'b'.repeat(63) },
    { edgeWidth: undefined }, { edgeWidth: 15 }, { edgeWidth: 101 }, { conversionPolicy: undefined }, { conversionPolicy: 'none' },
    { kind: 'close' }, { kind: 'create' }, { walletFundingActivated: false }, { walletFundingActivated: undefined },
    { side: 'SOL' }, { side: 'USDC' }, { totalSteps: 2 }, { stepIndex: 1, totalSteps: 2 },
    { activeModeId: randomUUID() }, { activeModeRevision: 1 }, { activeModePortfolioFingerprint: 'a'.repeat(64) },
    { activeFollow: true }, { manualActiveRequestId: randomUUID(), manualActiveExpiresAtMs: Date.now() + 30000 },
    { manualActiveExpiresAtMs: Date.now() + 30000 }, { previousFundedBinIds: undefined },
  ];
  for (const change of changes) {
    f.write({ pending: { ...base, ...change } });
    assert.throws(() => f.journal.load(), /invalid .*metadata/, JSON.stringify(change));
  }
  for (const field of ['edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'conversionPolicy']) {
    const pending = f.base(20);
    for (const key of ['edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'conversionPolicy']) delete pending[key];
    pending[field] = base[field];
    f.write({ pending }); assert.throws(() => f.journal.load(), /invalid .*metadata/, field);
  }
});

test('edge layouts require exactly their selected number of sorted dense bins', t => {
  const f = fixture(t), base = f.base(20);
  for (const change of [
    { fundedBinIds: ids(19) }, { fundedBinIds: ids(21) }, { fundedBinIds: [...ids(19), -82] },
    { fundedBinIds: [-100, -98, ...ids(18, -97)] }, { fundedBinIds: [...ids(20)].reverse() },
    { minBinId: -101 }, { maxBinId: -80 }, { edgeWidth: 25 },
  ]) {
    f.write({ pending: { ...base, ...change } });
    assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
});

test('edge recovery retains original manual layouts through a five-hundred-twelve-bin span', t => {
  const f = fixture(t), base = f.base(100);
  for (const previous of [ids(512), [-100, -99, 100, 411], ids(100)]) {
    const pending = { ...base, previousMinBinId: previous[0], previousMaxBinId: previous.at(-1), previousFundedBinIds: previous };
    f.write({ pending }); assert.deepEqual(f.journal.load().pending.previousFundedBinIds, previous);
  }
  for (const previous of [ids(513), [-100, 412], [-100, -99, -99], [-99, -100]]) {
    f.write({ pending: { ...base, previousMinBinId: Math.min(...previous), previousMaxBinId: Math.max(...previous), previousFundedBinIds: previous } });
    assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
});

test('wide fee-only edge claims preserve the exact prior funded layout and atomic signature', t => {
  const f = fixture(t), pending = f.base(20);
  Object.assign(pending, { compoundOnly: true, previousMinBinId: pending.minBinId, previousMaxBinId: pending.maxBinId,
    previousFundedBinIds: [...pending.fundedBinIds] });
  f.write({ pending }); assert.deepEqual(f.journal.load().pending, pending);
  for (const change of [{ previousFundedBinIds: ids(19) }, { previousMinBinId: -101 }, { previousMaxBinId: -80 },
    { compoundOnly: false }, { totalSteps: 2 }, { stepIndex: 1 }, { manualActiveRequestId: randomUUID() }]) {
    f.write({ pending: { ...pending, ...change } }); assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
});

function equalPending(base, action = 'resize') {
  const lower = action === 'slide_up' ? base.minBinId - 1 : action === 'slide_down' ? base.minBinId + 1 : base.minBinId;
  const previous = action === 'resize' ? base.previousFundedBinIds : ids(base.edgeWidth, lower);
  return { ...base, strategyVersion: 2, distribution: 'equal-value', movement: 'one-bin', edgeEqual: true,
    edgeAction: action, sourceActiveBin: action === 'slide_up' ? previous.at(-1) : action === 'slide_down' ? previous[0] : base.minBinId + Math.floor((base.edgeWidth - 1) / 2),
    expectedActiveBin: base.minBinId + Math.floor((base.edgeWidth - 1) / 2), claimsFees: action === 'compound_equal',
    previousMinBinId: previous[0], previousMaxBinId: previous.at(-1), previousFundedBinIds: previous };
}

test('version-two edge recovery preserves exact one-bin slides, centered resize and same-window equal fee rebuilds', t => {
  const f = fixture(t);
  for (const edgeAction of ['slide_up', 'slide_down', 'resize', 'compound_equal']) {
    const pending = equalPending(f.base(20), edgeAction);
    f.write({ pending }); assert.deepEqual(f.journal.load().pending, pending);
  }
  const catchup = { ...equalPending(f.base(20), 'slide_up'), sourceActiveBin: 100, expectedActiveBin: 101 };
  f.write({ pending: catchup }); assert.deepEqual(f.journal.load().pending, catchup);
});

test('version-two edge packets reject partial semantics, wrong transitions, fee-only flags and unbound active guards', t => {
  const f = fixture(t), base = equalPending(f.base(20), 'compound_equal');
  for (const change of [{ strategyVersion: undefined }, { strategyVersion: 1 }, { strategyVersion: 3 },
    { distribution: undefined }, { distribution: 'spot' }, { movement: undefined }, { movement: 'recenter' },
    { edgeEqual: undefined }, { edgeEqual: false }, { edgeAction: undefined }, { edgeAction: 'hold' },
    { compoundOnly: true }, { compoundOnly: false }, { claimsFees: undefined }, { claimsFees: false },
    { sourceActiveBin: undefined }, { sourceActiveBin: -100 }, { expectedActiveBin: undefined }, { expectedActiveBin: 100 }]) {
    f.write({ pending: { ...base, ...change } }); assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
  for (const action of ['slide_up', 'slide_down']) {
    const slide = equalPending(f.base(20), action);
    for (const change of [{ sourceActiveBin: -91 }, { previousMinBinId: slide.previousMinBinId + 1 },
      { edgeAction: 'compound_equal' }, { previousFundedBinIds: ids(19, slide.previousMinBinId) }]) {
      f.write({ pending: { ...slide, ...change } }); assert.throws(() => f.journal.load(), /invalid .*metadata/);
    }
  }
});

test('version-two edge receipts retain complete policy semantics while old receipts remain loadable', t => {
  const f = fixture(t), base = { modeId: randomUUID(), revision: 3, portfolioFingerprint: 'a'.repeat(64), width: 20,
    signature, at: new Date().toISOString(), strategyVersion: 2, distribution: 'equal-value', movement: 'one-bin', edgeAction: 'compound_equal' };
  f.write({ lastEdgeFollow: base }); assert.deepEqual(f.journal.load().lastEdgeFollow, base);
  for (const change of [{ strategyVersion: undefined }, { strategyVersion: 1 }, { distribution: undefined },
    { movement: 'recenter' }, { edgeAction: undefined }, { edgeAction: 'hold' }]) {
    f.write({ lastEdgeFollow: { ...base, ...change } }); assert.throws(() => f.journal.load(), /invalid edge-follow receipt/);
  }
});

function recenterPending(base, { activeBin = base.minBinId, expectedActiveBin = activeBin, action = 'recenter', compoundFees = false } = {}) {
  const previous = action === 'resize' ? base.previousFundedBinIds : [...base.fundedBinIds];
  const target = action === 'compound_equal' ? base : centeredEdgeRange({ activeBin, width: base.edgeWidth });
  return { ...base, minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: [...target.fundedBinIds],
    previousMinBinId: previous[0], previousMaxBinId: previous.at(-1), previousFundedBinIds: previous,
    strategyVersion: 3, distribution: 'equal-value', movement: 'recenter', edgeEqual: true,
    edgeAction: action, sourceActiveBin: activeBin, expectedActiveBin, claimsFees: action === 'compound_equal' || compoundFees };
}

test('version-three recovery binds full recenter to an actual outer-edge or outside-price source and centered final price', t => {
  const f = fixture(t);
  for (const width of EDGE_BIN_COUNTS) {
    const base = f.base(width), edge = Math.ceil(width / 5);
    for (const activeBin of [base.minBinId + edge - 1, base.maxBinId - edge + 1, -10000, 10000]) {
      for (const compoundFees of [false, true]) {
        const pending = recenterPending(base, { activeBin, compoundFees });
        f.write({ pending }); assert.deepEqual(f.journal.load().pending, pending);
      }
    }
    const resized = recenterPending(base, { activeBin: 123, action: 'resize' });
    f.write({ pending: resized }); assert.deepEqual(f.journal.load().pending, resized);
    const compound = recenterPending(base, { activeBin: base.minBinId + edge, action: 'compound_equal' });
    f.write({ pending: compound }); assert.deepEqual(f.journal.load().pending, compound);
  }
  const even = recenterPending(f.base(30), { activeBin: -95, expectedActiveBin: -94 });
  f.write({ pending: even }); assert.deepEqual(f.journal.load().pending, even, 'either central bin is closest possible for an even width');
});

test('version-three recovery rejects mixed old policies, merely-inner final bins and invalid recenter transitions', t => {
  const f = fixture(t), base = recenterPending(f.base(30), { activeBin: -95 });
  for (const changes of [{ strategyVersion: 2 }, { movement: 'one-bin' }, { edgeAction: 'slide_down' },
    { edgeAction: 'slide_up' }, { expectedActiveBin: -93 }, { sourceActiveBin: -94 },
    { previousFundedBinIds: ids(29) }, { previousMinBinId: -101 }, { claimsFees: undefined },
    { edgeAction: 'compound_equal' }, { edgeAction: 'resize' }]) {
    f.write({ pending: { ...base, ...changes } }); assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
  const inner = recenterPending(f.base(30), { activeBin: -94 });
  f.write({ pending: inner }); assert.throws(() => f.journal.load(), /window transition/);
  const notSourceCentered = { ...base, minBinId: base.minBinId - 2, maxBinId: base.maxBinId - 2,
    fundedBinIds: base.fundedBinIds.map(id => id - 2), expectedActiveBin: -96 };
  f.write({ pending: notSourceCentered }); assert.throws(() => f.journal.load(), /window transition/,
    'a centered final price cannot rescue an off-center source target');
  const odd = recenterPending(f.base(5), { activeBin: -100, expectedActiveBin: -99 });
  f.write({ pending: odd }); assert.throws(() => f.journal.load(), /equal-value edge metadata/);
});

test('signed version-three recovery accepts both source-centered even orientations without relabeling the packet', t => {
  const f = fixture(t);
  for (const action of ['recenter', 'resize']) {
    for (const activeBin of action === 'resize' ? [123] : [-95, -76]) {
      const lowerMiddle = recenterPending(f.base(30), { activeBin, action });
      for (const orientationShift of [0, -1]) {
        const oriented = { ...lowerMiddle,
          minBinId: lowerMiddle.minBinId + orientationShift,
          maxBinId: lowerMiddle.maxBinId + orientationShift,
          fundedBinIds: lowerMiddle.fundedBinIds.map(id => id + orientationShift) };
        for (const expectedActiveBin of [activeBin + orientationShift, activeBin + orientationShift + 1]) {
          const pending = { ...oriented, expectedActiveBin };
          f.write({ pending });
          assert.deepEqual(f.journal.load().pending, pending, 'the original signed source, target and final price are preserved exactly');
        }
      }
    }
  }
});

test('source-centered recovery still rejects bad widths, shifted odd targets and altered historical-v2 resizing', t => {
  const f = fixture(t);
  const even = recenterPending(f.base(30), { activeBin: -95 });
  f.write({ pending: { ...even, maxBinId: even.maxBinId + 1, fundedBinIds: [...even.fundedBinIds, even.maxBinId + 1] } });
  assert.throws(() => f.journal.load(), /invalid .*metadata/);
  const odd = recenterPending(f.base(5), { activeBin: -100 });
  const shiftedOdd = { ...odd, minBinId: odd.minBinId - 1, maxBinId: odd.maxBinId - 1,
    fundedBinIds: odd.fundedBinIds.map(id => id - 1), expectedActiveBin: -101 };
  f.write({ pending: shiftedOdd }); assert.throws(() => f.journal.load(), /window transition/);
  const historical = equalPending(f.base(20), 'resize');
  const alternateHistorical = { ...historical, minBinId: historical.minBinId - 1, maxBinId: historical.maxBinId - 1,
    fundedBinIds: historical.fundedBinIds.map(id => id - 1) };
  f.write({ pending: alternateHistorical }); assert.throws(() => f.journal.load(), /window transition/,
    'historical version-two policy remains exactly one-bin / original resize semantics');
});

test('version-three receipts persist the new policy without relabeling historical one-bin actions', t => {
  const f = fixture(t), base = { modeId: randomUUID(), revision: 1, portfolioFingerprint: 'a'.repeat(64), width: 30,
    signature, at: new Date().toISOString(), strategyVersion: 3, distribution: 'equal-value', movement: 'recenter', edgeAction: 'recenter' };
  for (const edgeAction of ['recenter', 'resize', 'compound_equal']) {
    const receipt = { ...base, edgeAction }; f.write({ lastEdgeFollow: receipt }); assert.deepEqual(f.journal.load().lastEdgeFollow, receipt);
  }
  for (const changes of [{ strategyVersion: 2 }, { movement: 'one-bin' }, { edgeAction: 'slide_up' }, { edgeAction: 'slide_down' }]) {
    f.write({ lastEdgeFollow: { ...base, ...changes } }); assert.throws(() => f.journal.load(), /invalid edge-follow receipt/);
  }
});

function postSwapPending(base, { activeBin = base.minBinId, expectedActiveBin = activeBin + 1, action = 'recenter', compoundFees = false } = {}) {
  const previous = action === 'resize' ? [...base.previousFundedBinIds] : [...base.fundedBinIds];
  const target = action === 'compound_equal' ? base : centeredEdgeRangeForSource({ activeBin: expectedActiveBin, width: base.edgeWidth,
    sourceMinBinId: previous[0], sourceMaxBinId: previous.at(-1) });
  return { ...base, minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: [...target.fundedBinIds],
    previousMinBinId: previous[0], previousMaxBinId: previous.at(-1), previousFundedBinIds: previous,
    strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center', edgeEqual: true,
    edgeAction: action, sourceActiveBin: activeBin, expectedActiveBin, claimsFees: action === 'compound_equal' || compoundFees };
}

test('version-four recovery preserves a final-price-centered packet even when the source price is no longer centered', t => {
  const f = fixture(t);
  for (const width of EDGE_BIN_COUNTS) {
    const base = f.base(width), edge = Math.ceil(width / 5);
    for (const activeBin of [base.minBinId + edge - 1, base.maxBinId - edge + 1, -10000, 10000]) {
      for (const delta of [-3, -1, 1, 3]) for (const compoundFees of [false, true]) {
        const pending = postSwapPending(base, { activeBin, expectedActiveBin: activeBin + delta, compoundFees });
        f.write({ pending }); assert.deepEqual(f.journal.load().pending, pending);
      }
    }
    const resized = postSwapPending(base, { activeBin: 123, expectedActiveBin: 124, action: 'resize' });
    f.write({ pending: resized }); assert.deepEqual(f.journal.load().pending, resized);
    const compound = postSwapPending(base, { activeBin: base.minBinId + edge, expectedActiveBin: base.minBinId + edge + 1, action: 'compound_equal' });
    f.write({ pending: compound }); assert.deepEqual(f.journal.load().pending, compound);
  }
  const odd = postSwapPending(f.base(5), { activeBin: -96, expectedActiveBin: -95 });
  assert.equal(odd.fundedBinIds[2], -95); assert.notEqual(odd.fundedBinIds[2], odd.sourceActiveBin);
  f.write({ pending: odd }); assert.deepEqual(f.journal.load().pending, odd);
});

test('version-four recovery rejects mixed policies, untriggered sources and off-center final targets', t => {
  const f = fixture(t), base = postSwapPending(f.base(5), { activeBin: -96, expectedActiveBin: -95 });
  for (const changes of [{ targetPolicy: undefined }, { targetPolicy: 'source-center' }, { strategyVersion: 3 },
    { movement: 'one-bin' }, { edgeAction: 'slide_up' }, { expectedActiveBin: -94 },
    { sourceActiveBin: -98 }, { previousFundedBinIds: ids(4) }, { claimsFees: undefined },
    { edgeAction: 'resize' }, { edgeAction: 'compound_equal' }]) {
    f.write({ pending: { ...base, ...changes } }); assert.throws(() => f.journal.load(), /invalid .*metadata/);
  }
  const sourceTarget = centeredEdgeRange({ activeBin: base.sourceActiveBin, width: 5 });
  f.write({ pending: { ...base, minBinId: sourceTarget.minBinId, maxBinId: sourceTarget.maxBinId, fundedBinIds: sourceTarget.fundedBinIds } });
  assert.throws(() => f.journal.load(), /equal-value edge metadata/, 'the old source-centered target cannot authorize an off-center final price');
  const compound = postSwapPending(f.base(30), { activeBin: -94, expectedActiveBin: -93, action: 'compound_equal' });
  f.write({ pending: { ...compound, minBinId: compound.minBinId + 1, maxBinId: compound.maxBinId + 1,
    fundedBinIds: compound.fundedBinIds.map(id => id + 1) } });
  assert.throws(() => f.journal.load(), /window transition/, 'fee compounding cannot silently recenter its window');
});

test('version-four receipts persist target policy without relabeling historical v2 or v3 receipts', t => {
  const f = fixture(t), base = { modeId: randomUUID(), revision: 1, portfolioFingerprint: 'a'.repeat(64), width: 5,
    signature, at: new Date().toISOString(), strategyVersion: 4, distribution: 'equal-value', movement: 'recenter',
    targetPolicy: 'post-swap-center', edgeAction: 'recenter' };
  for (const edgeAction of ['recenter', 'resize', 'compound_equal']) {
    const receipt = { ...base, edgeAction }; f.write({ lastEdgeFollow: receipt }); assert.deepEqual(f.journal.load().lastEdgeFollow, receipt);
  }
  for (const changes of [{ targetPolicy: undefined }, { targetPolicy: 'source-center' }, { strategyVersion: 3 },
    { strategyVersion: 2 }, { movement: 'one-bin' }, { edgeAction: 'hold' }]) {
    f.write({ lastEdgeFollow: { ...base, ...changes } }); assert.throws(() => f.journal.load(), /invalid edge-follow receipt/);
  }
  const legacy = { ...base, strategyVersion: 3 }; delete legacy.targetPolicy;
  f.write({ lastEdgeFollow: legacy }); assert.deepEqual(f.journal.load().lastEdgeFollow, legacy);
  f.write({ lastEdgeFollow: { ...legacy, targetPolicy: 'post-swap-center' } }); assert.throws(() => f.journal.load(), /invalid edge-follow receipt/);
});

test('edge receipts validate mode binding, width, signature and timestamp while preserving ordinary limits', t => {
  const f = fixture(t);
  const receipt = { modeId: randomUUID(), revision: 1, portfolioFingerprint: 'a'.repeat(64), width: 20, signature, at: new Date().toISOString() };
  f.write({ lastEdgeFollow: receipt }); assert.deepEqual(f.journal.load().lastEdgeFollow, receipt);
  for (const change of [{ modeId: 'bad' }, { revision: 0 }, { portfolioFingerprint: 'bad' }, { width: 16 }, { width: 101 }, { signature: 'bad' }, { at: 'bad' }]) {
    f.write({ lastEdgeFollow: { ...receipt, ...change } }); assert.throws(() => f.journal.load(), /invalid edge-follow receipt metadata/);
  }
  const wide = f.base(20);
  for (const field of ['edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'conversionPolicy']) delete wide[field];
  wide.activeModeId = randomUUID(); wide.activeModeRevision = 1; wide.activeModePortfolioFingerprint = 'b'.repeat(64);
  f.write({ pending: wide }); assert.deepEqual(f.journal.load().pending, wide, 'ordinary active recovery now accepts a selected twenty-bin range');
  const ordinary = { ...wide, minBinId: -100, maxBinId: -98, fundedBinIds: [-100, -99, -98], side: 'X' };
  f.write({ pending: ordinary }); assert.deepEqual(f.journal.load().pending, ordinary);
});
