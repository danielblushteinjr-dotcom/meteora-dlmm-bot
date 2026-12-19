import test from 'node:test';
import assert from 'node:assert/strict';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import {
  MIN_RESERVE_LAMPORTS,
  DEFAULT_RESERVE_LAMPORTS,
  targetRange,
  decideAction,
  assertReserve,
  deployableSol,
} from '../src/strategy.mjs';

const position = (minBinId = 101, maxBinId = 103) => ({ minBinId, maxBinId, hasLiquidity: true });

test('canonical X asks and Y bids retain their names across full conversions and range moves', () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    assert.deepEqual(targetRange(10, 'X', width), { minBinId: 11, maxBinId: 10 + width });
    assert.deepEqual(targetRange(10, 'Y', width), { minBinId: 10 - width, maxBinId: 9 });
  }
  assert.equal(decideAction({ activeBin: 99, position: position(), startingSide: 'Y' }).side, 'X');
  assert.equal(decideAction({ activeBin: 105, position: position(), startingSide: 'X' }).side, 'Y');
  assert.equal(decideAction({ activeBin: 104, position: position(), startingSide: 'X' }).type, 'hold');
  assert.equal(decideAction({ activeBin: 102, position: position(), startingSide: 'X' }).reason, 'active_inside_range');
});

test('SOL asks and USDC bids support every selected width while excluding active', () => {
  assert.deepEqual(targetRange(100, 'SOL'), { minBinId: 101, maxBinId: 103 });
  assert.deepEqual(targetRange(100, 'USDC'), { minBinId: 97, maxBinId: 99 });
  assert.deepEqual(targetRange(-100, 'SOL', 4), { minBinId: -99, maxBinId: -96 });
  assert.deepEqual(targetRange(-100, 'USDC', 4), { minBinId: -104, maxBinId: -101 });
  for (const width of NORMAL_BIN_WIDTHS) {
    assert.deepEqual(targetRange(0, 'SOL', width), { minBinId: 1, maxBinId: width });
    assert.deepEqual(targetRange(0, 'USDC', width), { minBinId: -width, maxBinId: -1 });
  }
});

test('creates the requested one-sided starting range when no position exists', () => {
  assert.deepEqual(decideAction({ activeBin: 100, startingSide: 'SOL' }), {
    type: 'create', side: 'SOL', minBinId: 101, maxBinId: 103, reason: 'no_position',
  });
  assert.deepEqual(decideAction({ activeBin: 100, startingSide: 'USDC', width: 4 }), {
    type: 'create', side: 'USDC', minBinId: 96, maxBinId: 99, reason: 'no_position',
  });
});

test('holds at both funded endpoints and during partial conversions inside', () => {
  for (const activeBin of [101, 102, 103]) {
    assert.deepEqual(decideAction({ activeBin, position: position() }), {
      type: 'hold', reason: 'active_inside_range',
    });
  }
});

test('does not chase a newly created SOL position that is already adjacent', () => {
  assert.deepEqual(decideAction({ activeBin: 100, position: position() }), {
    type: 'hold', side: 'SOL', minBinId: 101, maxBinId: 103, reason: 'already_adjacent',
  });
});

test('full conversion and just crossing the far edge causes no unnecessary move', () => {
  assert.deepEqual(decideAction({ activeBin: 104, position: position() }), {
    type: 'hold', side: 'USDC', minBinId: 101, maxBinId: 103, reason: 'already_adjacent',
  });
  assert.deepEqual(decideAction({ activeBin: 96, position: position(97, 99), startingSide: 'USDC' }), {
    type: 'hold', side: 'SOL', minBinId: 97, maxBinId: 99, reason: 'already_adjacent',
  });
});

test('chases price away downward with SOL while preserving range width', () => {
  assert.deepEqual(decideAction({ activeBin: 99, position: position() }), {
    type: 'rebalance', side: 'SOL', minBinId: 100, maxBinId: 102, reason: 'range_not_adjacent',
  });
});

test('chases price away upward with USDC after conversion, including skipped bins', () => {
  assert.deepEqual(decideAction({ activeBin: 110, position: position() }), {
    type: 'rebalance', side: 'USDC', minBinId: 107, maxBinId: 109, reason: 'range_not_adjacent',
  });
});

test('honors the selected recreate policy only when a move is needed', () => {
  assert.equal(decideAction({ activeBin: 105, position: position(), executionMode: 'recreate' }).type, 'recreate');
  assert.equal(decideAction({ activeBin: 104, position: position(), executionMode: 'recreate' }).type, 'hold');
  assert.deepEqual(decideAction({ activeBin: 110, position: position(101, 104), width: 4 }), {
    type: 'rebalance', side: 'USDC', minBinId: 106, maxBinId: 109, reason: 'range_not_adjacent',
  });
});

test('an empty position requests creation and leaves cleanup to the runtime', () => {
  assert.deepEqual(decideAction({ activeBin: 100, position: { ...position(), hasLiquidity: false } }), {
    type: 'create', side: 'SOL', minBinId: 101, maxBinId: 103, reason: 'empty_position',
  });
});

test('rejects malformed ranges, unsupported widths and asset/mode typos', () => {
  for (const width of [0, -1, 6, 3.5, '3', true, 3n]) assert.throws(() => targetRange(100, 'SOL', width));
  assert.throws(() => targetRange(100, 'USD'), /SOL or USDC/);
  assert.throws(() => targetRange('100', 'SOL'), /safe integer/);
  assert.throws(() => targetRange(Number.MAX_SAFE_INTEGER, 'SOL'), /safe integer/);
  assert.throws(() => decideAction({ activeBin: 100, executionMode: 'swap' }), /executionMode/);
  assert.throws(() => decideAction({ activeBin: 100, position: position(103, 101) }), /lower bin/);
  assert.throws(() => decideAction({ activeBin: 100, position: { minBinId: 101, maxBinId: 103 } }), /hasLiquidity/);
});

test('reserve permits exactly the floor after both debits and fees', () => {
  assert.equal(assertReserve({
    balanceLamports: 600_000_000n,
    maxDebitLamports: 99_995_000n,
    feeLamports: 5_000n,
  }), DEFAULT_RESERVE_LAMPORTS);
});

test('reserve blocks one lamport below the floor and fees at an otherwise exact floor', () => {
  assert.throws(() => assertReserve({
    balanceLamports: 600_000_000n,
    maxDebitLamports: 99_995_001n,
    feeLamports: 5_000n,
  }), /reserve/);
  assert.throws(() => assertReserve({
    balanceLamports: DEFAULT_RESERVE_LAMPORTS,
    maxDebitLamports: 0n,
    feeLamports: 1n,
  }), /pause/);
});

test('reserve accounts for transient rent/debits without relying on later credits', () => {
  assert.throws(() => assertReserve({
    balanceLamports: 510_000_000n,
    maxDebitLamports: 20_000_000n,
    feeLamports: 5_000n,
  }), /reserve/);
});

test('SOL allocation leaves hard reserve, setup costs and execution headroom', () => {
  const available = deployableSol({
    balanceLamports: 1_000_000_000n,
    costBudgetLamports: 60_000_000n,
    executionBufferLamports: 10_000_000n,
  });
  assert.equal(available, 430_000_000n);
  assertReserve({ balanceLamports: 1_000_000_000n, maxDebitLamports: available + 60_000_000n, feeLamports: 0n });
});

test('insufficient funds produce no deployable allocation instead of spending reserve', () => {
  for (const balanceLamports of [0n, 499_999_999n, 500_000_000n, 510_000_000n]) {
    assert.equal(deployableSol({ balanceLamports, costBudgetLamports: 10_000_000n, executionBufferLamports: 0n }), 0n);
  }
});

test('lamport arithmetic remains exact above the JavaScript Number safe range', () => {
  const balanceLamports = 9_007_199_254_740_993n;
  assert.equal(deployableSol({ balanceLamports, costBudgetLamports: 1n, executionBufferLamports: 2n }), balanceLamports - 500_000_003n);
});

test('rejects floating, negative and lowered-reserve monetary inputs', () => {
  assert.throws(() => assertReserve({ balanceLamports: 1_000_000_000, maxDebitLamports: 0n, feeLamports: 0n }), /BigInt/);
  assert.throws(() => assertReserve({ balanceLamports: 1_000_000_000n, maxDebitLamports: -1n, feeLamports: 0n }), /negative/);
  assert.throws(() => assertReserve({ balanceLamports: 1_000_000_000n, maxDebitLamports: 0n, feeLamports: 0n, reserveLamports: 49_999_999n }), /below 0.05/);
  assert.throws(() => deployableSol({ balanceLamports: 1_000_000_000n, costBudgetLamports: 0n, executionBufferLamports: 0n, reserveLamports: 0n }), /below 0.05/);
});

test('explicit 0.05 SOL reserve includes fees and rejects a one-lamport breach', () => {
  assert.equal(MIN_RESERVE_LAMPORTS, 50_000_000n);
  assert.equal(DEFAULT_RESERVE_LAMPORTS, 500_000_000n);
  const args = { balanceLamports: 60_000_000n, maxDebitLamports: 9_995_000n, feeLamports: 5_000n,
    reserveLamports: 50_000_000n };
  assert.equal(assertReserve(args), 50_000_000n);
  assert.throws(() => assertReserve({ ...args, maxDebitLamports: args.maxDebitLamports + 1n }), /reserve/);
  assert.throws(() => assertReserve({ ...args, balanceLamports: 50_000_000n, maxDebitLamports: 0n }), /reserve/);
  assert.equal(deployableSol({ balanceLamports: 70_000_000n, costBudgetLamports: 5_000_000n,
    executionBufferLamports: 10_000_000n, reserveLamports: 50_000_000n }), 5_000_000n);
});

test('all selected widths preserve converted adjacency and chase only when needed', () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    const funded = position(101, 100 + width);
    assert.equal(decideAction({ activeBin: 100, position: funded, width }).type, 'hold');
    assert.equal(decideAction({ activeBin: 101 + width, position: funded, width }).type, 'hold');
    const upwards = decideAction({ activeBin: 102 + width, position: funded, width });
    assert.equal(upwards.type, 'rebalance');
    assert.equal(upwards.side, 'USDC');
    assert.equal(upwards.maxBinId - upwards.minBinId + 1, width);
    const downwards = decideAction({ activeBin: 99, position: funded, width });
    assert.equal(downwards.type, 'rebalance');
    assert.equal(downwards.side, 'SOL');
    assert.equal(downwards.maxBinId - downwards.minBinId + 1, width);
  }
});
