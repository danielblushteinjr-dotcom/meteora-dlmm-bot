import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { createConnection } from './bot.mjs';
import { createMeteoraAdapter, DLMM_PROGRAM_ID } from './meteora.mjs';
import { Journal } from './journal.mjs';
import { POOL } from './config.mjs';
import { RpcRateLimitError, isRpcRateLimitError } from './rpc.mjs';

export const MISSING_POSITION_PAUSE_REASON = 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.';

class RecoveryError extends Error {}
const refuse = message => { throw new RecoveryError(message); };
const publicText = value => value?.toBase58 ? value.toBase58() : String(value);

function requireEligible(state, config, owner) {
  if (config.poolAddress && config.poolAddress !== POOL.address) refuse('For this pool, create a position manually and select it on the local page.');
  if (!config.manageExistingOnly || !config.useWalletFunds || !config.twoSided || config.executionMode !== 'rebalance') {
    refuse('Closed-position restart requires the existing native wallet-funded strategy.');
  }
  if (state.owner !== owner || state.poolAddress !== POOL.address || state.version !== 1 ||
      state.pausedReason !== MISSING_POSITION_PAUSE_REASON || state.phase !== 'ready' ||
      state.pending !== null || state.newPositionAddress != null || !state.positionAddress || state.nextSide != null) {
    refuse('The journal is not a paused, fully resolved missing-position state. Nothing was changed.');
  }
  if (config.positionAddress && config.positionAddress !== state.positionAddress) refuse('The selected and tracked positions do not match. Nothing was changed.');
  try { new PublicKey(state.positionAddress); } catch { refuse('The tracked position address is invalid.'); }
}

function privateProfile(config) {
  const directory = fs.realpathSync(path.dirname(path.resolve(config.envFile)));
  if (fs.realpathSync(path.dirname(path.resolve(config.stateFile))) !== directory) {
    refuse('State and settings must share the same private profile directory for recovery.');
  }
  const outsideOneDrive = target => {
    if (path.resolve(target).split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) return false;
    return ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'].every(name => {
      if (!process.env[name]) return true;
      const relative = path.relative(path.resolve(process.env[name]), path.resolve(target));
      return relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative);
    });
  };
  if (!outsideOneDrive(directory)) refuse('Recovery archives must be stored outside OneDrive.');
  const runtimeFile = path.join(directory, 'runtime.json');
  for (const file of [config.envFile, config.stateFile, ...(fs.existsSync(runtimeFile) ? [runtimeFile] : [])]) {
    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== directory) {
      refuse('Recovery requires ordinary files in the private profile directory.');
    }
  }
  const archiveRoot = path.join(directory, 'closed-position-restarts');
  if (fs.existsSync(archiveRoot) && (!fs.lstatSync(archiveRoot).isDirectory() || fs.lstatSync(archiveRoot).isSymbolicLink() ||
      !outsideOneDrive(fs.realpathSync(archiveRoot)))) refuse('The private archive directory is not safe to use.');
  return { directory, runtimeFile, archiveRoot };
}

function absentAt(response, minimumSlot = 0) {
  return response && Object.hasOwn(response, 'value') && response.value === null &&
    Number.isSafeInteger(response.context?.slot) && response.context.slot >= minimumSlot;
}

function accountKeys(transaction) {
  const message = transaction.transaction?.message;
  const entries = message?.accountKeys ?? message?.staticAccountKeys;
  if (!Array.isArray(entries)) refuse('The closure transaction account list could not be verified.');
  const required = message.header?.numRequiredSignatures;
  const result = entries.map((entry, index) => ({ address: publicText(entry.pubkey ?? entry),
    signer: typeof entry.signer === 'boolean' ? entry.signer : Number.isSafeInteger(required) && index < required }));
  for (const entry of [...(transaction.meta?.loadedAddresses?.writable ?? []), ...(transaction.meta?.loadedAddresses?.readonly ?? [])]) {
    result.push({ address: publicText(entry), signer: false });
  }
  return result;
}

function hasDlmmCloseLog(logs) {
  if (!Array.isArray(logs)) return false;
  const stack = [];
  for (const line of logs) {
    if (typeof line !== 'string') continue;
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]+) invoke \[\d+\]$/.exec(line);
    if (invoke) { stack.push(invoke[1]); continue; }
    if (line === 'Program log: Instruction: ClosePositionIfEmpty' && stack.at(-1) === DLMM_PROGRAM_ID) return true;
    const end = /^Program ([1-9A-HJ-NP-Za-km-z]+) (?:success|failed:)/.exec(line);
    if (end) {
      const index = stack.lastIndexOf(end[1]);
      if (index >= 0) stack.length = index;
    }
  }
  return false;
}

async function verifyClosure(connection, adapter, owner, positionAddress) {
  const position = new PublicKey(positionAddress);
  if (!absentAt(await connection.getAccountInfoAndContext(position, { commitment: 'confirmed' }))) {
    refuse('The tracked position still exists or its absence could not be verified. Nothing was changed.');
  }
  const signatures = await connection.getSignaturesForAddress(position, { limit: 20 }, 'confirmed');
  if (!Array.isArray(signatures)) refuse('Position history could not be verified.');
  const latest = signatures.find(entry => entry.err === null);
  if (!latest || !['confirmed', 'finalized'].includes(latest.confirmationStatus) ||
      typeof latest.signature !== 'string' || !Number.isSafeInteger(latest.slot) || latest.slot < 0) {
    refuse('No confirmed successful closure could be verified. Nothing was changed.');
  }
  const readTransaction = typeof connection.getParsedTransaction === 'function'
    ? connection.getParsedTransaction.bind(connection) : connection.getTransaction.bind(connection);
  const transaction = await readTransaction(latest.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (!transaction || transaction.slot !== latest.slot || transaction.meta?.err !== null ||
      transaction.transaction?.signatures?.[0] !== latest.signature) refuse('The latest successful position transaction could not be verified.');
  const keys = accountKeys(transaction);
  if (!keys.some(key => key.address === owner && key.signer) || !keys.some(key => key.address === positionAddress) ||
      !keys.some(key => key.address === DLMM_PROGRAM_ID) || !hasDlmmCloseLog(transaction.meta.logMessages)) {
    refuse('The latest transaction does not prove an owner-signed Meteora position closure. Nothing was changed.');
  }
  const snapshot = await adapter.refresh({ positionAddress: null, discover: true });
  if (snapshot?.poolAddress !== POOL.address || !Array.isArray(snapshot.positions) || snapshot.positions.length !== 0) {
    refuse('An existing pool position was found or position discovery was incomplete. Nothing was changed.');
  }
  const finalAbsence = await connection.getAccountInfoAndContext(position, { commitment: 'confirmed', minContextSlot: latest.slot });
  if (!absentAt(finalAbsence, latest.slot)) refuse('Fresh position absence at or after the closure slot could not be verified. Nothing was changed.');
  return { signature: latest.signature, slot: latest.slot, verifiedAt: new Date().toISOString() };
}

function updatedSettings(text) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  let body = text.slice(bom.length);
  for (const [key, value] of [['BOT_POSITION_ADDRESS', ''], ['BOT_BOOTSTRAP_NEW_POSITION', 'true']]) {
    const pattern = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=)[^\\r\\n]*`, 'gm');
    if (pattern.test(body)) body = body.replace(pattern, (_, prefix) => prefix + value);
    else body += (body && !body.endsWith('\n') ? newline : '') + key + '=' + value + newline;
  }
  return bom + body;
}

function writePrivate(file, contents) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, contents); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(file, contents) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { writePrivate(temporary, contents); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

/** Prepare metadata only, after an explicit user Start New request. Never starts or signs. */
export async function prepareClosedPositionRestart({ config, connection, adapter, journal }) {
  const owner = new PublicKey(config.ownerPublicKey).toBase58();
  journal ??= new Journal(config.stateFile, owner, config.poolAddress);
  const state = journal.load();
  requireEligible(state, config, owner);
  const profile = privateProfile(config);
  if (process.env.BOT_POSITION_ADDRESS || (process.env.BOT_BOOTSTRAP_NEW_POSITION !== undefined && process.env.BOT_BOOTSTRAP_NEW_POSITION !== 'true')) {
    refuse('Remove conflicting process-environment position/startup overrides before preparing a new position.');
  }
  const originalState = fs.readFileSync(config.stateFile, 'utf8');
  const originalSettings = fs.readFileSync(config.envFile, 'utf8');
  let closure;
  try {
    connection ??= createConnection(config);
    adapter ??= await createMeteoraAdapter({ connection, owner: new PublicKey(owner), config });
    closure = await verifyClosure(connection, adapter, owner, state.positionAddress);
  } catch (error) {
    if (error instanceof RecoveryError || error instanceof RpcRateLimitError) throw error;
    if (isRpcRateLimitError(error)) throw new RpcRateLimitError(Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : 10000);
    refuse('Public-chain closure verification failed. Nothing was changed; retry after the connection is available.');
  }
  journal.lock();
  try {
    const current = journal.load();
    requireEligible(current, config, owner);
    if (JSON.stringify(current) !== JSON.stringify(state) || fs.readFileSync(config.stateFile, 'utf8') !== originalState ||
        fs.readFileSync(config.envFile, 'utf8') !== originalSettings) refuse('The profile changed during closure verification. Nothing was changed.');
    const archiveDirectory = path.join(profile.archiveRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
    fs.mkdirSync(archiveDirectory, { recursive: true, mode: 0o700 });
    writePrivate(path.join(archiveDirectory, 'state.json'), originalState);
    writePrivate(path.join(archiveDirectory, 'bot.env'), originalSettings);
    if (fs.existsSync(profile.runtimeFile)) writePrivate(path.join(archiveDirectory, 'runtime.json'), fs.readFileSync(profile.runtimeFile));
    writePrivate(path.join(archiveDirectory, 'closure.json'), JSON.stringify({ owner, poolAddress: POOL.address,
      closedPositionAddress: state.positionAddress, ...closure }, null, 2));
    const fresh = { version: 1, poolAddress: POOL.address, owner, positionAddress: null,
      phase: 'ready', nextSide: null, newPositionAddress: null, pending: null, consecutiveFailures: 0,
      pausedReason: null, walletFundingActivated: false,
      closedPositionRestart: { positionAddress: state.positionAddress, ...closure, archiveDirectory } };
    try {
      atomicWrite(config.envFile, updatedSettings(originalSettings));
      journal.save(fresh);
    } catch {
      try { atomicWrite(config.envFile, originalSettings); atomicWrite(config.stateFile, originalState); }
      catch { refuse('Profile recovery could not be restored completely. Keep the bot stopped and inspect its private archive.'); }
      refuse('Profile recovery could not be committed. Original settings and state were restored; no bot was started.');
    }
    return { restarted: true, archiveDirectory, closedPositionAddress: state.positionAddress,
      closureSignature: closure.signature, closureSlot: closure.slot };
  } finally { journal.unlock(); }
}
