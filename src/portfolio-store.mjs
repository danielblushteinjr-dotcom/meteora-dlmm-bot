import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { Journal } from './journal.mjs';
import { normalizePoolDescriptor, sideForAsset } from './pool-config.mjs';
import { inspectPoolSelection } from './pool-selection.mjs';
import { hasOutstandingManualActive } from './manual-active-store.mjs';
import { readPositionBins } from './position-bin-settings.mjs';

const fail = message => { throw new Error(message); };
const key = value => new PublicKey(value).toBase58();
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const profileDirectory = config => path.dirname(path.resolve(config.envFile));
// Preserve existing ordering for different pools, with a stable order for two
// independently managed positions sharing one pool.
const compareSelections = (left, right) => left.pool.address.localeCompare(right.pool.address) ||
  left.positionAddress.localeCompare(right.positionAddress);

export function portfolioFilePath(config) {
  const directory = profileDirectory(config);
  const file = path.resolve(config.portfolioFile || path.join(directory, 'portfolio.json'));
  if (path.dirname(file) !== directory || path.basename(file) !== 'portfolio.json') fail('The portfolio must stay in the private bot profile.');
  return file;
}

function normalizePortfolio(value, config) {
  if (!value || value.version !== 1 || value.owner !== key(config.ownerPublicKey) ||
      value.fundingPolicy !== 'positions_only' || !Array.isArray(value.selections) ||
      value.selections.length > 3 ||
      (value.selections.length === 0 ? value.emptyReason !== 'closed_positions' : value.emptyReason !== undefined)) fail('The saved portfolio is invalid or belongs to another wallet.');
  const selections = value.selections.map(item => ({ pool: normalizePoolDescriptor(item.pool), positionAddress: key(item.positionAddress) }));
  if (new Set(selections.map(item => item.positionAddress)).size !== selections.length) fail('Choose up to three distinct positions. A position may only be selected once.');
  if (value.selectionEpoch !== undefined && (typeof value.selectionEpoch !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.selectionEpoch))) fail('Invalid portfolio selection generation.');
  return { version: 1, owner: value.owner, fundingPolicy: 'positions_only',
    selections: selections.sort(compareSelections),
    ...(value.emptyReason === undefined ? {} : { emptyReason: value.emptyReason }),
    ...(value.selectionEpoch === undefined ? {} : { selectionEpoch: value.selectionEpoch }) };
}

export function readPortfolio(config) {
  const file = portfolioFilePath(config);
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) fail('The saved portfolio must be an ordinary private file.');
  return normalizePortfolio(JSON.parse(fs.readFileSync(file, 'utf8')), config);
}

export function portfolioFingerprint(portfolio) {
  if (!portfolio) return null;
  return createHash('sha256').update(JSON.stringify({ version: portfolio.version, owner: portfolio.owner,
    fundingPolicy: portfolio.fundingPolicy, selections: [...portfolio.selections].sort(compareSelections),
    ...(portfolio.selectionEpoch === undefined ? {} : { selectionEpoch: portfolio.selectionEpoch }) })).digest('hex');
}

export function portfolioPositionConfig(base, selection, { count = 1, fundingPolicy = 'positions_only' } = {}) {
  if (!Number.isInteger(count) || count < 1 || count > 3 || fundingPolicy !== 'positions_only') fail('Invalid selected portfolio policy.');
  const pool = normalizePoolDescriptor(selection.pool);
  const positionAddress = key(selection.positionAddress);
  const positionBins = readPositionBins(base, positionAddress);
  if (positionBins.poolAddress && positionBins.poolAddress !== pool.address) fail('Position bin settings belong to another pool.');
  const stateFile = path.join(profileDirectory(base), 'positions', positionAddress, 'state.json');
  let oneBinAssetPolicy = base.oneBinAssetPolicy || 'larger';
  if (oneBinAssetPolicy !== 'larger') {
    try { oneBinAssetPolicy = sideForAsset(oneBinAssetPolicy, pool); } catch { oneBinAssetPolicy = 'larger'; }
  }
  return { ...base, width: positionBins.bins, pool, poolAddress: pool.address, positionAddress, stateFile,
    stopRequestFile: base.stopRequestFile, portfolioFile: portfolioFilePath(base),
    startingSide: 'X', oneBinAssetPolicy, executionMode: 'rebalance', manageExistingOnly: true,
    bootstrapWhenMissing: false, useWalletFunds: true, twoSided: true, walletFundingLimit: 'positions_only',
    compoundThresholdUsdcMicro: base.compoundThresholdUsdcMicro ?? 10_000_000n };
}

function privateWrite(file, body) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function atomicWrite(file, body) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { privateWrite(temporary, body); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function ordinary(file, directory) {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== directory) fail('Portfolio files must be ordinary files in the private profile.');
}
function ready(state) {
  if (state.pending || state.phase !== 'ready' || state.newPositionAddress || state.nextSide) fail('Resolve all pending or staged transactions before changing selected pools.');
}
function lockMetadata(file, config, isAlive, allowStale = true) {
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!allowStale) fail('A strategy switch is busy or was interrupted. Inspect its lock before changing selected positions.');
    const prior = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (prior.owner !== config.ownerPublicKey || !Number.isSafeInteger(prior.pid) || prior.pid < 1 || isAlive(prior.pid)) fail('Position strategy settings are busy. Refresh before changing selected positions.');
    fs.unlinkSync(file); fd = fs.openSync(file, 'wx', 0o600);
  }
  const id = randomUUID();
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: config.ownerPublicKey, id }));
  return () => {
    fs.closeSync(fd);
    if (!fs.existsSync(file)) return;
    const held = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (held.pid === process.pid && held.owner === config.ownerPublicKey && held.id === id) fs.unlinkSync(file);
  };
}

/** Save only local selection metadata. No wallet-key loading or transaction execution. */
export async function savePortfolioSelection({ config, selections, fundingPolicy = 'positions_only',
  connection, inspectSelection = inspectPoolSelection, isAlive = alive } = {}) {
  if (fundingPolicy !== 'positions_only') fail('Only each position\'s own principal and fees may be used.');
  if (!Array.isArray(selections) || selections.length < 1 || selections.length > 3) fail('Choose one to three distinct positions.');
  const requested = selections.map(item => ({ poolAddress: key(item.poolAddress), positionAddress: key(item.positionAddress) }));
  if (new Set(requested.map(item => item.positionAddress)).size !== requested.length) fail('Choose up to three distinct positions. A position may only be selected once.');
  // Import at call time: mode readers themselves use this module for roster
  // identities, while only metadata saves need to rebind existing strategies.
  const [activeStore, edgeStore, strategyStore] = await Promise.all([
    import('./active-mode-store.mjs'), import('./edge-mode-store.mjs'), import('./strategy-mode-store.mjs'),
  ]);
  const directory = fs.realpathSync(profileDirectory(config));
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) fail('Portfolio state must be outside OneDrive.');
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    if (!process.env[name]) continue;
    const relative = path.relative(path.resolve(process.env[name]), directory);
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) fail('Portfolio state must be outside OneDrive.');
  }
  if (path.dirname(path.resolve(config.stateFile)) !== directory) fail('The wallet journal must share the private profile directory.');
  const file = portfolioFilePath(config);
  const runtimeFile = path.join(directory, 'runtime.json');
  for (const item of [config.envFile, config.stateFile, file, runtimeFile]) ordinary(item, directory);
  const ensureStopped = () => {
    if (!fs.existsSync(runtimeFile)) return;
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    if (Number.isInteger(runtime.processId) && runtime.processId > 0 && isAlive(runtime.processId)) fail('Stop the bot before changing selected pools.');
  };
  ensureStopped();
  if (hasOutstandingManualActive(config)) fail('Finish or cancel the outstanding manual rebalance before changing selected pools.');
  const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const originalSettings = fs.readFileSync(config.envFile, 'utf8');
  const originalWalletState = fs.existsSync(config.stateFile) ? fs.readFileSync(config.stateFile, 'utf8') : null;
  const rootJournal = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress);
  ready(rootJournal.load());
  const old = readPortfolio(config);
  const modeFiles = [activeStore.activeModesFile(config), edgeStore.edgeModesFile(config)];
  for (const target of [...modeFiles, strategyStore.strategyModeLockFile(config), ...modeFiles.map(file => `${file}.lock`)]) ordinary(target, directory);
  const modeBaselines = new Map(modeFiles.map(file => [file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null]));
  const previousActive = activeStore.readActiveModes(config), previousEdge = edgeStore.readEdgeModes(config);
  const verified = [];
  const inspections = new Map();
  for (const item of requested) {
    let inspected = inspections.get(item.poolAddress);
    if (!inspected) {
      inspected = await inspectSelection({ config, pool: item.poolAddress, connection });
      inspections.set(item.poolAddress, inspected);
    }
    if (inspected.owner !== config.ownerPublicKey || inspected.pool.address !== item.poolAddress) fail('Pool ownership inspection did not match the configured wallet.');
    const position = inspected.positions.find(position => position.address === item.positionAddress);
    if (!position?.eligible || position.owner !== config.ownerPublicKey || position.poolAddress !== item.poolAddress || position.hasLiquidity !== true) {
      fail(position?.reason || 'Choose a supported funded position owned by this wallet.');
    }
    verified.push({ pool: inspected.pool, positionAddress: item.positionAddress });
  }
  const portfolio = normalizePortfolio({ version: 1, owner: config.ownerPublicKey, fundingPolicy, selections: verified,
    selectionEpoch: randomUUID() }, config);
  const journals = [];
  const releaseMetadata = [];
  const changes = [];
  rootJournal.lock();
  try {
    ensureStopped(); ready(rootJournal.load());
    if (hasOutstandingManualActive(config)) fail('A manual rebalance was requested during inspection. Finish it before changing selected pools.');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const currentWalletState = fs.existsSync(config.stateFile) ? fs.readFileSync(config.stateFile, 'utf8') : null;
    if (current !== original || currentWalletState !== originalWalletState || fs.readFileSync(config.envFile, 'utf8') !== originalSettings) {
      fail('The profile changed during inspection. Refresh positions before saving.');
    }
    const tracked = new Map([...(old?.selections || []), ...portfolio.selections].map(item => [item.positionAddress, item]));
    const positionsDirectory = path.join(directory, 'positions');
    if (fs.existsSync(positionsDirectory) && (!fs.lstatSync(positionsDirectory).isDirectory() || fs.lstatSync(positionsDirectory).isSymbolicLink())) fail('The position journal directory is not safe.');
    for (const selection of tracked.values()) {
      const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length, fundingPolicy });
      const childDirectory = path.dirname(child.stateFile);
      if (fs.existsSync(childDirectory) && (!fs.lstatSync(childDirectory).isDirectory() || fs.lstatSync(childDirectory).isSymbolicLink())) fail('The position profile directory is not safe.');
      ordinary(child.stateFile, childDirectory);
      const journal = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress);
      journal.lock(); journals.push(journal);
      const exists = fs.existsSync(child.stateFile);
      const state = journal.load(); ready(state);
      if (state.positionAddress && state.positionAddress !== selection.positionAddress) fail('A selected journal tracks another position.');
      if (!portfolio.selections.some(item => item.positionAddress === selection.positionAddress)) continue;
      changes.push({ file: child.stateFile, before: exists ? fs.readFileSync(child.stateFile, 'utf8') : null,
        state: exists ? state : { version: 1, owner: config.ownerPublicKey, poolAddress: child.poolAddress,
          positionAddress: child.positionAddress, phase: 'ready', nextSide: null, newPositionAddress: null, pending: null,
          consecutiveFailures: 0, pausedReason: null, walletFundingActivated: false }, journal });
    }
    releaseMetadata.push(lockMetadata(strategyStore.strategyModeLockFile(config), config, isAlive, false));
    for (const target of modeFiles) releaseMetadata.push(lockMetadata(`${target}.lock`, config, isAlive));
    for (const [target, before] of modeBaselines) {
      if ((fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null) !== before) fail('Position strategy settings changed during inspection. Refresh before saving.');
    }
    ensureStopped();
    if (hasOutstandingManualActive(config)) fail('A manual rebalance was requested during inspection. Finish it before changing selected positions.');
    const retained = new Set(portfolio.selections.filter(selected => old?.selections.some(previous =>
      previous.positionAddress === selected.positionAddress && previous.pool.address === selected.pool.address)).map(selected => selected.positionAddress));
    const nextFingerprint = portfolioFingerprint(portfolio), now = Date.now();
    const edgeByPosition = new Map(previousEdge.modes.map(mode => [mode.positionAddress, mode]));
    const rebindModes = (target, effective, active = false) => {
      const before = modeBaselines.get(target);
      const data = before === null ? { version: 1, owner: config.ownerPublicKey, modes: [] } : JSON.parse(before);
      const replacements = effective.modes.filter(mode => retained.has(mode.positionAddress)).map(mode => {
        const revision = mode.revision + 1;
        if (!Number.isSafeInteger(revision)) fail('Position strategy revision limit reached.');
        return { ...mode, id: randomUUID(), revision, enabled: active && edgeByPosition.get(mode.positionAddress)?.enabled ? false : mode.enabled,
          portfolioFingerprint: nextFingerprint, updatedAtMs: now };
      });
      const replaced = new Set(replacements.map(mode => mode.positionAddress));
      data.modes = [...data.modes.filter(mode => !replaced.has(mode.positionAddress)), ...replacements];
      if (data.modes.length > 1000) fail('Position strategy history is full. Preserve it before changing selected positions.');
      return { file: target, before, body: JSON.stringify(data, null, 2) + '\n' };
    };
    const modeChanges = retained.size ? [rebindModes(modeFiles[0], previousActive, true), rebindModes(modeFiles[1], previousEdge)] : [];
    const archiveRoot = path.join(directory, 'portfolio-selections');
    if (fs.existsSync(archiveRoot) && (!fs.lstatSync(archiveRoot).isDirectory() || fs.lstatSync(archiveRoot).isSymbolicLink())) fail('The portfolio archive directory is not safe.');
    const archive = path.join(archiveRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    privateWrite(path.join(archive, 'selection.json'), JSON.stringify({ previous: old, selected: portfolio }, null, 2));
    if (original !== null) privateWrite(path.join(archive, 'portfolio.json'), original);
    privateWrite(path.join(archive, 'wallet-state.json'), JSON.stringify(rootJournal.load(), null, 2));
    for (const [target, before] of modeBaselines) if (before !== null) privateWrite(path.join(archive, path.basename(target)), before);
    for (const change of changes) if (change.before !== null) privateWrite(path.join(archive, `${path.basename(path.dirname(change.file))}.json`), change.before);
    try {
      for (const change of changes) if (change.before === null) change.journal.save(change.state);
      for (const change of modeChanges) atomicWrite(change.file, change.body);
      atomicWrite(file, JSON.stringify(portfolio, null, 2) + '\n');
    } catch {
      try {
        for (const change of changes) {
          if (change.before === null) { if (fs.existsSync(change.file)) fs.unlinkSync(change.file); }
          else atomicWrite(change.file, change.before);
        }
        for (const change of modeChanges) {
          if (change.before === null) { if (fs.existsSync(change.file)) fs.unlinkSync(change.file); }
          else atomicWrite(change.file, change.before);
        }
        if (original === null) { if (fs.existsSync(file)) fs.unlinkSync(file); } else atomicWrite(file, original);
      } catch { fail('The selection could not be restored completely. Keep trading off and inspect its private archive.'); }
      fail('The portfolio selection was not committed. Previous local state was restored; no trading started.');
    }
    return { selected: true, portfolio };
  } finally {
    for (const release of releaseMetadata.reverse()) release();
    for (const journal of journals.reverse()) journal.unlock(); rootJournal.unlock();
  }
}
