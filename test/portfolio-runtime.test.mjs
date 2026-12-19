import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPortfolio } from '../src/portfolio-runtime.mjs';
import { RpcRateLimitError, RpcUnavailableError } from '../src/rpc.mjs';
import { randomUUID } from 'node:crypto';

const key = n => fixturePublicKey(n);
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, timeout = 2500) {
  const end = Date.now() + timeout;
  while (!predicate()) { if (Date.now() >= end) throw new Error('Portfolio runtime did not reach expected state.'); await turn(); }
}
function fixture(count = 3, overrides = {}) {
  const logs = [], callbacks = new Map(), removed = [];
  const baseConfig = { debounceMs: 0, fallbackPollMs: 60_000, retryBackoffMs: 1, ...overrides };
  const entries = Array.from({ length: count }, (_, i) => ({
    config: { ...baseConfig, poolAddress: key(i + 2).toBase58(), positionAddress: key(i + 12).toBase58(),
      rpcHttpUrl: 'https://rpc.invalid?api-key=synthetic-secret', rpcWsUrl: 'wss://rpc.invalid?api-key=synthetic-secret' },
    engine: { owner: key(1), state: { pending: null, pausedReason: null }, adapter: { decodeActiveBin: data => data.activeBin }, tick: async () => {} },
  }));
  let id = 0;
  const connection = { onAccountChange(address, callback, commitment) { callbacks.set(id, { address, callback, commitment }); return id++; },
    async removeAccountChangeListener(n) { removed.push(n); callbacks.delete(n); } };
  return { entries, baseConfig, connection, callbacks, removed, logs, logger: value => logs.push(value) };
}

test('temporary transport outage defers all pools and successful reads clear its visible waiting state', async () => {
  const h = fixture(2); let firstCalls = 0, laterCalls = 0;
  const failedAt = Date.now();
  h.entries[0].engine.tick = async () => { if (++firstCalls === 1) throw new RpcUnavailableError(1000); };
  h.entries[1].engine.tick = async () => { laterCalls++; assert(Date.now() - failedAt >= 950); };
  const running = runPortfolio(h);
  try {
    await until(() => h.logs.some(event => event.event === 'rpc_unavailable'));
    assert.equal(laterCalls, 0);
    await until(() => laterCalls === 1);
    assert.equal(firstCalls, 2); assert.equal(h.entries[0].engine.state.pausedReason, null);
    assert(h.logs.some(event => event.event === 'rpc_recovered'));
  } finally { process.emit('SIGINT'); await running; }
});

test('network failure after a send preserves the pending barrier across Stop and exact-signature recovery', async () => {
  const h = fixture(2); let sent = 0, recovered = 0, otherSpent = 0;
  const signature = 'unknown-sent-transport-fixture';
  h.entries[0].engine.tick = async () => {
    sent++; h.entries[0].engine.state.pending = { signature };
    throw new RpcUnavailableError(1000);
  };
  h.entries[0].engine.reconcilePending = async () => {
    recovered++; assert.equal(otherSpent, 0); assert.equal(sent, 1);
    assert.equal(h.entries[0].engine.state.pending.signature, signature);
    if (recovered === 1) throw new RpcUnavailableError(1000);
    h.entries[0].engine.state.pending = null;
  };
  h.entries[1].engine.tick = async () => { otherSpent++; };
  const firstRun = runPortfolio(h);
  await until(() => h.logs.some(event => event.event === 'rpc_unavailable'));
  process.emit('SIGINT'); await firstRun;
  assert.equal(sent, 1); assert.equal(recovered, 0); assert.equal(otherSpent, 0);
  assert.equal(h.entries[0].engine.state.pending.signature, signature);
  const secondRun = runPortfolio(h);
  try {
    await until(() => otherSpent === 1);
    assert.equal(recovered, 2); assert.equal(sent, 1, 'a submitted transaction must never be replayed');
    assert.equal(h.entries[0].engine.state.pending, null);
  } finally { process.emit('SIGINT'); await secondRun; }
});

test('three pools coalesce updates while complete engine ticks never overlap', async () => {
  const h = fixture(); let release, active = 0, maximum = 0;
  const counts = [0, 0, 0];
  for (const [index, { engine }] of h.entries.entries()) engine.tick = async () => {
    counts[index]++; maximum = Math.max(maximum, ++active);
    if (index === 0 && counts[index] === 1) await new Promise(resolve => { release = resolve; });
    active--;
  };
  const listeners = process.listenerCount('SIGINT');
  const running = runPortfolio(h);
  try {
    await until(() => counts[0] === 1);
    for (let n = 0; n < 40; n++) { h.callbacks.get(1).callback({ activeBin: n }); h.callbacks.get(3).callback({}); }
    assert.deepEqual(counts, [1, 0, 0]);
    release(); await until(() => counts[0] === 2 && counts[1] > 0 && counts[2] > 0);
    assert.equal(maximum, 1); assert.equal(h.callbacks.size, 4);
  } finally { process.emit('SIGINT'); release?.(); await running; }
  assert.deepEqual(h.removed.sort(), [0, 1, 2, 3]); assert.equal(process.listenerCount('SIGINT'), listeners);
});

test('one unresolved signature gets exclusive reconciliation and blocks every pool from spending', async () => {
  const h = fixture(); let release, reconciliations = 0; const financial = [0, 0, 0];
  h.entries[0].engine.state.pending = { signature: 'fixture-pending' };
  h.entries[0].engine.reconcilePending = async () => { reconciliations++; await new Promise(resolve => { release = resolve; }); h.entries[0].engine.state.pending = null; };
  h.entries.forEach(({ engine }, i) => { engine.tick = async () => { financial[i]++; }; });
  const running = runPortfolio(h);
  try {
    await until(() => reconciliations === 1);
    for (let n = 0; n < 20; n++) h.callbacks.get(1).callback({ activeBin: n });
    assert.deepEqual(financial, [0, 0, 0]);
    release(); await until(() => financial[1] === 1 && financial[2] === 1);
    assert.equal(financial[0], 0); assert(h.logs.some(event => event.event === 'portfolio_pending_barrier'));
  } finally { process.emit('SIGINT'); release?.(); await running; }
});

test('rate-limited confirmation recovery keeps the worker alive and blocks other pools until the signature clears', async () => {
  const h = fixture(2);
  let sent = 0, recovered = 0, otherSpent = 0;
  h.entries[0].engine.tick = async () => {
    sent++;
    h.entries[0].engine.state.pending = { signature: 'already-sent-fixture' };
    throw new Error('Confirmation outcome is unknown.');
  };
  h.entries[0].engine.reconcilePending = async () => {
    recovered++;
    assert.equal(otherSpent, 0);
    assert.equal(sent, 1);
    if (recovered === 1) throw new RpcRateLimitError(1000);
    h.entries[0].engine.state.pending = null;
  };
  h.entries[1].engine.tick = async () => { otherSpent++; };
  const running = runPortfolio(h);
  try {
    await until(() => h.logs.some(event => event.event === 'rpc_rate_limited'));
    assert.equal(otherSpent, 0);
    assert.equal(sent, 1);
    await until(() => otherSpent === 1);
    assert.equal(recovered, 2);
    assert.equal(sent, 1, 'the originally submitted transaction is never replayed');
    assert.equal(h.entries[0].engine.state.pending, null);
    assert(h.logs.some(event => event.event === 'portfolio_pending_barrier'));
  } finally { process.emit('SIGINT'); await running; }
});

test('once mode keeps all other positions untouched when reconciliation remains unknown', async () => {
  const h = fixture(); let reconciled = 0, spent = 0;
  h.entries[1].engine.state.pending = { signature: 'fixture-unknown' };
  h.entries[1].engine.reconcilePending = async () => { reconciled++; return false; };
  h.entries.forEach(({ engine }) => { engine.tick = async () => { spent++; }; });
  const result = await runPortfolio({ ...h, once: true });
  assert.equal(reconciled, 1); assert.equal(spent, 0); assert.equal(result.pending.length, 1); assert.equal(h.callbacks.size, 0);
});

test('a newly uncertain first position blocks later once-mode ticks without resubmission', async () => {
  const h = fixture(); let later = 0;
  h.entries[0].engine.tick = async () => { h.entries[0].engine.state.pending = { signature: 'new-unknown' }; throw new Error('unknown submission'); };
  h.entries.slice(1).forEach(({ engine }) => { engine.tick = async () => { later++; }; });
  const result = await runPortfolio({ ...h, once: true });
  assert.equal(later, 0); assert.equal(result.pending.length, 1);
});

test('an ordinary per-position pause does not prevent the other positions from running', async () => {
  const h = fixture(); const calls = [0, 0, 0];
  h.entries.forEach(({ engine }, index) => { engine.tick = async () => {
    calls[index]++; if (index === 0) { engine.state.pausedReason = 'selected LP needs inspection'; throw new Error(engine.state.pausedReason); }
  }; });
  const result = await runPortfolio({ ...h, once: true });
  assert.deepEqual(calls, [1, 1, 1]); assert.equal(result.paused.length, 1); assert.equal(result.errors.length, 1);
});

test('a public-RPC rate limit defers all pools and error output redacts the shared endpoint', async () => {
  const h = fixture(); let later = 0;
  h.entries[0].engine.tick = async () => { throw new RpcRateLimitError(1000); };
  h.entries.slice(1).forEach(({ engine }) => { engine.tick = async () => { later++; }; });
  const running = runPortfolio(h);
  try { await until(() => h.logs.some(event => event.event === 'rpc_rate_limited')); assert.equal(later, 0); }
  finally { process.emit('SIGINT'); await running; }
  const redacted = fixture(1);
  redacted.entries[0].engine.tick = async () => { throw new Error(redacted.entries[0].config.rpcHttpUrl); };
  await runPortfolio({ ...redacted, once: true });
  assert.equal(JSON.stringify(redacted.logs).includes('synthetic-secret'), false);
});

test('global Stop during an in-flight tick waits for it and never begins another position', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-stop-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert(path.basename(directory).startsWith('portfolio-stop-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const h = fixture(2, { stopRequestFile: path.join(directory, 'stop') });
  let release, first = false, second = false, finished = false;
  h.entries[0].engine.tick = async () => { first = true; await new Promise(resolve => { release = resolve; }); };
  h.entries[1].engine.tick = async () => { second = true; };
  const running = runPortfolio(h).then(() => { finished = true; });
  await until(() => first);
  fs.writeFileSync(h.baseConfig.stopRequestFile, '{}'); h.callbacks.get(1).callback({ activeBin: 100 });
  await turn(); assert.equal(finished, false); assert.equal(second, false);
  release(); await running; assert.equal(second, false);
  const stopped = fixture(2, { stopRequestFile: h.baseConfig.stopRequestFile });
  await runPortfolio({ ...stopped, once: true }); assert.equal(stopped.callbacks.size, 0);
});

test('subscription failure and startup logger failure clean every listener and invalidate stale callbacks', async () => {
  for (const failLogger of [false, true]) {
    const h = fixture(2); let ticks = 0;
    h.entries.forEach(({ engine }) => { engine.tick = async () => { ticks++; }; });
    const registration = h.connection.onAccountChange; let registrations = 0;
    if (!failLogger) h.connection.onAccountChange = (...args) => { if (++registrations === 2) throw new Error('subscription failed'); return registration(...args); };
    else h.logger = () => { throw new Error('watching logger failed'); };
    let stale;
    const original = h.connection.onAccountChange;
    h.connection.onAccountChange = (...args) => { stale ??= args[1]; return original(...args); };
    const before = process.listenerCount('SIGINT');
    await assert.rejects(runPortfolio(h), /failed/);
    stale({ activeBin: 100 }); await turn();
    assert.equal(ticks, 0); assert.equal(h.callbacks.size, 0); assert.equal(process.listenerCount('SIGINT'), before);
  }
});

test('duplicate positions, mixed owners and a non-global Stop path are refused', async () => {
  for (const alter of [h => { h.entries[1].config.positionAddress = h.entries[0].config.positionAddress; },
    h => { h.entries[1].engine.owner = key(20); }, h => { h.entries[1].config.stopRequestFile = 'another-stop'; }]) {
    const h = fixture(2); alter(h); await assert.rejects(runPortfolio({ ...h, once: true }));
    assert.equal(h.callbacks.size, 0);
  }
});

test('same-pool positions share one stream and both receive changes without overlapping wallet operations', async () => {
  const h = fixture(2);
  h.entries[1].config.poolAddress = h.entries[0].config.poolAddress;
  const calls = [0, 0]; let active = 0, maximum = 0, release;
  h.entries.forEach(({ engine }, index) => { engine.tick = async () => {
    calls[index]++; maximum = Math.max(maximum, ++active);
    engine.lastObservedActiveBin = 100;
    if (index === 0 && calls[index] === 1) await new Promise(resolve => { release = resolve; });
    active--;
  }; });
  const running = runPortfolio(h);
  try {
    await until(() => calls[0] === 1);
    assert.equal(h.callbacks.size, 2, 'one shared pool subscription plus one wallet subscription');
    h.callbacks.get(0).callback({ activeBin: 101 });
    assert.deepEqual(calls, [1, 0]);
    release(); await until(() => calls[0] === 2 && calls[1] === 1);
    assert.equal(maximum, 1);
    h.callbacks.get(0).callback({ activeBin: 102 });
    await until(() => calls[0] === 3 && calls[1] === 2);
    assert.equal(maximum, 1);
  } finally { process.emit('SIGINT'); release?.(); await running; }
  assert.deepEqual(h.removed.sort(), [0, 1]);
});

test('same-pool pending signatures block sibling spending and per-position strategy changes stay isolated', async t => {
  const h = fixture(2);
  h.entries[1].config.poolAddress = h.entries[0].config.poolAddress;
  const calls = [0, 0]; let reconciled = 0, release;
  h.entries[0].engine.state.pending = { signature: 'same-pool-unknown' };
  h.entries[0].engine.reconcilePending = async () => {
    reconciled++; assert.deepEqual(calls, [0, 0]);
    await new Promise(resolve => { release = resolve; }); h.entries[0].engine.state.pending = null;
  };
  h.entries.forEach(({ engine }, index) => { engine.tick = async () => { calls[index]++; }; });
  const running = runPortfolio(h);
  try {
    await until(() => reconciled === 1);
    h.callbacks.get(0).callback({ activeBin: 100 });
    assert.deepEqual(calls, [0, 0]);
    release(); await until(() => calls[0] === 1 && calls[1] === 1);
    assert.equal(h.entries[0].engine.state.pending, null);
  } finally { process.emit('SIGINT'); release?.(); await running; }

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const modes = [{ id: 'first', revision: 1, enabled: true }, { id: 'second', revision: 1, enabled: false }];
  const isolated = fixture(2), strategyCalls = [0, 0];
  isolated.entries[1].config.poolAddress = isolated.entries[0].config.poolAddress;
  isolated.entries.forEach(({ engine }, index) => {
    engine.readActiveMode = () => modes[index];
    engine.tick = async () => { strategyCalls[index]++; };
  });
  const strategyRun = runPortfolio(isolated);
  try {
    t.mock.timers.tick(0); await turn(); assert.deepEqual(strategyCalls, [1, 1]);
    modes[1] = { ...modes[1], revision: 2, enabled: true };
    t.mock.timers.tick(250); await turn(); t.mock.timers.tick(0); await turn();
    assert.deepEqual(strategyCalls, [1, 2], 'a strategy revision only wakes its own LP, even in the same pool');
  } finally { process.emit('SIGINT'); await strategyRun; }
});

function manualFixture(h, index = 1) {
  const job = { id: randomUUID(), positionAddress: h.entries[index].config.positionAddress, poolAddress: h.entries[index].config.poolAddress };
  let claimed = false;
  const events = [];
  const manualActive = { async recover() {}, async claim(requestId) {
    if (claimed || (requestId && requestId !== job.id)) return null;
    claimed = true; events.push('claim'); return job;
  }, async prepared() { events.push('prepared'); }, async settle(_job, engine) { events.push(engine.state.pending ? 'uncertain' : 'settled'); } };
  return { job, manualActive, events };
}

test('a running worker prioritizes manual requests and still serializes their whole operation against automatic ticks', async () => {
  const h = fixture(); const m = manualFixture(h); let release, manualRunning = false; const automatic = [0, 0, 0];
  h.entries.forEach(({ engine }, i) => { engine.tick = async () => { assert.equal(manualRunning, false); automatic[i]++; }; });
  h.entries[1].engine.rebalanceActive = async (_job, callbacks) => {
    manualRunning = true; await callbacks.onPrepared({ signature: 'manual-signature' });
    await new Promise(resolve => { release = resolve; }); manualRunning = false;
  };
  const running = runPortfolio({ ...h, manualActive: m.manualActive });
  try {
    await until(() => manualRunning); assert.deepEqual(automatic, [0, 0, 0]);
    h.callbacks.get(0).callback({ activeBin: 100 });
    release(); await until(() => automatic.every(count => count > 0));
    assert.deepEqual(m.events, ['claim', 'prepared', 'settled']);
  } finally { process.emit('SIGINT'); release?.(); await running; }
});

test('dedicated manual once mode reconciles pending first, executes only the requested job and never ticks automatic management', async () => {
  const h = fixture(); const m = manualFixture(h); const order = []; let automatic = 0;
  h.entries[0].engine.state.pending = { signature: 'old-pending' };
  h.entries[0].engine.reconcilePending = async () => { order.push('reconcile'); h.entries[0].engine.state.pending = null; };
  h.entries.forEach(({ engine }) => { engine.tick = async () => { automatic++; }; });
  h.entries[1].engine.rebalanceActive = async () => { order.push('manual'); };
  await runPortfolio({ ...h, once: true, manualActive: m.manualActive, manualRequestId: m.job.id });
  assert.deepEqual(order, ['reconcile', 'manual']); assert.equal(automatic, 0);
  await runPortfolio({ ...h, once: true, manualActive: m.manualActive, manualRequestId: m.job.id });
  assert.deepEqual(order, ['reconcile', 'manual']); assert.equal(automatic, 0, 'the same request is never automatically retried');
});

test('uncertain manual outcome preserves the global barrier and does not run a different position', async () => {
  const h = fixture(); const m = manualFixture(h); let automatic = 0;
  h.entries.forEach(({ engine }) => { engine.tick = async () => { automatic++; }; });
  h.entries[1].engine.rebalanceActive = async () => { h.entries[1].engine.state.pending = { signature: 'manual-pending', manualActiveRequestId: m.job.id }; throw new Error('unknown outcome'); };
  const result = await runPortfolio({ ...h, once: true, manualActive: m.manualActive, manualRequestId: m.job.id });
  assert.equal(result.pending.length, 1); assert.equal(automatic, 0); assert.deepEqual(m.events, ['claim', 'uncertain']);
});

test('mode generation polling seeds startup once and wakes only the changed position', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2); const calls = [0, 0]; const modes = [{ revision: 1, enabled: false, id: 'first' }, { revision: 1, enabled: false, id: 'second' }];
  h.entries.forEach(({ engine }, index) => { engine.readActiveMode = () => modes[index]; engine.tick = async () => { calls[index]++; }; });
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn();
    assert.deepEqual(calls, [1, 1]);
    t.mock.timers.tick(250); await turn();
    assert.deepEqual(calls, [1, 1], 'the first mode poll must not duplicate the initial full refresh');
    const previous = [...calls]; modes[1] = { ...modes[1], revision: 2, enabled: true };
    t.mock.timers.tick(250); await turn(); t.mock.timers.tick(0); await turn();
    assert.equal(calls[1], previous[1] + 1); assert.equal(calls[0], previous[0]);
    assert(h.logs.some(row => row.event === 'watching_portfolio' && row.activeModeProtocolVersion === 1));
  } finally { process.emit('SIGINT'); await running; }
});

test('unchanged pool notifications use the refreshed bin while periodic fee checks still run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1, { fallbackPollMs: 1000 }); let calls = 0, bin = 100;
  h.entries[0].engine.tick = async () => { calls++; h.entries[0].engine.lastObservedActiveBin = bin; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 1);
    for (let n = 0; n < 40; n++) h.callbacks.get(0).callback({ activeBin: 100 });
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 1);
    t.mock.timers.tick(1000); await turn(); t.mock.timers.tick(0); await turn();
    assert.equal(calls, 2, 'fees must be checked without requiring the active bin to change');
    bin = 101; h.callbacks.get(0).callback({ activeBin: bin });
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 3, 'a changed price must wake immediately');
    for (let n = 0; n < 40; n++) h.callbacks.get(0).callback({ activeBin: bin });
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 3);
  } finally { process.emit('SIGINT'); await running; }
});

test('fallback deadlines coalesce into an in-flight tick without suppressing the next fee check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1, { fallbackPollMs: 100 }); let calls = 0, release;
  h.entries[0].engine.tick = async () => { if (++calls === 1) await new Promise(resolve => { release = resolve; }); };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 1);
    t.mock.timers.tick(1000); await turn(); assert.equal(calls, 1);
    release(); await turn(); t.mock.timers.tick(0); await turn();
    assert.equal(calls, 1, 'ten elapsed fallback deadlines do not trigger an immediate duplicate full tick');
    t.mock.timers.tick(100); await turn(); t.mock.timers.tick(0); await turn();
    assert.equal(calls, 2);
  } finally { process.emit('SIGINT'); release?.(); await running; }
});

test('a real streamed price change during a tick remains queued after periodic coalescing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1, { fallbackPollMs: 100 }); let calls = 0, release;
  h.entries[0].engine.tick = async () => {
    h.entries[0].engine.lastObservedActiveBin = calls === 0 ? 100 : 101;
    if (++calls === 1) await new Promise(resolve => { release = resolve; });
  };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn();
    for (let n = 0; n < 40; n++) h.callbacks.get(0).callback({ activeBin: 101 });
    t.mock.timers.tick(1000); await turn(); assert.equal(calls, 1);
    release(); await turn(); assert.equal(calls, 2, 'one follow-up processes the genuine price change');
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 2);
  } finally { process.emit('SIGINT'); release?.(); await running; }
});

test('a repeated stream bin is not stale when a completed refresh has observed a different bin', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1, { fallbackPollMs: 100 }); let calls = 0, bin = 100;
  h.entries[0].engine.tick = async () => { calls++; h.entries[0].engine.lastObservedActiveBin = bin; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn();
    h.callbacks.get(0).callback({ activeBin: 100 });
    bin = 101; t.mock.timers.tick(100); await turn(); t.mock.timers.tick(0); await turn(); assert.equal(calls, 2);
    bin = 100; h.callbacks.get(0).callback({ activeBin: 100 });
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 3);
  } finally { process.emit('SIGINT'); await running; }
});

const feeRetry = () => ({ retry: { kind: 'fee-compound', reason: 'position_amounts_changed_before_submission' } });
const confirmedEndpoint = () => ({ status: 'confirmed', retry: { kind: 'active-recycle', reason: 'confirmed_endpoint_step' } });

test('confirmed endpoint catch-up uses normal debounce after every step and shares the wallet fairly', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2, { debounceMs: 40 }); let upper = 104, rotations = 0, calls = 0, active = 0, maximum = 0;
  const order = [];
  h.entries[0].engine.tick = async () => {
    order.push(0); calls++; maximum = Math.max(maximum, ++active);
    try {
      if (upper >= 108) return;
      upper++; rotations++;
      return confirmedEndpoint();
    } finally { active--; }
  };
  h.entries[1].engine.tick = async () => { order.push(1); maximum = Math.max(maximum, ++active); active--; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(40); await turn(); assert.deepEqual(order, [0, 1]); assert.equal(rotations, 1);
    for (let n = 0; n < 4; n++) {
      t.mock.timers.tick(39); await turn(); assert.equal(calls, n + 1);
      t.mock.timers.tick(1); await turn(); assert.equal(calls, n + 2);
    }
    assert.equal(upper, 108); assert.equal(rotations, 4); assert.equal(maximum, 1);
    assert.deepEqual(h.logs.filter(row => row.event === 'active_recycle_followup').map(row => row.retryAfterMs), [40, 40, 40, 40]);
    t.mock.timers.tick(5000); await turn(); assert.equal(calls, 5, 'inside-range hold ends automatic catch-up');
  } finally { process.emit('SIGINT'); await running; }
});

test('confirmed endpoint with zero debounce yields a timer turn and Stop cancels its queued follow-up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1); let calls = 0;
  h.entries[0].engine.tick = async () => { calls++; return confirmedEndpoint(); };
  const running = runPortfolio(h);
  t.mock.timers.tick(0); await turn(); assert.equal(calls, 1);
  assert.equal(h.logs.find(row => row.event === 'active_recycle_followup').retryAfterMs, 1);
  process.emit('SIGINT'); await running;
  t.mock.timers.tick(1000); await turn(); assert.equal(calls, 1);
});

test('global RPC backoff overrides a confirmed endpoint fast follow-up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2, { debounceMs: 40 }); const calls = [0, 0];
  h.entries[0].engine.tick = async () => ++calls[0] === 1 ? confirmedEndpoint() : undefined;
  h.entries[1].engine.tick = async () => { if (++calls[1] === 1) throw new RpcRateLimitError(5000); };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(40); await turn(); assert.deepEqual(calls, [1, 1]);
    t.mock.timers.tick(4999); await turn(); assert.deepEqual(calls, [1, 1]);
    t.mock.timers.tick(1); await turn(); assert.deepEqual(calls, [2, 2]);
    assert(h.logs.some(row => row.event === 'rpc_recovered'));
  } finally { process.emit('SIGINT'); await running; }
});

test('pending signature overrides a confirmed-endpoint hint and keeps exact reconciliation pacing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1); let calls = 0, reconciled = 0;
  h.entries[0].engine.tick = async () => {
    if (++calls === 1) { h.entries[0].engine.state.pending = { signature: 'still-pending-endpoint', activeRecycle: true }; return confirmedEndpoint(); }
  };
  h.entries[0].engine.reconcilePending = async () => { reconciled++; h.entries[0].engine.state.pending = null; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 1); assert.equal(reconciled, 0);
    t.mock.timers.tick(249); await turn(); assert.equal(reconciled, 0);
    t.mock.timers.tick(1); await turn(); assert.equal(reconciled, 1); assert.equal(calls, 1);
    t.mock.timers.tick(999); await turn(); assert.equal(calls, 1);
    t.mock.timers.tick(1); await turn(); assert.equal(calls, 2);
    assert(h.logs.filter(row => row.event === 'active_recycle_followup').every(row => row.reason !== 'confirmed_endpoint_step'));
  } finally { process.emit('SIGINT'); await running; }
});

test('unconfirmed endpoint hints and repeated unsigned waits retain bounded retry pacing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2, { fallbackPollMs: 5000 }); const calls = [0, 0];
  h.entries[0].engine.tick = async () => {
    calls[0]++;
    return { status: 'dry-run', retry: { kind: 'active-recycle', reason: 'confirmed_endpoint_step' } };
  };
  h.entries[1].engine.tick = async () => { calls[1]++; return { retry: { kind: 'active-recycle', reason: 'fresh_position_check' } }; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.deepEqual(calls, [1, 1]);
    for (let n = 2; n <= 4; n++) { t.mock.timers.tick(1000); await turn(); assert.deepEqual(calls, [n, n]); }
    t.mock.timers.tick(4999); await turn(); assert.deepEqual(calls, [4, 4]);
    t.mock.timers.tick(1); await turn(); assert.deepEqual(calls, [5, 5]);
    const delays = h.logs.filter(row => row.event === 'active_recycle_followup' && row.position === h.entries[0].config.positionAddress).map(row => row.retryAfterMs);
    assert.deepEqual(delays, [1000, 1000, 1000, 5000, 5000]);
  } finally { process.emit('SIGINT'); await running; }
});

test('Active recycling catches up through fresh one-bin operations and stops following up once price is inside', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2); let upper = 104, ticks = 0, rotations = 0, siblingTicks = 0;
  h.entries[0].engine.tick = async () => {
    ticks++;
    if (upper >= 107) return;
    upper++; rotations++;
    return { retry: { kind: 'active-recycle', reason: 'fresh_position_check' } };
  };
  h.entries[1].engine.tick = async () => { siblingTicks++; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn();
    assert.equal(upper, 105); assert.equal(siblingTicks, 1);
    for (let count = 0; count < 3; count++) { t.mock.timers.tick(1000); await turn(); }
    assert.equal(upper, 107); assert.equal(rotations, 3); assert.equal(ticks, 4);
    t.mock.timers.tick(5000); await turn(); assert.equal(ticks, 4, 'the same endpoint cannot be recycled twice without a fresh outside-range decision');
  } finally { process.emit('SIGINT'); await running; }
});

test('recovered Active rotation refreshes before catch-up while every other pending operation keeps its existing behavior', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1); let ticks = 0, reconciled = 0;
  h.entries[0].engine.state.pending = { signature: 'exact-recycle-packet', activeRecycle: true };
  h.entries[0].engine.reconcilePending = async () => { reconciled++; h.entries[0].engine.state.pending = null; };
  h.entries[0].engine.tick = async () => { ticks++; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.equal(reconciled, 1); assert.equal(ticks, 0);
    t.mock.timers.tick(999); await turn(); assert.equal(ticks, 0);
    t.mock.timers.tick(1); await turn(); assert.equal(ticks, 1);
  } finally { process.emit('SIGINT'); await running; }
});

test('eligible compounding refreshes after an unsigned wait without any price notification or fallback deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1); let calls = 0;
  h.entries[0].engine.tick = async () => ++calls < 3 ? feeRetry() : undefined;
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.equal(calls, 1);
    t.mock.timers.tick(999); await turn(); assert.equal(calls, 1);
    t.mock.timers.tick(1); await turn(); assert.equal(calls, 2);
    t.mock.timers.tick(1000); await turn(); assert.equal(calls, 3);
    t.mock.timers.tick(5000); await turn(); assert.equal(calls, 3, 'a successful fresh tick ends the retry episode');
    assert.deepEqual(h.logs.filter(row => row.event === 'fee_compound_retry').map(row => row.quickAttempt), [1, 2]);
  } finally { process.emit('SIGINT'); await running; }
});

test('persistent compound waits get only three quick retries and do not starve another position', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2); const calls = [0, 0];
  h.entries[0].engine.tick = async () => { calls[0]++; return feeRetry(); };
  h.entries[1].engine.tick = async () => { calls[1]++; };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.deepEqual(calls, [1, 1]);
    for (let count = 2; count <= 4; count++) { t.mock.timers.tick(1000); await turn(); assert.equal(calls[0], count); }
    t.mock.timers.tick(5000); await turn(); assert.deepEqual(calls, [4, 1]);
    const retries = h.logs.filter(row => row.event === 'fee_compound_retry');
    assert.deepEqual(retries.map(row => row.quickAttempt), [1, 2, 3, null]);
    assert.equal(retries.at(-1).retryAfterMs, h.baseConfig.fallbackPollMs);
    t.mock.timers.tick(55000); await turn(); assert.deepEqual(calls, [5, 2]);
    assert.equal(h.logs.filter(row => row.event === 'fee_compound_retry').at(-1).quickAttempt, null,
      'persistent waits stay paced instead of starting another quick burst');
  } finally { process.emit('SIGINT'); await running; }
});

test('shared RPC cooldown takes priority over an already scheduled compound retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(2); const calls = [0, 0];
  h.entries[0].engine.tick = async () => ++calls[0] === 1 ? feeRetry() : undefined;
  h.entries[1].engine.tick = async () => { if (++calls[1] === 1) throw new RpcRateLimitError(5000); };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.deepEqual(calls, [1, 1]);
    t.mock.timers.tick(4999); await turn(); assert.deepEqual(calls, [1, 1]);
    t.mock.timers.tick(1); await turn(); assert.deepEqual(calls, [2, 2]);
    assert(h.logs.some(row => row.event === 'rpc_recovered'));
  } finally { process.emit('SIGINT'); await running; }
});

test('Stop cancels a queued fresh compound retry before another tick begins', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compound-retry-stop-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert(path.basename(directory).startsWith('compound-retry-stop-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const h = fixture(1, { stopRequestFile: path.join(directory, 'stop') }); let calls = 0;
  h.entries[0].engine.tick = async () => { calls++; return feeRetry(); };
  const running = runPortfolio(h);
  t.mock.timers.tick(0); await turn(); assert.equal(calls, 1);
  fs.writeFileSync(h.baseConfig.stopRequestFile, '{}');
  t.mock.timers.tick(1000); await running;
  assert.equal(calls, 1);
});

test('a pending signature overrides a retry hint and receives exact reconciliation rather than a new tick', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1); let ticks = 0, reconciled = 0;
  h.entries[0].engine.tick = async () => { ticks++; h.entries[0].engine.state.pending = { signature: 'exact-packet' }; return feeRetry(); };
  h.entries[0].engine.reconcilePending = async () => {
    reconciled++; assert.equal(h.entries[0].engine.state.pending.signature, 'exact-packet');
    h.entries[0].engine.state.pending = null;
  };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); assert.equal(ticks, 1);
    t.mock.timers.tick(250); await turn(); assert.equal(reconciled, 1); assert.equal(ticks, 1);
    t.mock.timers.tick(5000); await turn(); assert.equal(ticks, 1);
    assert.equal(h.logs.some(row => row.event === 'fee_compound_retry'), false);
  } finally { process.emit('SIGINT'); await running; }
});

test('a process Stop during a compound attempt does not schedule a follow-up after the attempt settles', async () => {
  const h = fixture(1); let release, calls = 0;
  h.entries[0].engine.tick = async () => { calls++; await new Promise(resolve => { release = resolve; }); return feeRetry(); };
  const running = runPortfolio(h);
  await until(() => calls === 1); process.emit('SIGINT'); release(); await running;
  assert.equal(calls, 1); assert.equal(h.logs.some(row => row.event === 'fee_compound_retry'), false);
});

test('scheduled retries call the fresh engine again and observe a disabled strategy before spending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = fixture(1); let calls = 0, enabled = true, spent = 0;
  h.entries[0].engine.tick = async () => {
    calls++;
    if (calls === 1) return feeRetry();
    if (enabled) spent++;
  };
  const running = runPortfolio(h);
  try {
    t.mock.timers.tick(0); await turn(); enabled = false;
    t.mock.timers.tick(1000); await turn(); assert.equal(calls, 2); assert.equal(spent, 0);
    t.mock.timers.tick(5000); await turn(); assert.equal(calls, 2);
  } finally { process.emit('SIGINT'); await running; }
});

test('once mode never repeats an unsigned compound wait and malformed retry results are ignored', async () => {
  const h = fixture(1); let calls = 0;
  h.entries[0].engine.tick = async () => { calls++; return feeRetry(); };
  await runPortfolio({ ...h, once: true }); assert.equal(calls, 1);
  assert.equal(h.logs.some(row => row.event === 'fee_compound_retry'), false);
  for (const retry of [{ kind: 'other', reason: 'changed' }, { kind: 'fee-compound', reason: 'invalid reason' }, { kind: 'fee-compound' }]) {
    const malformed = fixture(1); let ticks = 0;
    malformed.entries[0].engine.tick = async () => { ticks++; return { retry }; };
    await runPortfolio({ ...malformed, once: true }); assert.equal(ticks, 1);
    assert.equal(malformed.logs.some(row => row.event === 'fee_compound_retry'), false);
  }
});
