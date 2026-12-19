import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import bs58 from 'bs58';
import { Journal } from './journal.mjs';
import { readPortfolio, portfolioFingerprint, portfolioPositionConfig } from './portfolio-store.mjs';

export const MANUAL_ACTIVE_TTL_MS = 30_000;
export const MANUAL_ACTIVE_STATES = ['queued', 'claimed', 'submitted', 'uncertain', 'confirmed', 'failed', 'canceled', 'expired'];
const terminal = new Set(['confirmed', 'failed', 'canceled', 'expired']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = message => { throw new Error(message); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const signatureValid = value => { try { return typeof value === 'string' && bs58.decode(value).length === 64; } catch { return false; } };
const time = value => Number.isSafeInteger(value) && value > 0;
export const validManualActiveId = value => typeof value === 'string' && uuid.test(value);
export const isManualActiveTerminal = state => terminal.has(state);
export function manualActiveFile(config) { return path.join(path.dirname(path.resolve(config.envFile)), 'manual-active.json'); }

function rawRead(config) {
  const file = manualActiveFile(config);
  if (!fs.existsSync(file)) return { version: 1, owner: config.ownerPublicKey, jobs: [] };
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4_000_000) fail('The manual request history is not a supported private file.');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version !== 1 || data.owner !== config.ownerPublicKey || !Array.isArray(data.jobs) || data.jobs.length > 1000) fail('Manual requests belong to another wallet or have invalid metadata.');
  const seen = new Set();
  for (const job of data.jobs) {
    if (!job || !validManualActiveId(job.id) || seen.has(job.id) || job.owner !== data.owner || job.placement !== 'active' ||
        typeof job.poolAddress !== 'string' || typeof job.positionAddress !== 'string' ||
        typeof job.portfolioFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(job.portfolioFingerprint) ||
        !MANUAL_ACTIVE_STATES.includes(job.state) || !time(job.requestedAtMs) || !time(job.expiresAtMs) ||
        job.expiresAtMs - job.requestedAtMs !== MANUAL_ACTIVE_TTL_MS || !time(job.updatedAtMs) ||
        (job.claimedByPid !== undefined && (!Number.isSafeInteger(job.claimedByPid) || job.claimedByPid < 1)) ||
        (job.signature !== undefined && !signatureValid(job.signature)) ||
        (job.message !== undefined && (typeof job.message !== 'string' || job.message.length > 1000))) fail('Manual request history has invalid recovery metadata.');
    try { if (bs58.decode(job.poolAddress).length !== 32 || bs58.decode(job.positionAddress).length !== 32) fail('Invalid request addresses.'); }
    catch { fail('Manual request history has invalid position addresses.'); }
    if (['submitted', 'uncertain', 'confirmed'].includes(job.state) && !signatureValid(job.signature)) fail('A submitted manual request has no exact signature.');
    seen.add(job.id);
  }
  return data;
}

function atomicWrite(config, data) {
  const file = manualActiveFile(config); const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function locked(config, operation) {
  const directory = path.dirname(manualActiveFile(config));
  if (!fs.existsSync(directory) || directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) fail('Manual requests require the existing private profile outside OneDrive.');
  const lockFile = manualActiveFile(config) + '.lock'; let fd;
  try { fd = fs.openSync(lockFile, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const old = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (!Number.isSafeInteger(old.pid) || old.pid < 1 || alive(old.pid)) fail('Manual requests are busy. Check their status before retrying.');
    fs.unlinkSync(lockFile); fd = fs.openSync(lockFile, 'wx', 0o600);
  }
  try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: config.ownerPublicKey })); return operation(); }
  finally { fs.closeSync(fd); const held = JSON.parse(fs.readFileSync(lockFile, 'utf8')); if (held.pid === process.pid) fs.unlinkSync(lockFile); }
}
function childState(config, job) {
  const portfolio = readPortfolio(config);
  const selection = portfolio?.selections.find(item => item.positionAddress === job.positionAddress && item.pool.address === job.poolAddress);
  if (!selection || portfolio.owner !== job.owner || portfolioFingerprint(portfolio) !== job.portfolioFingerprint) return null;
  const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length, fundingPolicy: portfolio.fundingPolicy });
  return new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress).load();
}
function recoveryState(config, job) {
  const file = path.join(path.dirname(path.resolve(config.envFile)), 'positions', job.positionAddress, 'state.json');
  if (!fs.existsSync(file)) return null;
  const state = new Journal(file, config.ownerPublicKey, job.poolAddress).load();
  return state.positionAddress === job.positionAddress ? state : null;
}
function recover(data, config, now) {
  for (const job of data.jobs) {
    if (terminal.has(job.state)) continue;
    if (job.state === 'queued' && now >= job.expiresAtMs) { job.state = 'expired'; job.updatedAtMs = now; job.message = 'The manual request expired before execution. Press the button again if still wanted.'; continue; }
    const state = recoveryState(config, job);
    const receipt = state?.lastManualActive;
    if (receipt?.requestId === job.id && receipt.signature === job.signature && !state.pending) {
      job.state = 'confirmed'; job.updatedAtMs = now; continue;
    }
    if (job.signature && state?.lastFailure?.signature === job.signature && !state.pending) {
      job.state = 'failed'; job.updatedAtMs = now; job.message = 'The recorded manual transaction failed; a new request is required.'; continue;
    }
    if (job.state === 'claimed' && job.claimedByPid && !alive(job.claimedByPid) && state && !state.pending && receipt?.requestId !== job.id) {
      job.state = 'failed'; job.updatedAtMs = now; job.message = 'The worker stopped before a confirmed manual operation. This request will not be executed again.';
    }
  }
}
/** Read-only effective status; expired queued jobs never block later selection. */
export function readManualActive(config, { now = Date.now() } = {}) {
  const data = rawRead(config);
  recover(data, config, now);
  return data;
}
export function hasOutstandingManualActive(config, options) {
  return readManualActive(config, options).jobs.some(job => !terminal.has(job.state));
}
export function queueManualActive({ config, positionAddress, requestId, now = Date.now() }) {
  if (!validManualActiveId(requestId)) fail('The manual operation requires a fresh UUID request ID.');
  return locked(config, () => {
    const data = rawRead(config); recover(data, config, now);
    const previous = data.jobs.find(job => job.id === requestId);
    if (previous) {
      if (previous.positionAddress !== positionAddress) fail('This request ID already belongs to another position.');
      atomicWrite(config, data); return previous;
    }
    if (data.jobs.length >= 1000) fail('Manual request history is full. Preserve and archive it before creating more requests.');
    const portfolio = readPortfolio(config);
    const selection = portfolio?.selections.find(item => item.positionAddress === positionAddress);
    if (!selection || portfolio.owner !== config.ownerPublicKey) fail('Save this owned position in the selected portfolio before manually rebalancing it.');
    if (data.jobs.some(job => job.positionAddress === positionAddress && !terminal.has(job.state))) fail('This position already has an unresolved manual request.');
    const job = { id: requestId, owner: config.ownerPublicKey, poolAddress: selection.pool.address, positionAddress,
      portfolioFingerprint: portfolioFingerprint(portfolio), placement: 'active', requestedAtMs: now,
      expiresAtMs: now + MANUAL_ACTIVE_TTL_MS, updatedAtMs: now, state: 'queued' };
    const state = childState(config, job);
    if (!state || state.positionAddress !== positionAddress || state.phase !== 'ready' || state.newPositionAddress || state.nextSide || state.pausedReason) fail('Review the selected position before requesting a manual active-bin rebalance.');
    if (state.pending && (state.pending.kind !== 'rebalance' || state.pending.positionAddress !== positionAddress)) fail('Resolve this position\'s pending operation first.');
    data.jobs.push(job); atomicWrite(config, data); return job;
  });
}
export function claimManualActive({ config, requestId, processId = process.pid, now = Date.now() }) {
  if (!Number.isSafeInteger(processId) || processId < 1) fail('Invalid manual worker identity.');
  return locked(config, () => {
    const data = rawRead(config); recover(data, config, now);
    const portfolio = readPortfolio(config);
    if (!portfolio) { atomicWrite(config, data); return null; }
    const root = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress).load();
    if (root.pending || root.phase !== 'ready' || root.newPositionAddress || root.nextSide) { atomicWrite(config, data); return null; }
    for (const selection of portfolio.selections) {
      const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length });
      const state = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress).load();
      if (state.pending || state.phase !== 'ready' || state.newPositionAddress || state.nextSide) { atomicWrite(config, data); return null; }
    }
    if (data.jobs.some(job => ['claimed', 'submitted', 'uncertain'].includes(job.state))) { atomicWrite(config, data); return null; }
    const job = data.jobs.find(job => job.state === 'queued' && (!requestId || job.id === requestId));
    if (!job) { atomicWrite(config, data); return null; }
    const state = childState(config, job);
    if (!state || state.pausedReason || state.positionAddress !== job.positionAddress) { job.state = 'failed'; job.message = 'The selected position or portfolio changed before execution.'; job.updatedAtMs = now; atomicWrite(config, data); return null; }
    job.state = 'claimed'; job.claimedByPid = processId; job.claimedAtMs = now; job.updatedAtMs = now;
    atomicWrite(config, data); return job;
  });
}
export function updateManualActive({ config, requestId, state: next, signature, message, processId = process.pid, now = Date.now() }) {
  if (!validManualActiveId(requestId) || !MANUAL_ACTIVE_STATES.includes(next)) fail('Invalid manual request update.');
  if (message !== undefined && (typeof message !== 'string' || message.length > 1000)) fail('Manual request messages must be bounded public text.');
  return locked(config, () => {
    const data = rawRead(config); const job = data.jobs.find(job => job.id === requestId);
    if (!job) fail('The manual request was not found.');
    if (terminal.has(job.state)) return job;
    const journal = recoveryState(config, job);
    const pending = journal?.pending;
    const knownSignature = signature ?? job.signature;
    if (signature !== undefined && !signatureValid(signature)) fail('Invalid manual transaction signature.');
    if (job.signature && signature && job.signature !== signature) fail('A manual request cannot change its prepared transaction signature.');
    const owns = job.claimedByPid === processId;
    const pendingProof = pending?.manualActiveRequestId === requestId && pending.manualActiveExpiresAtMs === job.expiresAtMs &&
      pending.signature === knownSignature && pending.positionAddress === job.positionAddress;
    const confirmedProof = !pending && journal?.lastManualActive?.requestId === requestId && journal.lastManualActive.signature === knownSignature;
    const failedProof = !pending && knownSignature && journal?.lastFailure?.signature === knownSignature;
    if (next === 'confirmed' && !confirmedProof) fail('A confirmed manual receipt is required before marking this operation complete.');
    if (['submitted', 'uncertain'].includes(next) && (!signatureValid(knownSignature) || !pendingProof)) fail('The exact prepared journal signature must exist before marking a manual request submitted.');
    if (!owns && !pendingProof && !confirmedProof && !failedProof && !(job.state === 'queued' && ['failed', 'canceled', 'expired'].includes(next))) {
      fail('This worker does not own the manual request or a matching recovery receipt.');
    }
    const allowed = { queued: ['failed', 'canceled', 'expired'], claimed: ['submitted', 'uncertain', 'failed', 'canceled', 'expired', 'confirmed'],
      submitted: ['uncertain', 'confirmed', 'failed'], uncertain: ['submitted', 'uncertain', 'confirmed', 'failed'] };
    if (!allowed[job.state]?.includes(next)) fail('Unsupported manual request state transition.');
    if (['failed', 'canceled', 'expired'].includes(next) && pending) fail('Reconcile the prepared signature before canceling or failing the manual request.');
    if (['submitted', 'uncertain'].includes(job.state) && next === 'failed' && !failedProof) fail('A matching failed transaction receipt is required before failing a submitted manual request.');
    if (next === 'expired' && now < job.expiresAtMs) fail('This request has not expired.');
    job.state = next; job.updatedAtMs = now;
    if (knownSignature) job.signature = knownSignature;
    if (message !== undefined) job.message = message;
    atomicWrite(config, data); return job;
  });
}
export function cancelManualActive(options) { return updateManualActive({ ...options, state: 'canceled' }); }
