import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSwapSlippageBps, minimumNetSwapOutput, boundedNetSwapQuote } from '../src/swap-slippage.mjs';

const U64_MAX = (1n << 64n) - 1n;

test('swap tolerance defaults to zero and rejects values beyond the authorized ten basis points', () => {
  assert.equal(assertSwapSlippageBps(), 0);
  for (let bps = 0; bps <= 10; bps++) assert.equal(assertSwapSlippageBps(bps), bps);
  for (const invalid of [-1, 11, 0.1, NaN, Infinity, '10', 10n, null]) {
    assert.throws(() => assertSwapSlippageBps(invalid), RangeError);
  }
  for (const invalid of [0n, -1n, U64_MAX + 1n, 1, '1', undefined]) {
    assert.throws(() => minimumNetSwapOutput(invalid));
  }
});

test('upward integer rounding never permits more than the configured NET-output loss', () => {
  for (const output of [1n, 2n, 999n, 1000n, 1001n, 9999n, 10000n, 10001n, 1000000001n, U64_MAX]) {
    for (let bps = 0; bps <= 10; bps++) {
      const minimum = minimumNetSwapOutput(output, bps), numerator = output * BigInt(10000 - bps);
      assert(minimum >= 1n && minimum <= output);
      assert(minimum * 10000n >= numerator, 'encoded minimum enforces the percentage bound');
      assert((minimum - 1n) * 10000n < numerator, 'minimum is the tightest safe upward rounding');
      assert((output - minimum) * 10000n <= output * BigInt(bps));
    }
    assert.equal(minimumNetSwapOutput(output), output);
  }
  assert.equal(minimumNetSwapOutput(1n, 10), 1n);
  assert.equal(minimumNetSwapOutput(999n, 10), 999n);
  assert.equal(minimumNetSwapOutput(1000n, 10), 999n);
  assert.equal(minimumNetSwapOutput(1001n, 10), 1000n);
});

test('bounded output preserves the exact SDK NET reference and applies the tolerance once', () => {
  const quote = { outAmount: 1000001n, minOutAmount: 1000001n };
  assert.deepEqual(boundedNetSwapQuote(quote, 10), {
    quotedOutputNetRaw: 1000001n, minOutRaw: 999001n, swapSlippageBps: 10,
  });
  assert.deepEqual(boundedNetSwapQuote(quote), {
    quotedOutputNetRaw: 1000001n, minOutRaw: 1000001n, swapSlippageBps: 0,
  });
  assert.deepEqual(quote, { outAmount: 1000001n, minOutAmount: 1000001n });
  for (const invalid of [
    { outAmount: 1000n, minOutAmount: 999n }, { outAmount: 1n, minOutAmount: 0n },
    { outAmount: 0n, minOutAmount: 0n }, { outAmount: U64_MAX + 1n, minOutAmount: U64_MAX + 1n },
    { outAmount: 1000, minOutAmount: 1000 }, { outAmount: '1.5', minOutAmount: '1.5' },
  ]) assert.throws(() => boundedNetSwapQuote(invalid, 10));
});
