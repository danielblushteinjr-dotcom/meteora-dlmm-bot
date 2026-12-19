import test from 'node:test';
import assert from 'node:assert/strict';
import { createEqualRentCache, equalRentExemption, EQUAL_RENT_CACHE_TTL_MS } from '../src/equal-rent-cache.mjs';

test('rent-only preparation is reused by account size until its sixty-second expiry', async () => {
  let now = 1000;
  const calls = [], rent = createEqualRentCache({ now: () => now });
  const connection = { async getMinimumBalanceForRentExemption(size, commitment) { calls.push({ size, commitment }); return size * 1000 + calls.length; } };
  assert.equal(await rent(connection, 165), 165001);
  now += EQUAL_RENT_CACHE_TTL_MS - 1;
  assert.equal(await rent(connection, 165), 165001);
  assert.equal(calls.length, 1);
  now++;
  assert.equal(await rent(connection, 165), 165002);
  assert.deepEqual(calls, [{ size: 165, commitment: 'confirmed' }, { size: 165, commitment: 'confirmed' }]);
});

test('independent sizes and RPC connections cannot share a rent quote', async () => {
  const rent = createEqualRentCache(), counts = [0, 0];
  const connection = index => ({ async getMinimumBalanceForRentExemption(size) { counts[index]++; return size + index; } });
  const a = connection(0), b = connection(1);
  assert.equal(await rent(a, 165), 165); assert.equal(await rent(b, 165), 166); assert.equal(await rent(a, 166), 166);
  assert.equal(await rent(a, 165), 165); assert.deepEqual(counts, [2, 1]);
});

test('in-flight same-size requests share one RPC and failed attempts remain retryable', async () => {
  let release, calls = 0, fail = true;
  const rent = createEqualRentCache(), connection = { async getMinimumBalanceForRentExemption() {
    calls++;
    await new Promise(resolve => { release = resolve; });
    if (fail) throw new Error('synthetic network failure');
    return 2039280;
  } };
  const pending = [rent(connection, 165), rent(connection, 165)];
  await Promise.resolve(); assert.equal(calls, 1); release();
  const failed = await Promise.allSettled(pending);
  assert(failed.every(row => row.status === 'rejected'));
  fail = false;
  const retry = rent(connection, 165); await Promise.resolve(); assert.equal(calls, 2); release();
  assert.equal(await retry, 2039280); assert.equal(await rent(connection, 165), 2039280); assert.equal(calls, 2);
});

test('invalid RPC rent values never enter the reusable cache', async () => {
  for (const invalid of [-1, 1.1, Number.MAX_SAFE_INTEGER + 1, '2039280', null, undefined, NaN, Infinity, 1n]) {
    const rent = createEqualRentCache(); let value = invalid, calls = 0;
    const connection = { async getMinimumBalanceForRentExemption() { calls++; return value; } };
    await assert.rejects(rent(connection, 165), /unsafe/);
    value = 2039280;
    assert.equal(await rent(connection, 165), value); assert.equal(calls, 2);
  }
});

test('clock reversal discards completed quotes and malformed inputs never reach RPC', async () => {
  let now = 1000, calls = 0;
  const rent = createEqualRentCache({ now: () => now }), connection = { async getMinimumBalanceForRentExemption() { return ++calls; } };
  assert.equal(await rent(connection, 165), 1); now = 999;
  assert.equal(await rent(connection, 165), 2);
  for (const size of [-1, 1.1, '165', NaN, Infinity, 10_000_001]) await assert.rejects(rent(connection, size));
  assert.equal(calls, 2);
  await assert.rejects(rent({}, 165));
  now = -1; await assert.rejects(rent(connection, 165), /clock/);
});

test('cache bounds reject indefinite TTL and limit retained account sizes', async () => {
  for (const ttlMs of [0, -1, Infinity, EQUAL_RENT_CACHE_TTL_MS + 1]) assert.throws(() => createEqualRentCache({ ttlMs }));
  assert.throws(() => createEqualRentCache({ now: null }));
  const rent = createEqualRentCache(); let calls = 0;
  const connection = { async getMinimumBalanceForRentExemption(size) { calls++; return size; } };
  for (let size = 0; size <= 64; size++) await rent(connection, size);
  assert.equal(calls, 65);
  await rent(connection, 0); assert.equal(calls, 66, 'old sizes are evicted rather than retained indefinitely');
});

test('shared production cache exposes no transaction or account-data operations', async () => {
  let calls = 0;
  const connection = new Proxy({ async getMinimumBalanceForRentExemption(size) { calls++; return size; } }, {
    get(target, name) { assert.equal(name, 'getMinimumBalanceForRentExemption'); return target[name]; },
  });
  assert.equal(await equalRentExemption(connection, 165), 165);
  assert.equal(await equalRentExemption(connection, 165), 165);
  assert.equal(calls, 1);
});
