import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';
import { DEFAULT_POOL, CLASSIC_TOKEN_PROGRAM, normalizePoolDescriptor } from '../src/pool-config.mjs';
import { savePortfolioSelection, readPortfolio, portfolioFilePath, portfolioPositionConfig, portfolioFingerprint } from '../src/portfolio-store.mjs';
import { pruneClosedPortfolioSelections } from '../src/portfolio-cleanup.mjs';
import { getActiveMode, setActiveMode, activeModesFile } from '../src/active-mode-store.mjs';
import { getEdgeMode, setEdgeMode, edgeModesFile } from '../src/edge-mode-store.mjs';
import { queueManualActive } from '../src/manual-active-store.mjs';

const key = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58(), owner = key(1);
const pairs = [10, 20, 30].map(number => ({ pool: normalizePoolDescriptor({ address: key(number),
  tokenX: key(number + 1), tokenY: key(number + 2), decimalsX: 6, decimalsY: 9,
  programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM }), positionAddress: key(number + 3) }));
async function fixture(t, count = 3) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-portfolio-cleanup-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-portfolio-cleanup-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const config = { envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    ownerPublicKey: owner, poolAddress: DEFAULT_POOL.address, width: 2, oneBinAssetPolicy: 'larger' };
  config.stopRequestFile = config.stateFile + '.stop'; fs.writeFileSync(config.envFile, 'BOT_BINS=2\n');
  const save = { config, selections: pairs.slice(0, count).map(item => ({ poolAddress: item.pool.address, positionAddress: item.positionAddress })),
    inspectSelection: async ({ pool }) => { const item = pairs.find(item => item.pool.address === pool);
      return { owner, pool: item.pool, positions: [{ address: item.positionAddress, owner, poolAddress: pool, eligible: true, hasLiquidity: true }] }; },
    isAlive: () => false };
  await savePortfolioSelection(save);
  const calls = [], root = new Journal(config.stateFile, owner, config.poolAddress);
  const journals = pairs.slice(0, count).map(item => { const child = portfolioPositionConfig(config, item, { count });
    return new Journal(child.stateFile, owner, child.poolAddress); });
  const connection = { async getAccountInfoAndContext(address, options) { calls.push({ address: address.toBase58(), options }); return { context: { slot: 1234 }, value: null }; } };
  const options = { config, connection, discovery: { owner, complete: true, positions: [], scannedAt: new Date().toISOString() }, isAlive: () => false };
  const snapshot = () => new Map([config.envFile, config.stateFile, config.stopRequestFile, portfolioFilePath(config), activeModesFile(config), edgeModesFile(config), ...journals.map(journal => journal.file)]
    .map(file => [file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null]));
  const mutate = (journal, changes) => { journal.lock(); try { journal.save({ ...journal.load(), ...changes }); } finally { journal.unlock(); } };
  return { directory, config, save, root, journals, calls, connection, options, snapshot, mutate };
}

test('confirmed closed selections become a truthy empty tombstone while journals, Stop and settings remain unchanged', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.config.stopRequestFile, JSON.stringify({ owner }));
  f.mutate(f.root, { pausedReason: 'Choose the pool and your manually opened position on the local page before starting management.' });
  f.mutate(f.journals[0], { pausedReason: 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.', lastConfirmedSignature: 'historical-receipt' });
  const before = f.snapshot(), old = readPortfolio(f.config);
  const result = await pruneClosedPortfolioSelections(f.options);
  assert.equal(result.changed, true); assert.equal(result.removed.length, 3);
  assert.deepEqual(result.portfolio.selections, []); assert.equal(result.portfolio.emptyReason, 'closed_positions');
  assert.ok(readPortfolio(f.config)); assert.notEqual(portfolioFingerprint(result.portfolio), portfolioFingerprint(old));
  for (const [file, content] of before) if (file !== portfolioFilePath(f.config)) assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, content);
  assert.deepEqual(f.calls.map(call => call.options), [{ commitment: 'finalized' }, { commitment: 'finalized' }, { commitment: 'finalized' }]);
  assert.equal((await pruneClosedPortfolioSelections(f.options)).changed, false);
  assert.equal(f.calls.length, 3, 'empty tombstones do not run closure queries or fall back to the legacy position');
  const archives = fs.readdirSync(path.join(f.directory, 'portfolio-selections'));
  assert.ok(archives.some(name => fs.existsSync(path.join(f.directory, 'portfolio-selections', name, 'closed-position-cleanup.json'))));
  await savePortfolioSelection({ ...f.save, selections: [f.save.selections[1]] });
  assert.equal(readPortfolio(f.config).selections.length, 1); assert.equal(readPortfolio(f.config).emptyReason, undefined);
});

test('empty portfolios require the explicit closure tombstone marker and manual empty saves stay invalid', async t => {
  const f = await fixture(t), prior = readPortfolio(f.config);
  fs.writeFileSync(portfolioFilePath(f.config), JSON.stringify({ ...prior, selections: [] }));
  assert.throws(() => readPortfolio(f.config), /invalid/);
  await assert.rejects(savePortfolioSelection({ ...f.save, selections: [] }), /one to three/);
});

test('remaining Edge and Active settings retain their enabled state and width with a new authorization fingerprint', async t => {
  const f = await fixture(t), remaining = pairs[1].positionAddress;
  const removedMode = setActiveMode({ config: f.config, positionAddress: pairs[0].positionAddress, enabled: false });
  setActiveMode({ config: f.config, positionAddress: remaining, enabled: false });
  const initialEdge = getEdgeMode(f.config, remaining);
  setEdgeMode({ config: f.config, positionAddress: remaining, enabled: true, width: 30,
    expectedModeId: initialEdge.id, expectedRevision: initialEdge.revision, isAlive: () => false });
  const edge = getEdgeMode(f.config, remaining), active = getActiveMode(f.config, remaining);
  const thirdActive = getActiveMode(f.config, pairs[2].positionAddress);
  const result = await pruneClosedPortfolioSelections({ ...f.options,
    discovery: { ...f.options.discovery, positions: pairs.slice(1).map(item => ({ address: item.positionAddress })) } });
  assert.equal(result.removed.length, 1); assert.equal(result.portfolio.selections.length, 2);
  const nextEdge = getEdgeMode(f.config, remaining), nextActive = getActiveMode(f.config, remaining);
  assert.equal(nextEdge.enabled, true); assert.equal(nextEdge.width, 30); assert.equal(nextEdge.id, edge.id); assert.equal(nextEdge.revision, edge.revision + 1);
  assert.equal(nextActive.enabled, false); assert.equal(nextActive.revision, active.revision + 1);
  assert.equal(getActiveMode(f.config, pairs[2].positionAddress).enabled, thirdActive.enabled);
  assert.equal(nextEdge.portfolioFingerprint, portfolioFingerprint(result.portfolio));
  assert.notEqual(nextEdge.portfolioFingerprint, edge.portfolioFingerprint);
  assert.deepEqual(JSON.parse(fs.readFileSync(activeModesFile(f.config), 'utf8')).modes.find(mode => mode.positionAddress === pairs[0].positionAddress), removedMode,
    'removed strategy metadata remains historical and cannot authorize another position');
  assert.deepEqual(f.calls.map(call => call.address), [pairs[0].positionAddress]);
});

test('closing one same-pool LP removes only that position and preserves its sibling strategy and journal', async t => {
  const f = await fixture(t, 1), pool = pairs[0].pool, sibling = key(14);
  const siblingSelection = { pool, positionAddress: sibling };
  await savePortfolioSelection({ ...f.save, selections: [f.save.selections[0], { poolAddress: pool.address, positionAddress: sibling }],
    inspectSelection: async () => ({ owner, pool, positions: [pairs[0].positionAddress, sibling].map(address => ({ address, owner,
      poolAddress: pool.address, eligible: true, hasLiquidity: true })) }) });
  setActiveMode({ config: f.config, positionAddress: sibling, enabled: false });
  const initialEdge = getEdgeMode(f.config, sibling);
  setEdgeMode({ config: f.config, positionAddress: sibling, enabled: true, width: 20,
    expectedModeId: initialEdge.id, expectedRevision: initialEdge.revision, isAlive: () => false });
  const edge = getEdgeMode(f.config, sibling), siblingConfig = portfolioPositionConfig(f.config, siblingSelection, { count: 2 });
  const siblingBefore = fs.readFileSync(siblingConfig.stateFile, 'utf8');
  const removedBefore = fs.readFileSync(f.journals[0].file, 'utf8');
  const result = await pruneClosedPortfolioSelections({ ...f.options,
    discovery: { ...f.options.discovery, positions: [{ address: sibling }] } });
  assert.equal(result.changed, true);
  assert.deepEqual(result.removed, [{ positionAddress: pairs[0].positionAddress, poolAddress: pool.address }]);
  assert.deepEqual(result.portfolio.selections, [siblingSelection]);
  assert.deepEqual(f.calls.map(call => call.address), [pairs[0].positionAddress]);
  assert.equal(fs.readFileSync(siblingConfig.stateFile, 'utf8'), siblingBefore);
  assert.equal(fs.readFileSync(f.journals[0].file, 'utf8'), removedBefore);
  const currentEdge = getEdgeMode(f.config, sibling);
  assert.equal(currentEdge.enabled, true); assert.equal(currentEdge.width, 20);
  assert.equal(currentEdge.id, edge.id); assert.equal(currentEdge.revision, edge.revision + 1);
  assert.equal(getActiveMode(f.config, sibling).enabled, false);
});

test('existing accounts remain saved even if transferred, empty, unsupported or omitted by owned discovery', async t => {
  const f = await fixture(t), before = f.snapshot();
  f.connection.getAccountInfoAndContext = async () => ({ context: { slot: 1 }, value: { lamports: 1, owner: new PublicKey(key(99)), data: Buffer.alloc(0) } });
  assert.equal((await pruneClosedPortfolioSelections(f.options)).changed, false);
  assert.deepEqual(f.snapshot(), before);
  let queried = false; f.connection.getAccountInfoAndContext = async () => { queried = true; throw new Error('Must not inspect accounts present in complete discovery'); };
  const result = await pruneClosedPortfolioSelections({ ...f.options, discovery: { ...f.options.discovery,
    positions: pairs.map(item => ({ address: item.positionAddress, eligible: false, hasLiquidity: false, reason: 'Unsupported pool' })) } });
  assert.equal(result.changed, false); assert.equal(queried, false); assert.deepEqual(f.snapshot(), before);
});

test('incomplete scans, RPC failures and malformed absence proofs never prune any selections', async t => {
  const f = await fixture(t), before = f.snapshot();
  for (const discovery of [{ ...f.options.discovery, complete: false }, { ...f.options.discovery, owner: key(99) }, { owner, complete: true }]) {
    await assert.rejects(pruneClosedPortfolioSelections({ ...f.options, discovery }), /complete scan/); assert.deepEqual(f.snapshot(), before);
  }
  for (const response of [{ value: null }, { context: { slot: 1 } }, { context: { slot: NaN }, value: null }, { context: { slot: 1 }, value: undefined }]) {
    f.connection.getAccountInfoAndContext = async () => response;
    await assert.rejects(pruneClosedPortfolioSelections(f.options), /incomplete/); assert.deepEqual(f.snapshot(), before);
  }
  let count = 0; f.connection.getAccountInfoAndContext = async () => { if (++count === 2) throw new Error('RPC throttled'); return { context: { slot: 9 }, value: null }; };
  await assert.rejects(pruneClosedPortfolioSelections(f.options), /RPC throttled/); assert.deepEqual(f.snapshot(), before);
});

test('worker, staged journals, outstanding manual requests and live journal locks prevent cleanup', async t => {
  for (const scope of ['worker', 'root', 'child', 'root-pending', 'child-pending', 'manual', 'lock']) {
    const f = await fixture(t), before = f.snapshot();
    if (scope === 'worker') fs.writeFileSync(path.join(f.directory, 'runtime.json'), JSON.stringify({ processId: process.pid }));
    if (scope === 'root') f.mutate(f.root, { nextSide: 'X' });
    if (scope === 'child') f.mutate(f.journals[1], { newPositionAddress: key(90) });
    if (scope.endsWith('-pending')) f.mutate(scope === 'root-pending' ? f.root : f.journals[1], { pending: {
      kind: 'rebalance', signature: '1'.repeat(64), blockhash: key(80), lastValidBlockHeight: 10,
      positionAddress: pairs[1].positionAddress, stepIndex: 0, totalSteps: 1, side: 'X',
      minBinId: 7, maxBinId: 7, previousMinBinId: 6, previousMaxBinId: 6,
    } });
    if (scope === 'manual') queueManualActive({ config: f.config, positionAddress: pairs[0].positionAddress, requestId: randomUUID() });
    if (scope === 'lock') f.root.lock();
    const manifest = fs.readFileSync(portfolioFilePath(f.config), 'utf8');
    try { await assert.rejects(pruneClosedPortfolioSelections({ ...f.options, isAlive: () => scope === 'worker' })); }
    finally { if (scope === 'lock') f.root.unlock(); }
    assert.equal(fs.readFileSync(portfolioFilePath(f.config), 'utf8'), manifest);
    assert.equal(fs.readFileSync(f.config.envFile, 'utf8'), before.get(f.config.envFile));
  }
});

test('state or settings changed during asynchronous closure verification abort the metadata commit', async t => {
  for (const scope of ['manifest', 'settings', 'journal', 'runtime', 'mode']) {
    const f = await fixture(t), manifest = fs.readFileSync(portfolioFilePath(f.config), 'utf8');
    let first = true;
    f.connection.getAccountInfoAndContext = async () => {
      if (first) {
        first = false;
        if (scope === 'manifest') fs.appendFileSync(portfolioFilePath(f.config), '\n');
        if (scope === 'settings') fs.appendFileSync(f.config.envFile, '# updated\n');
        if (scope === 'journal') f.mutate(f.journals[0], { walletFundingActivated: true });
        if (scope === 'runtime') fs.writeFileSync(path.join(f.directory, 'runtime.json'), JSON.stringify({ processId: 1234 }));
        if (scope === 'mode') setActiveMode({ config: f.config, positionAddress: pairs[0].positionAddress, enabled: false });
      }
      return { context: { slot: 5 }, value: null };
    };
    await assert.rejects(pruneClosedPortfolioSelections(f.options), /profile changed/);
    assert.equal(fs.readFileSync(portfolioFilePath(f.config), 'utf8').trim(), manifest.trim());
  }
});

test('a failed manifest write restores both mode files and the previous selection', async t => {
  const f = await fixture(t), before = f.snapshot(), originalRename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === portfolioFilePath(f.config) && !failed) { failed = true; throw new Error('Simulated manifest commit failure'); }
    return originalRename(source, target);
  });
  await assert.rejects(pruneClosedPortfolioSelections({ ...f.options,
    discovery: { ...f.options.discovery, positions: [{ address: pairs[1].positionAddress }] } }), /not committed/);
  assert.deepEqual(f.snapshot(), before);
});
