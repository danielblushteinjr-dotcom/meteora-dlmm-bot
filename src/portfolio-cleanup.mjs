import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { Journal } from './journal.mjs';
import { readPortfolio, portfolioFilePath, portfolioFingerprint, portfolioPositionConfig } from './portfolio-store.mjs';
import { readActiveModes, activeModesFile } from './active-mode-store.mjs';
import { readEdgeModes, edgeModesFile } from './edge-mode-store.mjs';
import { hasOutstandingManualActive, manualActiveFile } from './manual-active-store.mjs';

const fail = message => { throw new Error(message); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
function ordinary(file, directory) {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== directory) fail('Closed-position cleanup requires ordinary private profile files.');
}
function safeDirectory(directory) {
  if (fs.existsSync(directory) && (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())) fail('Closed-position cleanup requires ordinary private profile directories.');
}
function ready(state) {
  if (state.pending || state.phase !== 'ready' || state.newPositionAddress || state.nextSide) fail('Resolve pending or staged transactions before removing closed positions.');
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
function metadataLock(file, config, isAlive) {
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const prior = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (prior.owner !== config.ownerPublicKey || !Number.isSafeInteger(prior.pid) || prior.pid < 1 || isAlive(prior.pid)) fail('Position settings are busy; refresh before removing closed positions.');
    fs.unlinkSync(file); fd = fs.openSync(file, 'wx', 0o600);
  }
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: config.ownerPublicKey }));
  return () => {
    fs.closeSync(fd);
    if (!fs.existsSync(file)) return;
    const held = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (held.pid === process.pid && held.owner === config.ownerPublicKey) fs.unlinkSync(file);
  };
}

/** Local metadata cleanup only. A complete owned scan alone never proves closure. */
export async function pruneClosedPortfolioSelections({ config, connection, discovery, isAlive = alive, now = Date.now() } = {}) {
  if (discovery?.complete !== true || discovery.owner !== config.ownerPublicKey || !Array.isArray(discovery.positions)) fail('Closed-position cleanup requires a complete scan of the configured wallet.');
  if (!Number.isSafeInteger(now) || now <= 0) fail('Invalid closed-position cleanup timestamp.');
  const directory = fs.realpathSync(path.dirname(path.resolve(config.envFile)));
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) fail('Portfolio state must be outside OneDrive.');
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    if (!process.env[name]) continue;
    const relative = path.relative(path.resolve(process.env[name]), directory);
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) fail('Portfolio state must be outside OneDrive.');
  }
  if (path.dirname(path.resolve(config.stateFile)) !== directory) fail('The wallet journal must share the private profile directory.');
  const file = portfolioFilePath(config), runtimeFile = path.join(directory, 'runtime.json');
  for (const item of [file, runtimeFile, config.envFile, config.stateFile, activeModesFile(config), edgeModesFile(config), manualActiveFile(config)]) ordinary(item, directory);
  const ensureStopped = () => {
    const runtime = read(runtimeFile);
    if (runtime !== null) {
      const record = JSON.parse(runtime);
      if (!record || typeof record !== 'object' || Array.isArray(record) ||
          (record.processId !== undefined && (!Number.isSafeInteger(record.processId) || record.processId < 1))) fail('Worker runtime metadata is invalid.');
      if (record.processId && isAlive(record.processId)) fail('Stop the bot before removing closed positions.');
    }
    if (hasOutstandingManualActive(config)) fail('Resolve the outstanding manual rebalance before removing closed positions.');
  };
  ensureStopped();
  const portfolio = readPortfolio(config);
  if (!portfolio || portfolio.selections.length === 0) return { changed: false, removed: [], portfolio };
  const rootJournal = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress);
  ready(rootJournal.load());
  safeDirectory(path.join(directory, 'positions'));
  const children = portfolio.selections.map(selection => {
    const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length });
    const childDirectory = path.dirname(child.stateFile); safeDirectory(childDirectory); ordinary(child.stateFile, childDirectory);
    const journal = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress), state = journal.load(); ready(state);
    if (state.positionAddress && state.positionAddress !== selection.positionAddress) fail('A selected journal tracks another position.');
    return journal;
  });
  const watched = [file, config.envFile, config.stateFile, runtimeFile, manualActiveFile(config), activeModesFile(config), edgeModesFile(config), ...children.map(journal => journal.file)];
  const baseline = new Map(watched.map(item => [item, read(item)]));
  const discovered = new Set(discovery.positions.map(position => new PublicKey(position.address).toBase58()));
  const candidates = portfolio.selections.filter(selection => !discovered.has(selection.positionAddress));
  const absent = [];
  for (const selection of candidates) {
    if (typeof connection?.getAccountInfoAndContext !== 'function') fail('Finalized account verification is required before removing a closed position.');
    const proof = await connection.getAccountInfoAndContext(new PublicKey(selection.positionAddress), { commitment: 'finalized' });
    if (!proof?.context || !Number.isSafeInteger(proof.context.slot) || proof.context.slot < 0 || !Object.hasOwn(proof, 'value')) fail('Finalized position-account verification was incomplete.');
    if (proof.value === null) absent.push({ selection, slot: proof.context.slot });
    else if (!proof.value || typeof proof.value !== 'object') fail('Finalized position-account verification was incomplete.');
  }
  if (absent.length === 0) return { changed: false, removed: [], portfolio };
  const releases = [], journals = [];
  try {
    rootJournal.lock(); journals.push(rootJournal);
    for (const child of children) { child.lock(); journals.push(child); }
    for (const item of [manualActiveFile(config), activeModesFile(config), edgeModesFile(config)]) {
      ordinary(`${item}.lock`, directory); releases.push(metadataLock(`${item}.lock`, config, isAlive));
    }
    ensureStopped(); ready(rootJournal.load());
    for (const child of children) ready(child.load());
    for (const [item, before] of baseline) if (read(item) !== before) fail('The profile changed during closure verification. Refresh positions again.');
    const removed = absent.map(({ selection }) => ({ positionAddress: selection.positionAddress, poolAddress: selection.pool.address }));
    const removedIds = new Set(removed.map(item => item.positionAddress));
    const remaining = portfolio.selections.filter(selection => !removedIds.has(selection.positionAddress));
    const next = { version: 1, owner: portfolio.owner, fundingPolicy: 'positions_only', selections: remaining,
      selectionEpoch: randomUUID(), ...(remaining.length ? {} : { emptyReason: 'closed_positions' }) };
    const fingerprint = portfolioFingerprint(next);
    const rebindModes = (storeFile, effective) => {
      const data = baseline.get(storeFile) === null ? { version: 1, owner: config.ownerPublicKey, modes: [] } : JSON.parse(baseline.get(storeFile));
      const replacements = effective.modes.filter(mode => !removedIds.has(mode.positionAddress)).map(mode => {
        const revision = mode.revision + 1;
        if (!Number.isSafeInteger(revision)) fail('Position strategy revision limit reached.');
        return { ...mode, revision, portfolioFingerprint: fingerprint, updatedAtMs: now };
      });
      const replacementIds = new Set(replacements.map(mode => mode.positionAddress));
      data.modes = [...data.modes.filter(mode => !replacementIds.has(mode.positionAddress)), ...replacements];
      if (data.modes.length > 1000) fail('Position strategy history is full. Preserve it before removing closed positions.');
      return JSON.stringify(data, null, 2) + '\n';
    };
    const active = readActiveModes(config), edge = readEdgeModes(config);
    const writes = remaining.length ? [
      [activeModesFile(config), rebindModes(activeModesFile(config), active)],
      [edgeModesFile(config), rebindModes(edgeModesFile(config), edge)],
    ] : [];
    writes.push([file, JSON.stringify(next, null, 2) + '\n']);
    const archiveRoot = path.join(directory, 'portfolio-selections'); safeDirectory(archiveRoot);
    const archive = path.join(archiveRoot, `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`);
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    privateWrite(path.join(archive, 'closed-position-cleanup.json'), JSON.stringify({ previous: portfolio, selected: next,
      removed: absent.map(({ selection, slot }) => ({ positionAddress: selection.positionAddress, poolAddress: selection.pool.address, finalizedSlot: slot })) }, null, 2));
    for (const item of [file, config.stateFile, activeModesFile(config), edgeModesFile(config)]) {
      const before = baseline.get(item); if (before !== null) privateWrite(path.join(archive, path.basename(item)), before);
    }
    try { for (const [item, body] of writes) atomicWrite(item, body); }
    catch {
      try {
        for (const [item] of writes) {
          const before = baseline.get(item);
          if (before === null) { if (fs.existsSync(item)) fs.unlinkSync(item); }
          else atomicWrite(item, before);
        }
      } catch { fail('Closed-position cleanup could not restore its metadata completely. Keep trading off and inspect the private archive.'); }
      fail('Closed-position cleanup was not committed. Previous metadata was restored; no trading started.');
    }
    return { changed: true, removed, portfolio: readPortfolio(config) };
  } finally {
    for (const release of releases.reverse()) release();
    for (const journal of journals.reverse()) journal.unlock();
  }
}
