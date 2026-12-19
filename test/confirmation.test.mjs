import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RpcRateLimitError } from '../src/rpc.mjs';
import { ConfirmationTimeoutError, waitForSignatureStatus } from '../src/confirmation.mjs';

const details = () => ({ signature: 'exact-already-submitted-signature', blockhash: 'unused', lastValidBlockHeight: 1234 });
const status = (confirmationStatus = 'confirmed', err = null) => ({ slot: 42, confirmations: 1, confirmationStatus, err });

function fixture(responses, { timeout = 30, poll = 7 } = {}) {
  let time = 0;
  const calls = [], sleeps = [];
  const transaction = details();
  const connection = {
    async getSignatureStatuses(signatures, options) {
      calls.push({ signatures: [...signatures], options });
      assert.deepEqual(signatures, ['exact-already-submitted-signature']);
      assert.deepEqual(options, { searchTransactionHistory: true });
      const response = responses.length ? responses.shift() : { value: [null] };
      if (response instanceof Error) throw response;
      return response;
    },
    async confirmTransaction() { assert.fail('The SDK confirmation background tasks must never be used.'); },
    onSignature() { assert.fail('Signature subscription must never be used.'); },
  };
  const run = () => waitForSignatureStatus(connection, transaction, timeout, {
    pollMs: poll, now: () => time, sleep: async ms => { sleeps.push(ms); time += ms; },
  });
  return { run, calls, sleeps, transaction, connection };
}

test('only confirmed or finalized status of the exact submitted signature completes confirmation', async () => {
  for (const final of ['confirmed', 'finalized']) {
    const h = fixture([{ value: [null] }, { value: [status('processed')] }, { value: [status(final)] }]);
    assert.deepEqual(await h.run(), { value: { err: null } });
    assert.equal(h.calls.length, 3); assert.deepEqual(h.sleeps, [7, 7]);
  }
});

test('confirmed on-chain errors are returned intact while processed errors still wait', async () => {
  const error = { InstructionError: [3, { Custom: 6083 }] };
  const h = fixture([{ value: [status('processed', error)] }, { value: [status('confirmed', error)] }]);
  assert.deepEqual(await h.run(), { value: { err: error } });
  assert.equal(h.calls.length, 2);
});

test('RPC rate limits propagate as the same error without SDK tasks or any retry inside confirmation', async () => {
  const error = new RpcRateLimitError(17000);
  const h = fixture([error]);
  await assert.rejects(h.run(), actual => actual === error && actual.retryAfterMs === 17000);
  assert.equal(h.calls.length, 1); assert.deepEqual(h.sleeps, []);
});

test('the signature is captured once and cannot switch while waiting', async () => {
  const h = fixture([{ value: [null] }, { value: [status()] }]);
  const read = h.connection.getSignatureStatuses;
  h.connection.getSignatureStatuses = async (...args) => {
    h.transaction.signature = 'different-signature';
    return read(...args);
  };
  await h.run(); assert.equal(h.calls.length, 2);
});

test('malformed responses, unknown commitments and missing or invalid err fields fail closed', async () => {
  for (const response of [null, {}, { value: [] }, { value: [undefined] }, { value: [null, null] },
    { value: ['confirmed'] }, { value: [{}] }, { value: [status('unknown')] },
    { value: [{ confirmationStatus: 'confirmed' }] }, { value: [{ ...status(), err: undefined }] },
    { value: [status('confirmed', false)] }, { value: [status('confirmed', 0)] },
    { value: [status('confirmed', [])] }, { value: [status('confirmed', {})] },
    { value: [{ ...status(), slot: -1 }] }, { value: [{ ...status(), confirmations: -1 }] }]) {
    const h = fixture([response]);
    await assert.rejects(h.run(), /invalid signature-status|malformed signature status/);
    assert.equal(h.calls.length, 1); assert.equal(h.sleeps.length, 0);
  }
});

test('polling stops at the injected clock deadline without an extra read or sleep', async () => {
  const h = fixture([], { timeout: 20, poll: 7 });
  await assert.rejects(h.run(), error => error instanceof ConfirmationTimeoutError && error.code === 'CONFIRMATION_TIMEOUT');
  assert.equal(h.calls.length, 3); assert.deepEqual(h.sleeps, [7, 7, 6]);
});

test('a hung status request is bounded and its late rejection remains handled', async () => {
  let rejectLate, calls = 0, sleeps = 0;
  const connection = { getSignatureStatuses() { calls++; return new Promise((_, reject) => { rejectLate = reject; }); } };
  await assert.rejects(waitForSignatureStatus(connection, details(), 5, { sleep: async () => { sleeps++; } }), ConfirmationTimeoutError);
  rejectLate(new RpcRateLimitError(10000));
  await delay(15);
  assert.equal(calls, 1); assert.equal(sleeps, 0);
});

test('a hung injected sleep is bounded and cannot launch later status polls', async () => {
  let calls = 0, sleeps = 0;
  const connection = { async getSignatureStatuses() { calls++; return { value: [null] }; } };
  await assert.rejects(waitForSignatureStatus(connection, details(), 5,
    { pollMs: 1, sleep: () => { sleeps++; return new Promise(() => {}); } }), ConfirmationTimeoutError);
  await delay(15); assert.equal(calls, 1); assert.equal(sleeps, 1);
});

test('the default timer sleep is canceled when the deadline ends the wait', async () => {
  let aborted = false;
  const connection = { async getSignatureStatuses() { return { value: [null] }; } };
  await assert.rejects(waitForSignatureStatus(connection, details(), 5, {
    pollMs: 100, sleep(ms, value, options) {
      options.signal.addEventListener('abort', () => { aborted = true; });
      return delay(ms, value, options);
    },
  }), ConfirmationTimeoutError);
  assert.equal(aborted, true);
});

test('invalid arguments do not start confirmation work', async () => {
  for (const [connection, transaction, timeout, options] of [[{}, details(), 10, {}],
    [{ getSignatureStatuses() {} }, {}, 10, {}], [{ getSignatureStatuses() {} }, details(), 0, {}],
    [{ getSignatureStatuses() {} }, details(), 10, { pollMs: 0 }],
    [{ getSignatureStatuses() {} }, details(), 10, { now: () => NaN }]]) {
    await assert.rejects(waitForSignatureStatus(connection, transaction, timeout, options));
  }
});

test('offline reproduction proves the pinned SDK can orphan a rate-limit rejection outside its returned promise', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
    import { Connection } from '@solana/web3.js';
    import { RpcRateLimitError } from './src/rpc.mjs';
    const fake = { onSignature: () => undefined,
      getSignatureStatus: async () => { throw new RpcRateLimitError(10000); },
      removeSignatureListener: async () => {} };
    const { confirmationPromise } = Connection.prototype.getTransactionConfirmationPromise.call(fake,
      { commitment: 'confirmed', signature: 'offline-no-transaction' });
    confirmationPromise.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 30));
  `], { cwd, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1); assert.match(result.stderr, /RpcRateLimitError/);
});
