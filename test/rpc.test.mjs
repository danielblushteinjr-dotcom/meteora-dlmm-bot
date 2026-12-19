import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, PublicKey } from '@solana/web3.js';
import { createRpcFetch, RpcRateLimitError, isRpcRateLimitError, RpcUnavailableError, isRpcUnavailableError } from '../src/rpc.mjs';

const body = method => ({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }) });
const ok = () => new Response('{"jsonrpc":"2.0","id":1,"result":1}', { headers: { 'content-type': 'application/json' } });
const turn = () => new Promise(resolve => setImmediate(resolve));
function clock() { let time = 0; return { now: () => time, sleep: async ms => { await turn(); time += ms; }, advance: ms => { time += ms; } }; }

test('RPC admission spaces bursts and enforces per-method sliding limits', async () => {
  const time = clock(); const starts = [];
  const fetchRpc = createRpcFetch({ ...time, smoothRequests: false, minIntervalMs: 2, windowMs: 10, methodLimit: 2, totalLimit: 10,
    fetchImpl: async () => { starts.push(time.now()); return ok(); } });
  await Promise.all([1, 2, 3].map(() => fetchRpc('http://rpc.invalid', body('getBalance'))));
  assert.deepEqual(starts, [0, 2, 10]);
});

test('RPC admission enforces aggregate limits across different methods', async () => {
  const time = clock(); const starts = [];
  const fetchRpc = createRpcFetch({ ...time, smoothRequests: false, minIntervalMs: 0, windowMs: 10, methodLimit: 9, totalLimit: 2,
    fetchImpl: async () => { starts.push(time.now()); return ok(); } });
  await Promise.all(['getBalance', 'getSlot', 'getBlockHeight'].map(method => fetchRpc('http://rpc.invalid', body(method))));
  assert.deepEqual(starts, [0, 0, 10]);
});

test('HTTP 429 respects Retry-After across the connection and never automatically replays a send', async () => {
  const time = clock(); let calls = 0;
  const fetchRpc = createRpcFetch({ ...time, minIntervalMs: 0, fetchImpl: async () => {
    calls++; return calls === 1 ? new Response('busy', { status: 429, headers: { 'retry-after': '12' } }) : ok();
  } });
  await assert.rejects(fetchRpc('http://rpc.invalid', body('sendTransaction')), error => error.code === 'RPC_RATE_LIMITED' && error.retryAfterMs === 12000);
  await assert.rejects(fetchRpc('http://rpc.invalid', body('getBalance')), RpcRateLimitError);
  assert.equal(calls, 1);
  time.advance(12000); await fetchRpc('http://rpc.invalid', body('getBalance'));
  assert.equal(calls, 2);
});

test('HTTP-date Retry-After and JSON-RPC 429 responses share the cooldown', async () => {
  let now = Date.UTC(2026, 0, 1); let calls = 0;
  const fetchRpc = createRpcFetch({ now: () => now, minIntervalMs: 0, fetchImpl: async () => {
    calls++; return new Response('{"error":{"code":429,"message":"Too Many Requests"}}', { headers: { 'retry-after': new Date(now + 20000).toUTCString() } });
  } });
  await assert.rejects(fetchRpc('http://rpc.invalid', body('getBalance')), error => error.retryAfterMs === 20000);
  now += 1000;
  await assert.rejects(fetchRpc('http://rpc.invalid', body('getSlot')), error => error.retryAfterMs === 19000);
  assert.equal(calls, 1);
});

test('only two network attempts run concurrently; completed requests release their slots', async () => {
  const releases = []; let calls = 0; let active = 0; let maxActive = 0;
  const fetchRpc = createRpcFetch({ minIntervalMs: 0, totalLimit: Infinity, methodLimit: Infinity, fetchImpl: async () => {
    calls++; active++; maxActive = Math.max(maxActive, active);
    await new Promise(resolve => releases.push(resolve)); active--; return ok();
  } });
  const requests = [1, 2, 3].map(() => fetchRpc('http://rpc.invalid', body('getBalance')));
  while (calls < 2) await turn();
  assert.equal(calls, 2); releases.shift()();
  while (calls < 3) await turn();
  for (const release of releases) release();
  await Promise.all(requests); assert.equal(maxActive, 2);
});

test('classification excludes unrelated numbers and invalid limits fail before queueing', () => {
  assert.equal(isRpcRateLimitError(new Error('The fee is 429 lamports')), false);
  assert.equal(isRpcRateLimitError(new Error('RPC request: 429 Too Many Requests')), true);
  assert.equal(isRpcRateLimitError(new RpcRateLimitError()), true);
  assert.throws(() => createRpcFetch({ maxConcurrent: 0 }));
  assert.throws(() => createRpcFetch({ methodLimit: -1 }));
  assert.throws(() => createRpcFetch({ smoothRequests: 'yes' }));
});

test('public defaults smooth total and same-method dispatch instead of exhausting a burst allowance', async () => {
  const time = clock(); const starts = [];
  const fetchRpc = createRpcFetch({ ...time, fetchImpl: async (_url, options) => {
    starts.push([JSON.parse(options.body).method, time.now()]); return ok();
  } });
  for (const method of ['getMultipleAccounts', 'getMultipleAccounts', 'getBalance', 'getMultipleAccounts']) {
    await fetchRpc('http://rpc.invalid', body(method));
  }
  assert.deepEqual(starts, [['getMultipleAccounts', 0], ['getMultipleAccounts', 625], ['getBalance', 875], ['getMultipleAccounts', 1250]]);
});

test('unlimited dedicated-provider budgets retain immediate dispatch', async () => {
  const time = clock(); const starts = [];
  const fetchRpc = createRpcFetch({ ...time, minIntervalMs: 0, totalLimit: Infinity, methodLimit: Infinity,
    fetchImpl: async () => { starts.push(time.now()); return ok(); } });
  for (let index = 0; index < 4; index++) await fetchRpc('http://rpc.invalid', body('getMultipleAccounts'));
  assert.deepEqual(starts, [0, 0, 0, 0]);
});

function manualClock() {
  let time = 0; const sleepers = [];
  return { now: () => time,
    sleep: ms => new Promise(resolve => sleepers.push({ until: time + ms, resolve })),
    advance: ms => {
      time += ms;
      for (let index = sleepers.length - 1; index >= 0; index--) {
        if (sleepers[index].until <= time) sleepers.splice(index, 1)[0].resolve();
      }
    } };
}

test('a method waiting for its rolling budget does not block eligible reserve, status, or send requests', async () => {
  const time = manualClock(); const starts = [];
  const fetchRpc = createRpcFetch({ ...time, smoothRequests: false, minIntervalMs: 0,
    windowMs: 10, methodLimit: 2, totalLimit: 10, fetchImpl: async (_url, options) => {
      starts.push([JSON.parse(options.body).method, time.now()]); return ok();
    } });
  await fetchRpc('http://rpc.invalid', body('getMultipleAccounts'));
  await fetchRpc('http://rpc.invalid', body('getMultipleAccounts'));
  const waitingRead = fetchRpc('http://rpc.invalid', body('getMultipleAccounts'));
  await Promise.all(['getBalance', 'getSignatureStatuses', 'sendTransaction'].map(method => fetchRpc('http://rpc.invalid', body(method))));
  assert.deepEqual(starts, [['getMultipleAccounts', 0], ['getMultipleAccounts', 0], ['getBalance', 0], ['getSignatureStatuses', 0], ['sendTransaction', 0]]);
  time.advance(10); await waitingRead;
  assert.deepEqual(starts.at(-1), ['getMultipleAccounts', 10]);
});

test('parallel budget waiters re-admit atomically without exceeding method, total, or concurrency caps', async () => {
  const time = manualClock(); const starts = []; let active = 0; let maximum = 0; let finished = 0;
  const fetchRpc = createRpcFetch({ ...time, smoothRequests: false, minIntervalMs: 0,
    maxConcurrent: 3, windowMs: 10, methodLimit: 2, totalLimit: 4,
    fetchImpl: async (_url, options) => {
      active++; maximum = Math.max(maximum, active);
      starts.push({ method: JSON.parse(options.body).method, time: time.now() });
      await turn(); active--; return ok();
    } });
  const requests = ['A', 'A', 'A', 'A', 'B', 'B', 'B', 'B', 'C', 'C', 'C', 'C']
    .map(method => fetchRpc('http://rpc.invalid', body(method)).then(() => { finished++; }));
  for (let round = 0; round < 20 && finished < requests.length; round++) {
    for (let tick = 0; tick < 6; tick++) await turn();
    time.advance(10);
  }
  await Promise.all(requests);
  assert(maximum <= 3); assert.equal(starts.length, 12);
  for (const entry of starts) {
    const window = starts.filter(other => other.time > entry.time - 10 && other.time <= entry.time);
    assert(window.length <= 4);
    assert(window.filter(other => other.method === entry.method).length <= 2);
  }
});

test('aborting a queued slot or pacing wait does not use a network attempt or strand other callers', async () => {
  let release; let calls = 0;
  const fetchRpc = createRpcFetch({ maxConcurrent: 1, minIntervalMs: 0, totalLimit: Infinity, methodLimit: Infinity,
    fetchImpl: async () => { calls++; if (calls === 1) await new Promise(resolve => { release = resolve; }); return ok(); } });
  const first = fetchRpc('http://rpc.invalid', body('getBalance'));
  while (!release) await turn();
  const controller = new AbortController();
  const second = fetchRpc('http://rpc.invalid', { ...body('getBalance'), signal: controller.signal });
  controller.abort();
  await assert.rejects(second, error => error.name === 'AbortError');
  release(); await first;
  await fetchRpc('http://rpc.invalid', body('getBalance'));
  assert.equal(calls, 2);

  const paced = createRpcFetch({ fetchImpl: async () => { calls++; return ok(); } });
  await paced('http://rpc.invalid', body('getBalance'));
  const pacingController = new AbortController();
  const waiting = paced('http://rpc.invalid', { ...body('getBalance'), signal: pacingController.signal });
  pacingController.abort();
  await assert.rejects(waiting, error => error.name === 'AbortError');
  assert.equal(calls, 3);
});

test('transport failures apply a shared cooldown, release admission slots, and never replay a send', async () => {
  const time = clock(); let calls = 0;
  const fetchRpc = createRpcFetch({ ...time, minIntervalMs: 0, maxConcurrent: 1, cooldownMs: 100,
    fetchImpl: async () => { calls++; if (calls === 1) throw new TypeError('fetch failed'); return ok(); } });
  await assert.rejects(fetchRpc('https://rpc.invalid/?api-key=private', body('sendTransaction')), error => {
    assert(error instanceof RpcUnavailableError); assert.equal(error.retryAfterMs, 100);
    assert.equal(error.message.includes('private'), false); return true;
  });
  await assert.rejects(fetchRpc('http://rpc.invalid', body('getBalance')), RpcUnavailableError);
  assert.equal(calls, 1);
  time.advance(100); await fetchRpc('http://rpc.invalid', body('getBalance'));
  assert.equal(calls, 2);
});

test('temporary HTTP failures and native timeouts are unavailable while auth and protocol errors remain visible', async () => {
  for (const status of [408, 500, 502, 503, 504]) {
    const fetchRpc = createRpcFetch({ minIntervalMs: 0, fetchImpl: async () => new Response('provider private body', { status }) });
    await assert.rejects(fetchRpc('http://rpc.invalid', body('getBalance')), RpcUnavailableError);
  }
  const timeout = createRpcFetch({ minIntervalMs: 0, fetchImpl: async () => { throw new DOMException('private timeout', 'TimeoutError'); } });
  await assert.rejects(timeout('http://rpc.invalid', body('getBalance')), RpcUnavailableError);
  for (const status of [401, 403]) {
    const fetchRpc = createRpcFetch({ minIntervalMs: 0, fetchImpl: async () => new Response('denied', { status }) });
    assert.equal((await fetchRpc('http://rpc.invalid', body('getBalance'))).status, status);
  }
  const payload = { error: { code: -32002, message: 'fetch failed', data: { err: { InstructionError: [1, 'InvalidArgument'] } } } };
  const protocol = createRpcFetch({ minIntervalMs: 0, fetchImpl: async () => new Response(JSON.stringify(payload)) });
  assert.deepEqual(await (await protocol('http://rpc.invalid', body('simulateTransaction'))).json(), payload);
  for (const error of [new Error('fetch failed'), new TypeError('Invalid request argument'), new Error('HTTP 503'),
    new Error('Program log: RpcUnavailableError: The Solana RPC is temporarily unavailable. Waiting before retrying.')]) {
    assert.equal(isRpcUnavailableError(error), false);
  }
});

test('caller cancellation is not reclassified as an RPC outage', async () => {
  const controller = new AbortController();
  const reason = new DOMException('Caller stopped the request', 'AbortError');
  const fetchRpc = createRpcFetch({ minIntervalMs: 0, fetchImpl: async () => { controller.abort(reason); throw reason; } });
  await assert.rejects(fetchRpc('http://rpc.invalid', { ...body('getBalance'), signal: controller.signal }), error => error === reason);
});

test('the pinned SDK read wrappers preserve the fixed unavailable classification after dropping error properties', async () => {
  let calls = 0;
  const connection = new Connection('http://rpc.invalid', { disableRetryOnRateLimit: true,
    fetch: createRpcFetch({ minIntervalMs: 0, fetchImpl: async () => { calls++; throw new TypeError('fetch failed'); } }) });
  for (const method of ['getBalance', 'getAccountInfo']) {
    await assert.rejects(connection[method](PublicKey.default), error => {
      assert.equal(error.code, undefined); assert.equal(isRpcUnavailableError(error), true); return true;
    });
  }
  assert.equal(calls, 1, 'the second read is deferred locally instead of hitting the failed provider again');
});
