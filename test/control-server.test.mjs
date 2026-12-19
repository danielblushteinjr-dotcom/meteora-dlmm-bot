import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { createControlServer } from '../src/control-server.mjs';
import { LocalBotController } from '../src/local-controller.mjs';
import { readBotConfig, usdToUsdcMicro } from '../src/bot-config.mjs';
import { Journal } from '../src/journal.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

// Exercise the actual request handler without binding a port or opening a socket.
function inMemoryClient(server) {
  const origin = 'http://127.0.0.1:8788';
  server.address = () => ({ port: 8788 });
  const [handle] = server.listeners('request');
  return { origin, async fetch(url, { method = 'GET', headers = {}, body } = {}) {
    const { pathname, host } = new URL(url);
    const request = {
      method, url: pathname, headers: { host, ...Object.fromEntries(new Headers(headers)) },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body); },
    };
    const responseHeaders = new Headers();
    let status, result;
    await handle(request, {
      setHeader(key, value) { responseHeaders.set(key, value); },
      writeHead(code, fields) {
        status = code;
        for (const [key, value] of Object.entries(fields)) responseHeaders.set(key, value);
      },
      end(data) { result = new Response(data, { status, headers: responseHeaders }); },
    });
    assert.ok(result, 'request handler must finish the response');
    return result;
  } };
}

test('local dashboard rejects cross-site, missing-session and non-JSON control requests', async t => {
  let starts = 0;
  const startOptions = [];
  let stops = 0;
  let settingsChanges = 0;
  let positionSettingsChanges = 0;
  let poolInspections = 0;
  let poolSelections = 0;
  let discoveries = 0;
  let portfolioSelections = 0;
  let activeRebalances = 0;
  let activeModeChanges = 0;
  let edgeModeChanges = 0;
  const state = { running: false, owner: 'public-owner', config: {} };
  const controller = {
    status: () => ({ ...state }),
    async start(options) { starts++; startOptions.push(options); state.running = true; return this.status(); },
    stop() { stops++; state.running = false; return this.status(); },
    updateSettings({ bins }) { settingsChanges++; state.config.bins = bins; return this.status(); },
    async updatePositionSettings(options) { positionSettingsChanges++; state.positionSettings = options; return this.status(); },
    async inspectPool({ pool }) { poolInspections++; return { pool: { address: pool }, positions: [] }; },
    async selectPool({ pool, positionAddress }) { poolSelections++; state.config.pool = { address: pool }; state.positionAddress = positionAddress; return this.status(); },
    async discoverPositions() { discoveries++; return { owner: state.owner, complete: true, positions: [] }; },
    async selectPortfolio(settings) { portfolioSelections++; state.portfolio = settings; return this.status(); },
    async rebalanceActive(options) { activeRebalances++; state.manualRequest = options; return this.status(); },
    setActiveMode(options) { activeModeChanges++; state.activeMode = options; return this.status(); },
    setEdgeMode(options) { edgeModeChanges++; state.edgeMode = options; return this.status(); },
  };
  const server = createControlServer({ controller });
  const { origin, fetch } = inMemoryClient(server);
  const sessionResponse = await fetch(`${origin}/api/session`);
  const { token } = await sessionResponse.json();
  assert.equal(token.length, 64);
  assert.equal(sessionResponse.headers.get('access-control-allow-origin'), null);
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Meteora-Token': token };
  for (const wrong of [
    { ...headers, Origin: 'https://untrusted.invalid' },
    { ...headers, 'X-Meteora-Token': '' },
    { ...headers, 'Content-Type': 'text/plain' },
    { ...headers, 'Sec-Fetch-Site': 'cross-site' },
  ]) assert.equal((await fetch(`${origin}/api/start`, { method: 'POST', headers: wrong, body: '{}' })).status, 403);
  assert.equal(starts, 0);
  assert.equal((await fetch(`${origin}/api/start`)).status, 404);
  assert.equal((await fetch(`${origin}/api/start`, { method: 'POST', headers, body: 'x'.repeat(1025) })).status, 413);
  assert.equal(starts, 0);
  assert.equal((await fetch(`${origin}/api/start`, { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(starts, 1);
  assert.deepEqual(startOptions[0], {});
  for (const body of ['{', 'null', '[]', '{"restartClosedPosition":"true"}', '{"restartClosedPosition":1}', '{"restartClosedPosition":true,"other":true}']) {
    assert.equal((await fetch(`${origin}/api/start`, { method: 'POST', headers, body })).status, 400);
  }
  assert.equal(starts, 1);
  assert.equal((await fetch(`${origin}/api/start`, { method: 'POST', headers, body: '{"restartClosedPosition":true}' })).status, 200);
  assert.deepEqual(startOptions[1], { restartClosedPosition: true });
  assert.equal((await fetch(`${origin}/api/status`)).status, 200);
  assert.equal((await fetch(`${origin}/api/stop`, { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(stops, 1);
  const home = await fetch(origin);
  assert.match(await home.text(), /Meteora/i);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const route of ['/', '/control.js', '/control.css']) {
    assert.equal((await fetch(origin + route, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
  }
  for (const route of ['/api/session', '/api/status', '/api/start']) {
    assert.equal((await fetch(origin + route, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  }
  for (const body of ['{', '{}', ...[0, 6, 7, 8, 9, 11, 14, 16, 99, 101, 2.5, '3', true, null].map(bins => JSON.stringify({ bins })), '{"bins":3,"owner":"other"}']) {
    assert.equal((await fetch(`${origin}/api/settings`, { method: 'POST', headers, body })).status, 400);
  }
  assert.equal((await fetch(`${origin}/api/settings`, { method: 'POST', headers: { ...headers, 'X-Meteora-Token': '' }, body: '{"bins":2}' })).status, 403);
  assert.equal(settingsChanges, 0);
  for (const bins of NORMAL_BIN_WIDTHS) assert.equal((await fetch(`${origin}/api/settings`, { method: 'POST', headers, body: JSON.stringify({ bins }) })).status, 200);
  assert.equal(settingsChanges, NORMAL_BIN_WIDTHS.length);
  assert.equal(state.config.bins, 100);
  const selection = { pool: PublicKey.default.toBase58(), positionAddress: PublicKey.default.toBase58() };
  for (const route of ['/api/pool/inspect', '/api/pool/select']) {
    assert.equal((await fetch(origin + route, { method: 'POST', headers: { ...headers, 'X-Meteora-Token': '' }, body: JSON.stringify(selection) })).status, 403);
    for (const body of ['{}', '{"pool":5}', '{"pool":"x","owner":"evil"}', '{"pool":"x","positionAddress":""}']) {
      assert.equal((await fetch(origin + route, { method: 'POST', headers, body })).status, 400);
    }
  }
  assert.equal(poolInspections, 0); assert.equal(poolSelections, 0);
  assert.equal((await fetch(`${origin}/api/pool/inspect`, { method: 'POST', headers, body: JSON.stringify({ pool: selection.pool }) })).status, 200);
  assert.equal(poolInspections, 1);
  assert.equal((await fetch(`${origin}/api/pool/select`, { method: 'POST', headers, body: JSON.stringify(selection) })).status, 200);
  assert.equal(poolSelections, 1);
  assert.equal(state.positionAddress, selection.positionAddress);
  const selected = { selections: [{ poolAddress: selection.pool, positionAddress: selection.positionAddress }], fundingPolicy: 'positions_only' };
  for (const route of ['/api/positions/discover', '/api/portfolio/select']) {
    assert.equal((await fetch(origin + route, { method: 'POST', headers: { ...headers, Origin: 'https://evil.invalid' }, body: '{}' })).status, 403);
  }
  for (const options of [{ owner: selection.positionAddress }, { selections: [] }]) {
    assert.equal((await fetch(origin + '/api/positions/discover', { method: 'POST', headers, body: JSON.stringify(options) })).status, 400);
  }
  assert.equal((await fetch(origin + '/api/positions/discover', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.equal(discoveries, 1);
  for (const options of [{ ...selected, fundingPolicy: 'wallet' }, { ...selected, selections: [] },
    { ...selected, selections: [selected.selections[0], selected.selections[0]] },
    { ...selected, owner: 'evil' }, { ...selected, selections: [{ ...selected.selections[0], owner: 'evil' }] }]) {
    assert.equal((await fetch(origin + '/api/portfolio/select', { method: 'POST', headers, body: JSON.stringify(options) })).status, 400);
  }
  assert.equal(portfolioSelections, 0);
  assert.equal((await fetch(origin + '/api/portfolio/select', { method: 'POST', headers, body: JSON.stringify(selected) })).status, 200);
  assert.equal(portfolioSelections, 1); assert.equal(starts, 2);
  const samePool = { ...selected, selections: [selected.selections[0], { ...selected.selections[0], positionAddress: new PublicKey(new Uint8Array(32).fill(3)).toBase58() }] };
  assert.equal((await fetch(origin + '/api/portfolio/select', { method: 'POST', headers, body: JSON.stringify(samePool) })).status, 200);
  assert.equal(portfolioSelections, 2);
  const perPositionBins = { positionAddress: selection.positionAddress, bins: 20, expectedRevision: 0 };
  for (const options of [{ ...perPositionBins, bins: 6 }, { ...perPositionBins, bins: 101 }, { ...perPositionBins, bins: '20' },
    { ...perPositionBins, expectedRevision: -1 }, { ...perPositionBins, owner: 'another-wallet' }, { ...perPositionBins, positionAddress: 'invalid!' }]) {
    assert.equal((await fetch(origin + '/api/positions/settings', { method: 'POST', headers, body: JSON.stringify(options) })).status, 400);
  }
  assert.equal((await fetch(origin + '/api/positions/settings', { method: 'POST', headers: { ...headers, 'X-Meteora-Token': '' }, body: JSON.stringify(perPositionBins) })).status, 403);
  assert.equal(positionSettingsChanges, 0);
  assert.equal((await fetch(origin + '/api/positions/settings', { method: 'POST', headers, body: JSON.stringify(perPositionBins) })).status, 200);
  assert.equal(positionSettingsChanges, 1); assert.deepEqual(state.positionSettings, perPositionBins);
  const manual = { positionAddress: selection.positionAddress, requestId: '00000000-0000-4000-8000-000000000001' };
  for (const options of [{ ...manual, requestId: 'not-a-uuid' }, { ...manual, positionAddress: 'invalid!' },
    { ...manual, owner: 'another-wallet' }, { ...manual, activeBin: 123 }, {}]) {
    assert.equal((await fetch(origin + '/api/positions/rebalance-active', { method: 'POST', headers, body: JSON.stringify(options) })).status, 400);
  }
  assert.equal((await fetch(origin + '/api/positions/rebalance-active', { method: 'POST', headers: { ...headers, Origin: 'https://evil.invalid' }, body: JSON.stringify(manual) })).status, 403);
  assert.equal(activeRebalances, 0);
  assert.equal((await fetch(origin + '/api/positions/rebalance-active', { method: 'POST', headers, body: JSON.stringify(manual) })).status, 200);
  assert.equal(activeRebalances, 1); assert.deepEqual(state.manualRequest, manual); assert.equal(starts, 2);
  const activeMode = { positionAddress: selection.positionAddress, enabled: true, expectedRevision: 1,
    expectedModeId: '00000000-0000-4000-8000-000000000002' };
  for (const options of [{ ...activeMode, enabled: 'true' }, { ...activeMode, expectedRevision: -1 },
    { positionAddress: selection.positionAddress, enabled: true }, { ...activeMode, owner: 'evil' },
    { ...activeMode, expectedModeId: 'invalid' }, { ...activeMode, expectedModeId: undefined }]) {
    assert.equal((await fetch(origin + '/api/positions/active-mode', { method: 'POST', headers, body: JSON.stringify(options) })).status, 400);
  }
  assert.equal((await fetch(origin + '/api/positions/active-mode', { method: 'POST', headers: { ...headers, 'X-Meteora-Token': '' }, body: JSON.stringify(activeMode) })).status, 403);
  assert.equal(activeModeChanges, 0);
  assert.equal((await fetch(origin + '/api/positions/active-mode', { method: 'POST', headers, body: JSON.stringify(activeMode) })).status, 200);
  assert.equal((await fetch(origin + '/api/positions/active-mode', { method: 'POST', headers, body: JSON.stringify({ positionAddress: selection.positionAddress, enabled: false }) })).status, 200);
  assert.equal(activeModeChanges, 2); assert.equal(starts, 2); assert.equal(activeRebalances, 1);
  const edgeMode = { ...activeMode, width: 20 };
  for (const options of [{ ...edgeMode, enabled: 'true' }, { ...edgeMode, width: 12 }, { ...edgeMode, width: 0 },
    { ...edgeMode, width: 101 }, { ...edgeMode, width: 20.5 }, { ...edgeMode, width: '20' },
    { ...edgeMode, owner: 'evil' }, { ...edgeMode, expectedModeId: undefined },
    { positionAddress: selection.positionAddress, enabled: false, width: 20 },
    { ...edgeMode, expectedRevision: -1 }]) {
    assert.equal((await fetch(origin + '/api/positions/edge-mode', { method: 'POST', headers, body: JSON.stringify(options) })).status, 400);
  }
  assert.equal((await fetch(origin + '/api/positions/edge-mode', { method: 'POST', headers: { ...headers, Origin: 'https://evil.invalid' }, body: JSON.stringify(edgeMode) })).status, 403);
  assert.equal(edgeModeChanges, 0);
  for (const width of NORMAL_BIN_WIDTHS.filter(width => width >= 5)) {
    assert.equal((await fetch(origin + '/api/positions/edge-mode', { method: 'POST', headers, body: JSON.stringify({ ...edgeMode, width }) })).status, 200);
  }
  assert.equal((await fetch(origin + '/api/positions/edge-mode', { method: 'POST', headers, body: JSON.stringify({ positionAddress: selection.positionAddress, enabled: false }) })).status, 200);
  assert.deepEqual(state.edgeMode, { positionAddress: selection.positionAddress, enabled: false });
  assert.equal(starts, 2); assert.equal(activeRebalances, 1);
  assert.equal((await fetch(`${origin}/.env`)).status, 404);
});

test('dry test mode visibly marks HTML and status without changing the production frontend script', async t => {
  const controller = { status: () => ({ running: false, config: {} }) };
  const server = createControlServer({ controller, testMode: true });
  const { origin, fetch } = inMemoryClient(server);
  assert.match(await (await fetch(origin)).text(), /DRY RUN TEST — NO TRANSACTION SIGNING/);
  assert.equal((await (await fetch(`${origin}/api/status`)).json()).testMode, true);
  const { token } = await (await fetch(origin + '/api/session')).json();
  for (const route of ['/api/start', '/api/positions/rebalance-active']) {
    const result = await fetch(origin + route, { method: 'POST', body: '{}',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Meteora-Token': token } });
    assert.equal(result.status, 403);
    assert.match((await result.json()).error, /read-only/);
  }
  assert.equal(await (await fetch(`${origin}/control.js`)).text(), fs.readFileSync(fileURLToPath(new URL('../public/control.js', import.meta.url)), 'utf8'));
});

test('bin settings persist every permitted width through 100 without starting, changing the journal, or losing private configuration', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-dashboard-settings-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-dashboard-settings-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const owner = PublicKey.default.toBase58();
  const environment = { BOT_ENV_FILE: path.join(directory, 'bot.env'), BOT_STATE_FILE: path.join(directory, 'state.json'),
    BOT_OWNER_PUBLIC_KEY: owner, BOT_POSITION_ADDRESS: owner, BOT_MANAGE_EXISTING_ONLY: 'true' };
  fs.writeFileSync(environment.BOT_ENV_FILE, '# Preserve this comment\nRPC_HTTP_URL=https://public.invalid\nBOT_BINS=3\nBOT_BINS=3\n');
  const loadConfig = () => readBotConfig(environment);
  const config = loadConfig();
  const journal = new Journal(config.stateFile, owner);
  journal.lock(); const state = journal.load(); state.positionAddress = owner; journal.save(state); journal.unlock();
  const originalState = fs.readFileSync(config.stateFile, 'utf8');
  let launches = 0;
  const controller = new LocalBotController({ loadConfig, isAlive: () => false, launch: () => { launches++; throw new Error('Must not launch.'); } });
  for (const bins of NORMAL_BIN_WIDTHS) assert.equal(controller.updateSettings({ bins }).config.bins, bins);
  assert.deepEqual(controller.status().config.binWidths, NORMAL_BIN_WIDTHS);
  for (const bins of [0, 6, 7, 8, 9, 11, 14, 16, 99, 101, 2.5, '3', true]) assert.throws(() => controller.updateSettings({ bins }), /steps of five/);
  const saved = fs.readFileSync(config.envFile, 'utf8');
  assert.match(saved, /# Preserve this comment/); assert.match(saved, /RPC_HTTP_URL=https:\/\/public.invalid/);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), originalState);
  assert.equal(launches, 0);
  controller.starting = true;
  assert.throws(() => controller.updateSettings({ bins: 2 }), /Stop the bot/);
  controller.starting = false;
  state.pending = { signature: '2'.repeat(64), blockhash: owner, lastValidBlockHeight: 1, kind: 'rebalance', positionAddress: owner,
    stepIndex: 0, totalSteps: 1, side: 'SOL', minBinId: 1, maxBinId: 3, previousMinBinId: 1, previousMaxBinId: 3 };
  // Use an actual 64-byte encoded signature for journal validation.
  const { default: bs58 } = await import('bs58'); state.pending.signature = bs58.encode(new Uint8Array(64).fill(1));
  journal.lock(); journal.save(state); journal.unlock();
  assert.throws(() => controller.updateSettings({ bins: 2 }), /pending transaction/);
});

test('controller starts only the selected position once and stops cooperatively without killing it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-dashboard-test-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-dashboard-test-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const owner = PublicKey.default.toBase58();
  const config = readBotConfig({ BOT_ENV_FILE: path.join(directory, 'bot.env'),
    BOT_STATE_FILE: path.join(directory, 'state.json'), BOT_WALLET_FILE: path.join(directory, 'synthetic-wallet'),
    BOT_OWNER_PUBLIC_KEY: owner, BOT_POSITION_ADDRESS: owner, BOT_MANAGE_EXISTING_ONLY: 'true' });
  fs.writeFileSync(config.walletFile, 'synthetic fixture only');
  const journal = new Journal(config.stateFile, owner);
  journal.lock();
  const state = journal.load();
  state.positionAddress = owner;
  journal.save(state);
  journal.unlock();
  const livePids = new Set();
  let launches = 0;
  const controller = new LocalBotController({ loadConfig: () => config, isAlive: pid => livePids.has(pid),
    readNativeBalance: async () => 1_000_000_000n,
    launch: () => {
      launches++; livePids.add(12345);
      return { processId: 12345, owner, script: fileURLToPath(new URL('../src/bot.mjs', import.meta.url)), positionAddress: owner };
    },
  });
  assert.equal(controller.status().running, false);
  assert.equal((await controller.start()).running, true);
  await controller.start();
  assert.equal(launches, 1);
  assert.equal(controller.stop().stopping, true);
  assert.equal(livePids.has(12345), true, 'stop writes a request instead of force-killing a process');
  assert.equal(JSON.parse(fs.readFileSync(config.stopRequestFile, 'utf8')).owner, owner);
});

test('wallet funding configuration and dollar threshold preserve integer precision and explicit consent', () => {
  const base = { BOT_ENV_FILE: path.join(os.tmpdir(), 'nonexistent-meteora-config-fixture.env') };
  assert.equal(usdToUsdcMicro('10.000001'), 10_000_001n);
  assert.throws(() => usdToUsdcMicro('10.0000001'));
  assert.throws(() => usdToUsdcMicro('0'));
  assert.throws(() => readBotConfig({ ...base, BOT_USE_WALLET_FUNDS: 'true' }));
  assert.throws(() => readBotConfig({ ...base, BOT_COMPOUND_THRESHOLD_USD: '10' }));
  const config = readBotConfig({ ...base, BOT_MANAGE_EXISTING_ONLY: 'true', BOT_POSITION_ADDRESS: PublicKey.default.toBase58(),
    BOT_USE_WALLET_FUNDS: 'true', BOT_TWO_SIDED: 'true', BOT_COMPOUND_THRESHOLD_USD: '10' });
  assert.equal(config.useWalletFunds, true);
  assert.equal(config.twoSided, true);
  assert.equal(config.compoundThresholdUsdcMicro, 10_000_000n);
  assert.throws(() => readBotConfig({ ...base, BOT_MANAGE_EXISTING_ONLY: 'true', BOT_POSITION_ADDRESS: PublicKey.default.toBase58(),
    BOT_USE_WALLET_FUNDS: 'true', BOT_TWO_SIDED: 'false' }), /BOT_TWO_SIDED/);
  assert.throws(() => readBotConfig({ ...base, BOT_MANAGE_EXISTING_ONLY: 'true', BOT_POSITION_ADDRESS: PublicKey.default.toBase58(),
    BOT_USE_WALLET_FUNDS: 'true', BOT_TWO_SIDED: 'true', BOT_COMPOUND_THRESHOLD_USD: '9.999999' }), /below \$10/);
});
