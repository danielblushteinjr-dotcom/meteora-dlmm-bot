import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { DEFAULT_POOL, normalizePoolDescriptor, CLASSIC_TOKEN_PROGRAM } from '../src/pool-config.mjs';
import { savePortfolioSelection, portfolioPositionConfig } from '../src/portfolio-store.mjs';
import { Journal } from '../src/journal.mjs';
import { activeModesFile, getActiveMode, setActiveMode } from '../src/active-mode-store.mjs';
import { getEdgeMode, setEdgeMode } from '../src/edge-mode-store.mjs';
import { setExclusiveActiveMode, setExclusiveEdgeMode, strategyModeLockFile } from '../src/strategy-mode-store.mjs';

const key = n => new PublicKey(new Uint8Array(32).fill(n)).toBase58(), owner = key(1);
const selections = [10, 20].map(n => ({ pool: normalizePoolDescriptor({ address: key(n), tokenX: key(n + 1), tokenY: key(n + 2),
  decimalsX: 6, decimalsY: 9, programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM }), positionAddress: key(n + 3) }));
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-exclusive-mode-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('meteora-exclusive-mode-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const config = { envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    ownerPublicKey: owner, poolAddress: DEFAULT_POOL.address, width: 2, oneBinAssetPolicy: 'larger' };
  config.stopRequestFile = `${config.stateFile}.stop`;
  fs.writeFileSync(config.envFile, 'BOT_BINS=2\n');
  await savePortfolioSelection({ config, fundingPolicy: 'positions_only', selections: selections.map(s => ({ poolAddress: s.pool.address, positionAddress: s.positionAddress })),
    inspectSelection: async ({ pool }) => { const s = selections.find(s => s.pool.address === pool); return { owner, pool: s.pool,
      positions: [{ address: s.positionAddress, owner, poolAddress: pool, eligible: true, hasLiquidity: true }] }; }, isAlive: () => false });
  const positionAddress = selections[0].positionAddress;
  const active = () => getActiveMode(config, positionAddress), edge = () => getEdgeMode(config, positionAddress);
  const setActive = (changes = {}) => setExclusiveActiveMode({ config, positionAddress, enabled: true,
    expectedModeId: active().id, expectedRevision: active().revision, ...changes });
  const setEdge = (changes = {}) => setExclusiveEdgeMode({ config, positionAddress, enabled: true,
    expectedModeId: edge().id, expectedRevision: edge().revision, ...changes });
  const child = portfolioPositionConfig(config, selections[0], { count: 2 }), journal = new Journal(child.stateFile, owner, child.poolAddress);
  return { config, directory, positionAddress, active, edge, setActive, setEdge, journal };
}

test('enabling either strategy persists the opposite OFF for that position only', async t => {
  const f = await fixture(t), other = selections[1].positionAddress;
  assert.equal(f.active().enabled, true); assert.equal(f.edge().enabled, false);
  const otherActive = getActiveMode(f.config, other), otherEdge = getEdgeMode(f.config, other);
  f.setEdge({ width: 30 });
  assert.equal(f.active().enabled, false); assert.equal(f.edge().enabled, true); assert.equal(f.edge().width, 30);
  f.setEdge({ enabled: false });
  assert.equal(f.active().enabled, false); assert.equal(f.edge().enabled, false, 'OFF never resurrects the opposite mode');
  f.setEdge(); f.setActive();
  assert.equal(f.active().enabled, true); assert.equal(f.edge().enabled, false); assert.equal(f.edge().width, 30);
  f.setActive({ enabled: false });
  assert.equal(f.active().enabled, false); assert.equal(f.edge().enabled, false);
  assert.deepEqual(getActiveMode(f.config, other), otherActive); assert.deepEqual(getEdgeMode(f.config, other), otherEdge);
  assert.equal(fs.existsSync(strategyModeLockFile(f.config)), false);
});

test('invalid or stale ON leaves the current opposite strategy unchanged', async t => {
  const f = await fixture(t), active = f.active();
  assert.throws(() => f.setEdge({ expectedRevision: 0 }), /changed/);
  assert.deepEqual(f.active(), active); assert.equal(f.edge().enabled, false);
  f.setEdge({ width: 20 }); const edge = f.edge();
  assert.throws(() => f.setActive({ expectedRevision: 0 }), /changed/);
  assert.deepEqual(f.edge(), edge); assert.equal(f.active().enabled, false);
  assert.throws(() => f.setActive({ expectedModeId: 'invalid' }), /Refresh/);
  assert.deepEqual(f.edge(), edge);
});

test('switching Edge to Active requires stopped worker and leaves Edge ON when blocked', async t => {
  const f = await fixture(t); f.setEdge();
  fs.writeFileSync(path.join(f.directory, 'runtime.json'), JSON.stringify({ owner, processId: process.pid }));
  const edge = f.edge();
  assert.throws(() => f.setActive(), /Stop the bot/);
  assert.deepEqual(f.edge(), edge); assert.equal(f.active().enabled, false);
  f.setEdge({ enabled: false });
  assert.equal(f.edge().enabled, false, 'OFF remains available during live operation');
  assert.equal(f.setActive().enabled, true, 'ordinary Active ON retains existing live-worker compatibility');
});

test('pending signatures block strategy replacement but never prevent cancellation', async t => {
  const f = await fixture(t); f.setEdge();
  const original = f.journal.load();
  fs.writeFileSync(f.journal.file, JSON.stringify({ ...original, pending: { kind: 'rebalance', signature: bs58.encode(new Uint8Array(64).fill(4)),
    blockhash: key(5), lastValidBlockHeight: 100, positionAddress: f.positionAddress, stepIndex: 0, totalSteps: 1,
    side: 'X', minBinId: 100, maxBinId: 104, previousMinBinId: 100, previousMaxBinId: 104 } }));
  assert.throws(() => f.setActive(), /pending or staged/);
  assert.equal(f.edge().enabled, true); assert.equal(f.active().enabled, false);
  assert.equal(f.setEdge({ enabled: false }).enabled, false);
  assert.equal(f.setActive({ enabled: false }).enabled, false);
  assert.ok(f.journal.load().pending, 'cancelling modes does not clear a pending signature');
});

test('idempotent ON repairs legacy both-ON records in favor of the chosen strategy', async t => {
  for (const chosen of ['active', 'edge']) {
    const f = await fixture(t);
    setEdgeMode({ config: f.config, positionAddress: f.positionAddress, enabled: true,
      expectedModeId: f.edge().id, expectedRevision: f.edge().revision });
    assert.equal(f.active().enabled, true); assert.equal(f.edge().enabled, true);
    if (chosen === 'active') { f.setActive(); assert.equal(f.active().enabled, true); assert.equal(f.edge().enabled, false); }
    else { f.setEdge(); assert.equal(f.active().enabled, false); assert.equal(f.edge().enabled, true); }
  }
});

test('cancelling legacy both-ON Edge also cancels its hidden Active setting', async t => {
  const f = await fixture(t);
  setEdgeMode({ config: f.config, positionAddress: f.positionAddress, enabled: true,
    expectedModeId: f.edge().id, expectedRevision: f.edge().revision });
  assert.equal(f.active().enabled, true); assert.equal(f.edge().enabled, true);
  f.setEdge({ enabled: false });
  assert.equal(f.active().enabled, false); assert.equal(f.edge().enabled, false);
});

test('a failed target commit leaves the previous mode OFF instead of restoring both ON', async t => {
  const f = await fixture(t); f.setEdge();
  const originalRename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === activeModesFile(f.config)) throw Error('Injected target commit failure');
    return originalRename(source, target);
  };
  try { assert.throws(() => f.setActive(), /Injected target commit failure/); }
  finally { fs.renameSync = originalRename; }
  assert.equal(f.active().enabled, false); assert.equal(f.edge().enabled, false);
  assert.equal(fs.existsSync(strategyModeLockFile(f.config)), false);
});

test('both endpoints refuse a shared busy or interrupted lock without changing settings', async t => {
  const f = await fixture(t), active = f.active(), edge = f.edge();
  fs.writeFileSync(strategyModeLockFile(f.config), JSON.stringify({ owner, pid: process.pid, id: 'held-for-test' }));
  assert.throws(() => f.setActive({ enabled: false }), /switch is busy or was interrupted/);
  assert.throws(() => f.setEdge(), /switch is busy or was interrupted/);
  assert.deepEqual(f.active(), active); assert.deepEqual(f.edge(), edge);
});

test('requested validation finishes before the opposite mode is disabled', async t => {
  const f = await fixture(t); f.setEdge();
  const original = f.journal.load(), edge = f.edge();
  fs.writeFileSync(f.journal.file, JSON.stringify({ ...original, pausedReason: 'Inspect selected position.' }));
  assert.throws(() => f.setActive(), /Review/);
  assert.deepEqual(f.edge(), edge); assert.equal(f.active().enabled, false);
  fs.writeFileSync(f.journal.file, JSON.stringify(original));
  const active = setActiveMode({ config: f.config, positionAddress: f.positionAddress, enabled: true,
    expectedModeId: f.active().id, expectedRevision: f.active().revision });
  assert.throws(() => f.setEdge({ width: 16 }), /five/);
  assert.deepEqual(f.active(), active);
});
