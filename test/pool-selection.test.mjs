import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';
import { POOL } from '../src/config.mjs';
import { readBotConfig } from '../src/bot-config.mjs';
import { inspectPoolSelection, parsePoolAddress, savePoolSelection, selectedAssetPolicy } from '../src/pool-selection.mjs';

const address = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();
const owner = address(1);
const selected = address(2);
const program = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const pool = { address: address(3), tokenX: address(4), tokenY: address(5), decimalsX: 9, decimalsY: 6,
  programX: program, programY: program, symbolX: 'AAA', symbolY: 'BBB' };
const position = () => ({ address: selected, owner, poolAddress: pool.address, feeOwner: PublicKey.default.toBase58(),
  eligible: true, hasLiquidity: true, minBinId: -40, maxBinId: -1, fundedBinIds: Array.from({ length: 40 }, (_, index) => index - 40),
  sdkPosition: { mustNotBeExposed: true } });

function fixture(t, { hasState = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-pool-selection-'));
  t.after(() => {
    const absolute = path.resolve(directory);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith('meteora-pool-selection-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const config = { envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    poolAddress: POOL.address, ownerPublicKey: owner, oneBinAssetPolicy: 'SOL' };
  config.stopRequestFile = config.stateFile + '.stop';
  fs.writeFileSync(config.envFile, '# Preserve comment\nRPC_HTTP_URL=https://public.invalid\nBOT_BINS=2\nBOT_ONE_BIN_ASSET=SOL\n');
  const journal = new Journal(config.stateFile, owner, config.poolAddress);
  if (hasState) {
    journal.lock();
    journal.save({ ...journal.load(), positionAddress: address(6), pausedReason: 'A reviewed old-pool pause.' });
    journal.unlock();
  }
  const listPositions = async () => ({ pool, positions: [position()] });
  const options = { config, pool: pool.address, positionAddress: selected, connection: {}, listPositions, isAlive: () => false };
  return { directory, config, journal, options };
}

test('pool input accepts only a public address or the exact Meteora DLMM URL shape', () => {
  assert.equal(parsePoolAddress(pool.address), pool.address);
  assert.equal(parsePoolAddress(`https://www.meteora.ag/dlmm/${pool.address}?referrer=search`), pool.address);
  assert.equal(parsePoolAddress(`https://meteora.ag/dlmm/${pool.address}`), pool.address);
  assert.equal(parsePoolAddress(`https://app.meteora.ag/dlmm/${pool.address}/?referrer=search`), pool.address);
  assert.equal(parsePoolAddress('https://app.meteora.ag/dlmm/5QoihX1SDB6B9Cb8fbkgZLonx5PwUKpS5LNP13deaaxQ'),
    '5QoihX1SDB6B9Cb8fbkgZLonx5PwUKpS5LNP13deaaxQ');
  for (const input of [`http://www.meteora.ag/dlmm/${pool.address}`, `https://meteora.ag.evil.invalid/dlmm/${pool.address}`,
    `https://www.meteora.ag/damm-v2/${pool.address}`, `https://user@www.meteora.ag/dlmm/${pool.address}`,
    `http://app.meteora.ag/dlmm/${pool.address}`, `https://app.meteora.ag.evil.invalid/dlmm/${pool.address}`,
    `https://app.meteora.ag/damm-v2/${pool.address}`, `https://user:password@app.meteora.ag/dlmm/${pool.address}`,
    `https://app.meteora.ag:8443/dlmm/${pool.address}`, `https://other.meteora.ag/dlmm/${pool.address}`,
    'javascript:alert(1)', '', 'x'.repeat(513)]) assert.throws(() => parsePoolAddress(input));
});

test('read-only inspection returns verified identities and wide funded positions without writes or SDK internals', async t => {
  const { config, options } = fixture(t);
  const originalState = fs.readFileSync(config.stateFile, 'utf8');
  const originalSettings = fs.readFileSync(config.envFile, 'utf8');
  const inspected = await inspectPoolSelection(options);
  assert.equal(inspected.pool.address, pool.address);
  assert.equal(inspected.pool.tokenX, pool.tokenX);
  assert.equal(inspected.pool.decimalsY, pool.decimalsY);
  assert.equal(inspected.positions[0].fundedBinCount, 40);
  assert.equal(inspected.positions[0].eligible, true);
  assert.equal('sdkPosition' in inspected.positions[0], false);
  assert.equal(inspected.oneBinAssetPolicy, 'larger', 'a SOL preference must not become an unrelated token');
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), originalState);
  assert.equal(fs.readFileSync(config.envFile, 'utf8'), originalSettings);
});

test('selection archives old metadata, selects one owned LP, binds the new journal, and preserves Stop', async t => {
  const { config, directory, options } = fixture(t);
  const previousState = fs.readFileSync(config.stateFile, 'utf8');
  const previousSettings = fs.readFileSync(config.envFile, 'utf8');
  fs.writeFileSync(config.stopRequestFile, JSON.stringify({ owner, requestedAt: '2026-10-27T00:00:00Z' }));
  const stop = fs.readFileSync(config.stopRequestFile, 'utf8');
  const runtime = JSON.stringify({ processId: 987654, owner, poolAddress: POOL.address });
  fs.writeFileSync(path.join(directory, 'runtime.json'), runtime);
  const result = await savePoolSelection(options);
  assert.equal(result.selected, true);
  const env = parseEnv(fs.readFileSync(config.envFile, 'utf8'));
  assert.equal(env.BOT_POOL_ADDRESS, pool.address);
  assert.equal(env.BOT_OWNER_PUBLIC_KEY, owner);
  assert.equal(env.BOT_TOKEN_X_MINT, pool.tokenX);
  assert.equal(env.BOT_TOKEN_Y_DECIMALS, '6');
  assert.equal(env.BOT_TOKEN_X_PROGRAM, program);
  assert.equal(env.BOT_POSITION_ADDRESS, selected);
  assert.equal(env.BOT_BOOTSTRAP_NEW_POSITION, 'false');
  assert.equal(env.BOT_START_ASSET, 'X');
  assert.equal(env.BOT_ONE_BIN_ASSET, 'larger');
  assert.equal(env.BOT_COMPOUND_THRESHOLD_USD, '10');
  assert.equal(env.BOT_BINS, '2');
  assert.equal(env.RPC_HTTP_URL, 'https://public.invalid');
  assert.match(fs.readFileSync(config.envFile, 'utf8'), /# Preserve comment/);
  const reloaded = readBotConfig({ BOT_ENV_FILE: config.envFile, BOT_STATE_FILE: config.stateFile });
  assert.equal(reloaded.pool.tokenY, pool.tokenY);
  assert.equal(reloaded.positionAddress, selected);
  assert.equal(reloaded.bootstrapWhenMissing, false);
  const state = new Journal(config.stateFile, owner, pool.address).load();
  assert.equal(state.positionAddress, selected);
  assert.equal(state.poolAddress, pool.address);
  assert.equal(state.walletFundingActivated, false);
  assert.equal(state.pausedReason, null);
  assert.equal(state.pending, null);
  assert.throws(() => new Journal(config.stateFile, owner, POOL.address).load(), /different wallet, pool/);
  assert.equal(fs.readFileSync(path.join(result.archiveDirectory, 'state.json'), 'utf8'), previousState);
  assert.equal(fs.readFileSync(path.join(result.archiveDirectory, 'bot.env'), 'utf8'), previousSettings);
  assert.equal(fs.readFileSync(path.join(result.archiveDirectory, 'runtime.json'), 'utf8'), runtime);
  assert.equal(fs.existsSync(path.join(directory, 'runtime.json')), false);
  assert.equal(fs.readFileSync(config.stopRequestFile, 'utf8'), stop);
});

test('a first manual selection can create its journal without any previous bot position', async t => {
  const { config, options } = fixture(t, { hasState: false });
  const result = await savePoolSelection(options);
  assert.equal(new Journal(config.stateFile, owner, pool.address).load().positionAddress, selected);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.archiveDirectory, 'selection.json'), 'utf8')).oldStateFilePresent, false);
});

test('foreign fees, foreign ownership, missing positions and unsupported mint labels cannot be saved', async t => {
  for (const changed of [
    { positions: [{ ...position(), feeOwner: address(7) }] },
    { positions: [{ ...position(), owner: address(7) }] },
    { positions: [] },
    { pool: { ...pool, symbolX: 'AAA\nBOT_OWNER_PUBLIC_KEY=evil' } },
  ]) {
    const { config, options } = fixture(t);
    const before = fs.readFileSync(config.stateFile, 'utf8');
    await assert.rejects(savePoolSelection({ ...options, listPositions: async () => ({ pool, positions: [position()], ...changed }) }));
    assert.equal(fs.readFileSync(config.stateFile, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(path.dirname(config.stateFile), 'pool-selections')), false);
  }
});

test('active workers and staged operations block selection before RPC discovery', async t => {
  const { config, directory, options, journal } = fixture(t);
  let reads = 0;
  const listPositions = async () => { reads++; return { pool, positions: [position()] }; };
  fs.writeFileSync(path.join(directory, 'runtime.json'), JSON.stringify({ processId: 987654 }));
  await assert.rejects(savePoolSelection({ ...options, listPositions, isAlive: () => true }), /Stop the active bot/);
  assert.equal(reads, 0);
  fs.unlinkSync(path.join(directory, 'runtime.json'));
  journal.lock(); journal.save({ ...journal.load(), phase: 'creating', newPositionAddress: address(8) }); journal.unlock();
  await assert.rejects(savePoolSelection({ ...options, listPositions }), /pending or staged/);
  assert.equal(reads, 0);
});

test('a profile change during discovery is preserved and aborts selection before archival', async t => {
  const { config, options } = fixture(t);
  const oldState = fs.readFileSync(config.stateFile, 'utf8');
  await assert.rejects(savePoolSelection({ ...options, listPositions: async () => {
    fs.appendFileSync(config.envFile, '# Another local edit\n');
    return { pool, positions: [position()] };
  } }), /profile changed/);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), oldState);
  assert.match(fs.readFileSync(config.envFile, 'utf8'), /Another local edit/);
});

test('failed journal commit restores the old configuration, state, and runtime metadata', async t => {
  const { config, directory, options } = fixture(t);
  const oldEnv = fs.readFileSync(config.envFile, 'utf8');
  const oldState = fs.readFileSync(config.stateFile, 'utf8');
  const runtime = '{"processId":987654}';
  fs.writeFileSync(path.join(directory, 'runtime.json'), runtime);
  const rename = fs.renameSync;
  let failOnce = true;
  fs.renameSync = (source, target) => {
    if (target === config.stateFile && failOnce) { failOnce = false; throw new Error('Synthetic commit failure.'); }
    return rename(source, target);
  };
  try { await assert.rejects(savePoolSelection(options), /Original settings and state were restored/); }
  finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(config.envFile, 'utf8'), oldEnv);
  assert.equal(fs.readFileSync(config.stateFile, 'utf8'), oldState);
  assert.equal(fs.readFileSync(path.join(directory, 'runtime.json'), 'utf8'), runtime);
});

test('legacy one-bin preferences map only to exact mint identity', () => {
  assert.equal(selectedAssetPolicy({ oneBinAssetPolicy: 'SOL' }, { ...pool, tokenY: 'So11111111111111111111111111111111111111112' }), 'Y');
  assert.equal(selectedAssetPolicy({ oneBinAssetPolicy: 'USDC' }, pool), 'larger');
  assert.equal(selectedAssetPolicy({ oneBinAssetPolicy: 'X' }, pool), 'X');
});
