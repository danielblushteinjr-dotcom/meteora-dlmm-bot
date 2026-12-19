import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { readBotConfig } from '../src/bot-config.mjs';
import { Journal } from '../src/journal.mjs';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { portfolioFingerprint, portfolioPositionConfig } from '../src/portfolio-store.mjs';
import { canRecoverNetworkPause, networkRecoveryWalletReady, recoverNetworkPauses } from '../src/network-pause-recovery.mjs';

const key = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();
const signature = number => bs58.encode(new Uint8Array(64).fill(number));
const pause = 'Repeated execution errors. Last error: fetch failed';

function fixture(t, { count = 1 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-network-recovery-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-network-recovery-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const owner = key(7), envFile = path.join(directory, 'bot.env');
  fs.writeFileSync(envFile, `BOT_OWNER_PUBLIC_KEY=${owner}\nBOT_MIN_SOL=0.5\nBOT_BINS=2\n`);
  const config = readBotConfig({ BOT_ENV_FILE: envFile, BOT_STATE_FILE: path.join(directory, 'state.json'),
    BOT_OWNER_PUBLIC_KEY: owner, BOT_WALLET_FILE: path.join(directory, 'unused-wallet.dpapi') });
  const portfolio = { version: 1, owner, fundingPolicy: 'positions_only', selectionEpoch: '00000000-0000-4000-8000-000000000001',
    selections: Array.from({ length: count }, (_, index) => ({ pool: { ...DEFAULT_POOL, address: key(index + 2) }, positionAddress: key(index + 10) })) };
  fs.writeFileSync(config.portfolioFile, JSON.stringify(portfolio));
  const root = new Journal(config.stateFile, owner, config.poolAddress);
  root.lock(); root.save(root.load()); root.unlock();
  const entries = portfolio.selections.map((selection, index) => {
    const child = portfolioPositionConfig(config, selection, { count });
    const journal = new Journal(child.stateFile, owner, child.poolAddress);
    journal.lock();
    journal.save({ ...journal.load(), positionAddress: child.positionAddress, walletFundingActivated: true,
      pausedReason: pause, consecutiveFailures: 3,
      lastExecutionError: { at: '2026-10-29T08:12:38.609Z', message: 'fetch failed' },
      lastConfirmedSignature: signature(index + 20),
      lastFailure: { signature: signature(index + 30), at: '2026-10-29T06:08:14.509Z' },
      lastActiveFollow: { modeId: '00000000-0000-4000-8000-000000000002', revision: 1,
        portfolioFingerprint: portfolioFingerprint(portfolio), signature: signature(index + 20), at: '2026-10-29T08:10:48.702Z' },
    });
    journal.unlock();
    return { config: child, journal, state: journal.load() };
  });
  const logFile = path.join(directory, 'logs', 'rebalance-fixture.stdout.log');
  fs.mkdirSync(path.dirname(logFile));
  const events = entries.flatMap(entry => [
    { at: '2026-10-29T08:12:11.447Z', event: 'position_error', pool: entry.config.poolAddress,
      position: entry.config.positionAddress, message: 'fetch failed', paused: false },
    { at: '2026-10-29T08:12:24.028Z', event: 'position_error', pool: entry.config.poolAddress,
      position: entry.config.positionAddress, message: 'fetch failed', paused: false },
    { at: '2026-10-29T08:12:38.614Z', event: 'position_error', pool: entry.config.poolAddress,
      position: entry.config.positionAddress, message: 'fetch failed', paused: true },
  ]);
  const writeEvents = () => fs.writeFileSync(logFile, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  writeEvents();
  const runtimeFile = path.join(directory, 'runtime.json');
  const runtime = { owner, mode: 'LIVE', script: fileURLToPath(new URL('../src/portfolio-bot.mjs', import.meta.url)),
    processId: 987654321, startedAt: '2026-10-29T07:53:12.853Z', portfolioFingerprint: portfolioFingerprint(portfolio), stdoutLog: logFile };
  fs.writeFileSync(runtimeFile, JSON.stringify(runtime));
  const inspected = child => ({ owner, pool: child.pool, positions: [{ address: child.positionAddress,
    owner, poolAddress: child.poolAddress, feeOwner: owner, eligible: true, hasLiquidity: true }] });
  const options = { config, inspectSelection: async ({ config: child }) => inspected(child),
    verifyReserve: async () => {}, isAlive: () => false, hasOutstandingManual: () => false };
  const snapshots = () => ({ root: fs.readFileSync(config.stateFile, 'utf8'), env: fs.readFileSync(envFile, 'utf8'),
    portfolio: fs.readFileSync(config.portfolioFile, 'utf8'), runtime: fs.readFileSync(runtimeFile, 'utf8'),
    log: fs.readFileSync(logFile, 'utf8'), children: entries.map(entry => fs.readFileSync(entry.config.stateFile, 'utf8')) });
  return { directory, owner, config, portfolio, entries, logFile, events, writeEvents, runtimeFile, runtime, inspected, options, snapshots };
}

test('legacy recovery eligibility requires matching unsigned network history and leaves files untouched', t => {
  const found = fixture(t), before = found.snapshots();
  assert.equal(canRecoverNetworkPause({ ...found.entries[0], portfolio: found.portfolio }), true);
  assert.deepEqual(found.snapshots(), before);
  assert.equal(fs.existsSync(found.entries[0].journal.lockFile), false);
});

test('state-only network strings cannot clear unrelated, staged, uncertain or unsuperseded failures', t => {
  const found = fixture(t), entry = found.entries[0];
  for (const change of [
    { pausedReason: 'A real execution guard needs review.' }, { phase: 'closing' }, { newPositionAddress: key(40) },
    { nextSide: 'Y' }, { pending: { signature: signature(1) } }, { walletFundingActivated: false },
    { positionAddress: key(41) }, { consecutiveFailures: 2 }, { lastExecutionError: { message: 'fetch failed later', at: entry.state.lastExecutionError.at } },
    { lastActiveFollow: null }, { lastConfirmedSignature: signature(42) },
    { lastFailure: { signature: signature(43), at: '2026-10-29T08:12:00.000Z' } },
  ]) assert.equal(canRecoverNetworkPause({ ...entry, state: { ...entry.state, ...change }, portfolio: found.portfolio }), false);
});

test('mixed errors, a pending signature, stale timestamps and mismatched runtime evidence remain paused', t => {
  for (const mutate of [
    found => { found.events[0].message = 'Transaction simulation failed'; found.writeEvents(); },
    found => { found.events[0].pendingSignature = signature(1); found.writeEvents(); },
    found => { found.events[0].signature = signature(1); found.writeEvents(); },
    found => { found.events[2].at = '2026-10-29T08:13:38.614Z'; found.writeEvents(); },
    found => { found.events[2].paused = false; found.writeEvents(); },
    found => { found.runtime.portfolioFingerprint = '0'.repeat(64); fs.writeFileSync(found.runtimeFile, JSON.stringify(found.runtime)); },
    found => { found.runtime.mode = 'DRY_RUN'; fs.writeFileSync(found.runtimeFile, JSON.stringify(found.runtime)); },
    found => { fs.appendFileSync(found.logFile, 'incomplete JSON\n'); },
  ]) {
    const found = fixture(t); mutate(found);
    assert.equal(canRecoverNetworkPause({ ...found.entries[0], portfolio: found.portfolio }), false);
  }
});

test('explicit recovery verifies every selected position and reserve, then clears only proven pauses', async t => {
  const found = fixture(t, { count: 2 }), before = found.snapshots();
  let inspections = 0, reserveReads = 0;
  const result = await recoverNetworkPauses({ ...found.options,
    inspectSelection: async ({ config }) => { inspections++; return found.inspected(config); },
    verifyReserve: async () => { reserveReads++; },
  });
  assert.deepEqual(result, { recovered: 2 });
  assert.equal(inspections, 2); assert.equal(reserveReads, 1);
  for (const entry of found.entries) {
    const state = entry.journal.load();
    assert.equal(state.pausedReason, null); assert.equal(state.consecutiveFailures, 0); assert.equal(state.lastExecutionError, undefined);
    for (const field of ['lastFailure', 'lastConfirmedSignature', 'lastActiveFollow', 'walletFundingActivated', 'positionAddress']) {
      assert.deepEqual(state[field], entry.state[field]);
    }
    assert.equal(fs.existsSync(entry.journal.lockFile), false);
  }
  const after = found.snapshots();
  for (const field of ['root', 'env', 'portfolio', 'runtime', 'log']) assert.equal(after[field], before[field]);
});

test('a healthy portfolio is not rewritten or inspected by legacy recovery', async t => {
  const found = fixture(t), entry = found.entries[0];
  entry.journal.lock(); entry.journal.save({ ...entry.state, pausedReason: null, consecutiveFailures: 0 }); entry.journal.unlock();
  const before = found.snapshots();
  assert.deepEqual(await recoverNetworkPauses({ ...found.options,
    inspectSelection: () => assert.fail('No recovery needs inspection.'), verifyReserve: () => assert.fail('No recovery needs a reserve check.'),
  }), { recovered: 0 });
  assert.deepEqual(found.snapshots(), before);
});

test('the historical wallet selection prompt is preserved while unrelated root pauses block recovery', async t => {
  for (const legacy of [true, false]) {
    const found = fixture(t), journal = new Journal(found.config.stateFile, found.owner, found.config.poolAddress);
    const pausedReason = legacy ? 'Choose the pool and your manually opened position on the local page before starting management.' : 'Review an unrelated wallet failure.';
    journal.lock(); journal.save({ ...journal.load(), pausedReason }); journal.unlock();
    const before = found.snapshots();
    assert.equal(networkRecoveryWalletReady(journal.load()), legacy);
    if (legacy) assert.deepEqual(await recoverNetworkPauses(found.options), { recovered: 1 });
    else await assert.rejects(recoverNetworkPauses(found.options), /wallet journal needs review/);
    assert.equal(found.snapshots().root, before.root);
    if (!legacy) assert.deepEqual(found.snapshots(), before);
  }
});

test('failed fresh RPC, ownership, token identity, liquidity, eligibility or reserve checks never mutate journals', async t => {
  for (const failure of ['rpc', 'owner', 'pool', 'token', 'decimals', 'position-owner', 'position-pool', 'absent', 'empty', 'unsupported', 'fee-owner', 'reserve']) {
    const found = fixture(t), before = found.snapshots();
    await assert.rejects(recoverNetworkPauses({ ...found.options,
      inspectSelection: async ({ config }) => {
        if (failure === 'rpc') throw new Error('fetch failed');
        const result = found.inspected(config), position = result.positions[0];
        if (failure === 'owner') result.owner = key(45);
        if (failure === 'pool') result.pool = { ...result.pool, address: key(45) };
        if (failure === 'token') result.pool = { ...result.pool, tokenX: key(45) };
        if (failure === 'decimals') result.pool = { ...result.pool, decimalsX: 8 };
        if (failure === 'position-owner') position.owner = key(45);
        if (failure === 'position-pool') position.poolAddress = key(45);
        if (failure === 'absent') result.positions = [];
        if (failure === 'empty') position.hasLiquidity = false;
        if (failure === 'unsupported') position.eligible = false;
        if (failure === 'fee-owner') position.feeOwner = key(45);
        return result;
      },
      verifyReserve: async () => { if (failure === 'reserve') throw new Error('Insufficient protected reserve.'); },
    }));
    assert.deepEqual(found.snapshots(), before, failure);
  }
});

test('a new Stop, profile change or child-journal mutation during inspection cancels before recovery writes', async t => {
  for (const mutation of ['stop', 'settings', 'portfolio', 'journal', 'runtime', 'log']) {
    const found = fixture(t), before = found.snapshots();
    await assert.rejects(recoverNetworkPauses({ ...found.options, inspectSelection: async ({ config }) => {
      if (mutation === 'stop') fs.writeFileSync(found.config.stopRequestFile, JSON.stringify({ owner: found.owner }));
      if (mutation === 'settings') fs.appendFileSync(found.config.envFile, 'BOT_BINS=3\n');
      if (mutation === 'portfolio') fs.appendFileSync(found.config.portfolioFile, '\n');
      if (mutation === 'journal') fs.appendFileSync(found.entries[0].config.stateFile, '\n');
      if (mutation === 'runtime') fs.appendFileSync(found.runtimeFile, '\n');
      if (mutation === 'log') fs.appendFileSync(found.logFile, '\n');
      return found.inspected(config);
    } }));
    const state = found.entries[0].journal.load();
    assert.equal(state.pausedReason, pause); assert.equal(state.consecutiveFailures, 3);
    assert.equal(found.snapshots().root, before.root);
    if (mutation !== 'journal') assert.deepEqual(found.snapshots().children, before.children);
  }
});

test('alive workers, manual requests, mixed guard pauses and existing journal locks block recovery', async t => {
  for (const blocked of ['worker', 'manual', 'other-pause', 'lock']) {
    const found = fixture(t, { count: 2 });
    let held;
    if (blocked === 'other-pause') {
      const entry = found.entries[1]; entry.journal.lock(); entry.journal.save({ ...entry.state, pausedReason: 'Inspect an on-chain failure.' }); entry.journal.unlock();
    }
    if (blocked === 'lock') { held = new Journal(found.config.stateFile, found.owner, found.config.poolAddress); held.lock(); }
    const before = found.snapshots();
    try {
      await assert.rejects(recoverNetworkPauses({ ...found.options,
        isAlive: () => blocked === 'worker', hasOutstandingManual: () => blocked === 'manual' }));
      assert.deepEqual(found.snapshots(), before, blocked);
    } finally { held?.unlock(); }
  }
});

test('a write failure restores prior journals rather than leaving a partly recovered portfolio', async t => {
  const found = fixture(t, { count: 2 }), before = found.snapshots();
  const originalRename = fs.renameSync;
  let writes = 0;
  fs.renameSync = (source, target) => {
    if (found.entries.some(entry => entry.config.stateFile === target) && ++writes === 2) throw new Error('synthetic write failure');
    return originalRename(source, target);
  };
  try { await assert.rejects(recoverNetworkPauses(found.options), /previous journals were restored/); }
  finally { fs.renameSync = originalRename; }
  assert.deepEqual(found.snapshots(), before);
  for (const entry of found.entries) assert.equal(fs.existsSync(entry.journal.lockFile), false);
});
