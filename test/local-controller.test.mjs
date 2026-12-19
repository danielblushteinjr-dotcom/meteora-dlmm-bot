import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { readBotConfig } from '../src/bot-config.mjs';
import { Journal } from '../src/journal.mjs';
import { launchWindowsBot, LocalBotController } from '../src/local-controller.mjs';
import { portfolioPositionConfig, portfolioFingerprint } from '../src/portfolio-store.mjs';
import bs58 from 'bs58';
import { readManualActive } from '../src/manual-active-store.mjs';
import { activeModesFile, getActiveMode } from '../src/active-mode-store.mjs';
import { edgeModesFile, getEdgeMode, setEdgeMode as setRawEdgeMode } from '../src/edge-mode-store.mjs';

const botScript = fileURLToPath(new URL('../src/bot.mjs', import.meta.url));
const portfolioScript = fileURLToPath(new URL('../src/portfolio-bot.mjs', import.meta.url));

test('fee-OFF status distinguishes the saved policy from an older running worker', t => {
  const found = portfolioFixture(t, { count: 1 });
  found.config.manageFees = false;
  const runtimeFile = path.join(path.dirname(found.config.stateFile), 'runtime.json');
  const runtime = { processId: 12345, owner: found.owner, script: portfolioScript, mode: 'LIVE',
    portfolioFingerprint: portfolioFingerprint(found.portfolio) };
  fs.writeFileSync(runtimeFile, JSON.stringify(runtime));
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => pid === 12345 });
  const previous = controller.status();
  assert.equal(previous.running, true); assert.equal(previous.config.manageFees, false);
  assert.equal(previous.config.feeManagementPolicyVersion, 1); assert.equal(previous.feeManagementCapable, false);
  fs.writeFileSync(runtimeFile, JSON.stringify({ ...runtime, feeManagementProtocolVersion: 1 }));
  assert.equal(controller.status().feeManagementCapable, true);
  const stopped = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false }).status();
  assert.equal(stopped.running, false); assert.equal(stopped.feeManagementCapable, true);
});

test('position liquidity survives status polling as an explicitly timestamped scan estimate', async t => {
  const found = portfolioFixture(t, { count: 1 }), selection = found.portfolio.selections[0];
  let scans = 0;
  const scannedAt = '2026-11-19T19:00:00.000Z';
  const row = { address: selection.positionAddress, poolAddress: selection.pool.address, pool: selection.pool,
    eligible: true, hasLiquidity: true, fundedBinCount: 5, amountXRaw: '9007199254740993001', amountYRaw: '12',
    feeXRaw: '10', feeYRaw: '2', liquidityUsdMicro: '123456789012345678', liquidityValuationAvailable: true,
    liquidityValuedAt: scannedAt, liquidityValuationSource: 'verified reference', liquidityValuationReason: null };
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    discoverPositions: async () => { scans++; return { owner: found.owner, complete: true, scannedAt, nativeLamports: '1000000000', positions: [row] }; },
    pruneClosedPositions: async () => ({ changed: false }) });
  const discovery = await controller.discoverPositions();
  assert.equal(discovery.positions[0].liquidityUsdMicro, row.liquidityUsdMicro);
  for (let index = 0; index < 3; index++) {
    const status = controller.status().positionStatuses[0];
    assert.equal(status.amountXRaw, row.amountXRaw);
    assert.equal(status.liquidityUsdMicro, row.liquidityUsdMicro);
    assert.equal(status.liquidityScannedAt, scannedAt);
  }
  assert.equal(scans, 1, 'status polling does not request network pricing');
});

test('an intentionally empty portfolio requests selection and never falls back to a legacy position', async t => {
  const found = portfolioFixture(t, { count: 0 });
  fs.writeFileSync(found.config.portfolioFile, JSON.stringify({ ...found.portfolio, emptyReason: 'closed_positions' }));
  fs.writeFileSync(found.config.stopRequestFile, JSON.stringify({ owner: found.owner, requestedAt: new Date().toISOString() }));
  let launches = 0, balances = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    launch: () => { launches++; }, readNativeBalance: () => { balances++; return 1_000_000_000n; } });
  const status = controller.status();
  assert.equal(status.needsPoolSelection, true);
  assert.equal(status.positionAddress, null);
  assert.deepEqual(status.positionStatuses, []);
  assert.equal(status.canSelectPool, true);
  await assert.rejects(controller.start(), /Choose and save an open LP position/);
  assert.equal(launches, 0); assert.equal(balances, 0);
  assert.equal(fs.existsSync(found.config.stopRequestFile), true);
});

test('confirmed compounding is exposed only on its own selected position, never from pending or siblings', t => {
  const found = portfolioFixture(t), journal = found.journals[0];
  const receipt = { feeXRaw: '100000000', feeYRaw: '12', solFeeUsdMicro: '11000000', totalFeeUsdMicro: '13000000',
    signature: bs58.encode(new Uint8Array(64).fill(4)), at: '2026-11-19T21:00:00.000Z' };
  journal.lock();
  journal.save({ ...journal.load(), lastCompound: receipt });
  journal.unlock();
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false });
  const status = controller.status();
  assert.deepEqual(status.positionStatuses[0].lastCompound, receipt);
  assert.equal(status.positionStatuses[1].lastCompound, null);
  assert.equal(status.config.feeCompoundingStatusVersion, 1);
  assert.equal(status.pending, false);
});

test('queued leftovers remain isolated by position in dashboard status', t => {
  const found = portfolioFixture(t), selected = found.portfolio.selections[0];
  const residuals = { version: 1, owner: found.owner, revision: 1, checkpoints: {}, positions: {
    [selected.positionAddress]: { pool: selected.pool, positionAddress: selected.positionAddress, xRaw: '1234', yRaw: '5678',
      lastSignature: bs58.encode(new Uint8Array(64).fill(4)), lastSlot: 10 } } };
  found.journal.lock(); found.journal.save({ ...found.journal.load(), positionResiduals: residuals }); found.journal.unlock();
  const status = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false }).status();
  assert.equal(status.positionStatuses[0].positionLeftovers.xRaw, '1234');
  assert.equal(status.positionStatuses[0].positionLeftovers.yRaw, '5678');
  assert.equal(status.positionStatuses[1].positionLeftovers.xRaw, '0');
  assert.notEqual(status.positionStatuses[0].positionLeftovers.receiptId, status.positionStatuses[1].positionLeftovers.receiptId);
  assert.equal(status.config.positionResidualTrackingVersion, 1);
});

test('stopped complete discovery returns authoritative closed-selection cleanup without launching', async t => {
  const found = portfolioFixture(t, { count: 1 });
  const scan = { owner: found.owner, complete: true, positions: [], scannedAt: new Date().toISOString(), nativeLamports: '100000000' };
  let cleanups = 0, launches = 0;
  const empty = { ...found.portfolio, selections: [], emptyReason: 'closed_positions' };
  const removed = [{ positionAddress: found.portfolio.selections[0].positionAddress, poolAddress: found.portfolio.selections[0].pool.address }];
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    launch: () => { launches++; }, discoverPositions: async () => scan,
    pruneClosedPositions: async ({ config, discovery }) => {
      assert.equal(config, found.config); assert.equal(discovery, scan); cleanups++;
      fs.writeFileSync(config.portfolioFile, JSON.stringify(empty));
      return { changed: true, removed, portfolio: empty };
    } });
  const result = await controller.discoverPositions();
  assert.deepEqual(result.removedClosedPositions, removed);
  assert.deepEqual(result.portfolio, empty);
  assert.equal(controller.status().needsPoolSelection, true);
  assert.equal(cleanups, 1); assert.equal(launches, 0);
});

test('incomplete or wrong-owner discoveries cannot request closed-selection cleanup', async t => {
  const found = portfolioFixture(t, { count: 1 });
  const before = fs.readFileSync(found.config.portfolioFile, 'utf8');
  let cleanups = 0;
  for (const scan of [{ owner: found.owner, complete: false, positions: [] }, { owner: 'another owner', complete: true, positions: [] }]) {
    const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
      discoverPositions: async () => scan, pruneClosedPositions: () => { cleanups++; } });
    await assert.rejects(controller.discoverPositions(), /scan was incomplete/);
  }
  assert.equal(cleanups, 0);
  assert.equal(fs.readFileSync(found.config.portfolioFile, 'utf8'), before);
});

test('public status exposes the configured read-only edge swap tolerance and defaults missing values to exact quotes', t => {
  const found = fixture(t, { configuration: { edgeSwapSlippageBps: 10 } });
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false, launch: () => { launches++; } });
  assert.equal(controller.status().config.edgeSwapSlippageBps, 10);
  assert.equal(controller.status().config.closedPositionCleanupVersion, 1);
  delete found.config.edgeSwapSlippageBps;
  assert.equal(controller.status().config.edgeSwapSlippageBps, 0);
  assert.equal(launches, 0);
});

function fixture(t, { configuration = {}, stateChanges = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-launch-test-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('meteora-launch-test-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const owner = PublicKey.default.toBase58();
  const config = { ...readBotConfig({ BOT_ENV_FILE: path.join(directory, 'bot.env'),
    BOT_STATE_FILE: path.join(directory, 'state.json'), BOT_WALLET_FILE: path.join(directory, 'synthetic-wallet'),
    BOT_OWNER_PUBLIC_KEY: owner, BOT_POSITION_ADDRESS: owner, BOT_MANAGE_EXISTING_ONLY: 'true' }), walletFundingLimit: undefined, ...configuration };
  fs.writeFileSync(config.walletFile, 'synthetic fixture only');
  const journal = new Journal(config.stateFile, owner, config.poolAddress);
  journal.lock();
  journal.save({ ...journal.load(), positionAddress: config.positionAddress || null, ...stateChanges });
  journal.unlock();
  return { config, journal, directory, owner };
}

function child() {
  const process = new EventEmitter();
  process.pid = 12345;
  process.unrefCount = 0;
  process.unref = () => { process.unrefCount++; };
  return process;
}

function portfolioFixture(t, { count = 2, rootPause = null } = {}) {
  const found = fixture(t, { configuration: { walletFundingLimit: 'positions_only' }, stateChanges: { pausedReason: rootPause } });
  const selections = Array.from({ length: count }, (_, index) => ({
    pool: { ...found.config.pool, address: new PublicKey(new Uint8Array(32).fill(index + 2)).toBase58() },
    positionAddress: new PublicKey(new Uint8Array(32).fill(index + 10)).toBase58(),
  }));
  const portfolio = { version: 1, owner: found.owner, fundingPolicy: 'positions_only', selections };
  fs.writeFileSync(found.config.portfolioFile, JSON.stringify(portfolio));
  const journals = selections.map(selection => {
    const config = portfolioPositionConfig(found.config, selection, { count });
    const journal = new Journal(config.stateFile, found.owner, config.poolAddress);
    journal.lock(); journal.save({ ...journal.load(), positionAddress: selection.positionAddress, walletFundingActivated: false }); journal.unlock();
    return journal;
  });
  return { ...found, portfolio, journals };
}

const manualId = '00000000-0000-4000-8000-000000000001';
function inspectedPosition(found, index = 0) {
  const selected = found.portfolio.selections[index];
  return { owner: found.owner, pool: selected.pool, positions: [{ address: selected.positionAddress, eligible: true }] };
}
function manualWorkerRecord(found, extra = {}) {
  return { processId: 12345, owner: found.owner, script: portfolioScript,
    portfolioFingerprint: portfolioFingerprint(found.portfolio), mode: 'LIVE', manualActiveProtocolVersion: 1, ...extra };
}

function legacyNetworkFixture(t) {
  const found = portfolioFixture(t, { count: 1,
    rootPause: 'Choose the pool and your manually opened position on the local page before starting management.' });
  fs.writeFileSync(found.config.envFile, `BOT_OWNER_PUBLIC_KEY=${found.owner}\n`);
  const fingerprint = portfolioFingerprint(found.portfolio);
  const signature = bs58.encode(new Uint8Array(64).fill(2));
  const journal = found.journals[0];
  journal.lock();
  journal.save({ ...journal.load(), walletFundingActivated: true,
    pausedReason: 'Repeated execution errors. Last error: fetch failed', consecutiveFailures: 3,
    lastExecutionError: { message: 'fetch failed', at: '2026-10-29T08:12:38.600Z' },
    lastConfirmedSignature: signature, lastActiveFollow: { modeId: manualId, revision: 1,
      portfolioFingerprint: fingerprint, signature, at: '2026-10-29T08:10:48.000Z' } });
  journal.unlock();
  const logs = path.join(found.directory, 'logs'); fs.mkdirSync(logs);
  const stdoutLog = path.join(logs, 'rebalance-fixture.stdout.log');
  const selection = found.portfolio.selections[0];
  fs.writeFileSync(stdoutLog, [11, 24, 38].map((second, index) => JSON.stringify({
    at: `2026-10-29T08:12:${second}.${index === 2 ? '605' : '000'}Z`, event: 'position_error',
    pool: selection.pool.address, position: selection.positionAddress, message: 'fetch failed', paused: index === 2,
  })).join('\n'));
  fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify({
    processId: 987654, owner: found.owner, script: portfolioScript, mode: 'LIVE',
    portfolioFingerprint: fingerprint, startedAt: '2026-10-29T08:00:00.000Z', stdoutLog,
  }));
  return found;
}

test('explicit Start rechecks and recovers only a verified legacy network pause before one stub launch', async t => {
  const found = legacyNetworkFixture(t);
  let launches = 0, inspections = 0, balanceChecks = 0;
  const before = found.journals[0].load();
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    inspectSelection: async () => { inspections++; const inspected = inspectedPosition(found);
      Object.assign(inspected.positions[0], { owner: found.owner, poolAddress: inspected.pool.address,
        feeOwner: found.owner, hasLiquidity: true }); return inspected; },
    readNativeBalance: async () => { balanceChecks++; return 1_000_000_000n; },
    launch: async () => { launches++; assert.equal(found.journals[0].load().pausedReason, null); return {}; },
  });
  assert.equal(controller.status().canRecoverNetworkPause, true);
  assert.equal(launches, 0);
  await controller.start();
  assert.equal(inspections, 1); assert.equal(balanceChecks, 1); assert.equal(launches, 1);
  const after = found.journals[0].load();
  assert.equal(after.consecutiveFailures, 0); assert.equal(after.lastExecutionError, undefined);
  assert.equal(after.lastConfirmedSignature, before.lastConfirmedSignature);
  assert.deepEqual(after.lastActiveFollow, before.lastActiveFollow);
  assert.match(found.journal.load().pausedReason, /^Choose the pool/);
});

test('network recovery startup preserves the pause and redacts failed provider inspection', async t => {
  const found = legacyNetworkFixture(t);
  const before = fs.readFileSync(found.journals[0].file, 'utf8');
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    inspectSelection: async () => { throw new Error('Could not inspect https://rpc.invalid/private?api-key=hidden'); },
    launch: async () => { launches++; return {}; },
  });
  await assert.rejects(controller.start(), error => {
    assert.match(error.message, /Could not inspect/);
    assert.ok(!error.message.includes('rpc.invalid')); assert.ok(!error.message.includes('hidden')); return true;
  });
  assert.equal(launches, 0);
  assert.equal(fs.readFileSync(found.journals[0].file, 'utf8'), before);
});

test('an unrelated wallet pause cannot offer legacy network recovery', t => {
  const found = legacyNetworkFixture(t);
  found.journal.lock(); found.journal.save({ ...found.journal.load(), pausedReason: 'Inspect an unrelated wallet guard.' }); found.journal.unlock();
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false });
  assert.equal(controller.status().canRecoverNetworkPause, false);
});

test('stopped manual action launches one dedicated worker and durable retries do not launch or preflight again', async t => {
  const found = portfolioFixture(t); let inspections = 0; let balanceReads = 0; let launches = 0; let launchOptions;
  const stateBefore = fs.readFileSync(found.journals[0].file, 'utf8');
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => pid === 12345,
    inspectSelection: async () => { inspections++; return inspectedPosition(found); },
    readNativeBalance: async () => { balanceReads++; return 1_000_000_000n; },
    launch: async (_config, options) => { launches++; launchOptions = options; return manualWorkerRecord(found, { manualActiveRequestId: options.manualActiveRequestId }); } });
  const action = { positionAddress: found.portfolio.selections[0].positionAddress, requestId: manualId };
  const result = await controller.rebalanceActive(action);
  assert.equal(result.manualActiveRequest.status, 'queued');
  assert.equal(result.oneShotManualActive, manualId);
  assert.equal(result.workerMode, 'LIVE');
  assert.deepEqual(launchOptions, { manualActiveRequestId: manualId });
  assert.equal(fs.readFileSync(found.journals[0].file, 'utf8'), stateBefore);
  await controller.rebalanceActive(action);
  assert.equal(inspections, 1); assert.equal(balanceReads, 1); assert.equal(launches, 1);
  assert.equal(readManualActive(found.config).jobs.length, 1);
});

test('simultaneous cold manual retries share one preflight, queue record and one-shot launch', async t => {
  const found = portfolioFixture(t); let release; let inspections = 0; let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    inspectSelection: () => { inspections++; return new Promise(resolve => { release = resolve; }); },
    readNativeBalance: async () => 1_000_000_000n, launch: async () => { launches++; return manualWorkerRecord(found, { manualActiveRequestId: manualId }); } });
  const options = { positionAddress: found.portfolio.selections[0].positionAddress, requestId: manualId };
  const first = controller.rebalanceActive(options); const second = controller.rebalanceActive(options);
  release(inspectedPosition(found)); const [one, two] = await Promise.all([first, second]);
  assert.equal(one.manualActiveRequest.requestId, two.manualActiveRequest.requestId);
  assert.equal(inspections, 1); assert.equal(launches, 1); assert.equal(readManualActive(found.config).jobs.length, 1);
});

test('running verified live worker accepts a manual job behind valid pending work without a second worker', async t => {
  const found = portfolioFixture(t);
  fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify(manualWorkerRecord(found)));
  const journal = found.journals[0];
  journal.lock(); journal.save({ ...journal.load(), pending: { kind: 'rebalance', positionAddress: found.portfolio.selections[0].positionAddress,
    signature: bs58.encode(new Uint8Array(64).fill(2)), blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 10,
    stepIndex: 0, totalSteps: 1, side: 'X', minBinId: 1, maxBinId: 3, previousMinBinId: 1, previousMaxBinId: 3 } }); journal.unlock();
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => pid === 12345,
    inspectSelection: async () => inspectedPosition(found), readNativeBalance: async () => 1_000_000_000n,
    launch: async () => { launches++; throw new Error('Must not start another worker.'); } });
  const result = await controller.rebalanceActive({ positionAddress: found.portfolio.selections[0].positionAddress, requestId: manualId });
  assert.equal(result.manualActiveRequest.status, 'queued'); assert.equal(result.pending, true);
  assert.equal(launches, 0);
});

test('manual action rejects unsigned workers, paused targets, stopped pending work and failed fresh ownership inspection', async t => {
  for (const scenario of ['dry', 'old-worker', 'paused', 'pending', 'absent']) {
    const found = portfolioFixture(t); let reads = 0; let launches = 0;
    if (scenario === 'dry') fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify(manualWorkerRecord(found, { mode: 'DRY_RUN' })));
    if (scenario === 'old-worker') fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify(manualWorkerRecord(found, { manualActiveProtocolVersion: undefined })));
    const journal = found.journals[0];
    if (scenario === 'paused') { journal.lock(); journal.save({ ...journal.load(), pausedReason: 'Review this position.' }); journal.unlock(); }
    if (scenario === 'pending') { journal.lock(); journal.save({ ...journal.load(), pending: { kind: 'rebalance', positionAddress: found.portfolio.selections[0].positionAddress,
      signature: bs58.encode(new Uint8Array(64).fill(3)), blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 10,
      stepIndex: 0, totalSteps: 1, side: 'X', minBinId: 1, maxBinId: 3, previousMinBinId: 1, previousMaxBinId: 3 } }); journal.unlock(); }
    const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => ['dry', 'old-worker'].includes(scenario) && pid === 12345,
      inspectSelection: async () => ({ ...inspectedPosition(found), positions: [] }),
      readNativeBalance: async () => { reads++; return 1_000_000_000n; }, launch: async () => { launches++; } });
    await assert.rejects(controller.rebalanceActive({ positionAddress: found.portfolio.selections[0].positionAddress, requestId: manualId }));
    assert.equal(readManualActive(found.config).jobs.length, 0); assert.equal(reads, 0); assert.equal(launches, 0);
  }
});

test('fresh Stop during manual inspection prevents queueing and launch without clearing the new request', async t => {
  const found = portfolioFixture(t); let release; let launches = 0;
  fs.writeFileSync(found.config.stopRequestFile, JSON.stringify({ owner: found.owner }));
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    inspectSelection: () => new Promise(resolve => { release = resolve; }),
    readNativeBalance: () => { throw new Error('Stop should be noticed before another RPC read.'); },
    launch: async () => { launches++; } });
  const request = controller.rebalanceActive({ positionAddress: found.portfolio.selections[0].positionAddress, requestId: manualId });
  assert.equal(fs.existsSync(found.config.stopRequestFile), false);
  controller.stop(); assert.equal(fs.existsSync(found.config.stopRequestFile), true);
  release(inspectedPosition(found)); await assert.rejects(request, /Stop was requested/);
  assert.equal(readManualActive(found.config).jobs.length, 0); assert.equal(launches, 0);
});

test('manual launch failure records terminal failure rather than leaving a queued operation for later automatic execution', async t => {
  const found = portfolioFixture(t);
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    inspectSelection: async () => inspectedPosition(found), readNativeBalance: async () => 1_000_000_000n,
    launch: async () => { throw new Error('Synthetic launch failure.'); } });
  await assert.rejects(controller.rebalanceActive({ positionAddress: found.portfolio.selections[0].positionAddress, requestId: manualId }), /Synthetic launch failure/);
  assert.equal(readManualActive(found.config).jobs[0].state, 'failed');
  assert.equal(controller.status().running, false); assert.equal(controller.status().manualActiveOutstanding, false);
});

test('manual native launcher always uses the bound one-shot CLI without starting automatic management', async t => {
  const found = portfolioFixture(t); const fake = child(); let args;
  const starting = launchWindowsBot(found.config, { platform: 'win32', manualActiveRequestId: manualId,
    spawnProcess: (_node, argv) => { args = argv; return fake; } });
  assert.deepEqual(args, [portfolioScript, 'run', '--manual-active', manualId, '--once', '--live']);
  fake.emit('spawn'); const record = await starting;
  assert.equal(record.manualActiveRequestId, manualId);
});

test('persistent active mode is configuration only and can save ON while stopped below the native reserve', t => {
  const found = portfolioFixture(t); const positionAddress = found.portfolio.selections[0].positionAddress;
  const before = fs.readFileSync(found.journals[0].file, 'utf8'); let launches = 0; let reads = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    readNativeBalance: () => { reads++; throw new Error('No RPC for a mode save.'); }, launch: () => { launches++; } });
  controller.nativeLamports = '100000000'; controller.balanceOwner = found.owner;
  const current = getActiveMode(found.config, positionAddress);
  assert.equal(current.enabled, true); assert.equal(current.revision, 1);
  assert.equal(current.strategyVersion, 8); assert.equal(current.feeReinvestmentPolicy, 'no-swap-compatible');
  assert.equal(current.combinedFeeThresholdUsdMicro, '20000000');
  assert.equal(controller.status().config.activeFeePolicyVersion, 1);
  assert.equal(controller.status().positionStatuses.every(row => row.activeMode.enabled), true);
  assert.equal(fs.existsSync(activeModesFile(found.config)), false);
  const on = controller.setActiveMode({ positionAddress, enabled: true, expectedRevision: current.revision, expectedModeId: current.id });
  assert.equal(on.running, false); assert.equal(on.activeMode.enabled, true);
  assert.equal(on.positionStatuses[0].activeMode.enabled, true);
  assert.equal(launches, 0); assert.equal(reads, 0);
  assert.equal(fs.readFileSync(found.journals[0].file, 'utf8'), before);
  assert.equal(fs.existsSync(activeModesFile(found.config)), false, 'acknowledging default ON does not persist settings or launch');
  const off = controller.setActiveMode({ positionAddress, enabled: false });
  assert.equal(off.activeMode.enabled, false); assert.equal(off.activeMode.revision, 2);
  assert.throws(() => controller.setActiveMode({ positionAddress, enabled: true, expectedRevision: current.revision, expectedModeId: current.id }), /switch changed/);
});

test('OFF is accepted during pending, pause and startup without clearing Stop or changing the submitted signature', t => {
  const found = portfolioFixture(t); const positionAddress = found.portfolio.selections[0].positionAddress;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false });
  const current = getActiveMode(found.config, positionAddress);
  controller.setActiveMode({ positionAddress, enabled: true, expectedRevision: current.revision, expectedModeId: current.id });
  const journal = found.journals[0];
  journal.lock(); journal.save({ ...journal.load(), pausedReason: 'Review a separate guard.', pending: {
    kind: 'rebalance', positionAddress, signature: bs58.encode(new Uint8Array(64).fill(7)), blockhash: PublicKey.default.toBase58(),
    lastValidBlockHeight: 10, stepIndex: 0, totalSteps: 1, side: 'X', minBinId: 1, maxBinId: 2, previousMinBinId: 1, previousMaxBinId: 2 } }); journal.unlock();
  fs.writeFileSync(found.config.stopRequestFile, JSON.stringify({ owner: found.owner }));
  const before = fs.readFileSync(journal.file, 'utf8');
  controller.starting = true; controller.selecting = true; controller.manualSubmitting = true;
  controller.setActiveMode({ positionAddress, enabled: false, expectedRevision: 0 });
  assert.equal(getActiveMode(found.config, positionAddress).enabled, false);
  assert.equal(fs.readFileSync(journal.file, 'utf8'), before);
  assert.equal(fs.existsSync(found.config.stopRequestFile), true);
});

test('hot ON requires a verified capable live manager while OFF remains available for old and dry workers', t => {
  for (const [mode, version, accepted] of [['LIVE', 1, true], ['LIVE', undefined, false], ['DRY_RUN', 1, false]]) {
    const found = portfolioFixture(t); const positionAddress = found.portfolio.selections[0].positionAddress;
    fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify(manualWorkerRecord(found, { mode, activeModeProtocolVersion: version })));
    const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => pid === 12345 });
    assert.equal(controller.status().activeModeCapable, accepted);
    const current = getActiveMode(found.config, positionAddress);
    const options = { positionAddress, enabled: true, expectedRevision: current.revision, expectedModeId: current.id };
    if (accepted) assert.equal(controller.setActiveMode(options).activeMode.enabled, true);
    else assert.throws(() => controller.setActiveMode(options), /older, unsigned/);
    assert.equal(controller.setActiveMode({ positionAddress, enabled: false }).activeMode.enabled, false);
  }
});

test('combined-fee capability identifies a live v8 worker independently from the older recycling protocol', t => {
  for (const [mode, feeVersion, expected] of [['LIVE', 1, true], ['LIVE', undefined, false], ['LIVE', 2, false], ['DRY_RUN', 1, false]]) {
    const found = portfolioFixture(t);
    fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify(manualWorkerRecord(found,
      { mode, activeRecycleProtocolVersion: 1, activeFeeProtocolVersion: feeVersion })));
    const status = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => pid === 12345 }).status();
    assert.equal(status.activeFeePolicyCapable, expected);
    assert.equal(status.activeRecycleCapable, mode === 'LIVE');
    assert.equal(status.config.activeFeePolicyVersion, 1);
    assert.equal(status.positionStatuses[0].activeMode.strategyVersion, 8);
  }
});

test('edge mode defaults OFF and saves per-position widths without RPC, launching or journal changes', t => {
  const found = portfolioFixture(t); const positionAddress = found.portfolio.selections[0].positionAddress;
  let launches = 0, reads = 0;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    readNativeBalance: () => { reads++; throw new Error('No RPC for settings.'); }, launch: () => { launches++; } });
  const before = found.journals.map(journal => fs.readFileSync(journal.file, 'utf8'));
  const initial = controller.status();
  assert.equal(initial.config.strategyModeExclusivityVersion, 1);
  assert.equal(initial.config.edgeModeDefaultsVersion, 4);
  assert.equal(initial.positionStatuses.every(item => item.edgeMode.enabled === false && item.edgeMode.width === 5), true);
  assert.equal(fs.existsSync(edgeModesFile(found.config)), false, 'reading defaults must not create authorizations');
  const mode = initial.positionStatuses[0].edgeMode;
  const saved = controller.setEdgeMode({ positionAddress, enabled: true, width: 20, expectedRevision: mode.revision, expectedModeId: mode.id });
  assert.equal(saved.edgeMode.enabled, true); assert.equal(saved.edgeMode.width, 20);
  assert.equal(saved.positionStatuses[0].activeMode.enabled, false);
  assert.equal(getActiveMode(found.config, positionAddress).enabled, false, 'opposite OFF is saved rather than merely hidden');
  assert.equal(saved.positionStatuses[1].activeMode.enabled, true, 'another selected position retains its mode');
  assert.equal(saved.positionStatuses[1].edgeMode.enabled, false); assert.equal(saved.positionStatuses[1].edgeMode.width, 5);
  assert.equal(launches + reads, 0);
  found.journals.forEach((journal, index) => assert.equal(fs.readFileSync(journal.file, 'utf8'), before[index]));
  const current = saved.edgeMode;
  assert.throws(() => controller.setEdgeMode({ positionAddress, enabled: true, width: 12, expectedRevision: current.revision, expectedModeId: current.id }), /supported/);
  assert.throws(() => controller.setEdgeMode({ positionAddress, enabled: true, width: 25, expectedRevision: mode.revision, expectedModeId: mode.id }), /changed|Refresh/i);
});

test('changing the chosen strategy saves the opposite OFF and both OFF remains adjacent after reload', t => {
  const found = portfolioFixture(t), positionAddress = found.portfolio.selections[0].positionAddress;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false,
    readNativeBalance: () => { throw Error('No RPC for mode settings.'); }, launch: () => { throw Error('No worker for mode settings.'); } });
  const before = found.journals.map(journal => fs.readFileSync(journal.file, 'utf8'));
  const edge = getEdgeMode(found.config, positionAddress);
  controller.setEdgeMode({ positionAddress, enabled: true, width: 30, expectedRevision: edge.revision, expectedModeId: edge.id });
  const active = getActiveMode(found.config, positionAddress);
  const selected = controller.setActiveMode({ positionAddress, enabled: true, expectedRevision: active.revision, expectedModeId: active.id });
  assert.equal(selected.positionStatuses[0].activeMode.enabled, true);
  assert.equal(selected.positionStatuses[0].edgeMode.enabled, false);
  assert.equal(selected.positionStatuses[0].edgeMode.width, 30, 'the unused mode remembers its bin setting');
  controller.setActiveMode({ positionAddress, enabled: false });
  const reloaded = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false }).status();
  assert.equal(reloaded.positionStatuses[0].activeMode.enabled, false);
  assert.equal(reloaded.positionStatuses[0].edgeMode.enabled, false);
  assert.equal(reloaded.positionStatuses[1].activeMode.enabled, true);
  found.journals.forEach((journal, index) => assert.equal(fs.readFileSync(journal.file, 'utf8'), before[index]));
});

test('effective mode widths and standard-bin applicability follow each selected position', async t => {
  const found = portfolioFixture(t, { count: 3 });
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false });
  const setEdge = (index, width) => {
    const positionAddress = found.portfolio.selections[index].positionAddress;
    const mode = getEdgeMode(found.config, positionAddress);
    return controller.setEdgeMode({ positionAddress, enabled: true, width, expectedRevision: mode.revision, expectedModeId: mode.id });
  };
  fs.writeFileSync(found.config.envFile, 'BOT_BINS=2\n');
  const before = found.journals.map(journal => fs.readFileSync(journal.file, 'utf8'));
  setEdge(0, 20);
  controller.setActiveMode({ positionAddress: found.portfolio.selections[2].positionAddress, enabled: false });
  const mixed = controller.status();
  assert.equal(mixed.config.binSettingsApplicabilityVersion, 1);
  assert.equal(mixed.config.standardBinsApplicable, true);
  assert.deepEqual(mixed.positionStatuses.map(row => [row.effectiveStrategy, row.effectiveBins]),
    [['edge-range', 20], ['active-range', 2], ['adjacent', 2]]);
  assert.throws(() => controller.updateSettings({ bins: 5 }), /own tab/);
  await controller.updatePositionSettings({ positionAddress: found.portfolio.selections[1].positionAddress, bins: 5, expectedRevision: 0 });
  assert.match(fs.readFileSync(found.config.envFile, 'utf8'), /BOT_BINS=2/);
  assert.deepEqual(controller.status().positionStatuses.map(row => row.effectiveBins), [20, 5, 2]);
  await assert.rejects(controller.updatePositionSettings({ positionAddress: found.portfolio.selections[0].positionAddress, bins: 10 }), /Edge-range/);
  setEdge(1, 30); setEdge(2, 40);
  const source = fs.readFileSync(found.config.envFile, 'utf8');
  assert.equal(controller.status().config.standardBinsApplicable, false);
  assert.throws(() => controller.updateSettings({ bins: 10 }), /Every selected position uses Edge-range/);
  assert.equal(fs.readFileSync(found.config.envFile, 'utf8'), source);
  assert.deepEqual(controller.status().positionStatuses.map(row => row.effectiveBins), [20, 30, 40]);
  controller.setEdgeMode({ positionAddress: found.portfolio.selections[0].positionAddress, enabled: false });
  assert.equal(controller.status().config.standardBinsApplicable, true);
  assert.equal(controller.status().positionStatuses[0].effectiveStrategy, 'adjacent');
  found.journals.forEach((journal, index) => assert.equal(fs.readFileSync(journal.file, 'utf8'), before[index]));
});

test('legacy conflicting saved modes show the effective Edge strategy and clearing Edge does not revive Active', t => {
  const found = portfolioFixture(t), positionAddress = found.portfolio.selections[0].positionAddress;
  const initial = getEdgeMode(found.config, positionAddress);
  setRawEdgeMode({ config: found.config, positionAddress, enabled: true, width: 20,
    expectedRevision: initial.revision, expectedModeId: initial.id });
  assert.equal(getActiveMode(found.config, positionAddress).enabled, true, 'legacy fixture has both stored ON');
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: () => false });
  const row = controller.status().positionStatuses[0];
  assert.equal(row.strategyModeConflict, true);
  assert.equal(row.activeMode.enabled, false);
  assert.equal(row.edgeMode.enabled, true);
  controller.setEdgeMode({ positionAddress, enabled: false });
  assert.equal(getActiveMode(found.config, positionAddress).enabled, false);
  assert.equal(controller.status().positionStatuses[0].strategyModeConflict, false);
});

test('edge ON and width edits require stopped while OFF remains a hot cancellation preserving its width', t => {
  const found = portfolioFixture(t); const positionAddress = found.portfolio.selections[0].positionAddress;
  const controller = new LocalBotController({ loadConfig: () => found.config, isAlive: pid => pid === 12345 });
  const initial = getEdgeMode(found.config, positionAddress);
  const on = controller.setEdgeMode({ positionAddress, enabled: true, width: 20, expectedRevision: initial.revision, expectedModeId: initial.id }).edgeMode;
  fs.writeFileSync(path.join(found.directory, 'runtime.json'), JSON.stringify(manualWorkerRecord(found, { mode: 'LIVE', edgeModeProtocolVersion: 4 })));
  assert.equal(controller.status().edgeModeCapable, true);
  assert.throws(() => controller.setEdgeMode({ positionAddress, enabled: true, width: 25, expectedRevision: on.revision, expectedModeId: on.id }), /Stop the bot/);
  controller.starting = true; controller.selecting = true; controller.manualSubmitting = true;
  const off = controller.setEdgeMode({ positionAddress, enabled: false }).edgeMode;
  assert.equal(off.enabled, false); assert.equal(off.width, 20); assert(off.revision > on.revision);
  assert.equal(controller.status().positionStatuses[1].edgeMode.enabled, false);
});

test('portfolio launcher selects the portfolio entry point and binds runtime to the saved selection', async t => {
  const { config, portfolio } = portfolioFixture(t, { count: 3 });
  const fake = child(); let args;
  const starting = launchWindowsBot(config, { platform: 'win32', live: false, dryRunOnce: false,
    spawnProcess: (_node, argv) => { args = argv; return fake; } });
  assert.deepEqual(args, [portfolioScript, 'run']);
  fake.emit('spawn');
  const record = await starting;
  assert.equal(record.script, portfolioScript);
  assert.equal(record.portfolioFingerprint, portfolioFingerprint(portfolio));
  assert.equal(record.mode, 'DRY_RUN');
  assert.equal(record.activeRecycleProtocolVersion, 1);
  assert.equal(record.activeFeeProtocolVersion, 1);
});

test('portfolio status uses selected journals and does not inherit an unrelated old single-pool pause', async t => {
  const { config, journals } = portfolioFixture(t, { rootPause: 'Choose the pool and your manually opened position on the local page before starting management.' });
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false, readNativeBalance: async () => 1_000_000_000n, launch: async () => { launches++; return {}; } });
  assert.equal(controller.status().paused, false);
  assert.equal(controller.status().needsPoolSelection, false);
  assert.equal(controller.status().positionStatuses.length, 2);
  const journal = journals[1]; journal.lock(); journal.save({ ...journal.load(), pausedReason: 'Review this selected position.' }); journal.unlock();
  assert.equal(controller.status().paused, true);
  assert.match(controller.status().error, /Review this selected position/);
  await assert.rejects(controller.start(), /selected position journals/);
  assert.equal(launches, 0);
});

test('only stopped portfolios whose every selected position is known closed show the choose-positions handoff', t => {
  const { config, journals } = portfolioFixture(t);
  const reason = 'The selected position was closed by your wallet. Refresh positions, choose your replacement, and Save selected positions before starting.';
  for (const journal of journals) { journal.lock(); journal.save({ ...journal.load(), pausedReason: reason }); journal.unlock(); }
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false });
  assert.equal(controller.status().paused, true);
  assert.equal(controller.status().needsPoolSelection, true);
  assert.equal(controller.status().canRestartClosedPosition, false);
  controller.starting = true; assert.equal(controller.status().needsPoolSelection, false); controller.starting = false;
  journals[1].lock(); journals[1].save({ ...journals[1].load(), pausedReason: 'A different execution guard needs review.' }); journals[1].unlock();
  assert.equal(controller.status().needsPoolSelection, false);
  assert.equal(controller.status().paused, true);
  journals[1].lock(); journals[1].save({ ...journals[1].load(), pausedReason: reason, phase: 'closing' }); journals[1].unlock();
  assert.equal(controller.status().needsPoolSelection, false);
});

test('matching pending native rebalance can reconcile but prevents selection and bin changes', async t => {
  const { config, journals, portfolio } = portfolioFixture(t);
  const journal = journals[0];
  const pending = { kind: 'rebalance', positionAddress: portfolio.selections[0].positionAddress,
    signature: bs58.encode(new Uint8Array(64).fill(1)), blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 10,
    stepIndex: 0, totalSteps: 1, side: 'X', minBinId: 1, maxBinId: 3, previousMinBinId: 1, previousMaxBinId: 3 };
  journal.lock(); journal.save({ ...journal.load(), pending }); journal.unlock();
  journals[1].lock(); journals[1].save({ ...journals[1].load(), pausedReason: 'Unrelated pool needs review.' }); journals[1].unlock();
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false, readNativeBalance: async () => 1_000_000_000n, launch: async () => { launches++; return {}; } });
  assert.equal(controller.status().pending, true);
  assert.equal(controller.status().paused, true);
  assert.equal(controller.status().canReconcilePending, true);
  assert.equal(controller.status().canSelectPool, false);
  await assert.rejects(controller.selectPortfolio({ selections: [], fundingPolicy: 'positions_only' }), /pending or staged/);
  assert.throws(() => controller.updateSettings({ bins: 2 }), /pending transaction/);
  await controller.start(); assert.equal(launches, 1);
  journal.lock(); journal.save({ ...journal.load(), pending: { ...pending, positionAddress: PublicKey.default.toBase58() } }); journal.unlock();
  assert.equal(controller.status().canReconcilePending, false);
  await assert.rejects(controller.start(), /selected position journals/);
  assert.equal(launches, 1);
});

test('positions-only policy never offers recovery or creates an empty initial position', async t => {
  const { config, journal } = fixture(t, { configuration: { walletFundingLimit: 'positions_only', bootstrapWhenMissing: true,
    positionAddress: '', useWalletFunds: true, twoSided: true }, stateChanges: { positionAddress: null } });
  let launches = 0; let proofs = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    launch: () => { launches++; }, prepareRestart: () => { proofs++; } });
  await assert.rejects(controller.start(), /Select the existing position/);
  journal.lock(); journal.save({ ...journal.load(), positionAddress: PublicKey.default.toBase58(), pausedReason: disappeared }); journal.unlock();
  assert.equal(controller.status().canRestartClosedPosition, false);
  await assert.rejects(controller.start({ restartClosedPosition: true }), /not eligible/);
  assert.equal(launches, 0); assert.equal(proofs, 0);
});

test('discovery is read-only, owner-bound and prevents concurrent Start while scanning', async t => {
  const { config } = fixture(t);
  const before = fs.readFileSync(config.stateFile, 'utf8'); let release; let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    launch: () => { launches++; }, discoverPositions: ({ config: supplied }) => {
      assert.equal(supplied.ownerPublicKey, config.ownerPublicKey); return new Promise(resolve => { release = resolve; });
    } });
  const discovering = controller.discoverPositions();
  await assert.rejects(controller.start(), /pool selection to finish/);
  release({ owner: config.ownerPublicKey, complete: true, positions: [], scannedAt: '2026-10-28T01:00:00Z' });
  assert.deepEqual((await discovering).positions, []);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), before); assert.equal(launches, 0);
});

test('fresh public native reserve preflight prevents portfolio launch below the hard floor', async t => {
  const { config } = portfolioFixture(t);
  let launches = 0; let reads = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    readNativeBalance: async ({ config: supplied }) => { reads++; assert.equal(supplied.ownerPublicKey, config.ownerPublicKey); return 345_857_509n; },
    launch: async () => { launches++; return {}; } });
  await assert.rejects(controller.start(), /reserve plus the next transaction fee/);
  assert.equal(reads, 1); assert.equal(launches, 0);
  assert.equal(controller.status().nativeLamports, '345857509');
});

test('Stop during fresh reserve verification persists and cancels portfolio launch', async t => {
  const { config } = portfolioFixture(t); let release; let launches = 0;
  fs.writeFileSync(config.stopRequestFile, JSON.stringify({ owner: config.ownerPublicKey }));
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    readNativeBalance: () => new Promise(resolve => { release = resolve; }), launch: async () => { launches++; return {}; } });
  const starting = controller.start();
  assert.equal(fs.existsSync(config.stopRequestFile), false);
  controller.stop(); assert.equal(fs.existsSync(config.stopRequestFile), true);
  release(1_000_000_000n); await starting;
  assert.equal(launches, 0); assert.equal(fs.existsSync(config.stopRequestFile), true);
});

test('native background launcher acknowledges spawn without waiting for process exit', async t => {
  const { config, directory } = fixture(t);
  const fakeChild = child();
  let call;
  let settled = false;
  const launching = launchWindowsBot(config, { platform: 'win32',
    spawnProcess: (executable, args, options) => { call = { executable, args, options }; return fakeChild; },
  }).then(record => { settled = true; return record; });
  assert.equal(settled, false);
  assert.equal(call.executable, process.execPath);
  assert.deepEqual(call.args, [botScript, 'run', '--live']);
  assert.equal(call.options.detached, true);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.env.BOT_ENV_FILE, config.envFile);
  assert.equal(call.options.env.BOT_CONTROLLED_START, 'true');
  assert.equal(call.options.stdio[0], 'ignore');
  fakeChild.emit('spawn');
  const record = await launching;
  assert.equal(record.processId, fakeChild.pid);
  assert.equal(record.script, botScript);
  assert.equal(path.dirname(record.stdoutLog), path.join(directory, 'logs'));
  assert.equal(path.dirname(record.stderrLog), path.join(directory, 'logs'));
  assert.equal(fakeChild.unrefCount, 1);
  assert.equal(fakeChild.listenerCount('exit'), 0);
  for (const fd of call.options.stdio.slice(1)) assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
});

test('spawn failures close parent log descriptors and do not report a running process', async t => {
  for (const synchronous of [false, true]) {
    const { config } = fixture(t);
    const fakeChild = child();
    let descriptors;
    await assert.rejects(launchWindowsBot(config, { platform: 'win32', spawnProcess: (_executable, _args, options) => {
      descriptors = options.stdio.slice(1);
      if (synchronous) throw new Error('Synthetic spawn failure.');
      queueMicrotask(() => fakeChild.emit('error', new Error('Synthetic spawn failure.')));
      return fakeChild;
    } }), /Windows could not start the bot/);
    assert.equal(fakeChild.unrefCount, 0);
    for (const fd of descriptors) assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
    assert.equal(fs.existsSync(path.join(path.dirname(config.stateFile), 'runtime.json')), false);
  }
});

test('quick startup exit still replaces stale runtime metadata and reports the fresh pause and action', async t => {
  const { config, journal, directory, owner } = fixture(t);
  const oldLog = path.join(directory, 'old.stdout.log');
  fs.writeFileSync(oldLog, '{"event":"stopping","at":"2000-01-01T00:00:00Z"}\n');
  const runtimeFile = path.join(directory, 'runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ processId: 11111, owner, script: botScript, stdoutLog: oldLog }));
  const fakeChild = child();
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    launch: selectedConfig => launchWindowsBot(selectedConfig, { platform: 'win32', spawnProcess: (_exe, _args, options) => {
      queueMicrotask(() => {
        fs.writeSync(options.stdio[1], '{"event":"error","message":"Synthetic startup pause.","at":"2026-10-28T00:00:00Z"}\n');
        journal.lock();
        journal.save({ ...journal.load(), pausedReason: 'Synthetic startup pause.' });
        journal.unlock();
        fakeChild.emit('spawn');
        fakeChild.emit('exit', 1, null);
      });
      return fakeChild;
    } }),
  });
  const status = await controller.start();
  const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  assert.equal(runtime.processId, fakeChild.pid);
  assert.notEqual(runtime.stdoutLog, oldLog);
  assert.equal(status.running, false);
  assert.equal(status.paused, true);
  assert.equal(status.error, 'Synthetic startup pause.');
  assert.equal(status.lastAction.event, 'error');
  assert.equal(status.lastAction.message, 'Synthetic startup pause.');
  assert.equal(journal.load().positionAddress, config.positionAddress);
});

test('explicit bootstrap can start once empty and later manage its journaled position without an env override', async t => {
  const { config, journal, owner } = fixture(t, { configuration: { positionAddress: '', bootstrapWhenMissing: true,
    useWalletFunds: true, twoSided: true } });
  const selected = [];
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    launch: selectedConfig => {
      selected.push(selectedConfig);
      return { processId: 12345, owner, script: botScript, positionAddress: selectedConfig.positionAddress };
    },
  });
  assert.equal((await controller.start()).config.bootstrapWhenMissing, true);
  assert.equal(selected[0].positionAddress, '');
  journal.lock(); journal.save({ ...journal.load(), positionAddress: owner }); journal.unlock();
  await controller.start();
  assert.equal(selected[1].positionAddress, owner);
  assert.equal(selected[1].envFile, config.envFile);
  assert.equal(config.positionAddress, '', 'selected metadata must not mutate the private config');
});

test('bootstrap requires explicit authorization and never clears an existing pause', async t => {
  for (const configuration of [
    { bootstrapWhenMissing: false }, { useWalletFunds: false }, { twoSided: false },
  ]) {
    const { config } = fixture(t, { configuration: { positionAddress: '', bootstrapWhenMissing: true,
      useWalletFunds: true, twoSided: true, ...configuration } });
    let launched = false;
    const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
      launch: () => { launched = true; throw new Error('Must not launch.'); } });
    await assert.rejects(controller.start(), /explicitly enable a fresh-position start/);
    assert.equal(launched, false);
  }
  const { config, journal } = fixture(t, { configuration: { positionAddress: '', bootstrapWhenMissing: true,
    useWalletFunds: true, twoSided: true }, stateChanges: { pausedReason: 'Inspect the prior position.' } });
  let launched = false;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    launch: () => { launched = true; throw new Error('Must not launch.'); } });
  await assert.rejects(controller.start(), /paused/);
  assert.equal(launched, false);
  assert.equal(journal.load().pausedReason, 'Inspect the prior position.');
});

test('Stop during pending startup is written immediately and survives launch acknowledgement', async t => {
  const { config, owner } = fixture(t);
  fs.writeFileSync(config.stopRequestFile, JSON.stringify({ owner, requestedAt: '2000-01-01T00:00:00Z' }));
  let acknowledge;
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: pid => pid === 12345,
    launch: () => {
      launches++;
      assert.equal(fs.existsSync(config.stopRequestFile), false, 'old stop must clear before launch');
      return new Promise(resolve => { acknowledge = resolve; });
    },
  });
  const starting = controller.start();
  assert.equal(controller.starting, true);
  assert.equal(controller.stop().stopping, true);
  const freshStop = fs.readFileSync(config.stopRequestFile, 'utf8');
  assert.equal(JSON.parse(freshStop).owner, owner);
  assert.notEqual(JSON.parse(freshStop).requestedAt, '2000-01-01T00:00:00Z');
  acknowledge({ processId: 12345, owner, script: botScript });
  const status = await starting;
  assert.equal(status.stopping, true);
  assert.equal(fs.readFileSync(config.stopRequestFile, 'utf8'), freshStop);
  assert.equal(launches, 1);
});

test('unreadable and wrong-owner stop requests block launch without removing the request', async t => {
  for (const source of ['{', 'null', '[]', '{"owner":"different-wallet"}']) {
    const { config } = fixture(t);
    fs.writeFileSync(config.stopRequestFile, source);
    let launched = false;
    const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
      launch: () => { launched = true; throw new Error('Must not launch.'); } });
    await assert.rejects(controller.start(), /old stop request/);
    assert.equal(launched, false);
    assert.equal(fs.readFileSync(config.stopRequestFile, 'utf8'), source);
  }
});

test('explicit dry-run launcher never includes a live flag or signing path', async t => {
  for (const dryRunOnce of [true, false]) {
    const { config } = fixture(t);
    let args;
    const fakeChild = child();
    const record = await launchWindowsBot(config, { platform: 'win32', live: false, dryRunOnce, spawnProcess: (_exe, command) => {
      args = command; queueMicrotask(() => fakeChild.emit('spawn')); return fakeChild;
    } });
    assert.deepEqual(args, [botScript, 'run', ...(dryRunOnce ? ['--once'] : [])]);
    assert.equal(record.mode, 'DRY_RUN');
    assert.equal(args.includes('--live'), false);
  }
});

const disappeared = 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.';
function closedFixture(t) {
  return fixture(t, { configuration: { positionAddress: '', bootstrapWhenMissing: true, useWalletFunds: true, twoSided: true },
    stateChanges: { positionAddress: PublicKey.default.toBase58(), pausedReason: disappeared } });
}
function prepareFreshJournal(journal) {
  journal.lock();
  journal.save({ ...journal.load(), positionAddress: null, pausedReason: null, pending: null, newPositionAddress: null,
    phase: 'ready', walletFundingActivated: false, consecutiveFailures: 0 });
  journal.unlock();
  return { restarted: true };
}

test('ordinary Start does not reset a disappeared-position pause or invoke recovery', async t => {
  const { config, journal } = closedFixture(t);
  const original = fs.readFileSync(config.stateFile, 'utf8');
  let prepares = 0;
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    prepareRestart: () => { prepares++; }, launch: () => { launches++; } });
  assert.equal(controller.status().canRestartClosedPosition, true);
  await assert.rejects(controller.start(), /paused/);
  assert.equal(prepares, 0); assert.equal(launches, 0);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), original);
  assert.equal(journal.load().pausedReason, disappeared);
});

test('only explicit closed-position intent performs proof before a fresh bootstrap launch', async t => {
  const { config, journal, owner } = closedFixture(t);
  const order = [];
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: pid => pid === 12345,
    prepareRestart: ({ config: checked }) => {
      assert.equal(checked, config); order.push('proof'); return prepareFreshJournal(journal);
    },
    launch: selected => {
      order.push('launch'); assert.equal(selected.positionAddress, '');
      return { processId: 12345, owner, script: botScript };
    },
  });
  assert.equal((await controller.start({ restartClosedPosition: true })).running, true);
  assert.deepEqual(order, ['proof', 'launch']);
  assert.equal(journal.load().positionAddress, null);
});

test('failed closure proof leaves the existing journal paused and cannot launch', async t => {
  const { config, journal } = closedFixture(t);
  const original = fs.readFileSync(config.stateFile, 'utf8');
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    prepareRestart: () => { throw new Error('An existing on-chain position must be reviewed.'); },
    launch: () => { launches++; } });
  await assert.rejects(controller.start({ restartClosedPosition: true }), /on-chain position/);
  assert.equal(launches, 0);
  assert.equal(journal.load().pausedReason, disappeared);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), original);
});

test('Stop during asynchronous closure proof survives recovery and cancels before launch', async t => {
  const { config, journal, owner } = closedFixture(t);
  fs.writeFileSync(config.stopRequestFile, JSON.stringify({ owner, requestedAt: '2000-01-01T00:00:00Z' }));
  let release;
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    prepareRestart: async () => {
      assert.equal(fs.existsSync(config.stopRequestFile), false);
      await new Promise(resolve => { release = resolve; });
      return prepareFreshJournal(journal);
    }, launch: () => { launches++; } });
  const starting = controller.start({ restartClosedPosition: true });
  assert.equal(controller.status().starting, true);
  assert.equal(controller.status().canRestartClosedPosition, false);
  assert.equal(controller.stop().stopping, true);
  const freshStop = fs.readFileSync(config.stopRequestFile, 'utf8');
  release();
  const stopped = await starting;
  assert.equal(launches, 0);
  assert.equal(stopped.running, false);
  assert.equal(stopped.starting, false);
  assert.equal(fs.readFileSync(config.stopRequestFile, 'utf8'), freshStop);
});

test('unrelated pauses never offer or execute closed-position recovery', async t => {
  const { config, journal } = closedFixture(t);
  journal.lock(); journal.save({ ...journal.load(), pausedReason: 'Review an unrelated execution error.' }); journal.unlock();
  let prepares = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false, prepareRestart: () => { prepares++; } });
  assert.equal(controller.status().canRestartClosedPosition, false);
  await assert.rejects(controller.start({ restartClosedPosition: true }), /not eligible/);
  await assert.rejects(controller.start({ restartClosedPosition: 'true' }), /true or false/);
  assert.equal(prepares, 0);
});

test('pool inspection blocks concurrent Start and never launches or changes the profile', async t => {
  const { config } = fixture(t);
  const before = fs.readFileSync(config.stateFile, 'utf8');
  let release;
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false,
    launch: () => { launches++; }, inspectSelection: () => new Promise(resolve => { release = resolve; }) });
  const inspecting = controller.inspectPool({ pool: PublicKey.default.toBase58() });
  assert.equal(controller.status().poolSelectionBusy, true);
  await assert.rejects(controller.start(), /pool selection to finish/);
  assert.throws(() => controller.updateSettings({ bins: 2 }), /pool selection to finish/);
  release({ pool: { address: PublicKey.default.toBase58() }, positions: [] });
  await inspecting;
  assert.equal(controller.status().poolSelectionBusy, false);
  assert.equal(launches, 0);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), before);
});

test('custom pools do not offer the legacy fresh-position recovery action', t => {
  const customPool = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
  const { config } = fixture(t, { configuration: { poolAddress: customPool, useWalletFunds: true, twoSided: true },
    stateChanges: { pausedReason: disappeared } });
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => false });
  assert.equal(controller.status().canRestartClosedPosition, false);
});

test('runtime metadata from another pool cannot appear as the selected pool worker or action', t => {
  const customPool = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
  const { config, directory, owner } = fixture(t, { configuration: { poolAddress: customPool } });
  const oldLog = path.join(directory, 'old-pool.stdout.log');
  fs.writeFileSync(oldLog, '{"event":"confirmed"}\n');
  fs.writeFileSync(path.join(directory, 'runtime.json'), JSON.stringify({ owner, script: botScript, processId: 12345,
    poolAddress: PublicKey.default.toBase58(), stdoutLog: oldLog }));
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: () => true });
  assert.equal(controller.status().running, false);
  assert.equal(controller.status().lastAction, null);
});
