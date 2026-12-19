import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { PublicKey } from '@solana/web3.js';
import { Journal } from './journal.mjs';
import { POOL } from './config.mjs';
import { normalizePoolDescriptor } from './pool-config.mjs';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const key = value => new PublicKey(value).toBase58();
const refuse = message => { throw new Error(message); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function parsePoolAddress(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) refuse('Enter a Meteora DLMM pool URL or pool address.');
  let address = value.trim();
  if (/^https?:\/\//i.test(address)) {
    const url = new URL(address);
    const match = /^\/dlmm\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/.exec(url.pathname);
    if (url.protocol !== 'https:' || !['meteora.ag', 'www.meteora.ag', 'app.meteora.ag'].includes(url.hostname) ||
        url.username || url.password || url.port || !match) refuse('Use an https://app.meteora.ag/dlmm/… or https://www.meteora.ag/dlmm/… pool URL. DAMM and other sites are not supported.');
    address = match[1];
  }
  try { return key(address); } catch { refuse('The pool address is not a valid Solana public address.'); }
}

function descriptor(value, expected) {
  const result = normalizePoolDescriptor(value);
  if (result.address !== expected) refuse('Pool identity verification failed.');
  if ([result.symbolX, result.symbolY].some(symbol => /["'=#\\]/.test(symbol))) refuse('The pool token label cannot be safely stored.');
  return result;
}

export function selectedAssetPolicy(config, pool, environmentText = null) {
  const raw = environmentText === null ? config.oneBinAssetPolicy : (parseEnv(environmentText).BOT_ONE_BIN_ASSET || config.oneBinAssetPolicy);
  if (['larger', 'X', 'Y'].includes(raw)) return raw;
  const mint = raw === 'SOL' ? SOL : raw === 'USDC' ? USDC : null;
  return mint && pool.tokenX === mint ? 'X' : mint && pool.tokenY === mint ? 'Y' : 'larger';
}

async function dependencies(config, connection, listPositions) {
  if (!connection) connection = (await import('./bot.mjs')).createConnection(config);
  listPositions ??= (await import('./pool-inspection.mjs')).listPoolPositions;
  return { connection, listPositions };
}

/** Public chain inspection only. No key loading, signing, sending, or profile writes. */
export async function inspectPoolSelection({ config, pool: input, connection, listPositions }) {
  const address = parsePoolAddress(input);
  const owner = key(config.ownerPublicKey);
  ({ connection, listPositions } = await dependencies(config, connection, listPositions));
  const found = await listPositions(connection, new PublicKey(owner), address);
  const pool = descriptor(found?.pool, address);
  if (!Array.isArray(found.positions)) refuse('Owned position discovery was incomplete.');
  const positions = found.positions.map(position => {
    if (key(position.owner) !== owner || key(position.poolAddress) !== address) refuse('Position discovery returned another wallet or pool.');
    const feeOwner = key(position.feeOwner);
    const ownedFees = feeOwner === owner || feeOwner === PublicKey.default.toBase58();
    const eligible = position.eligible === true && ownedFees && position.hasLiquidity === true;
    return { address: key(position.address), owner, poolAddress: address, feeOwner,
      minBinId: position.minBinId, maxBinId: position.maxBinId,
      fundedBinCount: Array.isArray(position.fundedBinIds) ? position.fundedBinIds.length : null,
      hasLiquidity: position.hasLiquidity === true, eligible,
      reason: eligible ? null : ownedFees ? String(position.reason || 'This position is not supported for native management.') : 'Fees belong to another wallet.' };
  });
  const text = fs.existsSync(config.envFile) ? fs.readFileSync(config.envFile, 'utf8') : null;
  return { owner, pool, positions, oneBinAssetPolicy: selectedAssetPolicy(config, pool, text) };
}

function requireReady(state, config) {
  if (state.owner !== config.ownerPublicKey || state.poolAddress !== (config.poolAddress || POOL.address) ||
      state.phase !== 'ready' || state.pending != null || state.newPositionAddress != null || state.nextSide != null) {
    refuse('Stop the bot and resolve pending or staged transactions before changing the selected pool.');
  }
}

function privateProfile(config) {
  const directory = fs.realpathSync(path.dirname(path.resolve(config.envFile)));
  if (fs.realpathSync(path.dirname(path.resolve(config.stateFile))) !== directory) refuse('Settings and state must share one private profile directory.');
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) refuse('Pool-selection archives must be outside OneDrive.');
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    if (!process.env[name]) continue;
    const relative = path.relative(path.resolve(process.env[name]), directory);
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) refuse('Pool-selection archives must be outside OneDrive.');
  }
  const runtimeFile = path.join(directory, 'runtime.json');
  for (const file of [config.envFile, ...(fs.existsSync(config.stateFile) ? [config.stateFile] : []), ...(fs.existsSync(runtimeFile) ? [runtimeFile] : [])]) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== directory) refuse('Pool selection requires ordinary files in the private profile directory.');
  }
  const archiveRoot = path.join(directory, 'pool-selections');
  if (fs.existsSync(archiveRoot) && (fs.lstatSync(archiveRoot).isSymbolicLink() || !fs.statSync(archiveRoot).isDirectory())) refuse('The pool-selection archive directory is not safe.');
  return { directory, runtimeFile, archiveRoot };
}

function privateWrite(file, contents) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, contents); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function atomicWrite(file, contents) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { privateWrite(temporary, contents); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function settingsText(original, updates) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  let body = original;
  for (const [name, value] of Object.entries(updates)) {
    if (process.env[name] !== undefined && process.env[name] !== String(value)) refuse(`Remove the ${name} process-environment override before saving a pool selection.`);
    const encoded = /[\s#"']/.test(String(value)) ? JSON.stringify(String(value)) : String(value);
    const pattern = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=)[^\\r\\n]*`, 'gm');
    if (pattern.test(body)) body = body.replace(pattern, (_, prefix) => prefix + encoded);
    else body += (body && !body.endsWith('\n') ? newline : '') + name + '=' + encoded + newline;
  }
  return body;
}

/** Save a verified manual LP selection. This changes local metadata only; no transactions. */
export async function savePoolSelection({ config, pool: input, positionAddress, connection, listPositions, journal, isAlive = alive }) {
  const selectedAddress = key(positionAddress);
  journal ??= new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress);
  const state = journal.load();
  requireReady(state, config);
  const profile = privateProfile(config);
  const ensureStopped = () => {
    if (!fs.existsSync(profile.runtimeFile)) return;
    const runtime = JSON.parse(fs.readFileSync(profile.runtimeFile, 'utf8'));
    if (Number.isSafeInteger(runtime.processId) && runtime.processId > 0 && isAlive(runtime.processId)) refuse('Stop the active bot before selecting another pool.');
  };
  ensureStopped();
  const originalState = fs.existsSync(config.stateFile) ? fs.readFileSync(config.stateFile, 'utf8') : null;
  const originalSettings = fs.readFileSync(config.envFile, 'utf8');
  const inspected = await inspectPoolSelection({ config, pool: input, connection, listPositions });
  const selected = inspected.positions.find(position => position.address === selectedAddress);
  if (!selected || !selected.eligible) refuse(selected?.reason || 'Choose a supported funded position owned by this wallet in the verified pool.');
  const pool = inspected.pool;
  const threshold = typeof config.compoundThresholdUsdcMicro === 'bigint' ? config.compoundThresholdUsdcMicro : 10_000_000n;
  const thresholdFraction = (threshold % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  const thresholdText = `${threshold / 1_000_000n}${thresholdFraction ? '.' + thresholdFraction : ''}`;
  const updates = { BOT_OWNER_PUBLIC_KEY: inspected.owner, BOT_POOL_ADDRESS: pool.address, BOT_POSITION_ADDRESS: selectedAddress,
    BOT_BOOTSTRAP_NEW_POSITION: 'false', BOT_MANAGE_EXISTING_ONLY: 'true', BOT_EXECUTION_MODE: 'rebalance',
    BOT_USE_WALLET_FUNDS: 'true', BOT_TWO_SIDED: 'true', BOT_START_ASSET: 'X', BOT_ONE_BIN_ASSET: inspected.oneBinAssetPolicy,
    BOT_COMPOUND_THRESHOLD_USD: thresholdText };
  for (const side of ['X', 'Y']) {
    updates[`BOT_TOKEN_${side}_MINT`] = pool[`token${side}`];
    updates[`BOT_TOKEN_${side}_DECIMALS`] = pool[`decimals${side}`];
    updates[`BOT_TOKEN_${side}_PROGRAM`] = pool[`program${side}`];
    updates[`BOT_TOKEN_${side}_SYMBOL`] = pool[`symbol${side}`];
  }
  const changedSettings = settingsText(originalSettings, updates);
  journal.lock();
  try {
    requireReady(journal.load(), config);
    ensureStopped();
    const currentStateText = fs.existsSync(config.stateFile) ? fs.readFileSync(config.stateFile, 'utf8') : null;
    if (currentStateText !== originalState || fs.readFileSync(config.envFile, 'utf8') !== originalSettings) refuse('The profile changed during inspection. Load positions again before saving.');
    const archiveDirectory = path.join(profile.archiveRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
    fs.mkdirSync(archiveDirectory, { recursive: true, mode: 0o700 });
    privateWrite(path.join(archiveDirectory, 'bot.env'), originalSettings);
    privateWrite(path.join(archiveDirectory, 'state.json'), originalState ?? JSON.stringify(state));
    const runtime = fs.existsSync(profile.runtimeFile) ? fs.readFileSync(profile.runtimeFile) : null;
    if (runtime) privateWrite(path.join(archiveDirectory, 'runtime.json'), runtime);
    privateWrite(path.join(archiveDirectory, 'selection.json'), JSON.stringify({ owner: inspected.owner, oldPoolAddress: state.poolAddress,
      oldPositionAddress: state.positionAddress, oldStateFilePresent: originalState !== null,
      pool, positionAddress: selectedAddress, at: new Date().toISOString() }, null, 2));
    const fresh = { version: 1, poolAddress: pool.address, owner: inspected.owner, positionAddress: selectedAddress,
      phase: 'ready', nextSide: null, newPositionAddress: null, pending: null, consecutiveFailures: 0,
      pausedReason: null, walletFundingActivated: false };
    try {
      atomicWrite(config.envFile, changedSettings);
      journal.save(fresh);
      if (runtime) fs.unlinkSync(profile.runtimeFile);
    } catch {
      try {
        atomicWrite(config.envFile, originalSettings);
        if (originalState !== null) atomicWrite(config.stateFile, originalState);
        else if (fs.existsSync(config.stateFile)) fs.unlinkSync(config.stateFile);
        if (runtime) atomicWrite(profile.runtimeFile, runtime);
      }
      catch { refuse('The selection could not be restored completely. Keep the bot stopped and inspect its private archive.'); }
      refuse('The selection was not committed. Original settings and state were restored; no bot was started.');
    }
    return { selected: true, pool, positionAddress: selectedAddress, archiveDirectory, oneBinAssetPolicy: inspected.oneBinAssetPolicy };
  } finally { journal.unlock(); }
}
