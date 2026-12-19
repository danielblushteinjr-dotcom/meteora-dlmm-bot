import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildEqualNativeFunding } from '../src/equal-native-funding.mjs';
import { retainedActiveProfileWait, withRetainedActiveFallback } from '../src/retained-active-fallback.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const Q64 = 1n << 64n, bn = value => new BN(String(value));

function retainedInput() {
  const activeBin = 6, unitY = 1000000000n;
  const activePriceQ64 = BigInt(sdk.getQPriceFromId(bn(activeBin), bn(20)).toString());
  const perX = unitY * Q64 / activePriceQ64, halfX = perX / 2n;
  return { activeBin, minBinId: 0, maxBinId: 29, binStep: 20, activePriceQ64,
    activeBinState: null, feeRateRaw: 30000000n, xBudgetRaw: 23n * perX, yBudgetRaw: 6n * unitY,
    retainedActiveBin: { xRaw: halfX, yRaw: unitY - halfX * activePriceQ64 / Q64 } };
}

function realRetainedMismatch() {
  const input = retainedInput();
  assert.equal(buildEqualNativeFunding(input).canFundWithoutSwap, true, 'the initial retained allocation is valid');
  try {
    buildEqualNativeFunding({ ...input, retainedActiveBin: { xRaw: 0n, yRaw: 100000000000n } });
    assert.fail('the changed retained value must fail all-bin equality');
  } catch (error) {
    assert.equal(error.code, 'INSUFFICIENT_BIN_FUNDING');
    return error;
  }
}

test('a successful retained plan needs one authorization and never recycles the active share', async () => {
  const calls = [], plan = Object.freeze({ kind: 'retained', source: 'same-owned-position' });
  const result = await withRetainedActiveFallback({
    assertAuthorized: () => { calls.push('authorize'); return true; },
    buildAttempt: options => { calls.push({ ...options }); return plan; },
    onFallback: () => assert.fail('successful retained plans do not fall back'),
  });
  assert.equal(result, plan);
  assert.deepEqual(calls, ['authorize', { allowRetainedActive: true }]);
});

test('a post-swap retained mismatch discards credits and proof state before a native active-share rebuild', async () => {
  const source = Object.freeze({ position: 'owned-LP', owner: 'selected-owner', pool: 'selected-pool',
    fetchedAtMs: 1770000000000, slot: 1234,
    credits: Object.freeze({ xRaw: 123456789n, yRaw: 987654321n }),
    accounts: Object.freeze({ original: 'immutable-account-bytes' }) });
  const initialTimestamp = source.fetchedAtMs, attempts = [], events = [], mismatch = realRetainedMismatch();
  let discarded;
  const result = await withRetainedActiveFallback({
    assertAuthorized: () => { events.push('authorize'); return true; },
    onFallback: (...args) => { assert.equal(args.length, 0, 'no discarded quote or proof is handed to the callback'); events.push('fallback'); },
    buildAttempt: options => {
      assert.deepEqual(Object.keys(options), ['allowRetainedActive'], 'fallback cannot inherit old swap credits or a proof lease');
      const attempt = { source, activeMode: options.allowRetainedActive ? 'retain' : 'recycle',
        credits: { ...source.credits }, proofLease: { verified: false } };
      attempts.push(attempt);
      if (options.allowRetainedActive) {
        attempt.credits.xRaw = 1n;
        attempt.proofLease.verified = true;
        discarded = attempt;
        throw retainedActiveProfileWait(mismatch);
      }
      assert.notEqual(attempt.credits, discarded.credits);
      assert.notEqual(attempt.proofLease, discarded.proofLease);
      assert.deepEqual(attempt.credits, source.credits, 'the rebuilt attempt starts from original own-position amounts');
      assert.equal(attempt.proofLease.verified, false, 'the discarded simulation cannot authorize the retry');
      return attempt;
    },
  });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(attempt => attempt.activeMode), ['retain', 'recycle']);
  assert.equal(result, attempts[1]); assert.equal(result.source, source);
  assert.equal(source.fetchedAtMs, initialTimestamp, 'a retry never refreshes the original coherence timestamp');
  assert.deepEqual(source.credits, { xRaw: 123456789n, yRaw: 987654321n });
  assert.deepEqual(events, ['authorize', 'authorize', 'fallback']);
});

test('a plain or forged wait cannot authorize an active-share retry', async () => {
  const original = retainedActiveProfileWait(realRetainedMismatch());
  for (const error of [
    Object.assign(new Error(original.message), { code: 'EQUAL_WAIT' }),
    Object.assign(new Error(original.message), { code: 'EQUAL_WAIT', cause: original.cause }),
    Object.assign(new Error('The retained active liquidity no longer matches the profile.'), { code: 'EQUAL_WAIT', retainedActive: true }),
  ]) {
    let attempts = 0, fallbacks = 0;
    await assert.rejects(withRetainedActiveFallback({ assertAuthorized: () => true,
      buildAttempt: () => { attempts++; throw error; }, onFallback: () => { fallbacks++; } }), caught => caught === error);
    assert.equal(attempts, 1); assert.equal(fallbacks, 0);
  }
});

test('stale source, mint/proof, own-credit and reserve errors never authorize an active-share retry', async () => {
  const failures = ['STALE_PLAN', 'POSITION_CREDIT_LEDGER_INVALID', 'SIMULATION_STATE_PROOF_INVALID',
    'INSUFFICIENT_BIN_FUNDING', 'EDGE_MODE_CHANGED', 'RPC_RATE_LIMITED'];
  for (const error of [...failures.map(code => Object.assign(new Error(code), { code })),
    new Error('Equal-mode mint metadata changed.'), new Error('The protected native SOL reserve would be breached.')]) {
    let attempts = 0;
    await assert.rejects(withRetainedActiveFallback({ assertAuthorized: () => true,
      buildAttempt: () => { attempts++; throw error; }, onFallback: () => assert.fail('unexpected fallback') }), caught => caught === error);
    assert.equal(attempts, 1);
  }
});

test('mode cancellation before the first attempt prevents all planning', async () => {
  const canceled = Object.assign(new Error('Mode was switched OFF.'), { code: 'EDGE_MODE_CHANGED' });
  await assert.rejects(withRetainedActiveFallback({ assertAuthorized: () => { throw canceled; },
    buildAttempt: () => assert.fail('canceled mode cannot plan'), onFallback: () => assert.fail('canceled mode cannot retry') }), error => error === canceled);
});

test('mode cancellation between attempts prevents fallback and preserves the source timestamp', async () => {
  const source = Object.freeze({ fetchedAtMs: 1770000000000, slot: 1234 });
  const canceled = Object.assign(new Error('The portfolio or mode revision changed.'), { code: 'EDGE_MODE_CHANGED' });
  let checks = 0, attempts = 0, fallbacks = 0;
  await assert.rejects(withRetainedActiveFallback({
    assertAuthorized: () => { if (++checks === 2) throw canceled; return true; },
    buildAttempt: options => { attempts++; assert.equal(options.allowRetainedActive, true); throw retainedActiveProfileWait(realRetainedMismatch()); },
    onFallback: () => { fallbacks++; },
  }), error => error === canceled);
  assert.equal(checks, 2); assert.equal(attempts, 1); assert.equal(fallbacks, 0);
  assert.equal(source.fetchedAtMs, 1770000000000);
});

test('a second tagged failure is returned unchanged and never causes a third attempt', async () => {
  const first = retainedActiveProfileWait(realRetainedMismatch()), second = retainedActiveProfileWait(realRetainedMismatch());
  let attempts = 0, fallbacks = 0;
  await assert.rejects(withRetainedActiveFallback({ assertAuthorized: () => true,
    buildAttempt: options => { attempts++; if (options.allowRetainedActive) throw first; throw second; },
    onFallback: () => { fallbacks++; } }), error => error === second);
  assert.equal(attempts, 2); assert.equal(fallbacks, 1);
});

test('fallback notification failure cannot accidentally proceed into a funded rebuild', async () => {
  const failed = new Error('Fallback logging could not finish.'); let attempts = 0;
  await assert.rejects(withRetainedActiveFallback({ assertAuthorized: () => true,
    buildAttempt: () => { attempts++; throw retainedActiveProfileWait(realRetainedMismatch()); },
    onFallback: () => { throw failed; } }), error => error === failed);
  assert.equal(attempts, 1);
});
