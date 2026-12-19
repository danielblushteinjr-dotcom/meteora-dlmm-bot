import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';
import { DEFAULT_POOL, normalizePoolDescriptor, CLASSIC_TOKEN_PROGRAM } from '../src/pool-config.mjs';
import { savePortfolioSelection, portfolioPositionConfig } from '../src/portfolio-store.mjs';
import { queueManualActive } from '../src/manual-active-store.mjs';
import { edgeModesFile, readEdgeModes, getEdgeMode, setEdgeMode } from '../src/edge-mode-store.mjs';

const key = n => new PublicKey(new Uint8Array(32).fill(n)).toBase58(), owner = key(1);
const selections = [10, 20].map(n => ({ pool: normalizePoolDescriptor({ address: key(n), tokenX: key(n + 1), tokenY: key(n + 2),
  decimalsX: 6, decimalsY: 9, programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM }), positionAddress: key(n + 3) }));

async function fixture(t, count = 1) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-edge-mode-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-edge-mode-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const config = { envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    ownerPublicKey: owner, poolAddress: DEFAULT_POOL.address, width: 2, oneBinAssetPolicy: 'larger' };
  config.stopRequestFile = config.stateFile + '.stop'; fs.writeFileSync(config.envFile, 'BOT_BINS=2\n');
  const save = { config, fundingPolicy: 'positions_only', selections: selections.slice(0, count).map(item => ({ poolAddress: item.pool.address,
    positionAddress: item.positionAddress })), inspectSelection: async ({ pool }) => { const item = selections.find(item => item.pool.address === pool);
    return { owner, pool: item.pool, positions: [{ address: item.positionAddress, owner, poolAddress: pool, eligible: true, hasLiquidity: true }] }; }, isAlive: () => false };
  await savePortfolioSelection(save);
  const journals = selections.slice(0, count).map(selection => { const child = portfolioPositionConfig(config, selection);
    return new Journal(child.stateFile, owner, child.poolAddress); });
  const set = changes => {
    const current = getEdgeMode(config, selections[0].positionAddress);
    return setEdgeMode({ config, positionAddress: selections[0].positionAddress, enabled: true,
      expectedRevision: current?.revision ?? 0, expectedModeId: current?.id, ...changes });
  };
  const write = (journal, changes) => { journal.lock(); try { journal.save({ ...journal.load(), ...changes }); } finally { journal.unlock(); } };
  return { config, journals, set, save, directory, write };
}

test('new edge settings defaultOFFwidth5 without creating state or changing existing settings', async t => {
  const f = await fixture(t), before = fs.readFileSync(f.config.envFile, 'utf8'), mode = getEdgeMode(f.config, selections[0].positionAddress);
  assert.equal(mode.enabled, false); assert.equal(mode.width, 5); assert.equal(mode.revision, 1);
  assert.equal(mode.edgeBps, 2000); assert.equal(mode.conversionPolicy, 'full'); assert.equal(mode.placement, 'edge-range');
  assert.equal(mode.strategyVersion, 4); assert.equal(mode.targetPolicy, 'post-swap-center'); assert.equal(mode.distribution, 'equal-value'); assert.equal(mode.movement, 'recenter');
  assert.deepEqual(readEdgeModes(f.config).modes, [mode]); assert.deepEqual(getEdgeMode(f.config, mode.positionAddress), mode);
  assert.equal(getEdgeMode(f.config, key(99)), null); assert.equal(fs.existsSync(edgeModesFile(f.config)), false);
  assert.equal(fs.readFileSync(f.config.envFile, 'utf8'), before);
});

test('widthandONsavepersist withCAS while preserving environment, stopfile and journals', async t => {
  const f = await fixture(t), original = fs.readFileSync(f.journals[0].file, 'utf8'), env = fs.readFileSync(f.config.envFile, 'utf8');
  fs.writeFileSync(f.config.stopRequestFile, JSON.stringify({ owner }));
  const twenty = f.set({ enabled: false, width: 20 }); assert.equal(twenty.enabled, false); assert.equal(twenty.width, 20); assert.equal(twenty.revision, 2);
  const on = f.set(); assert.equal(on.enabled, true); assert.equal(on.width, 20); assert.equal(on.revision, 3);
  assert.deepEqual(getEdgeMode(f.config, on.positionAddress), on); assert.deepEqual(f.set(), on);
  assert.throws(() => f.set({ expectedRevision: 1 }), /changed/);
  assert.throws(() => f.set({ width: 16 }), /Choose/);
  assert.throws(() => f.set({ expectedModeId: undefined }), /Refresh/);
  assert.equal(fs.readFileSync(f.journals[0].file, 'utf8'), original); assert.equal(fs.readFileSync(f.config.envFile, 'utf8'), env);
  assert.equal(fs.existsSync(f.config.stopRequestFile), true);
});

test('user-approved recenter update preserves saved switches and width through read-only migration', async t => {
  const f = await fixture(t), saved = f.set({ width: 35 });
  const legacy = { ...saved }; delete legacy.strategyVersion; delete legacy.distribution; delete legacy.movement;
  fs.writeFileSync(edgeModesFile(f.config), JSON.stringify({ version: 1, owner, modes: [legacy] }));
  const before = fs.readFileSync(edgeModesFile(f.config), 'utf8');
  const migrated = getEdgeMode(f.config, saved.positionAddress);
  assert.equal(migrated.id, legacy.id); assert.equal(migrated.enabled, true); assert.equal(migrated.width, 35);
  assert.equal(migrated.revision, legacy.revision + 1); assert.equal(migrated.strategyVersion, 4); assert.equal(migrated.targetPolicy, 'post-swap-center');
  assert.equal(migrated.distribution, 'equal-value'); assert.equal(migrated.movement, 'recenter');
  assert.deepEqual(getEdgeMode(f.config, saved.positionAddress), migrated);
  assert.equal(fs.readFileSync(edgeModesFile(f.config), 'utf8'), before);
  assert.throws(() => f.set({ expectedRevision: legacy.revision, expectedModeId: legacy.id }), /changed/);
  const off = f.set({ enabled: false }); assert.equal(off.revision, migrated.revision + 1); assert.equal(off.strategyVersion, 4);
});

test('everyOFFwins withoutCAS and preserveswidth even duringliveoperation or a paused journal', async t => {
  const f = await fixture(t), on = f.set({ width: 100 });
  fs.writeFileSync(path.join(f.directory, 'runtime.json'), JSON.stringify({ owner, processId: process.pid }));
  f.write(f.journals[0], { pausedReason: 'Inspect this position.' });
  const off = f.set({ enabled: false, expectedRevision: -5, expectedModeId: 'stale' });
  assert.equal(off.enabled, false); assert.equal(off.width, 100); assert.equal(off.revision, on.revision + 1);
  assert.equal(f.set({ enabled: false }).revision, off.revision + 1);
  assert.throws(() => f.set({ expectedRevision: on.revision, expectedModeId: on.id }), /changed/);
});

test('fifteen-bin edge settings persist with the same stopped and CAS rules', async t => {
  const f = await fixture(t), fifteen = f.set({ width: 15 });
  assert.equal(fifteen.width, 15); assert.equal(fifteen.enabled, true);
  assert.deepEqual(getEdgeMode(f.config, fifteen.positionAddress), fifteen);
  assert.throws(() => f.set({ width: 15, expectedRevision: fifteen.revision - 1 }), /changed/);
  const off = f.set({ enabled: false }); assert.equal(off.width, 15); assert.equal(off.enabled, false);
});

test('ONandwidtheditsrequire stoppedworker and allselectedjournals freeofpending or staged transactions', async t => {
  const f = await fixture(t, 2);
  const runtimeFile = path.join(f.directory, 'runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ owner, processId: process.pid }));
  assert.throws(() => f.set(), /Stop the bot/);
  assert.throws(() => f.set({ enabled: false, width: 10 }), /Stop the bot/);
  fs.unlinkSync(runtimeFile);
  f.write(f.journals[1], { phase: 'creating', newPositionAddress: key(90) });
  assert.throws(() => f.set(), /pending or staged/);
  f.write(f.journals[1], { phase: 'ready', newPositionAddress: null });
  const pending = { kind: 'rebalance', signature: bs58.encode(new Uint8Array(64).fill(4)), blockhash: key(5), lastValidBlockHeight: 100,
    positionAddress: selections[1].positionAddress, stepIndex: 0, totalSteps: 1, side: 'X', minBinId: 100, maxBinId: 104,
    previousMinBinId: 100, previousMaxBinId: 104 };
  f.write(f.journals[1], { pending }); assert.throws(() => f.set(), /pending or staged/);
  f.write(f.journals[1], { pending: null }); assert.equal(f.set().enabled, true);
});

test('pausedtargetandoutstandingmanualactionsblockON but neverblockOFF', async t => {
  const f = await fixture(t); f.write(f.journals[0], { pausedReason: 'Review needed.' });
  assert.throws(() => f.set(), /Review/); assert.equal(f.set({ enabled: false }).enabled, false);
  f.write(f.journals[0], { pausedReason: null });
  queueManualActive({ config: f.config, positionAddress: selections[0].positionAddress, requestId: randomUUID() });
  assert.throws(() => f.set(), /outstanding manual/); assert.equal(f.set({ enabled: false }).enabled, false);
});

test('portfolio changes preserve a retained Edge strategy with fresh authorization', async t => {
  const f = await fixture(t), on = f.set({ width: 25 }), persisted = fs.readFileSync(edgeModesFile(f.config), 'utf8');
  await savePortfolioSelection({ ...f.save, selections: selections.map(item => ({ poolAddress: item.pool.address, positionAddress: item.positionAddress })) });
  const fresh = getEdgeMode(f.config, on.positionAddress);
  assert.equal(fresh.enabled, true); assert.equal(fresh.width, 25); assert.notEqual(fresh.id, on.id);
  assert.equal(fresh.revision, on.revision + 1); assert.equal(readEdgeModes(f.config).modes.length, 2);
  assert.notEqual(fs.readFileSync(edgeModesFile(f.config), 'utf8'), persisted);
  assert.throws(() => f.set({ expectedRevision: on.revision, expectedModeId: on.id }), /changed/);
  await savePortfolioSelection(f.save);
  const returned = getEdgeMode(f.config, on.positionAddress);
  assert.equal(returned.enabled, true); assert.notEqual(returned.id, fresh.id); assert.notEqual(returned.id, on.id);
  assert.throws(() => f.set({ expectedRevision: on.revision, expectedModeId: on.id }), /changed/);
});

test('a deselected and later reselected Edge position needs fresh ON consent', async t => {
  const f = await fixture(t), on = f.set({ width: 30 });
  await savePortfolioSelection({ ...f.save, selections: [{ poolAddress: selections[1].pool.address, positionAddress: selections[1].positionAddress }] });
  assert.equal(getEdgeMode(f.config, on.positionAddress), null);
  await savePortfolioSelection(f.save);
  const reselected = getEdgeMode(f.config, on.positionAddress);
  assert.equal(reselected.enabled, false); assert.equal(reselected.width, 30); assert.notEqual(reselected.id, on.id);
  assert.throws(() => f.set({ expectedRevision: on.revision, expectedModeId: on.id }), /changed/);
});

test('deselectedmodescanonlybeOFF and keep fullconversion permissions boundtotheir original selection', async t => {
  const f = await fixture(t), on = f.set({ width: 30 });
  await savePortfolioSelection({ ...f.save, selections: [{ poolAddress: selections[1].pool.address, positionAddress: selections[1].positionAddress }] });
  assert.equal(getEdgeMode(f.config, on.positionAddress), null);
  assert.throws(() => f.set({ enabled: true, width: 20, expectedModeId: on.id, expectedRevision: on.revision }), /Select and save/);
  const off = setEdgeMode({ config: f.config, positionAddress: on.positionAddress, enabled: false });
  assert.equal(off.enabled, false); assert.equal(off.width, 30); assert.equal(off.poolAddress, on.poolAddress);
  assert.equal(off.portfolioFingerprint, on.portfolioFingerprint);
});

test('corrupt, foreign, duplicate or unsupported persistedsettings failclosed', async t => {
  const f = await fixture(t), mode = f.set();
  const write = modes => fs.writeFileSync(edgeModesFile(f.config), JSON.stringify({ version: 1, owner, modes }));
  for (const change of [{ id: 'bad' }, { owner: key(90) }, { width: 16 }, { edgeBps: 1000 }, { conversionPolicy: 'none' },
    { revision: 0 }, { updatedAtMs: 0 }, { portfolioFingerprint: 'bad' }, { strategyVersion: 5 }, { targetPolicy: 'source-center' },
    { distribution: 'spot' }, { movement: 'one-bin' }]) {
    write([{ ...mode, ...change }]); assert.throws(() => readEdgeModes(f.config));
  }
  write([mode, mode]); assert.throws(() => readEdgeModes(f.config));
  fs.writeFileSync(edgeModesFile(f.config), '{'); assert.throws(() => readEdgeModes(f.config));
});

test('version-two one-bin settings use the approved recenter rule and invalidate older unsubmitted plans', async t => {
  const f = await fixture(t), saved = f.set({ width: 30 });
  const legacy = { ...saved, strategyVersion: 2, distribution: 'equal-value', movement: 'one-bin', enabled: true };
  fs.writeFileSync(edgeModesFile(f.config), JSON.stringify({ version: 1, owner, modes: [legacy] }));
  const source = fs.readFileSync(edgeModesFile(f.config), 'utf8');
  const current = getEdgeMode(f.config, saved.positionAddress);
  assert.equal(current.enabled, true); assert.equal(current.width, 30);
  assert.equal(current.strategyVersion, 4); assert.equal(current.targetPolicy, 'post-swap-center'); assert.equal(current.movement, 'recenter');
  assert.equal(fs.readFileSync(edgeModesFile(f.config), 'utf8'), source);
  assert.throws(() => f.set({ expectedRevision: legacy.revision, expectedModeId: legacy.id }), /changed/);
  const on = f.set({ expectedRevision: current.revision, expectedModeId: current.id });
  assert.equal(on.enabled, true); assert.equal(on.strategyVersion, 4); assert.equal(on.width, 30);
});
