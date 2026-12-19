import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBotConfig } from '../src/bot-config.mjs';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { Journal } from '../src/journal.mjs';
import { portfolioPositionConfig, portfolioFingerprint, readPortfolio } from '../src/portfolio-store.mjs';
import { readPositionBins, savePositionBins, positionBinSettingsFile } from '../src/position-bin-settings.mjs';
import { readEdgeModes, setEdgeMode } from '../src/edge-mode-store.mjs';
import bs58 from 'bs58';

const key = id => fixturePublicKey(id).toBase58();
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-position-bins-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert(path.basename(directory).startsWith('meteora-position-bins-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const owner = key(1), envFile = path.join(directory, 'bot.env');
  fs.writeFileSync(envFile, `BOT_OWNER_PUBLIC_KEY=${owner}\nBOT_BINS=5\nBOT_MIN_SOL=0.05\n`);
  const config = readBotConfig({ BOT_ENV_FILE: envFile, BOT_STATE_FILE: path.join(directory, 'state.json') });
  const portfolio = { version: 1, owner, fundingPolicy: 'positions_only', selections: [11, 12].map(seed => ({ pool: DEFAULT_POOL, positionAddress: key(seed) })) };
  fs.writeFileSync(config.portfolioFile, JSON.stringify(portfolio));
  const root = new Journal(config.stateFile, owner, config.poolAddress);
  root.lock(); root.save(root.load()); root.unlock();
  const children = portfolio.selections.map(selection => {
    const child = portfolioPositionConfig(config, selection, { count: 2 });
    const journal = new Journal(child.stateFile, owner, child.poolAddress);
    journal.lock(); journal.save({ ...journal.load(), positionAddress: child.positionAddress }); journal.unlock(); return journal;
  });
  return { directory, config, portfolio, root, children, positionAddress: portfolio.selections[0].positionAddress };
}

test('two positions in the same pool retain independent bins across a fresh config read', async t => {
  const f = fixture(t), fingerprint = portfolioFingerprint(readPortfolio(f.config));
  assert.deepEqual(readPositionBins(f.config, f.positionAddress), { bins: 5, revision: 0 });
  await savePositionBins({ config: f.config, positionAddress: f.positionAddress, bins: 2, expectedRevision: 0 });
  const sibling = f.portfolio.selections[1].positionAddress;
  await savePositionBins({ config: f.config, positionAddress: sibling, bins: 30, expectedRevision: 0 });
  const fresh = readBotConfig({ BOT_ENV_FILE: f.config.envFile, BOT_STATE_FILE: f.config.stateFile });
  assert.equal(portfolioPositionConfig(fresh, f.portfolio.selections[0], { count: 2 }).width, 2);
  assert.equal(portfolioPositionConfig(fresh, f.portfolio.selections[1], { count: 2 }).width, 30);
  assert.equal(readPositionBins(fresh, sibling).revision, 1);
  assert.equal(portfolioFingerprint(readPortfolio(fresh)), fingerprint, 'bin changes do not reset strategy authorization');
  assert.equal(fresh.width, 5, 'the legacy default remains unchanged');
  assert.equal(fs.existsSync(f.config.walletFile), false, 'saving settings never needs a signing wallet');
});

test('stale revisions, invalid widths and unselected positions cannot change either setting', async t => {
  const f = fixture(t);
  await savePositionBins({ config: f.config, positionAddress: f.positionAddress, bins: 10, expectedRevision: 0 });
  const before = fs.readFileSync(positionBinSettingsFile(f.config), 'utf8');
  for (const change of [{ bins: 3, expectedRevision: 0 }, { bins: 6, expectedRevision: 1 }, { bins: 0 }, { bins: 105 }, { bins: 2, positionAddress: key(21) }]) {
    await assert.rejects(savePositionBins({ config: f.config, positionAddress: f.positionAddress, ...change }));
    assert.equal(fs.readFileSync(positionBinSettingsFile(f.config), 'utf8'), before);
  }
});

test('live workers and pending work in either same-pool position block changes', async t => {
  const f = fixture(t), runtimeFile = path.join(f.directory, 'runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ processId: 12345 }));
  await assert.rejects(savePositionBins({ config: f.config, positionAddress: f.positionAddress, bins: 2, isAlive: () => true }), /Stop the bot/);
  fs.unlinkSync(runtimeFile);
  f.children[1].lock();
  await assert.rejects(savePositionBins({ config: f.config, positionAddress: f.positionAddress, bins: 2 }), /Another bot process/);
  f.children[1].unlock();
  const pendingFor = positionAddress => ({ kind: 'rebalance', positionAddress,
    signature: bs58.encode(new Uint8Array(64).fill(7)), blockhash: key(3), lastValidBlockHeight: 10,
    stepIndex: 0, totalSteps: 1, side: 'X', minBinId: 1, maxBinId: 2, previousMinBinId: 1, previousMaxBinId: 2 });
  for (const journal of f.children) {
    const state = journal.load(); journal.lock(); journal.save({ ...state, pending: pendingFor(state.positionAddress) }); journal.unlock();
    await assert.rejects(savePositionBins({ config: f.config, positionAddress: f.positionAddress, bins: 2 }), /pending or staged/);
    journal.lock(); journal.save({ ...state, pending: null }); journal.unlock();
  }
  assert.equal(fs.existsSync(positionBinSettingsFile(f.config)), false);
  assert.equal(f.root.lockFd, null);
});

test('Edge bins cannot be overwritten through the standard-bin setting', async t => {
  const f = fixture(t), mode = readEdgeModes(f.config).modes.find(item => item.positionAddress === f.positionAddress);
  setEdgeMode({ config: f.config, positionAddress: f.positionAddress, enabled: true, width: 20, expectedModeId: mode.id, expectedRevision: mode.revision });
  await assert.rejects(savePositionBins({ config: f.config, positionAddress: f.positionAddress, bins: 2 }), /uses Edge-range bins/);
  assert.equal(fs.existsSync(positionBinSettingsFile(f.config)), false);
});

test('malformed or wrong-owner settings never silently fall back', t => {
  const f = fixture(t), file = positionBinSettingsFile(f.config);
  for (const body of ['{', JSON.stringify({ version: 1, owner: key(2), positions: [] }), JSON.stringify({ version: 1, owner: f.config.ownerPublicKey, positions: [{ positionAddress: f.positionAddress, poolAddress: DEFAULT_POOL.address, bins: 6, revision: 1, updatedAtMs: 1 }] })]) {
    fs.writeFileSync(file, body);
    assert.throws(() => readPositionBins(f.config, f.positionAddress));
  }
});
