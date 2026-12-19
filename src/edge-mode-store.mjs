import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { Journal } from './journal.mjs';
import { readPortfolio, portfolioFilePath, portfolioFingerprint, portfolioPositionConfig } from './portfolio-store.mjs';
import { EDGE_ZONE_BPS, EDGE_STRATEGY, isEdgeBinWidth } from './edge-range.mjs';
import { hasOutstandingManualActive } from './manual-active-store.mjs';

const fail = message => { throw new Error(message); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const key = value => new PublicKey(value).toBase58();
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const edgeModesFile = config => path.join(path.dirname(path.resolve(config.envFile)), 'edge-mode.json');

function ordinary(file, label) {
  if (!fs.existsSync(file)) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_000_000) fail(`${label} must be an ordinary private file.`);
}
function load(config) {
  const file = edgeModesFile(config);
  if (!fs.existsSync(file)) return { version: 1, owner: config.ownerPublicKey, modes: [] };
  ordinary(file, 'Edge-range mode settings');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version !== 1 || data.owner !== config.ownerPublicKey || !Array.isArray(data.modes) || data.modes.length > 1000) fail('Edge-range settings belong to another wallet or have invalid metadata.');
  const seen = new Set();
  for (const mode of data.modes) {
    if (!mode || !uuid(mode.id) || mode.owner !== data.owner || typeof mode.enabled !== 'boolean' ||
        mode.placement !== 'edge-range' || mode.edgeBps !== EDGE_ZONE_BPS || mode.conversionPolicy !== 'full' || !isEdgeBinWidth(mode.width) ||
        !Number.isSafeInteger(mode.revision) || mode.revision < 1 || !Number.isSafeInteger(mode.updatedAtMs) || mode.updatedAtMs <= 0 ||
        typeof mode.portfolioFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(mode.portfolioFingerprint) || seen.has(mode.positionAddress) ||
        (mode.strategyVersion !== undefined && ![1, 2, 3, 4].includes(mode.strategyVersion)) ||
        (mode.strategyVersion === 2 && (mode.distribution !== 'equal-value' || mode.movement !== 'one-bin')) ||
        (mode.strategyVersion === 3 && (mode.distribution !== 'equal-value' || mode.movement !== 'recenter')) ||
        (mode.strategyVersion === 4 && (mode.distribution !== 'equal-value' || mode.movement !== 'recenter' || mode.targetPolicy !== 'post-swap-center')) ||
        ((mode.strategyVersion === undefined || mode.strategyVersion === 1) && (mode.distribution !== undefined || mode.movement !== undefined))) fail('Invalid edge-range mode recovery metadata.');
    if (key(mode.positionAddress) !== mode.positionAddress || key(mode.poolAddress) !== mode.poolAddress) fail('Invalid edge-range mode position identity.');
    seen.add(mode.positionAddress);
  }
  return data;
}
function effectiveMode(config, data, portfolio, selection) {
  if (!selection) return null;
  const fingerprint = portfolioFingerprint(portfolio), positionAddress = selection.positionAddress;
  const previous = data.modes.find(mode => mode.positionAddress === positionAddress);
  if (previous?.portfolioFingerprint === fingerprint) {
    if (previous.poolAddress !== selection.pool.address) fail('Edge-range settings do not match the selected pool.');
    if (previous.strategyVersion === 4) return previous;
    const revision = previous.revision + 1;
    if (!Number.isSafeInteger(revision)) fail('Edge-range switch revision limit reached.');
    // The user-approved movement update preserves the saved switch and width;
    // the new revision invalidates every unsubmitted older strategy plan.
    return { ...previous, ...EDGE_STRATEGY, revision };
  }
  const revision = (previous?.revision ?? 0) + 1;
  if (!Number.isSafeInteger(revision)) fail('Edge-range switch revision limit reached.');
  const bytes = createHash('sha256').update(JSON.stringify({ purpose: 'meteora-edge-default-v4',
    fingerprint, pool: selection.pool.address, position: positionAddress })).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex'), updatedAtMs = Math.trunc(fs.statSync(portfolioFilePath(config)).mtimeMs);
  if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs <= 0) fail('Invalid selected-portfolio timestamp.');
  return { id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    revision, enabled: false, width: previous?.poolAddress === selection.pool.address ? previous.width : 5,
    edgeBps: EDGE_ZONE_BPS, conversionPolicy: 'full', owner: portfolio.owner, poolAddress: selection.pool.address,
    positionAddress, portfolioFingerprint: fingerprint, placement: 'edge-range', updatedAtMs, ...EDGE_STRATEGY };
}

/** Defaults are read-only and OFF. A new portfolio generation always needs fresh ON consent. */
export function readEdgeModes(config) {
  const data = load(config), portfolio = readPortfolio(config);
  return { ...data, modes: (portfolio?.selections ?? []).map(selection => effectiveMode(config, data, portfolio, selection)) };
}
export const getEdgeMode = (config, positionAddress) => readEdgeModes(config).modes.find(mode => mode.positionAddress === positionAddress) ?? null;

function ready(state) {
  if (state.pending || state.phase !== 'ready' || state.newPositionAddress || state.nextSide) fail('Resolve pending or staged transactions before changing edge-range settings.');
}
export function assertEdgeModeStopped(config, portfolio, isAlive = alive) {
  const runtimeFile = path.join(path.dirname(path.resolve(config.envFile)), 'runtime.json');
  ordinary(runtimeFile, 'Worker runtime metadata');
  if (fs.existsSync(runtimeFile)) {
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) fail('Worker runtime metadata is invalid.');
    if (runtime.processId !== undefined && (!Number.isSafeInteger(runtime.processId) || runtime.processId < 1)) fail('Worker runtime process identity is invalid.');
    if (runtime.processId && isAlive(runtime.processId)) fail('Stop the bot before enabling or changing edge-range settings.');
  }
  ready(new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress).load());
  for (const selection of portfolio.selections) {
    const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length });
    ready(new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress).load());
  }
  if (hasOutstandingManualActive(config)) fail('Resolve the outstanding manual rebalance before changing edge-range settings.');
}
function atomicWrite(config, data) {
  const file = edgeModesFile(config), temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

/** Metadata only: never reads signing keys, sends a transaction, or starts a worker. */
export function setEdgeMode({ config, positionAddress, enabled, width, expectedRevision, expectedModeId,
  now = Date.now(), isAlive = alive, beforeEnable, beforeCommit }) {
  positionAddress = key(positionAddress);
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(now) || now <= 0) fail('Choose ON or OFF for the edge-range strategy.');
  const changesWidth = width !== undefined;
  if (changesWidth && !isEdgeBinWidth(width)) fail('Choose a multiple of five from 5 through 100 bins.');
  const needsStopped = enabled || changesWidth;
  if (needsStopped && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !uuid(expectedModeId))) fail('Refresh edge-range settings before enabling or changing their width.');
  const directory = fs.realpathSync(path.dirname(edgeModesFile(config)));
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) fail('Edge-range settings must stay in the private profile outside OneDrive.');
  ordinary(edgeModesFile(config), 'Edge-range mode settings');
  const lockFile = edgeModesFile(config) + '.lock'; let fd;
  ordinary(lockFile, 'Edge-range settings lock');
  try { fd = fs.openSync(lockFile, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (previous.owner !== config.ownerPublicKey || !Number.isSafeInteger(previous.pid) || previous.pid < 1 || isAlive(previous.pid)) fail('The edge-range switch is busy. Refresh its current status.');
    fs.unlinkSync(lockFile); fd = fs.openSync(lockFile, 'wx', 0o600);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: config.ownerPublicKey }));
    const data = load(config), portfolio = readPortfolio(config);
    const selection = portfolio?.selections.find(item => item.positionAddress === positionAddress);
    const previous = data.modes.find(mode => mode.positionAddress === positionAddress);
    const current = effectiveMode(config, data, portfolio, selection);
    if (needsStopped) {
      if (!selection) fail('Select and save this position before enabling or changing edge-range settings.');
      if (current?.id !== expectedModeId || current?.revision !== expectedRevision) fail('The edge-range switch changed. Refresh before saving again.');
      assertEdgeModeStopped(config, portfolio, isAlive);
      const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length });
      const state = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress).load();
      if (state.positionAddress !== positionAddress || state.pausedReason) fail('Review the selected position before enabling or changing edge-range settings.');
      if (current.enabled === enabled && current.width === (width ?? current.width)) {
        if (enabled) beforeEnable?.();
        return current;
      }
    }
    if (!selection && !previous) fail('This position has no selected edge-range mode to turn off.');
    const revision = (current?.revision ?? previous?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) fail('Edge-range switch revision limit reached.');
    const mode = { id: current?.id ?? randomUUID(), revision, enabled, width: width ?? current?.width ?? previous.width,
      edgeBps: EDGE_ZONE_BPS, conversionPolicy: 'full', owner: config.ownerPublicKey,
      poolAddress: selection?.pool.address ?? previous.poolAddress, positionAddress,
      portfolioFingerprint: selection ? portfolioFingerprint(portfolio) : previous.portfolioFingerprint,
      placement: 'edge-range', updatedAtMs: now, ...EDGE_STRATEGY };
    data.modes = [...data.modes.filter(item => item.positionAddress !== positionAddress), mode];
    if (data.modes.length > 1000) fail('Edge-range mode history is full. Preserve it before creating more entries.');
    if (enabled) beforeEnable?.();
    beforeCommit?.();
    atomicWrite(config, data); return mode;
  } finally {
    fs.closeSync(fd);
    if (fs.existsSync(lockFile)) {
      const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (held.pid === process.pid && held.owner === config.ownerPublicKey) fs.unlinkSync(lockFile);
    }
  }
}
