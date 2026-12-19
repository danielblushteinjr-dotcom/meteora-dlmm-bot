import test from 'node:test';
import assert from 'node:assert/strict';
import { nextEqualSwapInput } from '../src/equal-swap-correction.mjs';

const observation = (inputRaw, residualNumerator, residualDenominator = 1n, changes = {}) =>
  ({ inputRaw, residualNumerator, residualDenominator, activeBin: -516, epoch: 1072, ...changes });
const maximumInputRaw = 1000000000000n;
const next = (current, previous = null, maximum = maximumInputRaw) =>
  nextEqualSwapInput({ current, previous, maximumInputRaw: maximum });

test('a fee-dependent under-correction uses two actual rational samples to recover the exact target', () => {
  // Trading and deposit taxes change the local slope from the fee-free -1.
  // Every sample is in input-asset units and need not share a denominator.
  for (const [slopeNumerator, slopeDenominator] of [[99n, 100n], [97n, 100n], [3n, 4n]]) {
    for (const initialInput of [100000000n, 900000000n]) {
      const target = 500000000n;
      const evaluate = input => observation(input, (target - input) * slopeNumerator, slopeDenominator);
      const previous = evaluate(initialInput), first = next(previous);
      assert.equal(first.method, 'newton'); assert.notEqual(first.inputRaw, target);
      const current = evaluate(first.inputRaw), solved = next(current, previous);
      assert.equal(solved.method, 'secant'); assert.equal(solved.inputRaw, target);
      assert(solved.inputRaw > 0n && solved.inputRaw <= maximumInputRaw);
    }
  }
});

test('secant uses cross-products when rational denominators and scales differ', () => {
  const previous = observation(100n, 3000n, 100n), current = observation(120n, 9n, 3n);
  const result = next(current, previous);
  assert.deepEqual(result, { inputRaw: 122n, method: 'secant' });
  assert.equal(result.inputRaw, current.inputRaw - current.residualNumerator * previous.residualDenominator *
    (current.inputRaw - previous.inputRaw) /
    (current.residualNumerator * previous.residualDenominator - previous.residualNumerator * current.residualDenominator));
});

test('changed active bins or epochs do not mix derivatives from incompatible pool states', () => {
  const current = observation(200n, 90n, 10n);
  for (const previous of [observation(100n, 100n, 1n, { activeBin: -517 }),
    observation(100n, 100n, 1n, { epoch: 1071 })]) {
    assert.deepEqual(next(current, previous), { inputRaw: 209n, method: 'newton' });
  }
});

test('wrong slopes, repeated samples and sub-unit residuals always move in the justified direction', () => {
  for (const previous of [observation(190n, 1n), observation(200n, 8n), observation(100n, 9n, 1n)]) {
    assert.deepEqual(next(observation(200n, 9n), previous), { inputRaw: 209n, method: 'newton' });
  }
  assert.deepEqual(next(observation(200n, 1n, 100000000000000000000n)), { inputRaw: 201n, method: 'unit' });
  assert.deepEqual(next(observation(200n, -1n, 100000000000000000000n)), { inputRaw: 199n, method: 'unit' });
});

test('sign-crossed samples use an interior secant and cannot cycle between adjacent raw inputs', () => {
  assert.deepEqual(next(observation(130n, -10n), observation(100n, 20n)), { inputRaw: 120n, method: 'secant' });
  assert.deepEqual(next(observation(110n, -1n, 100000000000000000000n), observation(100n, 100n)),
    { inputRaw: 105n, method: 'bisection' });
  for (const [current, previous] of [[observation(101n, -1n), observation(100n, 1n)],
    [observation(100n, 1n), observation(101n, -1n)]]) assert.throws(() => next(current, previous), { code: 'EQUAL_WAIT' });
});

test('owned-credit boundaries constrain every fallback without permitting zero-input or repeated swaps', () => {
  assert.deepEqual(next(observation(90n, 30n), null, 100n), { inputRaw: 100n, method: 'newton', bounded: true });
  assert.deepEqual(next(observation(10n, -30n), null, 100n), { inputRaw: 1n, method: 'newton', bounded: true });
  assert.throws(() => next(observation(100n, 1n), null, 100n), { code: 'EQUAL_WAIT' });
  assert.throws(() => next(observation(1n, -1n), null, 100n), { code: 'EQUAL_WAIT' });
  assert.throws(() => next(observation(20n, 0n)), { code: 'EQUAL_WAIT' });
});

test('malformed samples, signed amounts, unsafe metadata and u64 overflows fail explicitly', () => {
  for (const maximum of [0n, -1n, 1, 1n << 64n]) assert.throws(() => next(observation(20n, 1n), null, maximum));
  for (const changes of [{ inputRaw: 0n }, { inputRaw: -1n }, { inputRaw: 1 }, { inputRaw: 1n << 64n },
    { residualNumerator: 1 }, { residualDenominator: 0n }, { residualDenominator: -1n }, { residualDenominator: 1 },
    { activeBin: 0.5 }, { activeBin: Number.MAX_SAFE_INTEGER + 1 }, { epoch: -1 }, { epoch: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => next({ ...observation(20n, 1n), ...changes }));
    assert.throws(() => next(observation(20n, 1n), { ...observation(10n, 2n), ...changes }));
  }
  assert.throws(() => next(observation(101n, 1n), null, 100n));
  assert.throws(() => nextEqualSwapInput({ current: null, maximumInputRaw }));
});
