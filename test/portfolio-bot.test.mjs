import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { main, parsePortfolioOptions, createManualActiveCoordinator } from '../src/portfolio-bot.mjs';
import { portfolioFingerprint } from '../src/portfolio-store.mjs';
import { randomUUID } from 'node:crypto';
import { DEFAULT_POOL, normalizePoolDescriptor } from '../src/pool-config.mjs';

const key = n => fixturePublicKey(n);

test('empty closed-position portfolio refuses live startup before wallet or network access', async () => {
  const owner = key(1).toBase58();
  await assert.rejects(main(['run', '--live'], {
    readConfig: () => ({ ownerPublicKey: owner }),
    readPortfolio: () => ({ version: 1, owner, fundingPolicy: 'positions_only', selections: [], emptyReason: 'closed_positions' }),
    createConnection: () => assert.fail('An empty selection must not connect.'),
    readWalletOwner: () => assert.fail('An empty selection must not inspect the signing wallet.'),
    loadWallet: () => assert.fail('An empty selection must not load a signing key.'),
  }), /No selected portfolio/);
});
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-driver-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert(path.basename(directory).startsWith('portfolio-driver-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const owner = key(1);
  const config = { ownerPublicKey: owner.toBase58(), envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    stopRequestFile: path.join(directory, 'state.json.stop'), pool: DEFAULT_POOL, poolAddress: DEFAULT_POOL.address,
    walletFile: path.join(directory, 'unused-wallet.dpapi'), width: 2, minReserveLamports: 500_000_000n,
    maxTxFeeLamports: 100_000n, executionBufferLamports: 10_000_000n, oneBinAssetPolicy: 'larger' };
  const portfolio = { version: 1, owner: owner.toBase58(), fundingPolicy: 'positions_only', selections: [
    { pool: DEFAULT_POOL, positionAddress: key(11).toBase58() },
    { pool: normalizePoolDescriptor({ ...DEFAULT_POOL, address: key(2).toBase58() }), positionAddress: key(12).toBase58() },
  ] };
  const calls = { locks: [], unlocks: [], adapters: [], engines: [], loadWallet: 0, connection: 0, prints: [], runs: [] };
  const states = new Map();
  const connection = {};
  const dependencies = { readConfig: () => config, readPortfolio: () => portfolio, print: value => calls.prints.push(value),
    logger: value => calls.prints.push(value), readWalletOwner: () => null,
    createConnection: () => { calls.connection++; return connection; },
    loadWallet: () => { calls.loadWallet++; return { publicKey: owner }; },
    journalFactory: (file, walletOwner, poolAddress) => ({ lock() { calls.locks.push(file); }, unlock() { calls.unlocks.push(file); },
      load() { if (!states.has(file)) states.set(file, { version: 1, owner: walletOwner, poolAddress, phase: 'ready',
        positionAddress: null, newPositionAddress: null, nextSide: null, pending: null, pausedReason: null, consecutiveFailures: 0 }); return states.get(file); },
      save() {} }),
    createAdapter: async args => { calls.adapters.push(args); return { refresh: async () => ({ positions: [] }) }; },
    engineFactory: args => { calls.engines.push(args); return { owner: args.owner, state: args.state, adapter: args.adapter }; },
    runPortfolio: async args => { calls.runs.push(args); return { pending: [], paused: [], errors: [] }; } };
  return { config, portfolio, calls, states, connection, dependencies };
}

test('dry portfolio startup locks wallet plus each position and never loads a signing wallet', async t => {
  const h = fixture(t);
  await main(['run', '--once'], h.dependencies);
  assert.equal(h.calls.loadWallet, 0); assert.equal(h.calls.connection, 1);
  assert.equal(h.calls.locks.length, 3); assert.equal(h.calls.unlocks.length, 3);
  assert.equal(h.calls.unlocks.at(-1), h.config.stateFile);
  assert.equal(h.calls.engines.length, 2); assert.equal(h.calls.runs[0].once, true);
  for (const args of h.calls.engines) {
    assert.equal(args.connection, h.connection); assert.equal(args.wallet, undefined); assert.equal(args.live, false);
    assert.equal(args.config.walletFundingLimit, 'positions_only'); assert.equal(args.config.bootstrapWhenMissing, false);
    assert.equal(args.config.stopRequestFile, h.config.stopRequestFile); assert.equal(args.config.manageExistingOnly, true);
  }
});

test('only explicit --live loads the injected signer after every selected adapter is ready', async t => {
  const h = fixture(t);
  h.dependencies.loadWallet = () => { assert.equal(h.calls.adapters.length, 2); h.calls.loadWallet++; return { publicKey: key(1) }; };
  await main(['run', '--live', '--once'], h.dependencies);
  assert.equal(h.calls.loadWallet, 1); assert(h.calls.engines.every(args => args.live && args.wallet.publicKey.equals(key(1))));
});

test('status and offline doctor do not load keys, lock journals or initialize adapters', async t => {
  const h = fixture(t);
  await main(['doctor', '--offline'], h.dependencies);
  assert.equal(h.calls.connection, 0);
  await main(['status'], h.dependencies);
  assert.equal(h.calls.loadWallet + h.calls.locks.length + h.calls.adapters.length, 0);
  assert(h.calls.prints.some(value => typeof value === 'string' && value.includes('networkRequests')));
});

test('changed selection, wallet pending operation or child staged creation blocks startup before wallet loading', async t => {
  for (const mode of ['selection', 'wallet-pending', 'child-creating']) {
    const h = fixture(t);
    if (mode === 'selection') {
      let reads = 0;
      h.dependencies.readPortfolio = () => ++reads === 1 ? h.portfolio : { ...h.portfolio,
        selections: [{ ...h.portfolio.selections[0], positionAddress: key(20).toBase58() }] };
    } else {
      const file = mode === 'wallet-pending' ? h.config.stateFile : path.join(path.dirname(h.config.envFile), 'positions', h.portfolio.selections[0].positionAddress, 'state.json');
      h.states.set(file, { phase: mode === 'child-creating' ? 'creating' : 'ready',
        pending: mode === 'wallet-pending' ? { signature: 'unknown' } : null, newPositionAddress: null, nextSide: null });
    }
    await assert.rejects(main(['run', '--live'], h.dependencies), /changed|pending|manually created/);
    assert.equal(h.calls.loadWallet + h.calls.adapters.length, 0);
    assert.deepEqual([...h.calls.unlocks].sort(), [...h.calls.locks].sort());
  }
});

test('Stop arriving during adapter initialization prevents key loading and releases every lock', async t => {
  const h = fixture(t);
  h.dependencies.createAdapter = async args => { h.calls.adapters.push(args); fs.writeFileSync(h.config.stopRequestFile, '{}'); return {}; };
  await main(['run', '--live'], h.dependencies);
  assert.equal(h.calls.loadWallet, 0); assert.equal(h.calls.engines.length, 0);
  assert.deepEqual([...h.calls.unlocks].sort(), [...h.calls.locks].sort());
});

test('ordinary adapter failure pauses only its own position while a pending adapter failure blocks the whole wallet', async t => {
  const h = fixture(t);
  const create = h.dependencies.createAdapter;
  h.dependencies.createAdapter = async args => {
    if (args.config.positionAddress === h.portfolio.selections[0].positionAddress) throw new Error('invalid selected pool');
    return create(args);
  };
  await main(['run', '--once'], h.dependencies);
  assert.equal(h.calls.runs.length, 1); assert.equal(h.calls.engines.length, 2);
  assert(h.calls.runs[0].entries[0].engine.state.pausedReason.includes('startup failed'));
  assert.equal(h.calls.runs[0].entries[1].engine.state.pausedReason, null);
  const blocked = fixture(t);
  const first = blocked.portfolio.selections[0];
  const file = path.join(path.dirname(blocked.config.envFile), 'positions', first.positionAddress, 'state.json');
  blocked.states.set(file, { phase: 'ready', positionAddress: first.positionAddress,
    newPositionAddress: null, nextSide: null, pending: { kind: 'rebalance', positionAddress: first.positionAddress, signature: 'unknown' } });
  blocked.dependencies.createAdapter = async () => { throw new Error('RPC unavailable during pending recovery'); };
  await assert.rejects(main(['run', '--live'], blocked.dependencies), /All portfolio spending remains blocked/);
  assert.equal(blocked.calls.loadWallet + blocked.calls.runs.length, 0);
});

test('portfolio command line refuses deposit, creation, duplicate and implicit resume options', () => {
  assert.equal(parsePortfolioOptions(['run']).live, false);
  for (const args of [['run', '--deposit-sol', '1'], ['run', '--create'], ['run', '--live', '--live'],
    ['run', '--resume'], ['status', '--live'], ['run', '--offline']]) assert.throws(() => parsePortfolioOptions(args));
});

test('dedicated manual CLI forwards one exact request and requires explicit live once mode', async t => {
  const h = fixture(t); const id = randomUUID();
  const job = { id, state: 'queued', positionAddress: h.portfolio.selections[0].positionAddress,
    expiresAtMs: Date.now() + 30_000, portfolioFingerprint: portfolioFingerprint(h.portfolio) };
  h.dependencies.manualStore = { readManualActive: () => ({ jobs: [job] }), claimManualActive: () => null, updateManualActive: () => {} };
  await main(['run', '--live', '--once', '--manual-active', id], h.dependencies);
  assert.equal(h.calls.runs[0].manualRequestId, id); assert.equal(h.calls.runs[0].once, true);
  assert(h.calls.runs[0].manualActive); assert(h.calls.prints.some(value => value.event === 'manual_active_worker_start'));
  for (const args of [['run', '--manual-active', id], ['run', '--live', '--manual-active', id],
    ['run', '--live', '--once', '--resume', '--manual-active', id], ['status', '--manual-active', id]]) assert.throws(() => parsePortfolioOptions(args));
});

test('dedicated manual startup failure is one attempt and terminally fails only the job without pausing management', async t => {
  const h = fixture(t); const id = randomUUID(), updates = [];
  const job = { id, state: 'queued', positionAddress: h.portfolio.selections[0].positionAddress,
    expiresAtMs: Date.now() + 30_000, portfolioFingerprint: portfolioFingerprint(h.portfolio) };
  h.dependencies.manualStore = { readManualActive: () => ({ jobs: [job] }), updateManualActive: args => { updates.push(args); return { ...job, state: args.state }; } };
  let tries = 0;
  h.dependencies.createAdapter = async () => { tries++; throw Object.assign(new Error('RPC busy'), { code: 'RPC_RATE_LIMITED', retryAfterMs: 60_000 }); };
  await main(['run', '--live', '--once', '--manual-active', id], h.dependencies);
  assert.equal(tries, 1); assert.equal(updates[0].state, 'failed');
  assert.equal(h.calls.loadWallet + h.calls.runs.length, 0);
  assert([...h.states.values()].every(state => !state.pausedReason));
});

test('a submitted manual signature remains eligible for exact reconciliation after its unsigned request window expires', async t => {
  const h = fixture(t); const id = randomUUID(), first = h.portfolio.selections[0];
  const job = { id, state: 'submitted', positionAddress: first.positionAddress,
    expiresAtMs: Date.now() - 60_000, portfolioFingerprint: portfolioFingerprint(h.portfolio) };
  h.dependencies.manualStore = { readManualActive: () => ({ jobs: [job] }), claimManualActive: () => null, updateManualActive: () => {} };
  const file = path.join(path.dirname(h.config.envFile), 'positions', first.positionAddress, 'state.json');
  h.states.set(file, { phase: 'ready', positionAddress: first.positionAddress, newPositionAddress: null, nextSide: null,
    pending: { kind: 'rebalance', positionAddress: first.positionAddress, manualActiveRequestId: id, signature: 'old-submitted' } });
  await main(['run', '--live', '--once', '--manual-active', id], h.dependencies);
  assert.equal(h.calls.runs.length, 1); assert.equal(h.calls.runs[0].manualRequestId, id);
});

test('a confirmed manual CLI request exits before any adapter, wallet or automatic worker is created', async t => {
  const h = fixture(t); const id = randomUUID();
  h.dependencies.manualStore = { readManualActive: () => ({ jobs: [{ id, state: 'confirmed', portfolioFingerprint: portfolioFingerprint(h.portfolio) }] }) };
  await main(['run', '--once', '--live', '--manual-active', id], h.dependencies);
  assert.equal(h.calls.loadWallet + h.calls.adapters.length + h.calls.runs.length, 0);
});

test('manual coordinator recovers only exact pending/receipt metadata and never reclaims a submitted request', async t => {
  const h = fixture(t); const id = randomUUID(); const updates = [];
  const first = h.portfolio.selections[0];
  const job = { id, state: 'submitted', signature: 'old-signature', owner: h.config.ownerPublicKey,
    poolAddress: first.pool.address, positionAddress: first.positionAddress, placement: 'active', portfolioFingerprint: portfolioFingerprint(h.portfolio) };
  const entry = { config: { positionAddress: first.positionAddress, poolAddress: first.pool.address },
    engine: { state: { pending: { manualActiveRequestId: id, signature: 'old-signature' } } } };
  const coordinator = createManualActiveCoordinator({ config: h.config, entries: [entry], fingerprint: job.portfolioFingerprint,
    store: { readManualActive: () => ({ jobs: [job] }), claimManualActive: () => { throw new Error('must not reclaim'); },
      updateManualActive: args => { updates.push(args); job.state = args.state; return job; } } });
  await coordinator.recover(); assert.equal(updates[0].state, 'uncertain'); assert.equal(await coordinator.claim(id), null);
  entry.engine.state.pending = null; entry.engine.state.lastManualActive = { requestId: id, signature: 'old-signature' };
  await coordinator.recover(); assert.equal(updates[1].state, 'confirmed'); assert.equal(updates[1].signature, 'old-signature');
});
