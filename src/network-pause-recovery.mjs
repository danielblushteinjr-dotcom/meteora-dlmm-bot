import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { Journal } from './journal.mjs';
import { readPortfolio, portfolioFingerprint, portfolioFilePath, portfolioPositionConfig } from './portfolio-store.mjs';
import { normalizePoolDescriptor } from './pool-config.mjs';
import { hasOutstandingManualActive } from './manual-active-store.mjs';

const LEGACY_PAUSE = 'Repeated execution errors. Last error: fetch failed';
const LEGACY_SELECTION_PROMPT = 'Choose the pool and your manually opened position on the local page before starting management.';
const workerScript = fileURLToPath(new URL('./portfolio-bot.mjs', import.meta.url));
const fail = message => { throw new Error(message); };
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validSignature = value => { try { return typeof value === 'string' && bs58.decode(value).length === 64; } catch { return false; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
const directory = config => path.dirname(path.resolve(config.envFile));
const identity = input => {
  const pool = normalizePoolDescriptor(input);
  return JSON.stringify(['address', 'tokenX', 'tokenY', 'decimalsX', 'decimalsY', 'programX', 'programY'].map(key => pool[key]));
};

function bytes(file, { required = true, maximum = 4_000_000 } = {}) {
  if (!fs.existsSync(file)) {
    if (required) fail('The network-pause recovery evidence is incomplete. Inspect the saved profile.');
    return null;
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) fail('The network-pause recovery files are not supported ordinary files.');
  return fs.readFileSync(file);
}

function runtimeEvidence(config, portfolio) {
  const profile = directory(config);
  const runtimeFile = path.join(profile, 'runtime.json');
  const runtimeBytes = bytes(runtimeFile);
  const runtime = JSON.parse(runtimeBytes.toString('utf8'));
  if (runtime.owner !== config.ownerPublicKey || runtime.mode !== 'LIVE' || runtime.script !== workerScript ||
      runtime.portfolioFingerprint !== portfolioFingerprint(portfolio) ||
      !Number.isSafeInteger(runtime.processId) || runtime.processId < 1 || !validTime(runtime.startedAt) ||
      typeof runtime.stdoutLog !== 'string') fail('The stopped worker does not match the selected portfolio.');
  const logFile = path.resolve(runtime.stdoutLog);
  if (path.dirname(logFile) !== path.join(profile, 'logs') || !/^rebalance-[A-Za-z0-9.-]+\.stdout\.log$/.test(path.basename(logFile))) {
    fail('The network-pause log must remain in the private profile logs directory.');
  }
  const logBytes = bytes(logFile, { maximum: 16_000_000 });
  const events = logBytes.toString('utf8').split(/\r?\n/).filter(line => line.trim()).map(line => {
    const event = JSON.parse(line);
    if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.event !== 'string' || !validTime(event.at)) {
      fail('The network-pause log is incomplete or malformed.');
    }
    return event;
  });
  return { runtime, runtimeFile, runtimeBytes, logFile, logBytes, events };
}

function recoverable({ config, state, portfolio }, evidence) {
  if (!portfolio || portfolio.owner !== config.ownerPublicKey || portfolio.fundingPolicy !== 'positions_only' ||
      !portfolio.selections.some(selection => selection.positionAddress === config.positionAddress &&
        selection.pool.address === config.poolAddress && identity(selection.pool) === identity(config.pool)) ||
      state.owner !== config.ownerPublicKey || state.poolAddress !== config.poolAddress || state.positionAddress !== config.positionAddress ||
      state.phase !== 'ready' || state.pending != null || state.newPositionAddress != null || state.nextSide != null ||
      state.walletFundingActivated !== true || state.pausedReason !== LEGACY_PAUSE ||
      state.consecutiveFailures !== config.maxConsecutiveFailures || !Number.isSafeInteger(state.consecutiveFailures) ||
      state.consecutiveFailures < 1 || state.lastExecutionError?.message !== 'fetch failed' || !validTime(state.lastExecutionError.at) ||
      !validSignature(state.lastConfirmedSignature) || state.lastActiveFollow?.signature !== state.lastConfirmedSignature ||
      state.lastActiveFollow?.portfolioFingerprint !== portfolioFingerprint(portfolio) || !validTime(state.lastActiveFollow?.at) ||
      Date.parse(state.lastActiveFollow.at) >= Date.parse(state.lastExecutionError.at)) return false;
  if (state.lastFailure && (!validTime(state.lastFailure.at) || !validSignature(state.lastFailure.signature) ||
      Date.parse(state.lastFailure.at) >= Date.parse(state.lastActiveFollow.at))) return false;
  evidence ??= runtimeEvidence(config, portfolio);
  const targetEvents = evidence.events.filter(event => event.pool === config.poolAddress && event.position === config.positionAddress);
  const failures = targetEvents.filter(event => event.event === 'position_error').slice(-state.consecutiveFailures);
  if (failures.length !== state.consecutiveFailures || targetEvents.at(-1) !== failures.at(-1)) return false;
  if (Math.abs(Date.parse(failures.at(-1).at) - Date.parse(state.lastExecutionError.at)) > 1000) return false;
  let previous = Math.max(Date.parse(evidence.runtime.startedAt), Date.parse(state.lastActiveFollow.at));
  for (const [index, event] of failures.entries()) {
    if (event.message !== 'fetch failed' || Object.hasOwn(event, 'signature') || Object.hasOwn(event, 'pendingSignature') ||
        event.paused !== (index === failures.length - 1) || Date.parse(event.at) < previous) return false;
    previous = Date.parse(event.at);
  }
  return true;
}

/** Read-only eligibility. A legacy string alone never authorizes clearing a pause. */
export function canRecoverNetworkPause(options) {
  try { return recoverable(options); } catch { return false; }
}

function ready(state) {
  if (state.phase !== 'ready' || state.pending != null || state.newPositionAddress != null || state.nextSide != null) {
    fail('Resolve pending or staged operations before recovering a network pause.');
  }
}

/** The old selection prompt is historical once a verified portfolio is saved. */
export function networkRecoveryWalletReady(state) {
  return Boolean(state && state.phase === 'ready' && state.pending == null && state.newPositionAddress == null &&
    state.nextSide == null && (state.pausedReason == null || state.pausedReason === LEGACY_SELECTION_PROMPT));
}

function restoreBytes(file, original) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.recovery.tmp`;
  try { fs.writeFileSync(temporary, original, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

/** Called only by an explicit user Start. No key loading, signing or worker launch. */
export async function recoverNetworkPauses({ config, inspectSelection, verifyReserve, isAlive = alive,
  hasOutstandingManual = hasOutstandingManualActive } = {}) {
  if (typeof inspectSelection !== 'function' || typeof verifyReserve !== 'function' || typeof isAlive !== 'function') {
    throw new TypeError('Network-pause recovery requires fresh position and reserve verification.');
  }
  const profile = directory(config);
  if (path.dirname(path.resolve(config.stateFile)) !== profile || path.resolve(config.stopRequestFile) !== `${path.resolve(config.stateFile)}.stop`) {
    fail('Network-pause recovery requires the shared private wallet profile.');
  }
  const snapshots = new Map();
  const capture = (file, options) => { const value = bytes(file, options); snapshots.set(file, { value, options }); return value; };
  capture(config.envFile); capture(portfolioFilePath(config)); capture(config.stateFile);
  capture(path.join(profile, 'manual-active.json'), { required: false });
  const portfolio = readPortfolio(config);
  if (!portfolio) fail('Choose existing owned positions before recovering a network pause.');
  const fingerprint = portfolioFingerprint(portfolio);
  const root = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress);
  const walletState = root.load(); ready(walletState);
  if (!networkRecoveryWalletReady(walletState)) fail('The shared wallet journal needs review before recovery.');
  const entries = portfolio.selections.map(selection => {
    const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length, fundingPolicy: portfolio.fundingPolicy });
    capture(child.stateFile);
    const journal = new Journal(child.stateFile, child.ownerPublicKey, child.poolAddress);
    const state = journal.load(); ready(state);
    if (state.positionAddress !== selection.positionAddress) fail('The saved journal does not match the selected position.');
    return { config: child, journal, state };
  });
  const candidates = entries.filter(entry => Boolean(entry.state.pausedReason));
  if (!candidates.length) return { recovered: 0 };
  const evidence = runtimeEvidence(config, portfolio);
  snapshots.set(evidence.runtimeFile, { value: evidence.runtimeBytes });
  snapshots.set(evidence.logFile, { value: evidence.logBytes, options: { maximum: 16_000_000 } });
  if (candidates.some(entry => !recoverable({ ...entry, portfolio }, evidence))) {
    fail('This pause is not a verified temporary-network pause. Inspect the execution error before resuming.');
  }
  const ensureStopped = () => {
    if (fs.existsSync(config.stopRequestFile)) fail('Stop was requested. Network recovery was canceled.');
    if (isAlive(evidence.runtime.processId)) fail('Stop the existing worker before recovering its network pause.');
    if (hasOutstandingManual(config)) fail('Finish or cancel the outstanding manual request before recovery.');
  };
  ensureStopped();
  for (const entry of entries) {
    const inspected = await inspectSelection({ config: entry.config, pool: entry.config.poolAddress });
    if (inspected?.owner !== config.ownerPublicKey || identity(inspected.pool) !== identity(entry.config.pool) || !Array.isArray(inspected.positions)) {
      fail('Fresh pool ownership inspection did not match the saved selection.');
    }
    const position = inspected.positions.find(item => item.address === entry.config.positionAddress);
    if (!position || position.owner !== config.ownerPublicKey || position.poolAddress !== entry.config.poolAddress ||
        position.eligible !== true || position.hasLiquidity !== true ||
        ![config.ownerPublicKey, PublicKey.default.toBase58()].includes(position.feeOwner)) {
      fail('The selected position must still be supported, funded and owned by this wallet.');
    }
    ensureStopped();
  }
  await verifyReserve();
  ensureStopped();
  const locks = [];
  try {
    root.lock(); locks.push(root);
    for (const entry of entries) { entry.journal.lock(); locks.push(entry.journal); }
    ensureStopped();
    if (portfolioFingerprint(readPortfolio(config)) !== fingerprint) fail('The selected portfolio changed during network recovery.');
    for (const [file, snapshot] of snapshots) {
      const current = bytes(file, snapshot.options);
      if ((current === null) !== (snapshot.value === null) || (current && !current.equals(snapshot.value))) {
        fail('The saved profile changed during network recovery. Refresh before retrying.');
      }
    }
    if (!networkRecoveryWalletReady(root.load())) fail('The shared wallet journal changed before recovery.');
    for (const entry of entries) {
      const state = entry.journal.load(); ready(state);
      if (state.positionAddress !== entry.config.positionAddress || (state.pausedReason && !recoverable({ ...entry, state, portfolio }, evidence))) {
        fail('The selected journal changed before network recovery could commit.');
      }
    }
    const attempted = [];
    try {
      for (const entry of candidates) {
        attempted.push(entry);
        const recovered = { ...entry.state, pausedReason: null, consecutiveFailures: 0 };
        delete recovered.lastExecutionError;
        entry.journal.save(recovered);
      }
    } catch {
      try {
        for (const entry of attempted) {
          restoreBytes(entry.config.stateFile, snapshots.get(entry.config.stateFile).value);
          const temporary = `${entry.config.stateFile}.${process.pid}.tmp`;
          if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        }
      }
      catch { fail('Network recovery could not restore the prior journals. Keep trading stopped and inspect the saved files.'); }
      fail('Network recovery was not committed. The previous journals were restored.');
    }
    return { recovered: candidates.length };
  } finally { for (const journal of locks.reverse()) journal.unlock(); }
}
