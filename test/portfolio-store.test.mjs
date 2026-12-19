import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { readBotConfig } from '../src/bot-config.mjs';
import { Journal } from '../src/journal.mjs';
import { DEFAULT_POOL, normalizePoolDescriptor, CLASSIC_TOKEN_PROGRAM } from '../src/pool-config.mjs';
import { portfolioFilePath, readPortfolio, portfolioFingerprint, portfolioPositionConfig, savePortfolioSelection } from '../src/portfolio-store.mjs';
import { getActiveMode, setActiveMode, activeModesFile } from '../src/active-mode-store.mjs';
import { getEdgeMode, setEdgeMode, edgeModesFile } from '../src/edge-mode-store.mjs';

const address = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();
const owner = address(1);
const pairs = [10, 20, 30].map(number => ({ pool: normalizePoolDescriptor({ address: address(number),
  tokenX: address(number + 1), tokenY: address(number + 2), decimalsX: 8, decimalsY: 6,
  programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM, symbolX: 'AAA', symbolY: 'BBB' }),
  positionAddress: address(number + 3) }));

test('an existing legacy one-position authorization fingerprint remains unchanged', () => {
  const portfolio = { version: 1, owner, fundingPolicy: 'positions_only', selections: [{ pool: DEFAULT_POOL, positionAddress: address(4) }] };
  assert.equal(portfolioFingerprint(portfolio), '6107785996a6a53f7afe160f6ba0ed4a177b9e16a9dcbed7e40f6325956012c4');
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-portfolio-store-'));
  t.after(() => {
    const absolute = path.resolve(directory);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith('meteora-portfolio-store-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const envFile = path.join(directory, 'bot.env');
  fs.writeFileSync(envFile, `RPC_HTTP_URL=https://public.invalid\nBOT_OWNER_PUBLIC_KEY=${owner}\nBOT_POSITION_ADDRESS=${address(4)}\nBOT_MANAGE_EXISTING_ONLY=true\nBOT_USE_WALLET_FUNDS=true\nBOT_TWO_SIDED=true\nBOT_BINS=2\nBOT_STATE_FILE=${path.join(directory, 'state.json').replaceAll('\\', '/')}\nBOT_WALLET_FILE=${path.join(directory, 'wallet.dpapi').replaceAll('\\', '/')}\n`);
  const config = readBotConfig({ BOT_ENV_FILE: envFile });
  const journal = new Journal(config.stateFile, owner, config.poolAddress);
  journal.lock(); journal.save({ ...journal.load(), positionAddress: address(4), pausedReason: 'Select a position.' }); journal.unlock();
  const requests = [];
  const inspectSelection = async ({ pool }) => {
    requests.push(pool);
    const item = pairs.find(item => item.pool.address === pool);
    return { owner, pool: item.pool, positions: [{ address: item.positionAddress, owner,
      poolAddress: item.pool.address, eligible: true, hasLiquidity: true }] };
  };
  const options = { config, fundingPolicy: 'positions_only', selections: pairs.map(item => ({ poolAddress: item.pool.address,
    positionAddress: item.positionAddress })), inspectSelection, isAlive: () => false };
  return { directory, config, journal, requests, options };
}

test('portfolio selection binds three independent journals without touching wallet settings, Stop, or legacy history', async t => {
  const f = fixture(t);
  const settings = fs.readFileSync(f.config.envFile, 'utf8');
  const legacy = fs.readFileSync(f.config.stateFile, 'utf8');
  fs.writeFileSync(f.config.stopRequestFile, JSON.stringify({ owner }));
  const stop = fs.readFileSync(f.config.stopRequestFile, 'utf8');
  assert.equal(readPortfolio(f.config), null);
  assert.equal((await savePortfolioSelection(f.options)).selected, true);
  const portfolio = readPortfolio(f.config);
  assert.equal(portfolio.selections.length, 3);
  assert.equal(portfolio.fundingPolicy, 'positions_only');
  assert.equal(new Set(f.requests).size, 3, 'every selected pool is freshly inspected');
  for (const item of portfolio.selections) {
    const config = portfolioPositionConfig(f.config, item, { count: 3 });
    assert.equal(config.walletFundingLimit, 'positions_only');
    assert.equal(config.bootstrapWhenMissing, false);
    assert.equal(config.stopRequestFile, f.config.stopRequestFile);
    assert.equal(config.oneBinAssetPolicy, 'larger');
    const state = new Journal(config.stateFile, owner, item.pool.address).load();
    assert.equal(state.positionAddress, item.positionAddress);
    assert.equal(state.poolAddress, item.pool.address);
    assert.equal(state.walletFundingActivated, false);
    assert.equal(state.pending, null);
  }
  assert.equal(fs.readFileSync(f.config.envFile, 'utf8'), settings);
  assert.equal(fs.readFileSync(f.config.stateFile, 'utf8'), legacy);
  assert.equal(fs.readFileSync(f.config.stopRequestFile, 'utf8'), stop);
  assert.equal(fs.existsSync(path.join(f.directory, 'runtime.json')), false);
  assert.equal(fs.existsSync(f.config.walletFile), false, 'selection never requests a signer');
  assert.equal(portfolioFingerprint(portfolio), portfolioFingerprint({ ...portfolio, selections: [...portfolio.selections].reverse() }));
});

test('selection refuses too many pools, duplicates, unknown funding policies, and another wallet or LP', async t => {
  const f = fixture(t);
  const first = f.options.selections[0];
  for (const selections of [[], [first, first], [...f.options.selections, first]]) {
    await assert.rejects(savePortfolioSelection({ ...f.options, selections }));
  }
  await assert.rejects(savePortfolioSelection({ ...f.options, fundingPolicy: 'split_wallet' }));
  for (const changes of [{ owner: address(90) }, { poolAddress: address(90) }, { eligible: false }, { hasLiquidity: false }]) {
    await assert.rejects(savePortfolioSelection({ ...f.options, selections: [first], inspectSelection: async () => ({ owner,
      pool: pairs[0].pool, positions: [{ address: first.positionAddress, owner, poolAddress: first.poolAddress,
        eligible: true, hasLiquidity: true, ...changes }] }) }));
  }
  assert.equal(readPortfolio(f.config), null);
  assert.equal(fs.existsSync(path.join(f.directory, 'positions')), false);
});

test('two positions in one pool are inspected once and keep separate immutable journal histories', async t => {
  const f = fixture(t), pool = pairs[0].pool;
  const positions = [pairs[0].positionAddress, address(14)];
  let inspections = 0;
  const options = { ...f.options, selections: positions.map(positionAddress => ({ poolAddress: pool.address, positionAddress })),
    inspectSelection: async ({ pool: requested }) => {
      inspections++; assert.equal(requested, pool.address);
      return { owner, pool, positions: positions.map(positionAddress => ({ address: positionAddress, owner,
        poolAddress: pool.address, eligible: true, hasLiquidity: true })) };
    } };
  await savePortfolioSelection(options);
  assert.equal(inspections, 1);
  const portfolio = readPortfolio(f.config);
  assert.equal(portfolio.selections.length, 2);
  assert.equal(new Set(portfolio.selections.map(item => item.pool.address)).size, 1);
  const children = portfolio.selections.map(selection => portfolioPositionConfig(f.config, selection, { count: 2 }));
  assert.notEqual(children[0].stateFile, children[1].stateFile);
  const histories = children.map((config, index) => {
    const journal = new Journal(config.stateFile, owner, pool.address);
    journal.lock(); journal.save({ ...journal.load(), lastConfirmedSignature: `position-${index}-receipt`, walletFundingActivated: true }); journal.unlock();
    return fs.readFileSync(config.stateFile, 'utf8');
  });
  await savePortfolioSelection(options);
  assert.equal(inspections, 2, 'each save performs one fresh inspection of the shared pool');
  children.forEach((config, index) => assert.equal(fs.readFileSync(config.stateFile, 'utf8'), histories[index]));
  assert.equal(portfolioFingerprint(portfolio), portfolioFingerprint({ ...portfolio, selections: [...portfolio.selections].reverse() }),
    'shared-pool authorization identity must not depend on UI tab order');
});

test('a same-pool sibling must independently pass funded ownership checks before any selection is saved', async t => {
  const f = fixture(t), pool = pairs[0].pool, sibling = address(14);
  const selections = [{ poolAddress: pool.address, positionAddress: pairs[0].positionAddress }, { poolAddress: pool.address, positionAddress: sibling }];
  for (const changes of [{ owner: address(90) }, { poolAddress: address(90) }, { eligible: false }, { hasLiquidity: false }]) {
    await assert.rejects(savePortfolioSelection({ ...f.options, selections, inspectSelection: async () => ({ owner, pool,
      positions: [{ address: pairs[0].positionAddress, owner, poolAddress: pool.address, eligible: true, hasLiquidity: true },
        { address: sibling, owner, poolAddress: pool.address, eligible: true, hasLiquidity: true, ...changes }] }) }));
    assert.equal(readPortfolio(f.config), null);
    assert.equal(fs.existsSync(path.join(f.directory, 'positions')), false);
  }
  await assert.rejects(savePortfolioSelection({ ...f.options,
    selections: [{ poolAddress: pool.address, positionAddress: sibling }, { poolAddress: pairs[1].pool.address, positionAddress: sibling }] }), /only be selected once/);
});

test('same-pool position configs load their own bin widths without changing roster authorization', async t => {
  const f = fixture(t), pool = pairs[0].pool, sibling = address(14);
  const selections = [{ pool, positionAddress: pairs[0].positionAddress }, { pool, positionAddress: sibling }];
  const portfolio = { version: 1, owner, fundingPolicy: 'positions_only', selections };
  const before = portfolioFingerprint(portfolio);
  assert.equal(portfolioPositionConfig(f.config, selections[0], { count: 2 }).width, 2);
  assert.equal(portfolioPositionConfig(f.config, selections[1], { count: 2 }).width, 2);
  const settings = { version: 1, owner, positions: selections.map((selection, index) => ({ ...selection,
    positionAddress: selection.positionAddress, poolAddress: pool.address, bins: index ? 30 : 3, revision: 1, updatedAtMs: 1 })) };
  fs.writeFileSync(path.join(f.directory, 'position-settings.json'), JSON.stringify(settings));
  assert.equal(portfolioPositionConfig(f.config, selections[0], { count: 2 }).width, 3);
  assert.equal(portfolioPositionConfig(f.config, selections[1], { count: 2 }).width, 30);
  assert.equal(portfolioFingerprint(portfolio), before);
  settings.positions[1].poolAddress = pairs[1].pool.address;
  fs.writeFileSync(path.join(f.directory, 'position-settings.json'), JSON.stringify(settings));
  assert.throws(() => portfolioPositionConfig(f.config, selections[1], { count: 2 }), /another pool/);
  assert.equal(portfolioPositionConfig(f.config, selections[0], { count: 2 }).width, 3, 'a sibling setting cannot change this LP’s width');
});

test('adding a same-pool tab preserves the retained Edge strategy and authorizes it under the new roster', async t => {
  const f = fixture(t), pool = pairs[0].pool, original = pairs[0].positionAddress, sibling = address(14);
  await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
  setActiveMode({ config: f.config, positionAddress: original, enabled: false });
  const initialEdge = getEdgeMode(f.config, original);
  setEdgeMode({ config: f.config, positionAddress: original, enabled: true, width: 30,
    expectedModeId: initialEdge.id, expectedRevision: initialEdge.revision, isAlive: () => false });
  const previousEdge = getEdgeMode(f.config, original), previousActive = getActiveMode(f.config, original);
  const originalJournal = portfolioPositionConfig(f.config, { pool, positionAddress: original }).stateFile;
  const journalBefore = fs.readFileSync(originalJournal, 'utf8');
  await savePortfolioSelection({ ...f.options,
    selections: [{ poolAddress: pool.address, positionAddress: original }, { poolAddress: pool.address, positionAddress: sibling }],
    inspectSelection: async () => ({ owner, pool, positions: [original, sibling].map(address => ({ address, owner,
      poolAddress: pool.address, eligible: true, hasLiquidity: true })) }) });
  const edge = getEdgeMode(f.config, original), active = getActiveMode(f.config, original);
  assert.equal(edge.enabled, true); assert.equal(edge.width, 30); assert.notEqual(edge.id, previousEdge.id);
  assert.equal(edge.revision, previousEdge.revision + 1);
  assert.equal(edge.portfolioFingerprint, portfolioFingerprint(readPortfolio(f.config)));
  assert.notEqual(edge.portfolioFingerprint, previousEdge.portfolioFingerprint);
  assert.equal(active.enabled, false); assert.notEqual(active.id, previousActive.id); assert.equal(active.revision, previousActive.revision + 1);
  assert.equal(getActiveMode(f.config, sibling).enabled, true);
  assert.equal(getEdgeMode(f.config, sibling).enabled, false);
  assert.equal(fs.readFileSync(originalJournal, 'utf8'), journalBefore);
});

test('retained Active ON and OFF choices remain independent when another position is added', async t => {
  for (const enabled of [true, false]) await t.test(String(enabled), async t => {
    const f = fixture(t), original = pairs[0].positionAddress;
    await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
    const initial = getActiveMode(f.config, original);
    setActiveMode({ config: f.config, positionAddress: original, enabled, expectedModeId: initial.id, expectedRevision: initial.revision });
    const before = getActiveMode(f.config, original);
    await savePortfolioSelection({ ...f.options, selections: f.options.selections.slice(0, 2) });
    const after = getActiveMode(f.config, original);
    assert.equal(after.enabled, enabled); assert.notEqual(after.id, before.id); assert.equal(after.revision, before.revision + 1);
    assert.equal(after.portfolioFingerprint, portfolioFingerprint(readPortfolio(f.config)));
    assert.equal(getActiveMode(f.config, pairs[1].positionAddress).enabled, true);
  });
});

test('strategy changes during inspection cannot be overwritten by roster saving', async t => {
  const f = fixture(t), original = pairs[0].positionAddress;
  await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
  const manifest = fs.readFileSync(portfolioFilePath(f.config), 'utf8');
  let changed = false;
  await assert.rejects(savePortfolioSelection({ ...f.options, inspectSelection: async options => {
    if (!changed) { setActiveMode({ config: f.config, positionAddress: original, enabled: false }); changed = true; }
    return f.options.inspectSelection(options);
  } }), /strategy settings changed/);
  assert.equal(fs.readFileSync(portfolioFilePath(f.config), 'utf8'), manifest);
  assert.equal(getActiveMode(f.config, original).enabled, false);
});

test('failed retained-mode or manifest commits restore mode bytes, history and the original roster', async t => {
  for (const failModeWrite of [true, false]) await t.test(String(failModeWrite), async t => {
    const f = fixture(t), original = pairs[0].positionAddress;
    await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
    setActiveMode({ config: f.config, positionAddress: original, enabled: false });
    const firstEdge = getEdgeMode(f.config, original);
    setEdgeMode({ config: f.config, positionAddress: original, enabled: true, width: 20,
      expectedModeId: firstEdge.id, expectedRevision: firstEdge.revision, isAlive: () => false });
    const files = [portfolioFilePath(f.config), activeModesFile(f.config), edgeModesFile(f.config)];
    const before = new Map(files.map(file => [file, fs.readFileSync(file, 'utf8')]));
    const originalRename = fs.renameSync; let failed = false;
    const targetFile = failModeWrite ? edgeModesFile(f.config) : portfolioFilePath(f.config);
    t.mock.method(fs, 'renameSync', (source, target) => {
      if (target === targetFile && !failed) { failed = true; throw new Error('Simulated commit failure.'); }
      return originalRename(source, target);
    });
    await assert.rejects(savePortfolioSelection({ ...f.options, selections: f.options.selections.slice(0, 2) }), /not committed/);
    for (const [file, body] of before) assert.equal(fs.readFileSync(file, 'utf8'), body);
    assert.equal(fs.existsSync(portfolioPositionConfig(f.config, pairs[1]).stateFile), false);
    assert.equal(getEdgeMode(f.config, original).enabled, true); assert.equal(getActiveMode(f.config, original).enabled, false);
  });
});

test('active workers and staged journals block saving, including a previously selected pool being removed', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, 'runtime.json'), JSON.stringify({ processId: 123456 }));
  await assert.rejects(savePortfolioSelection({ ...f.options, isAlive: () => true }), /Stop the bot/);
  await savePortfolioSelection(f.options);
  const before = fs.readFileSync(portfolioFilePath(f.config), 'utf8');
  const old = readPortfolio(f.config).selections[0];
  const oldConfig = portfolioPositionConfig(f.config, old);
  const journal = new Journal(oldConfig.stateFile, owner, old.pool.address);
  journal.lock(); journal.save({ ...journal.load(), newPositionAddress: address(88) }); journal.unlock();
  const remaining = f.options.selections.filter(item => item.positionAddress !== old.positionAddress);
  await assert.rejects(savePortfolioSelection({ ...f.options, selections: remaining }), /pending or staged/);
  assert.equal(fs.readFileSync(portfolioFilePath(f.config), 'utf8'), before);
});

test('saving again preserves confirmed journal history and informational returned assets', async t => {
  const f = fixture(t);
  await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
  const selection = readPortfolio(f.config).selections[0];
  const config = portfolioPositionConfig(f.config, selection);
  const journal = new Journal(config.stateFile, owner, selection.pool.address);
  journal.lock(); journal.save({ ...journal.load(), walletFundingActivated: true, lastConfirmedSignature: 'prior-history' }); journal.unlock();
  const before = fs.readFileSync(config.stateFile, 'utf8');
  await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), before);
});

test('incomplete inspections cannot replace a saved portfolio', async t => {
  const f = fixture(t);
  await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
  const before = fs.readFileSync(portfolioFilePath(f.config), 'utf8');
  await assert.rejects(savePortfolioSelection({ ...f.options, inspectSelection: async () => { throw new Error('RPC unavailable'); } }), /RPC unavailable/);
  assert.equal(fs.readFileSync(portfolioFilePath(f.config), 'utf8'), before);
  const value = JSON.parse(before);
  fs.writeFileSync(portfolioFilePath(f.config), JSON.stringify({ ...value, owner: address(90) }));
  assert.throws(() => readPortfolio(f.config), /another wallet/);
});

test('a failed manifest commit restores the old selection and removes newly staged journals', async t => {
  const f = fixture(t);
  await savePortfolioSelection({ ...f.options, selections: [f.options.selections[0]] });
  const before = fs.readFileSync(portfolioFilePath(f.config), 'utf8');
  const originalRename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === portfolioFilePath(f.config) && !failed) { failed = true; throw new Error('Simulated local commit failure.'); }
    return originalRename(source, target);
  });
  await assert.rejects(savePortfolioSelection(f.options), /not committed/);
  assert.equal(fs.readFileSync(portfolioFilePath(f.config), 'utf8'), before);
  for (const item of pairs.slice(1)) assert.equal(fs.existsSync(portfolioPositionConfig(f.config, item).stateFile), false);
});

test('an external settings change during inspection aborts before any selection is written', async t => {
  const f = fixture(t);
  let changed = false;
  await assert.rejects(savePortfolioSelection({ ...f.options, inspectSelection: async options => {
    if (!changed) { fs.appendFileSync(f.config.envFile, '# edited during scan\n'); changed = true; }
    return f.options.inspectSelection(options);
  } }), /profile changed/);
  assert.equal(readPortfolio(f.config), null);
  assert.equal(fs.existsSync(path.join(f.directory, 'positions')), false);
});
