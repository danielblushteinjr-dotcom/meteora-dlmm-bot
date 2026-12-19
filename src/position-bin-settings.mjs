import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { isBinWidth } from './bin-widths.mjs';

const fail = message => { throw new Error(message); };
const key = value => new PublicKey(value).toBase58();
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const positionBinSettingsFile = config => path.join(path.dirname(path.resolve(config.envFile)), 'position-settings.json');

function ordinary(file, directory) {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== directory) fail('Position settings require ordinary files in the private profile.');
}
function load(config) {
  const file = positionBinSettingsFile(config);
  if (!fs.existsSync(file)) return { version: 1, owner: config.ownerPublicKey, positions: [] };
  ordinary(file, fs.realpathSync(path.dirname(file)));
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version !== 1 || data.owner !== config.ownerPublicKey || !Array.isArray(data.positions) || data.positions.length > 1000) fail('Position settings are invalid or belong to another wallet.');
  const seen = new Set();
  for (const item of data.positions) {
    if (!item || key(item.positionAddress) !== item.positionAddress || key(item.poolAddress) !== item.poolAddress ||
        !isBinWidth(item.bins) || !Number.isSafeInteger(item.revision) || item.revision < 1 ||
        !Number.isSafeInteger(item.updatedAtMs) || item.updatedAtMs < 0 || seen.has(item.positionAddress)) fail('Position bin settings contain invalid or duplicate entries.');
    seen.add(item.positionAddress);
  }
  return data;
}

/** A legacy position keeps its existing default until its own bins are saved. */
export function readPositionBins(config, positionAddress) {
  const saved = load(config).positions.find(item => item.positionAddress === positionAddress);
  return saved ? { bins: saved.bins, revision: saved.revision, poolAddress: saved.poolAddress }
    : { bins: config.width, revision: 0 };
}

/** Local settings only. Serializes against the shared wallet and all LP journals. */
export async function savePositionBins({ config, positionAddress, bins, expectedRevision, isAlive = alive, now = Date.now() } = {}) {
  if (!isBinWidth(bins)) fail('Choose 1 through 5 bins, or 10 through 100 in steps of five.');
  positionAddress = key(positionAddress);
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) fail('Refresh the current position settings before saving.');
  if (!Number.isSafeInteger(now) || now < 0) fail('Invalid position-settings timestamp.');
  const [{ readPortfolio, portfolioFingerprint, portfolioPositionConfig }, { Journal }, { hasOutstandingManualActive }, { getEdgeMode }] = await Promise.all([
    import('./portfolio-store.mjs'), import('./journal.mjs'), import('./manual-active-store.mjs'), import('./edge-mode-store.mjs'),
  ]);
  const directory = fs.realpathSync(path.dirname(path.resolve(config.envFile)));
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) fail('Position settings must stay outside OneDrive.');
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    if (!process.env[name]) continue;
    const relative = path.relative(path.resolve(process.env[name]), directory);
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) fail('Position settings must stay outside OneDrive.');
  }
  if (path.dirname(path.resolve(config.stateFile)) !== directory) fail('Wallet and position settings must share the private profile.');
  const file = positionBinSettingsFile(config), runtimeFile = path.join(directory, 'runtime.json');
  for (const target of [file, runtimeFile, config.envFile, config.stateFile]) ordinary(target, directory);
  const ensureStopped = () => {
    if (fs.existsSync(runtimeFile)) {
      const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
      if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime) ||
          (runtime.processId !== undefined && (!Number.isSafeInteger(runtime.processId) || runtime.processId < 1))) fail('The worker runtime needs inspection.');
      if (runtime.processId && isAlive(runtime.processId)) fail('Stop the bot before changing a position’s bins.');
    }
    if (hasOutstandingManualActive(config)) fail('Resolve the manual rebalance before changing a position’s bins.');
  };
  const ready = state => {
    if (state.pending || state.phase !== 'ready' || state.newPositionAddress || state.nextSide) fail('Resolve pending or staged operations before changing position bins.');
  };
  ensureStopped();
  const portfolio = readPortfolio(config), fingerprint = portfolioFingerprint(portfolio);
  const selection = portfolio?.selections.find(item => item.positionAddress === positionAddress);
  if (!selection) fail('Select and save this position before changing its bins.');
  if (getEdgeMode(config, positionAddress)?.enabled) fail('This position uses Edge-range bins. Change its Edge-range setting instead.');
  const baseline = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const root = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress);
  const journals = [];
  try {
    root.lock();
    ensureStopped(); ready(root.load());
    if (portfolioFingerprint(readPortfolio(config)) !== fingerprint) fail('The selected positions changed. Refresh before saving bins.');
    for (const selected of portfolio.selections) {
      const child = portfolioPositionConfig(config, selected, { count: portfolio.selections.length });
      const childDirectory = path.dirname(child.stateFile);
      if (fs.existsSync(childDirectory) && (!fs.lstatSync(childDirectory).isDirectory() || fs.lstatSync(childDirectory).isSymbolicLink())) fail('The position profile directory is not safe.');
      ordinary(child.stateFile, childDirectory);
      const journal = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress);
      journal.lock(); journals.push(journal);
      const state = journal.load(); ready(state);
      if (state.positionAddress !== selected.positionAddress) fail('A selected journal tracks another position.');
    }
    ensureStopped();
    if ((fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null) !== baseline) fail('Position bin settings changed. Refresh before saving.');
    if (getEdgeMode(config, positionAddress)?.enabled) fail('This position uses Edge-range bins. Change its Edge-range setting instead.');
    const data = load(config), previous = readPositionBins(config, positionAddress);
    if (previous.poolAddress && previous.poolAddress !== selection.pool.address) fail('Position bin settings belong to another pool.');
    if (expectedRevision !== undefined && expectedRevision !== previous.revision) fail('Position bin settings changed. Refresh before saving.');
    const revision = previous.revision + 1;
    if (!Number.isSafeInteger(revision)) fail('Position bin revision limit reached.');
    const entry = { positionAddress, poolAddress: selection.pool.address, bins, revision, updatedAtMs: now };
    data.positions = [...data.positions.filter(item => item.positionAddress !== positionAddress), entry];
    if (data.positions.length > 1000) fail('Position settings history is full. Preserve it before adding more positions.');
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, file);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    return entry;
  } finally { for (const journal of journals.reverse()) journal.unlock(); root.unlock(); }
}
