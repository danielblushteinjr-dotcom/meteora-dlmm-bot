import test from 'node:test';
import assert from 'node:assert/strict';
import { NORMAL_BIN_WIDTHS, isBinWidth, assertBinWidth } from '../src/bin-widths.mjs';

test('normal widths are exactly 1–5 followed by multiples of five through 100', () => {
  const expected = [1, 2, 3, 4, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
  assert.deepEqual(NORMAL_BIN_WIDTHS, expected); assert.equal(Object.isFrozen(NORMAL_BIN_WIDTHS), true);
  for (let value = -1; value <= 105; value++) {
    assert.equal(isBinWidth(value), expected.includes(value));
    if (expected.includes(value)) assert.equal(assertBinWidth(value), value);
    else assert.throws(() => assertBinWidth(value), /Choose/);
  }
  for (const value of ['100', '2', 2n, 1.5, NaN, Infinity, null, undefined, true, {}, []]) {
    assert.equal(isBinWidth(value), false); assert.throws(() => assertBinWidth(value));
  }
});
