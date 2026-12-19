import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { runLoop, initializeAdapter } from '../src/bot.mjs';
import { RpcRateLimitError, RpcUnavailableError } from '../src/rpc.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const turn = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Runtime test did not reach the expected state.');
    await turn();
  }
}

function fixture(options = {}) {
  const callbacks = new Map();
  const removed = [];
  const logs = [];
  let nextId = 0;
  const connection = {
    onAccountChange(address, callback, commitment) {
      const id = nextId++;
      callbacks.set(id, { address, callback, commitment });
      return id;
    },
    async removeAccountChangeListener(id) { removed.push(id); callbacks.delete(id); },
  };
  const engine = {
    owner: Keypair.generate().publicKey,
    adapter: { decodeActiveBin: (account) => account.activeBin },
    state: { pending: null, pausedReason: null },
    tick: async () => {},
    ...options.engine,
  };
  const config = {
    debounceMs: 0, fallbackPollMs: 60_000, retryBackoffMs: 1,
    rpcHttpUrl: 'https://rpc.invalid/?api-key=private-test-key',
    rpcWsUrl: 'wss://rpc.invalid/?api-key=private-test-key',
    ...options.config,
  };
  return { callbacks, removed, logs, connection, engine, config, logger: (entry) => logs.push(entry) };
}

test('cold RPC setup retries after Retry-After before wallet signing or management starts', async () => {
  let now = 0; let calls = 0; const events = []; const adapter = {};
  const result = await initializeAdapter({ config: {}, now: () => now, sleep: async ms => { now += ms; },
    logger: event => events.push(event), createAdapter: async () => { calls++; if (calls === 1) throw new RpcRateLimitError(12000); return adapter; } });
  assert.equal(result, adapter); assert.equal(calls, 2); assert.equal(now, 12000);
  assert.equal(events[0].stage, 'startup'); assert.equal(events[0].retryAfterMs, 12000);
});

test('Stop during cold RPC cooldown prevents another initialization attempt', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-cold-stop-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-cold-stop-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const stopRequestFile = path.join(directory, 'stop'); let calls = 0; let now = 0;
  const result = await initializeAdapter({ config: { stopRequestFile }, now: () => now,
    sleep: async ms => { now += ms; fs.writeFileSync(stopRequestFile, '{}'); },
    createAdapter: async () => { calls++; throw new RpcRateLimitError(60000); } });
  assert.equal(result, null); assert.equal(calls, 1); assert.ok(now <= 250);
});

test('cold transport outages back off repeatedly and recover before wallet signing or management', async () => {
  let now = 0, calls = 0; const logs = [], adapter = {};
  const result = await initializeAdapter({ config: {}, now: () => now, sleep: async ms => { now += ms; },
    logger: event => logs.push(event), createAdapter: async () => { if (++calls <= 4) throw new RpcUnavailableError(1000); return adapter; } });
  assert.equal(result, adapter); assert.equal(calls, 5); assert.equal(now, 4000);
  assert.equal(logs.length, 4); assert(logs.every(event => event.event === 'rpc_unavailable' && event.stage === 'startup'));
});

test('Stop during a cold transport outage prevents another initialization attempt', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-network-stop-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-network-stop-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const stopRequestFile = path.join(directory, 'stop'); let calls = 0, now = 0;
  const result = await initializeAdapter({ config: { stopRequestFile }, now: () => now,
    sleep: async ms => { now += ms; fs.writeFileSync(stopRequestFile, '{}'); },
    createAdapter: async () => { calls++; throw new RpcUnavailableError(60000); } });
  assert.equal(result, null); assert.equal(calls, 1); assert(now <= 250);
});

test('cold non-rate-limit failures remain errors instead of entering an endless retry', async () => {
  const error = new Error('Invalid pool identity'); let calls = 0;
  await assert.rejects(initializeAdapter({ config: {}, createAdapter: async () => { calls++; throw error; } }), actual => actual === error);
  assert.equal(calls, 1);
});

test('a successful quiet tick clears the visible RPC waiting state once', async () => {
  const h = fixture({ config: { fallbackPollMs: 10 } }); let calls = 0;
  h.engine.tick = async () => { calls++; if (calls === 1) throw new RpcRateLimitError(1); };
  const loop = runLoop(h);
  try {
    await until(() => h.logs.some(event => event.event === 'rpc_recovered'), 3000);
    assert.equal(h.logs.filter(event => event.event === 'rpc_recovered').length, 1);
  } finally { process.emit('SIGINT'); await loop; }
});

test('a transport outage retries after cooldown even without another pool notification or fallback poll', async () => {
  const h = fixture(); let calls = 0;
  h.engine.tick = async () => { if (++calls === 1) throw new RpcUnavailableError(1); };
  const loop = runLoop(h);
  try {
    await until(() => calls === 2, 3000);
    assert(h.logs.some(event => event.event === 'rpc_unavailable'));
    assert(h.logs.some(event => event.event === 'rpc_recovered'));
    assert.equal(h.engine.state.pausedReason, null);
  } finally { process.emit('SIGINT'); await loop; }
});

test('coalesces burst updates and never overlaps ticks; SIGINT waits for the in-flight tick', async () => {
  const h = fixture();
  const releases = [];
  let calls = 0;
  let running = 0;
  let maximumRunning = 0;
  let finished = false;
  h.engine.tick = async () => {
    calls++;
    running++;
    maximumRunning = Math.max(maximumRunning, running);
    await new Promise((resolve) => releases.push(resolve));
    running--;
  };
  const originalInterruptListeners = process.listenerCount('SIGINT');
  const loop = runLoop(h).then(() => { finished = true; });
  try {
    await until(() => calls === 1);
    for (let i = 0; i < 30; i++) {
      h.callbacks.get(0).callback({ activeBin: 100 + i });
      h.callbacks.get(1).callback({});
    }
    assert.equal(calls, 1);
    releases.shift()();
    await until(() => calls === 2);
    process.emit('SIGINT');
    await turn();
    assert.equal(finished, false, 'a stop must not abandon an in-flight operation');
    releases.shift()();
    await loop;
    assert.equal(calls, 2, 'burst events should collapse into one subsequent fresh tick');
    assert.equal(maximumRunning, 1);
    assert.deepEqual(h.removed.sort(), [0, 1]);
    assert.equal(process.listenerCount('SIGINT'), originalInterruptListeners);
  } finally {
    if (!finished) {
      process.emit('SIGINT');
      for (const release of releases.splice(0)) release();
      await loop;
    }
  }
});

test('pool notifications only schedule when active bin changes, while wallet changes still schedule', async () => {
  const h = fixture();
  let calls = 0;
  h.engine.tick = async () => { calls++; };
  const loop = runLoop(h);
  try {
    await until(() => calls === 1);
    h.callbacks.get(0).callback({ activeBin: 100 });
    await until(() => calls === 2);
    for (let i = 0; i < 20; i++) h.callbacks.get(0).callback({ activeBin: 100 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls, 2);
    h.callbacks.get(0).callback({ activeBin: 101 });
    await until(() => calls === 3);
    h.callbacks.get(1).callback({});
    await until(() => calls === 4);
  } finally {
    process.emit('SIGINT');
    await loop;
  }
});

test('repeated errors exit when engine pauses and redact provider credentials from logs', async () => {
  const h = fixture({ config: { fallbackPollMs: 5 } });
  let calls = 0;
  h.engine.tick = async () => {
    calls++;
    if (calls === 3) h.engine.state.pausedReason = 'Repeated execution errors';
    throw new Error(`Failed fetch from ${h.config.rpcHttpUrl}`);
  };
  await runLoop(h);
  assert.equal(calls, 3);
  assert.deepEqual(h.removed.sort(), [0, 1]);
  const errors = h.logs.filter((entry) => entry.event === 'error');
  assert.equal(errors.length, 3);
  assert.ok(errors.every((entry) => !entry.message.includes('private-test-key')));
  assert.ok(errors.every((entry) => entry.message.includes('[RPC endpoint]')));
});

test('once mode performs one tick without starting subscriptions or signal listeners', async () => {
  const h = fixture();
  let calls = 0;
  h.engine.tick = async () => { calls++; return 'single-result'; };
  const originalInterruptListeners = process.listenerCount('SIGINT');
  assert.equal(await runLoop({ ...h, once: true }), 'single-result');
  assert.equal(calls, 1);
  assert.equal(h.callbacks.size, 0);
  assert.equal(process.listenerCount('SIGINT'), originalInterruptListeners);
});

test('failure to register the second subscription removes the first and disables its stale callback', async () => {
  const h = fixture();
  const originalSubscribe = h.connection.onAccountChange;
  const initialSigintListeners = process.listenerCount('SIGINT');
  const initialSigtermListeners = process.listenerCount('SIGTERM');
  let subscriptions = 0;
  let staleCallback;
  let ticks = 0;
  h.engine.tick = async () => { ticks++; };
  h.connection.onAccountChange = (...args) => {
    if (++subscriptions === 2) throw new Error('Second subscription failed');
    staleCallback = args[1];
    return originalSubscribe(...args);
  };
  await assert.rejects(runLoop(h), /Second subscription failed/);
  assert.deepEqual(h.removed, [0]);
  assert.equal(h.callbacks.size, 0);
  assert.equal(process.listenerCount('SIGINT'), initialSigintListeners);
  assert.equal(process.listenerCount('SIGTERM'), initialSigtermListeners);
  staleCallback({ activeBin: 123 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ticks, 0, 'a queued callback must not restart execution after startup failed');
});

test('a startup logger failure cleans up both registered subscriptions and cannot leave execution active', async () => {
  const h = fixture();
  const originalSubscribe = h.connection.onAccountChange;
  const initialSigintListeners = process.listenerCount('SIGINT');
  const initialSigtermListeners = process.listenerCount('SIGTERM');
  const staleCallbacks = [];
  let ticks = 0;
  h.engine.tick = async () => { ticks++; };
  h.connection.onAccountChange = (...args) => {
    staleCallbacks.push(args[1]);
    return originalSubscribe(...args);
  };
  h.logger = (entry) => {
    if (entry.event === 'watching') throw new Error('Startup logger failed');
    h.logs.push(entry);
  };
  await assert.rejects(runLoop(h), /Startup logger failed/);
  assert.deepEqual(h.removed.sort(), [0, 1]);
  assert.equal(h.callbacks.size, 0);
  assert.equal(process.listenerCount('SIGINT'), initialSigintListeners);
  assert.equal(process.listenerCount('SIGTERM'), initialSigtermListeners);
  staleCallbacks[0]({ activeBin: 123 });
  staleCallbacks[1]({});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ticks, 0);
});
