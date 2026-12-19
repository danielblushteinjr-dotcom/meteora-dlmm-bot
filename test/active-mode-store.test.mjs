import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';
import { readBotConfig } from '../src/bot-config.mjs';
import { DEFAULT_POOL, normalizePoolDescriptor, CLASSIC_TOKEN_PROGRAM } from '../src/pool-config.mjs';
import { savePortfolioSelection, portfolioPositionConfig } from '../src/portfolio-store.mjs';
import { activeModesFile, readActiveModes, getActiveMode, setActiveMode } from '../src/active-mode-store.mjs';
const key = n => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const owner = key(1);
const selections = [10, 20].map(n => ({ pool: normalizePoolDescriptor({ address: key(n), tokenX: key(n + 1), tokenY: key(n + 2),
  decimalsX: 6, decimalsY: 9, programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM }), positionAddress: key(n + 3) }));
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-active-mode-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-active-mode-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const config = { envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    ownerPublicKey: owner, poolAddress: DEFAULT_POOL.address, width: 2, oneBinAssetPolicy: 'larger' };
  config.stopRequestFile = config.stateFile + '.stop'; fs.writeFileSync(config.envFile, 'BOT_BINS=2\n');
  const save = { config, fundingPolicy: 'positions_only', selections: selections.slice(0, 1).map(item => ({ poolAddress: item.pool.address,
    positionAddress: item.positionAddress })), inspectSelection: async ({ pool }) => { const item = selections.find(item => item.pool.address === pool);
    return { owner, pool: item.pool, positions: [{ address: item.positionAddress, owner, poolAddress: pool, eligible: true, hasLiquidity: true }] }; }, isAlive: () => false };
  await savePortfolioSelection(save);
  const child = portfolioPositionConfig(config, selections[0]); const journal = new Journal(child.stateFile, owner, child.poolAddress);
  const set = changes => {
    const current = getActiveMode(config, selections[0].positionAddress);
    return setActiveMode({ config, positionAddress: selections[0].positionAddress, enabled: true,
      expectedRevision: current?.revision ?? 0, expectedModeId: current?.id, ...changes });
  };
  return { config, journal, set, save, directory };
}
test('selected strategy defaults ON with stable authorization and read-only status', async t => {
  const f = await fixture(t);
  const snapshot = directory => Object.fromEntries(fs.readdirSync(directory, { recursive: true }).filter(name => fs.statSync(path.join(directory, name)).isFile())
    .map(name => [name, { content: fs.readFileSync(path.join(directory, name)).toString('base64'), mtime: fs.statSync(path.join(directory, name)).mtimeMs }]));
  fs.writeFileSync(f.config.stopRequestFile, JSON.stringify({ owner }));
  fs.writeFileSync(path.join(f.directory, 'runtime.json'), JSON.stringify({ owner, fixture: true }));
  const before = snapshot(f.directory), mode = getActiveMode(f.config, selections[0].positionAddress);
  assert.equal(mode.enabled, true); assert.equal(mode.revision, 1);
  assert.equal(mode.strategyVersion, 8); assert.equal(mode.distribution, 'spot'); assert.equal(mode.activeConversionPolicy, 'recycled-only');
  assert.equal(mode.movement, 'bin-recycle'); assert.equal(mode.targetPolicy, 'one-bin-step'); assert.equal(mode.feeDistribution, 'spot');
  assert.equal(mode.feeReinvestmentPolicy, 'no-swap-compatible'); assert.equal(mode.combinedFeeThresholdUsdMicro, '20000000');
  assert.match(mode.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(getActiveMode(f.config, selections[0].positionAddress), mode);
  assert.deepEqual(readActiveModes(f.config).modes, [mode]);
  assert.equal(getActiveMode(f.config, key(99)), null);
  assert.deepEqual(f.set(), mode);
  assert.equal(fs.existsSync(activeModesFile(f.config)), false);
  assert.deepEqual(snapshot(f.directory), before);
  assert.equal(readBotConfig({ BOT_ENV_FILE: path.join(f.directory, 'missing.env') }).width, 2);
});

test('legacy Active choices upgrade to selective recycling without changing files or ON/OFF intent', async t => {
  const f = await fixture(t), defaultMode = getActiveMode(f.config, selections[0].positionAddress);
  for (const enabled of [true, false]) {
    const legacy = { ...defaultMode, enabled, revision: 4 };
    delete legacy.strategyVersion; delete legacy.distribution; delete legacy.activeConversionPolicy; delete legacy.movement; delete legacy.targetPolicy; delete legacy.feeDistribution;
    delete legacy.feeReinvestmentPolicy; delete legacy.combinedFeeThresholdUsdMicro;
    const body = JSON.stringify({ version: 1, owner, modes: [legacy] });
    fs.writeFileSync(activeModesFile(f.config), body);
    const upgraded = getActiveMode(f.config, selections[0].positionAddress);
    assert.equal(upgraded.enabled, enabled); assert.equal(upgraded.id, legacy.id); assert.equal(upgraded.revision, 5);
    assert.equal(upgraded.strategyVersion, 8); assert.equal(upgraded.distribution, 'spot'); assert.equal(upgraded.activeConversionPolicy, 'recycled-only');
    assert.equal(upgraded.feeReinvestmentPolicy, 'no-swap-compatible'); assert.equal(upgraded.combinedFeeThresholdUsdMicro, '20000000');
    assert.deepEqual(getActiveMode(f.config, selections[0].positionAddress), upgraded);
    assert.equal(fs.readFileSync(activeModesFile(f.config), 'utf8'), body);
  }
});

test('v5 and v6 ON/OFF choices upgrade read-only to endpoint recycling with stable bumped authorization', async t => {
  const f = await fixture(t), mode = getActiveMode(f.config, selections[0].positionAddress);
  for (const enabled of [true, false]) for (const version of [5, 6]) {
    const old = { ...mode, strategyVersion: version, enabled, revision: 8, distribution: 'equal-value', activeConversionPolicy: 'full' };
    delete old.feeDistribution;
    delete old.feeReinvestmentPolicy; delete old.combinedFeeThresholdUsdMicro;
    if (version === 5) { delete old.movement; delete old.targetPolicy; }
    else { old.movement = 'minimal-shift'; old.targetPolicy = 'post-swap-edge'; }
    const body = JSON.stringify({ version: 1, owner, modes: [old] });
    fs.writeFileSync(activeModesFile(f.config), body);
    const next = getActiveMode(f.config, selections[0].positionAddress);
    assert.equal(next.strategyVersion, 8); assert.equal(next.revision, 9); assert.equal(next.enabled, enabled);
    assert.equal(next.id, old.id); assert.equal(next.movement, 'bin-recycle'); assert.equal(next.targetPolicy, 'one-bin-step');
    assert.deepEqual(getActiveMode(f.config, selections[0].positionAddress), next);
    assert.equal(fs.readFileSync(activeModesFile(f.config), 'utf8'), body);
  }
});

test('v7 ON/OFF choices upgrade read-only to combined-fee Spot without changing the bound identity', async t => {
  const f = await fixture(t), mode = getActiveMode(f.config, selections[0].positionAddress);
  for (const enabled of [true, false]) {
    const old = { ...mode, strategyVersion: 7, enabled, revision: 12 };
    delete old.feeReinvestmentPolicy; delete old.combinedFeeThresholdUsdMicro;
    const body = JSON.stringify({ version: 1, owner, modes: [old] });
    fs.writeFileSync(activeModesFile(f.config), body);
    const next = getActiveMode(f.config, selections[0].positionAddress);
    assert.equal(next.strategyVersion, 8); assert.equal(next.enabled, enabled); assert.equal(next.revision, 13);
    assert.equal(next.id, old.id); assert.equal(next.portfolioFingerprint, old.portfolioFingerprint);
    assert.equal(next.feeReinvestmentPolicy, 'no-swap-compatible'); assert.equal(next.combinedFeeThresholdUsdMicro, '20000000');
    assert.deepEqual(getActiveMode(f.config, selections[0].positionAddress), next);
    assert.equal(fs.readFileSync(activeModesFile(f.config), 'utf8'), body);
  }
});

test('historical Active policies reject combined-fee markers instead of silently upgrading a mixed authorization', async t => {
  const f = await fixture(t), mode = getActiveMode(f.config, selections[0].positionAddress);
  for (const version of [undefined, 5, 6, 7]) for (const field of ['feeReinvestmentPolicy', 'combinedFeeThresholdUsdMicro']) {
    const old = { ...mode, strategyVersion: version };
    delete old.feeReinvestmentPolicy; delete old.combinedFeeThresholdUsdMicro;
    if (version === undefined) {
      delete old.strategyVersion; delete old.distribution; delete old.activeConversionPolicy;
      delete old.movement; delete old.targetPolicy; delete old.feeDistribution;
    } else if (version === 5 || version === 6) {
      old.distribution = 'equal-value'; old.activeConversionPolicy = 'full'; delete old.feeDistribution;
      if (version === 5) { delete old.movement; delete old.targetPolicy; }
      else { old.movement = 'minimal-shift'; old.targetPolicy = 'post-swap-edge'; }
    }
    old[field] = mode[field];
    fs.writeFileSync(activeModesFile(f.config), JSON.stringify({ version: 1, owner, modes: [old] }));
    assert.throws(() => getActiveMode(f.config, selections[0].positionAddress), /equal-value strategy policy/);
  }
});

test('malformed Active equality policy cannot silently downgrade to legacy funding', async t => {
  const f = await fixture(t), mode = getActiveMode(f.config, selections[0].positionAddress);
  for (const changes of [{ strategyVersion: 4 }, { distribution: 'curve' }, { activeConversionPolicy: 'none' }, { strategyVersion: undefined }, { feeDistribution: undefined },
    { feeReinvestmentPolicy: undefined }, { feeReinvestmentPolicy: 'full' }, { combinedFeeThresholdUsdMicro: undefined }, { combinedFeeThresholdUsdMicro: '10000000' }]) {
    fs.writeFileSync(activeModesFile(f.config), JSON.stringify({ version: 1, owner, modes: [{ ...mode, ...changes }] }));
    assert.throws(() => getActiveMode(f.config, selections[0].positionAddress), /equal-value strategy policy/);
  }
});
test('ON/OFF saves only strategy metadata and every OFF invalidates older ON requests', async t => {
  const f = await fixture(t); const before = fs.readFileSync(f.journal.file, 'utf8'); const env = fs.readFileSync(f.config.envFile, 'utf8');
  fs.writeFileSync(f.config.stopRequestFile, JSON.stringify({ owner }));
  const on = f.set(); assert.equal(on.enabled, true); assert.equal(on.revision, 1);
  const off = f.set({ enabled: false }); assert.equal(off.enabled, false); assert.equal(off.revision, 2);
  assert.throws(() => f.set({ expectedRevision: 1, expectedModeId: on.id }), /switch changed/);
  assert.equal(f.set({ enabled: false }).revision, 3, 'even repeated OFF invalidates an in-flight earlier ON');
  const again = f.set({ expectedRevision: 3 }); assert.equal(again.revision, 4); assert.equal(again.id, on.id);
  assert.deepEqual(f.set({ expectedRevision: 4 }), again);
  assert.equal(fs.readFileSync(f.journal.file, 'utf8'), before); assert.equal(fs.readFileSync(f.config.envFile, 'utf8'), env);
  assert.equal(fs.existsSync(f.config.stopRequestFile), true); assert.equal(fs.existsSync(path.join(f.directory, 'runtime.json')), false);
});
test('OFF wins over an older uncommitted default ON and remains available for a paused position', async t => {
  const f = await fixture(t), initial = getActiveMode(f.config, selections[0].positionAddress);
  const off = f.set({ enabled: false }); assert.equal(off.revision, 2);
  assert.throws(() => f.set({ expectedRevision: initial.revision, expectedModeId: initial.id }), /switch changed/);
  f.journal.lock(); f.journal.save({ ...f.journal.load(), pausedReason: 'Review this position.' }); f.journal.unlock();
  assert.throws(() => f.set(), /Review/);
  assert.equal(f.set({ enabled: false }).enabled, false);
  assert.throws(() => f.set({ enabled: true, expectedRevision: undefined }), /Refresh/);
  assert.throws(() => f.set({ enabled: true, expectedModeId: undefined }), /Refresh/);
});
test('roster changes preserve retained ON with fresh authorization and archived history', async t => {
  const f = await fixture(t); f.set({ enabled: false }); const previous = f.set();
  const before = fs.readFileSync(activeModesFile(f.config), 'utf8');
  await savePortfolioSelection({ ...f.save, selections: selections.map(item => ({ poolAddress: item.pool.address, positionAddress: item.positionAddress })) });
  const current = getActiveMode(f.config, selections[0].positionAddress);
  assert.equal(current.enabled, true); assert.equal(current.revision, previous.revision + 1);
  assert.notEqual(current.id, previous.id); assert.equal(readActiveModes(f.config).modes.length, 2);
  assert.deepEqual(getActiveMode(f.config, selections[0].positionAddress), current);
  const rebound = fs.readFileSync(activeModesFile(f.config), 'utf8');
  assert.notEqual(rebound, before, 'roster saves commit the newly bound authorization');
  const archives = fs.readdirSync(path.join(f.directory, 'portfolio-selections'));
  assert(archives.some(name => {
    const file = path.join(f.directory, 'portfolio-selections', name, 'active-mode.json');
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8') === before;
  }), 'the prior authorization remains in the selection archive');
  assert.deepEqual(f.set(), current);
  assert.equal(fs.readFileSync(activeModesFile(f.config), 'utf8'), rebound, 'reads and an unchanged ON choice never rewrite the authorization');
});
test('returning to a previous selection can never resurrect its older ON authorization', async t => {
  const f = await fixture(t); const first = f.set();
  await savePortfolioSelection({ ...f.save, selections: selections.map(item => ({ poolAddress: item.pool.address, positionAddress: item.positionAddress })) });
  await savePortfolioSelection(f.save);
  const next = getActiveMode(f.config, selections[0].positionAddress);
  assert.equal(next.enabled, true); assert.notEqual(next.id, first.id); assert.notEqual(next.portfolioFingerprint, first.portfolioFingerprint);
  assert.equal(next.revision, first.revision + 2);
  assert.throws(() => f.set({ expectedRevision: first.revision, expectedModeId: first.id }), /switch changed/,
    'an older revision and identity cannot authorize a newer roster generation');
});

test('explicit OFF survives resave, deselection and reselection with a fresh binding', async t => {
  const f = await fixture(t), original = getActiveMode(f.config, selections[0].positionAddress);
  const off = f.set({ enabled: false }); const persisted = fs.readFileSync(activeModesFile(f.config), 'utf8');
  await savePortfolioSelection(f.save);
  const resaved = getActiveMode(f.config, selections[0].positionAddress);
  const resavedBytes = fs.readFileSync(activeModesFile(f.config), 'utf8');
  assert.equal(resaved.enabled, false); assert.equal(resaved.revision, off.revision + 1); assert.notEqual(resaved.id, off.id);
  assert.throws(() => f.set({ expectedRevision: original.revision, expectedModeId: original.id }), /switch changed/);
  await savePortfolioSelection({ ...f.save, selections: [{ poolAddress: selections[1].pool.address, positionAddress: selections[1].positionAddress }] });
  assert.equal(getActiveMode(f.config, selections[0].positionAddress), null);
  await savePortfolioSelection(f.save);
  const reselected = getActiveMode(f.config, selections[0].positionAddress);
  assert.equal(reselected.enabled, false); assert.notEqual(reselected.id, resaved.id);
  assert.notEqual(resavedBytes, persisted);
  assert.equal(fs.readFileSync(activeModesFile(f.config), 'utf8'), resavedBytes);
  const on = f.set(); assert.equal(on.enabled, true); assert.equal(on.revision, reselected.revision + 1);
  assert.deepEqual(getActiveMode(f.config, selections[0].positionAddress), on);
});

test('matching persisted modes win and malformed JSON never falls back to default ON', async t => {
  const f = await fixture(t), off = f.set({ enabled: false });
  assert.deepEqual(readActiveModes(f.config).modes, [off]);
  const on = f.set(); assert.deepEqual(readActiveModes(f.config).modes, [on]);
  fs.writeFileSync(activeModesFile(f.config), '{');
  assert.throws(() => getActiveMode(f.config, selections[0].positionAddress));
  assert.throws(() => readActiveModes(f.config));
});
test('mode metadata is wallet-bound and malformed persisted authorizations are rejected', async t => {
  const f = await fixture(t); const mode = f.set();
  const write = change => fs.writeFileSync(activeModesFile(f.config), JSON.stringify({ version: 1, owner,
    modes: [{ ...mode, ...change }] }));
  for (const change of [{ revision: -1 }, { id: 'invalid' }, { enabled: 'true' }, { owner: key(90) }, { portfolioFingerprint: 'invalid' }]) {
    write(change); assert.throws(() => readActiveModes(f.config));
  }
});
test('journal accepts active contiguous BOTH ranges and keeps inactive gaps a separate format', async t => {
  const f = await fixture(t); const mode = f.set(); const original = f.journal.load();
  const signature = bs58.encode(new Uint8Array(64).fill(4));
  const pending = { kind: 'rebalance', signature, blockhash: key(5), lastValidBlockHeight: 100, positionAddress: selections[0].positionAddress,
    stepIndex: 0, totalSteps: 1, side: 'BOTH', walletFundingActivated: true, minBinId: 1, maxBinId: 2, fundedBinIds: [1, 2],
    previousMinBinId: -2, previousMaxBinId: -1, previousFundedBinIds: [-2, -1], activeModeId: mode.id,
    activeModeRevision: mode.revision, activeModePortfolioFingerprint: mode.portfolioFingerprint };
  const write = (change = {}, receipt) => fs.writeFileSync(f.journal.file, JSON.stringify({ ...original, pending: { ...pending, ...change }, ...(receipt ? { lastActiveFollow: receipt } : {}) }));
  write(); assert.deepEqual(f.journal.load().pending.fundedBinIds, [1, 2]);
  fs.writeFileSync(f.journal.file, JSON.stringify({ ...original, walletFundingActivated: true, pending: { ...pending,
    previousMinBinId: -8, previousMaxBinId: -1, previousFundedBinIds: [-8, -7, -6, -5, -4, -3, -2, -1] } }));
  assert.equal(f.journal.load().pending.previousFundedBinIds.length, 8, 'explicit active-mode authorization permits a verified wider prior layout');
  for (const change of [{ activeModeId: 'invalid' }, { activeModeRevision: 0 }, { activeModePortfolioFingerprint: 'invalid' },
    { manualActiveRequestId: randomUUID(), manualActiveExpiresAtMs: Date.now() + 30000 }]) { write(change); assert.throws(() => f.journal.load(), /metadata/); }
  write({}, { modeId: mode.id, revision: 1, portfolioFingerprint: mode.portfolioFingerprint, signature, at: new Date().toISOString() });
  assert.equal(f.journal.load().lastActiveFollow.modeId, mode.id);
  write({}, { modeId: mode.id, revision: -1, portfolioFingerprint: mode.portfolioFingerprint, signature, at: new Date().toISOString() });
  assert.throws(() => f.journal.load(), /active-follow receipt/);
});
