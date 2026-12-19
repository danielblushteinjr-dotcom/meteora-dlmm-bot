import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { EDGE_BIN_COUNTS, EDGE_BIN_WIDTHS, isEdgeBinWidth, edgeRangeWindow, centeredEdgeRange, centeredEdgeRangeForSource,
  edgeRangeDecision, edgeRangeReadiness, validateEdgeRangeAuthorization, planCenteredEdgeFunding, isCenteredEdgeRange, EDGE_STRATEGY } from '../src/edge-range.mjs';

test('edge mode offers every multiple of five from 5 through 100, including 15', () => {
  assert.deepEqual(EDGE_BIN_COUNTS, Array.from({ length: 20 }, (_, index) => 5 + index * 5));
  assert.equal(EDGE_BIN_WIDTHS, EDGE_BIN_COUNTS);
  for (const value of [0, 1, 2, 3, 4, 6, 14, 19, 101, '20', 20.5, NaN]) assert.equal(isEdgeBinWidth(value), false);
});

test('twenty bins rebalance at the firstfour and lastfour and hold only in the inner12', () => {
  const ids = Array.from({ length: 20 }, (_, index) => -10 + index);
  assert.deepEqual(edgeRangeWindow({ minBinId: -10, maxBinId: 9, width: 20 }), {
    minBinId: -10, maxBinId: 9, width: 20, edgeBins: 4,
    lowerEdgeMinBinId: -10, lowerEdgeMaxBinId: -7, innerMinBinId: -6, innerMaxBinId: 5,
    upperEdgeMinBinId: 6, upperEdgeMaxBinId: 9,
  });
  for (const activeBin of ids) {
    const decision = edgeRangeDecision({ activeBin, fundedBinIds: ids, width: 20 });
    const inner = activeBin >= -6 && activeBin <= 5;
    assert.equal(decision.rebalance, !inner);
    assert.equal(decision.reason, inner ? 'inner_range' : activeBin < -6 ? 'edge_low' : 'edge_high');
  }
  for (const activeBin of [-11, 10]) assert.equal(edgeRangeDecision({ activeBin, fundedBinIds: ids, width: 20 }).reason, 'out_of_range');
});

test('every configured width recenters into the middle and does not immediately trigger another rebalance', () => {
  for (const width of EDGE_BIN_COUNTS) for (const activeBin of [-1000, -1, 0, 1000]) {
    const target = centeredEdgeRange({ activeBin, width });
    assert.equal(target.fundedBinIds.length, width);
    assert.equal(target.maxBinId - target.minBinId + 1, width);
    assert.equal(isCenteredEdgeRange(target), true);
    assert(target.innerMinBinId <= activeBin && target.innerMaxBinId >= activeBin);
    assert.equal(edgeRangeDecision({ activeBin, fundedBinIds: target.fundedBinIds, width }).rebalance, false);
    assert.equal(edgeRangeDecision({ activeBin: target.minBinId, fundedBinIds: target.fundedBinIds, width }).reason, 'edge_low');
    assert.equal(edgeRangeDecision({ activeBin: target.maxBinId, fundedBinIds: target.fundedBinIds, width }).reason, 'edge_high');
  }
});

test('all supported edge widths prepare exactly one bin before each unchanged twenty-percent trigger', () => {
  for (const width of EDGE_BIN_COUNTS) for (const start of [-300, 0, 1000]) {
    const fundedBinIds = Array.from({ length: width }, (_, index) => start + index);
    const before = [...fundedBinIds], edgeBins = width / 5;
    const lowPrepare = start + edgeBins, highPrepare = start + width - edgeBins - 1;
    const expectedWindow = edgeRangeWindow({ minBinId: start, maxBinId: start + width - 1, width });
    for (let activeBin = start - 1; activeBin <= start + width; activeBin++) {
      const ready = edgeRangeReadiness({ activeBin, fundedBinIds, width });
      assert.deepEqual(ready.window, expectedWindow);
      const side = activeBin === lowPrepare ? 'low' : activeBin === highPrepare ? 'high' : null;
      const decision = edgeRangeDecision({ activeBin, fundedBinIds, width });
      if (side) {
        assert.deepEqual(ready, { prepare: true, reason: `approaching_edge_${side}`, side, prepareBinId: activeBin,
          triggerBinId: activeBin + (side === 'low' ? -1 : 1), window: expectedWindow });
        assert.equal(decision.rebalance, false, 'arming must not move the existing edge trigger');
        assert.equal(edgeRangeDecision({ activeBin: ready.triggerBinId, fundedBinIds, width }).rebalance, true);
      } else {
        assert.deepEqual(ready, { prepare: false, reason: decision.rebalance ? 'rebalance_due' : 'inner_range',
          side: null, prepareBinId: null, triggerBinId: null, window: expectedWindow });
      }
    }
    assert.deepEqual(fundedBinIds, before, 'readiness must not mutate the funded position');
  }
});

test('five, twenty and fifty bin readiness matches the displayed one-based boundary examples', () => {
  for (const [width, low, high, lowTrigger, highTrigger] of [[5, 2, 4, 1, 5], [20, 5, 16, 4, 17], [50, 11, 40, 10, 41]]) {
    const fundedBinIds = Array.from({ length: width }, (_, index) => index + 1);
    for (const [activeBin, side, triggerBinId] of [[low, 'low', lowTrigger], [high, 'high', highTrigger]]) {
      const ready = edgeRangeReadiness({ activeBin, fundedBinIds, width });
      assert.equal(ready.prepare, true); assert.equal(ready.side, side); assert.equal(ready.triggerBinId, triggerBinId);
    }
  }
  const fundedBinIds = [5, 4, 3, 2, 1];
  assert.equal(edgeRangeReadiness({ activeBin: 2, fundedBinIds }).triggerBinId, 1);
  assert.deepEqual(fundedBinIds, [5, 4, 3, 2, 1]);
});

test('readiness rejects malformed data and never warms wrong-width or sparse layouts', () => {
  for (const fundedBinIds of [[], [1, 2, 3], [1, 2, 3, 4, 6]]) {
    assert.deepEqual(edgeRangeReadiness({ activeBin: 2, fundedBinIds, width: 5 }), {
      prepare: false, reason: 'layout_mismatch', side: null, prepareBinId: null, triggerBinId: null, window: null,
    });
  }
  const good = { activeBin: 2, fundedBinIds: [1, 2, 3, 4, 5], width: 5 };
  for (const changes of [{ width: 1 }, { width: 6 }, { width: '5' }, { activeBin: NaN },
    { activeBin: Number.MAX_SAFE_INTEGER }, { fundedBinIds: null }, { fundedBinIds: [1, 2, 2, 4, 5] },
    { fundedBinIds: [1, 2, '3', 4, 5] }, { fundedBinIds: [1, 2, Infinity, 4, 5] }]) {
    assert.throws(() => edgeRangeReadiness({ ...good, ...changes }));
  }
});

test('final centering accepts one odd middle bin or either even middle bin, never merely an inner bin', () => {
  assert.deepEqual(EDGE_STRATEGY, { strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center' });
  const odd = centeredEdgeRange({ activeBin: 100, width: 5 });
  assert.equal(isCenteredEdgeRange(odd), true);
  assert.equal(isCenteredEdgeRange({ ...odd, activeBin: 99 }), false);
  const even = centeredEdgeRange({ activeBin: 100, width: 30 });
  assert.equal(even.minBinId, 86); assert.equal(even.maxBinId, 115);
  assert.equal(isCenteredEdgeRange(even), true);
  assert.equal(isCenteredEdgeRange({ ...even, activeBin: 101 }), true);
  for (const activeBin of [85, 92, 99, 102, 109, 116]) assert.equal(isCenteredEdgeRange({ ...even, activeBin }), false);
  assert.throws(() => isCenteredEdgeRange({ ...even, width: 20 }), /exactly/);
  assert.throws(() => isCenteredEdgeRange({ ...even, activeBin: NaN }), /safe/);
});

test('source-aware even centering accommodates one-bin movement toward either source edge', () => {
  for (const width of [5, 10, 30, 100]) {
    const sourceMinBinId = -300, sourceMaxBinId = sourceMinBinId + width - 1, edge = Math.ceil(width / 5);
    for (const [activeBin, direction] of [[sourceMinBinId + edge - 1, -1], [sourceMaxBinId - edge + 1, 1],
      [sourceMinBinId - 100000, -1], [sourceMaxBinId + 100000, 1]]) {
      const target = centeredEdgeRangeForSource({ activeBin, width, sourceMinBinId, sourceMaxBinId });
      const normal = centeredEdgeRange({ activeBin, width });
      const shift = width % 2 === 0 && direction === -1 ? -1 : 0;
      assert.equal(target.minBinId, normal.minBinId + shift);
      assert.equal(target.maxBinId, normal.maxBinId + shift);
      assert.equal(target.fundedBinIds.length, width);
      assert.equal(new Set(target.fundedBinIds).size, width);
      assert.equal(isCenteredEdgeRange(target), true);
      assert.equal(isCenteredEdgeRange({ ...target, activeBin: activeBin + direction }), width % 2 === 0);
      assert.equal(isCenteredEdgeRange({ ...target, activeBin: activeBin + direction * 2 }), false);
    }
  }
  const actual = centeredEdgeRangeForSource({ activeBin: -248, width: 10, sourceMinBinId: -249, sourceMaxBinId: -240 });
  assert.deepEqual([actual.minBinId, actual.maxBinId], [-253, -244]);
  assert.equal(isCenteredEdgeRange({ ...actual, activeBin: -249 }), true);
});

test('source centering preserves the default lower-middle API and uses exact safe midpoint comparisons', () => {
  const normal = centeredEdgeRange({ activeBin: 100, width: 30 });
  assert.deepEqual([normal.minBinId, normal.maxBinId], [86, 115]);
  const tie = centeredEdgeRangeForSource({ activeBin: 10, width: 10, sourceMinBinId: 0, sourceMaxBinId: 20 });
  assert.deepEqual(tie, centeredEdgeRange({ activeBin: 10, width: 10 }));
  const maximum = Number.MAX_SAFE_INTEGER;
  for (const [activeBin, shift] of [[maximum - 6, -1], [maximum - 5, 0]]) {
    const target = centeredEdgeRangeForSource({ activeBin, width: 10, sourceMinBinId: maximum - 10, sourceMaxBinId: maximum - 1 });
    const ordinary = centeredEdgeRange({ activeBin, width: 10 });
    assert.equal(target.minBinId, ordinary.minBinId + shift);
  }
});

test('source-aware centering rejects missing, malformed, reversed and overflowing bounds', () => {
  const good = { activeBin: 0, width: 10, sourceMinBinId: -5, sourceMaxBinId: 4 };
  for (const patch of [{ sourceMinBinId: undefined }, { sourceMaxBinId: undefined }, { sourceMinBinId: '0' },
    { sourceMaxBinId: NaN }, { sourceMinBinId: 1, sourceMaxBinId: 0 }, { activeBin: Infinity }, { width: 16 },
    { sourceMinBinId: Number.MIN_SAFE_INTEGER - 1 }, { activeBin: Number.MIN_SAFE_INTEGER }]) {
    assert.throws(() => centeredEdgeRangeForSource({ ...good, ...patch }));
  }
});

test('widthchanges and holes request a new exactrange; malformed or overflowing inputs fail', () => {
  assert.equal(edgeRangeDecision({ activeBin: 100, fundedBinIds: [99, 100, 101], width: 20 }).reason, 'layout_mismatch');
  assert.equal(edgeRangeDecision({ activeBin: 100, fundedBinIds: [98, 99, 100, 102, 103], width: 5 }).reason, 'layout_mismatch');
  assert.throws(() => edgeRangeDecision({ activeBin: 100, fundedBinIds: [99, 99], width: 5 }), /layout/);
  assert.throws(() => edgeRangeDecision({ activeBin: 100, fundedBinIds: [99, '100'], width: 5 }), /layout/);
  assert.throws(() => centeredEdgeRange({ activeBin: Number.MAX_SAFE_INTEGER, width: 20 }), /safe/);
  assert.throws(() => centeredEdgeRange({ activeBin: 0, width: 16 }), /Choose/);
  assert.throws(() => edgeRangeWindow({ minBinId: 1, maxBinId: 20, width: 5 }), /exactly/);
});

test('fullconversion permission binds mode generation, exact width, wallet, pool and position', () => {
  const binding = { owner: 'owner', poolAddress: 'pool', positionAddress: 'position' };
  const mode = { ...binding, enabled: true, id: randomUUID(), revision: 1, placement: 'edge-range',
    edgeBps: 2000, conversionPolicy: 'full', width: 20, updatedAtMs: Date.now(), portfolioFingerprint: 'a'.repeat(64),
    strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center' };
  assert.equal(validateEdgeRangeAuthorization(mode, binding), mode);
  for (const changes of [{ enabled: false }, { owner: 'other' }, { poolAddress: 'other' }, { positionAddress: 'other' },
    { width: 16 }, { conversionPolicy: 'none' }, { edgeBps: 1000 }, { placement: 'active-range' },
    { id: 'bad' }, { revision: 0 }, { portfolioFingerprint: 'bad' }, { updatedAtMs: 0 },
    { strategyVersion: undefined }, { strategyVersion: 1 }, { strategyVersion: 2 }, { strategyVersion: 3 },
    { targetPolicy: undefined }, { targetPolicy: 'source-center' }, { distribution: 'spot' }, { movement: 'one-bin' }]) {
    assert.throws(() => validateEdgeRangeAuthorization({ ...mode, ...changes }, binding), /authorization/);
  }
});

test('centered funding uses two disjoint Spot segments and preserves every own-asset raw unit', () => {
  for (const width of EDGE_BIN_COUNTS) for (const [xRaw, yRaw] of [[30000000n, 20000000n], [20000000n, 30000000n]]) {
    const plan = planCenteredEdgeFunding({ activeBin: -123, width, xRaw, yRaw, activePriceQ64: 1n << 64n });
    assert.equal(plan.side, 'BOTH'); assert.equal(plan.activeAsset, xRaw >= yRaw ? 'X' : 'Y');
    assert.equal(plan.deposits[0].side, 'Y'); assert.equal(plan.deposits[0].amountRaw, yRaw);
    assert.equal(plan.deposits[1].side, 'X'); assert.equal(plan.deposits[1].amountRaw, xRaw);
    const actualIds = plan.deposits.flatMap(deposit => Array.from({ length: deposit.maxBinId - deposit.minBinId + 1 },
      (_, index) => deposit.minBinId + index));
    assert.deepEqual(actualIds, plan.fundedBinIds); assert.equal(new Set(actualIds).size, width);
    assert.equal(plan.deposits[0].maxBinId + 1, plan.deposits[1].minBinId);
    assert.equal(plan.deposits.find(deposit => deposit.side === plan.activeAsset).minBinId <= -123, true);
    assert.equal(plan.deposits.find(deposit => deposit.side === plan.activeAsset).maxBinId >= -123, true);
  }
});

test('one-sided or dust-sized budgets wait instead of inventing a centered opposite-side deposit', () => {
  for (const [xRaw, yRaw] of [[0n, 1000000n], [1000000n, 0n], [1n, 1000000n], [1000000n, 1n]]) {
    assert.throws(() => planCenteredEdgeFunding({ activeBin: 0, width: 20, xRaw, yRaw, activePriceQ64: 1n << 64n }), { code: 'EDGE_WAIT' });
  }
  assert.throws(() => planCenteredEdgeFunding({ activeBin: 0, width: 20, xRaw: -1n, yRaw: 100n, activePriceQ64: 1n }), /unsigned/);
  assert.throws(() => planCenteredEdgeFunding({ activeBin: 0, width: 20, xRaw: 100n, yRaw: 100n, activePriceQ64: 0n }), /positive/);
});
