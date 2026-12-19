import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { Journal } from './journal.mjs';
import { readPortfolio, portfolioFilePath, portfolioFingerprint, portfolioPositionConfig } from './portfolio-store.mjs';

const fail = message => { throw new Error(message); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const key = value => new PublicKey(value).toBase58();
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const ACTIVE_EQUAL_POLICY = { strategyVersion: 8, distribution: 'spot', activeConversionPolicy: 'recycled-only',
  movement: 'bin-recycle', targetPolicy: 'one-bin-step', feeDistribution: 'spot',
  feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' };
export function activeModesFile(config) { return path.join(path.dirname(path.resolve(config.envFile)), 'active-mode.json'); }

function load(config) {
  const file = activeModesFile(config);
  if (!fs.existsSync(file)) return { version: 1, owner: config.ownerPublicKey, modes: [] };
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_000_000) fail('Active-bin mode settings must be an ordinary private file.');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version !== 1 || data.owner !== config.ownerPublicKey || !Array.isArray(data.modes) || data.modes.length > 1000) fail('Active-bin settings belong to another wallet or have invalid metadata.');
  const seen = new Set();
  for (const mode of data.modes) {
    if (!mode || !uuid(mode.id) || mode.owner !== data.owner || typeof mode.enabled !== 'boolean' || mode.placement !== 'active-range' ||
        !Number.isSafeInteger(mode.revision) || mode.revision < 1 || !Number.isSafeInteger(mode.updatedAtMs) || mode.updatedAtMs <= 0 ||
        typeof mode.portfolioFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(mode.portfolioFingerprint) || seen.has(mode.positionAddress)) fail('Invalid active-bin mode recovery metadata.');
    if (key(mode.positionAddress) !== mode.positionAddress || key(mode.poolAddress) !== mode.poolAddress) fail('Invalid active-bin mode position identity.');
    const noFeePolicy = mode.feeReinvestmentPolicy === undefined && mode.combinedFeeThresholdUsdMicro === undefined;
    const legacy = mode.strategyVersion === undefined && mode.distribution === undefined && mode.activeConversionPolicy === undefined && mode.movement === undefined && mode.targetPolicy === undefined && mode.feeDistribution === undefined && noFeePolicy;
    const centered = mode.strategyVersion === 5 && mode.distribution === 'equal-value' && mode.activeConversionPolicy === 'full' &&
      mode.feeDistribution === undefined && noFeePolicy && (mode.movement === undefined && mode.targetPolicy === undefined || mode.movement === 'recenter' && mode.targetPolicy === 'post-swap-center');
    const shifted = mode.strategyVersion === 6 && mode.distribution === 'equal-value' && mode.activeConversionPolicy === 'full' &&
      mode.movement === 'minimal-shift' && mode.targetPolicy === 'post-swap-edge' && mode.feeDistribution === undefined && noFeePolicy;
    const recycled = [7, 8].includes(mode.strategyVersion) && mode.distribution === 'spot' && mode.activeConversionPolicy === 'recycled-only' &&
      mode.movement === 'bin-recycle' && mode.targetPolicy === 'one-bin-step' && mode.feeDistribution === 'spot' &&
      (mode.strategyVersion === 8 ? mode.feeReinvestmentPolicy === 'no-swap-compatible' && mode.combinedFeeThresholdUsdMicro === '20000000'
        : mode.feeReinvestmentPolicy === undefined && mode.combinedFeeThresholdUsdMicro === undefined);
    if (!legacy && !centered && !shifted && !recycled) fail('Invalid Active equal-value strategy policy.');
    seen.add(mode.positionAddress);
  }
  return data;
}
function binding(config, positionAddress) {
  const portfolio = readPortfolio(config);
  const selection = portfolio?.selections.find(item => item.positionAddress === positionAddress);
  return selection ? { portfolio, selection, fingerprint: portfolioFingerprint(portfolio) } : null;
}
function effectiveMode(config, data, selected, positionAddress) {
  if (!selected) return null;
  const previous = data.modes.find(mode => mode.positionAddress === positionAddress);
  if (previous?.portfolioFingerprint === selected.fingerprint) {
    if (previous.poolAddress !== selected.selection.pool.address) fail('Active-bin settings do not match the selected pool.');
    if (previous.strategyVersion === 8) return previous;
    const revision = previous.revision + 1;
    if (!Number.isSafeInteger(revision)) fail('Active-bin switch revision limit reached.');
    return { ...previous, ...ACTIVE_EQUAL_POLICY, revision };
  }
  const revision = (previous?.revision ?? 0) + 1;
  if (!Number.isSafeInteger(revision)) fail('Active-bin switch revision limit reached.');
  const bytes = createHash('sha256').update(JSON.stringify({ purpose: 'meteora-active-default-v1',
    fingerprint: selected.fingerprint, pool: selected.selection.pool.address, position: positionAddress })).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const updatedAtMs = Math.trunc(fs.statSync(portfolioFilePath(config)).mtimeMs);
  if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs <= 0) fail('Invalid selected-portfolio timestamp.');
  return { id, revision, enabled: !(previous?.enabled === false && previous.poolAddress === selected.selection.pool.address),
    owner: selected.portfolio.owner, poolAddress: selected.selection.pool.address, positionAddress,
    portfolioFingerprint: selected.fingerprint, placement: 'active-range', updatedAtMs, ...ACTIVE_EQUAL_POLICY };
}

/** Resolve defaults without writes; every roster generation gets a fresh authorization. */
export function readActiveModes(config) {
  const data = load(config); const portfolio = readPortfolio(config);
  const fingerprint = portfolioFingerprint(portfolio);
  return { ...data, modes: (portfolio?.selections ?? []).map(selection => effectiveMode(config, data,
    { portfolio, selection, fingerprint }, selection.positionAddress)) };
}
export function getActiveMode(config, positionAddress) {
  return readActiveModes(config).modes.find(mode => mode.positionAddress === positionAddress) ?? null;
}
function atomicWrite(config, data) {
  const file = activeModesFile(config); const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

/** Strategy configuration only. It never loads a signing key, launches a worker or builds a transaction. */
export function setActiveMode({ config, positionAddress, enabled, expectedRevision, expectedModeId, now = Date.now(), beforeEnable }) {
  positionAddress = key(positionAddress);
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(now) || now <= 0) fail('Choose ON or OFF for the active-bin strategy.');
  if (enabled && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) fail('Refresh the active-bin switch before turning it on.');
  if (enabled && !uuid(expectedModeId)) fail('Refresh the active-bin switch before turning it on.');
  const directory = fs.realpathSync(path.dirname(activeModesFile(config)));
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) fail('Active-bin settings must stay in the private profile outside OneDrive.');
  const lockFile = activeModesFile(config) + '.lock'; let fd;
  try { fd = fs.openSync(lockFile, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!Number.isSafeInteger(previous.pid) || previous.pid < 1 || alive(previous.pid)) fail('The active-bin switch is busy. Refresh its current status.');
    fs.unlinkSync(lockFile); fd = fs.openSync(lockFile, 'wx', 0o600);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: config.ownerPublicKey }));
    const data = load(config); const selected = binding(config, positionAddress);
    const previous = data.modes.find(mode => mode.positionAddress === positionAddress);
    const current = effectiveMode(config, data, selected, positionAddress);
    if (enabled) {
      if (!selected) fail('Select and save this position before turning on active-bin mode.');
      if ((current?.revision ?? 0) !== expectedRevision || current?.id !== expectedModeId) fail('The active-bin switch changed. Refresh before turning it on again.');
      const child = portfolioPositionConfig(config, selected.selection, { count: selected.portfolio.selections.length });
      const state = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress).load();
      if (state.positionAddress !== positionAddress || state.phase !== 'ready' || state.newPositionAddress || state.nextSide || state.pausedReason) fail('Review the selected position before enabling active-bin mode.');
      // A pending signature is reconciled by the existing wallet barrier before the new strategy can act.
      if (current?.enabled) { beforeEnable?.(); return current; }
    }
    if (!selected && !previous) fail('This position has no selected active-bin mode to turn off.');
    const revision = (current?.revision ?? previous?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) fail('Active-bin switch revision limit reached.');
    const mode = { id: current?.id ?? randomUUID(), revision, enabled, owner: config.ownerPublicKey,
      poolAddress: selected?.selection.pool.address ?? previous.poolAddress, positionAddress,
      portfolioFingerprint: selected?.fingerprint ?? previous.portfolioFingerprint,
      placement: 'active-range', updatedAtMs: now, ...ACTIVE_EQUAL_POLICY };
    data.modes = [...data.modes.filter(item => item.positionAddress !== positionAddress), mode];
    if (data.modes.length > 1000) fail('Active-bin mode history is full. Preserve it before creating more entries.');
    if (enabled) beforeEnable?.();
    atomicWrite(config, data); return mode;
  } finally { fs.closeSync(fd); const held = JSON.parse(fs.readFileSync(lockFile, 'utf8')); if (held.pid === process.pid) fs.unlinkSync(lockFile); }
}
