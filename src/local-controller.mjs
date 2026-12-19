import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { readBotConfig, redactError } from './bot-config.mjs';
import { Journal } from './journal.mjs';
import { POOL } from './config.mjs';
import { readPortfolio, portfolioFingerprint, portfolioPositionConfig, savePortfolioSelection } from './portfolio-store.mjs';
import { parsePoolAddress } from './pool-selection.mjs';
import { readManualActive, queueManualActive, cancelManualActive, updateManualActive, validManualActiveId, isManualActiveTerminal } from './manual-active-store.mjs';
import { readActiveModes } from './active-mode-store.mjs';
import { readEdgeModes } from './edge-mode-store.mjs';
import { setExclusiveActiveMode as persistActiveMode, setExclusiveEdgeMode as persistEdgeMode } from './strategy-mode-store.mjs';
import { EDGE_BIN_COUNTS, isEdgeBinWidth } from './edge-range.mjs';
import { NORMAL_BIN_WIDTHS, isBinWidth } from './bin-widths.mjs';
import { readPositionBins, savePositionBins } from './position-bin-settings.mjs';
import { createRpcConnection } from './rpc-connection.mjs';
import { canRecoverNetworkPause as recoverableNetworkPause, recoverNetworkPauses, networkRecoveryWalletReady } from './network-pause-recovery.mjs';
import { positionResidualCredit } from './position-residuals.mjs';

const scriptPath = fileURLToPath(new URL('./bot.mjs', import.meta.url));
const portfolioScriptPath = fileURLToPath(new URL('./portfolio-bot.mjs', import.meta.url));
const projectPath = fileURLToPath(new URL('../', import.meta.url));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const publicLiquidity = (item, scannedAt = null) => ({
  amountXRaw: item?.amountXRaw ?? null, amountYRaw: item?.amountYRaw ?? null,
  feeXRaw: item?.feeXRaw ?? null, feeYRaw: item?.feeYRaw ?? null,
  liquidityUsdMicro: item?.liquidityUsdMicro ?? null,
  liquidityValuationAvailable: item?.liquidityValuationAvailable === true,
  liquidityValuedAt: item?.liquidityValuedAt ?? null,
  liquidityValuationSource: item?.liquidityValuationSource ?? null,
  liquidityValuationReason: item?.liquidityValuationReason ?? null,
  liquidityScannedAt: scannedAt,
});
const CLOSED_POSITION_REASON = 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.';
const CLOSED_SELECTION_REASON = 'The selected position was closed by your wallet. Refresh positions, choose your replacement, and Save selected positions before starting.';
const restartCandidate = (config, state, running) => Boolean(!running && state.phase === 'ready' &&
  config.walletFundingLimit !== 'positions_only' &&
  (!config.poolAddress || config.poolAddress === POOL.address) &&
  state.pausedReason === CLOSED_POSITION_REASON && state.positionAddress && !state.pending && !state.newPositionAddress &&
  config.manageExistingOnly && config.executionMode === 'rebalance' && config.useWalletFunds && config.twoSided &&
  (!config.positionAddress || config.positionAddress === state.positionAddress));
async function prepareClosedRestart(options) {
  const { prepareClosedPositionRestart } = await import('./position-recovery.mjs');
  return prepareClosedPositionRestart(options);
}
async function inspectSelectedPool(options) {
  return (await import('./pool-selection.mjs')).inspectPoolSelection(options);
}
async function saveSelectedPool(options) {
  return (await import('./pool-selection.mjs')).savePoolSelection(options);
}
async function discoverOwnedPositions(options) {
  return (await import('./wallet-positions.mjs')).discoverWalletPositions(options);
}
async function pruneClosedSelections(options) {
  const { pruneClosedPortfolioSelections } = await import('./portfolio-cleanup.mjs');
  return pruneClosedPortfolioSelections({ ...options, connection: createRpcConnection(options.config) });
}
async function fetchNativeBalance({ config }) {
  const { PublicKey } = await import('@solana/web3.js');
  const connection = createRpcConnection(config);
  const balance = await connection.getBalance(new PublicKey(config.ownerPublicKey), 'confirmed');
  if (!Number.isSafeInteger(balance) || balance < 0) throw new Error('RPC returned an invalid native SOL balance.');
  return BigInt(balance);
}
function clearPreviousStop(config) {
  if (!fs.existsSync(config.stopRequestFile)) return;
  let priorStop;
  try { priorStop = readJson(config.stopRequestFile); }
  catch { throw new Error('The old stop request is unreadable. Inspect it before starting.'); }
  if (!priorStop || typeof priorStop !== 'object' || Array.isArray(priorStop) || priorStop.owner !== config.ownerPublicKey) {
    throw new Error('The old stop request does not match this wallet. Inspect it before starting.');
  }
  fs.unlinkSync(config.stopRequestFile);
}
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const manualPublic = (job, config) => ({ requestId: job.id, positionAddress: job.positionAddress,
  poolAddress: job.poolAddress, status: job.state, createdAt: new Date(job.requestedAtMs).toISOString(),
  expiresAt: new Date(job.expiresAtMs).toISOString(), signature: job.signature || null,
  message: typeof job.message === 'string' ? redactError(job.message, config) : null });

export async function launchWindowsBot(config, { spawnProcess = spawn, platform = process.platform, live = true, dryRunOnce = true,
  manualActiveRequestId = null } = {}) {
  if (platform !== 'win32') throw new Error('This background launcher requires Windows.');
  if (typeof live !== 'boolean' || typeof dryRunOnce !== 'boolean') throw new TypeError('The launcher live and dryRunOnce options must be booleans.');
  const privateDirectory = path.dirname(config.stateFile);
  const logs = path.join(privateDirectory, 'logs');
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const portfolio = readPortfolio(config);
  if (manualActiveRequestId !== null && (!portfolio || typeof manualActiveRequestId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(manualActiveRequestId))) {
    throw new Error('A one-time active-bin action requires a saved portfolio and a valid request ID.');
  }
  const selectedScript = portfolio ? portfolioScriptPath : scriptPath;
  const stdoutLog = path.join(logs, `rebalance-${stamp}.stdout.log`);
  const stderrLog = path.join(logs, `rebalance-${stamp}.stderr.log`);
  let stdoutFd;
  let stderrFd;
  try {
    stdoutFd = fs.openSync(stdoutLog, 'a', 0o600);
    stderrFd = fs.openSync(stderrLog, 'a', 0o600);
    const args = manualActiveRequestId
      ? [selectedScript, 'run', '--manual-active', manualActiveRequestId, '--once', ...(live ? ['--live'] : [])]
      : [selectedScript, 'run', ...(live ? ['--live'] : dryRunOnce ? ['--once'] : [])];
    const child = spawnProcess(process.execPath, args, {
      cwd: projectPath, detached: true, windowsHide: true,
      stdio: ['ignore', stdoutFd, stderrFd],
      env: { ...process.env, BOT_ENV_FILE: config.envFile, BOT_CONTROLLED_START: 'true' },
    });
    // A spawn acknowledgement is independent of RPC readiness and process exit.
    // Do not wait on a shell wrapper that may outlive the dashboard request.
    await once(child, 'spawn');
    if (!Number.isSafeInteger(child.pid) || child.pid < 1) throw new Error('Invalid bot process identity.');
    const record = { processId: child.pid, startedAt: new Date().toISOString(),
      executable: process.execPath, script: selectedScript, stdoutLog, stderrLog,
      owner: config.ownerPublicKey, positionAddress: portfolio ? null : config.positionAddress, stopRequestFile: config.stopRequestFile,
      poolAddress: config.poolAddress || POOL.address,
      portfolioFingerprint: portfolioFingerprint(portfolio),
      manualActiveRequestId,
      manualActiveProtocolVersion: portfolio ? 1 : null,
      activeModeProtocolVersion: portfolio ? 1 : null,
      activeEqualProtocolVersion: portfolio ? 2 : null,
      activeShiftProtocolVersion: portfolio ? 1 : null,
      activeRecycleProtocolVersion: portfolio ? 1 : null,
      activeFeeProtocolVersion: portfolio ? 1 : null,
      feeManagementProtocolVersion: 1,
      edgeModeProtocolVersion: portfolio ? 4 : null,
      solFeeCompoundingProtocolVersion: 1,
      feeCompoundRetryProtocolVersion: portfolio ? 1 : null,
      positionResidualProtocolVersion: portfolio ? 1 : null,
      mode: live ? 'LIVE' : 'DRY_RUN' };
    child.unref();
    return record;
  } catch {
    throw new Error('Windows could not start the bot. Inspect the local configuration and logs.');
  } finally {
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
  }
}

function lastAction(file, config) {
  if (!file || !fs.existsSync(file)) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const count = Math.min(size, 65536);
    const bytes = Buffer.alloc(count);
    fs.readSync(fd, bytes, 0, count, size - count);
    for (const line of bytes.toString('utf8').split(/\r?\n/).reverse()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (typeof entry.event !== 'string') continue;
      return { event: entry.event, at: entry.at, kind: entry.kind, side: entry.side, signature: entry.signature,
        reason: typeof entry.reason === 'string' ? entry.reason.slice(0, 80) : undefined,
        stage: typeof entry.stage === 'string' ? entry.stage : undefined,
        retryAfterMs: Number.isFinite(entry.retryAfterMs) && entry.retryAfterMs >= 0 ? entry.retryAfterMs : undefined,
        message: typeof entry.message === 'string' ? redactError(entry.message, config) : undefined };
    }
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}

export class LocalBotController {
  constructor({ loadConfig = readBotConfig, isAlive = alive, launch = launchWindowsBot, prepareRestart = prepareClosedRestart,
    inspectSelection = inspectSelectedPool, saveSelection = saveSelectedPool,
    discoverPositions = discoverOwnedPositions, loadPortfolio = readPortfolio, savePortfolio = savePortfolioSelection,
    pruneClosedPositions = pruneClosedSelections,
    readNativeBalance = fetchNativeBalance, loadManualActive = readManualActive, queueManual = queueManualActive,
    cancelManual = cancelManualActive, failManual = updateManualActive,
    loadActiveModes = readActiveModes, saveActiveMode = persistActiveMode,
    loadEdgeModes = readEdgeModes, saveEdgeMode = persistEdgeMode } = {}) {
    Object.assign(this, { loadConfig, isAlive, launch, prepareRestart, inspectSelection, saveSelection, discoverOwned: discoverPositions, loadPortfolio, savePortfolio, readNativeBalance, pruneClosedPositions });
    Object.assign(this, { loadManualActive, queueManual, cancelManual, failManual });
    Object.assign(this, { loadActiveModes, saveActiveMode });
    Object.assign(this, { loadEdgeModes, saveEdgeMode });
    this.nativeLamports = null; this.balanceOwner = null;
    this.positionLiquidity = new Map(); this.liquidityOwner = null;
    this.starting = false;
    this.selecting = false;
    this.manualSubmitting = false;
    this.manualInFlight = null;
  }

  status() {
    const config = this.loadConfig();
    const state = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress).load();
    const portfolio = this.loadPortfolio(config);
    const activeModes = this.loadActiveModes(config).modes;
    const edgeModes = this.loadEdgeModes(config).modes;
    const positionModes = positionAddress => {
      const activeMode = activeModes.find(mode => mode.positionAddress === positionAddress) || { enabled: false, revision: 0 };
      const edgeMode = edgeModes.find(mode => mode.positionAddress === positionAddress) || { enabled: false, width: 5, revision: 0 };
      const strategyModeConflict = activeMode.enabled && edgeMode.enabled;
      const effectiveStrategy = edgeMode.enabled ? 'edge-range' : activeMode.enabled ? 'active-range' : 'adjacent';
      return { activeMode: strategyModeConflict ? { ...activeMode, enabled: false } : activeMode, edgeMode, strategyModeConflict,
        effectiveStrategy, effectiveBins: edgeMode.enabled ? edgeMode.width : readPositionBins(config, positionAddress).bins };
    };
    const manualJobs = this.loadManualActive(config).jobs;
    const manualActiveOutstanding = manualJobs.some(job => !isManualActiveTerminal(job.state));
    const latestManual = new Map();
    for (const job of [...manualJobs].sort((a, b) => b.requestedAtMs - a.requestedAtMs)) {
      if (job.portfolioFingerprint === portfolioFingerprint(portfolio) && !latestManual.has(job.positionAddress)) latestManual.set(job.positionAddress, manualPublic(job, config));
    }
    const positionStatuses = (portfolio?.selections || []).map(selection => {
      const child = portfolioPositionConfig(config, selection, { count: portfolio.selections.length, fundingPolicy: portfolio.fundingPolicy });
      try {
        const childState = new Journal(child.stateFile, config.ownerPublicKey, child.poolAddress).load();
        const mismatch = childState.positionAddress !== selection.positionAddress;
        const staged = childState.phase !== 'ready' || Boolean(childState.newPositionAddress || childState.nextSide);
        const matchingPending = Boolean(childState.pending && childState.pending.kind === 'rebalance' &&
          childState.pending.positionAddress === selection.positionAddress && !mismatch && !staged && !childState.pausedReason);
        return { pool: selection.pool, positionAddress: selection.positionAddress, phase: childState.phase,
          bins: child.width, binsRevision: readPositionBins(config, selection.positionAddress).revision,
          lastCompound: mismatch ? null : childState.lastCompound ?? null,
          lastLeftoverReinvestment: mismatch ? null : childState.lastLeftoverReinvestment ?? null,
          positionLeftovers: !mismatch && state.positionResiduals ? positionResidualCredit({ state: state.positionResiduals,
            pool: selection.pool, positionAddress: selection.positionAddress }) : null,
          ...(this.liquidityOwner === config.ownerPublicKey && this.positionLiquidity.get(selection.positionAddress)?.poolAddress === selection.pool.address
            ? this.positionLiquidity.get(selection.positionAddress).values : publicLiquidity(null)),
          ...positionModes(selection.positionAddress),
          pending: Boolean(childState.pending), staged, paused: Boolean(childState.pausedReason || mismatch),
          canRecoverNetworkPause: !mismatch && recoverableNetworkPause({ config: child, state: childState, portfolio }),
          walletFundingActivated: childState.walletFundingActivated === true, matchingPending,
          error: mismatch ? 'The selected journal does not track this position.' : childState.pausedReason ? redactError(childState.pausedReason, config) : null };
      } catch (error) {
        return { pool: selection.pool, positionAddress: selection.positionAddress, phase: 'invalid', pending: false,
          ...positionModes(selection.positionAddress),
          staged: true, paused: true, walletFundingActivated: false, matchingPending: false, canRecoverNetworkPause: false,
          error: redactError(error, config) };
      }
    });
    const runtimeFile = path.join(path.dirname(config.stateFile), 'runtime.json');
    let runtime;
    let lock;
    try { runtime = readJson(runtimeFile); } catch { /* No prior managed process. */ }
    try { lock = readJson(`${config.stateFile}.lock`); } catch { /* No active journal owner. */ }
    const selectedPool = config.poolAddress || POOL.address;
    const validRuntime = runtime?.owner === config.ownerPublicKey && (portfolio
      ? runtime.script === portfolioScriptPath && runtime.portfolioFingerprint === portfolioFingerprint(portfolio)
      : runtime.script === scriptPath && (runtime.poolAddress === selectedPool || (!runtime.poolAddress && selectedPool === POOL.address)));
    const running = this.starting || Boolean(
      (validRuntime && this.isAlive(runtime.processId)) ||
      (lock?.owner === config.ownerPublicKey && this.isAlive(lock.pid)),
    );
    const runtimeAlive = Boolean(validRuntime && this.isAlive(runtime.processId));
    const pending = Boolean(state.pending || positionStatuses.some(item => item.pending));
    const paused = portfolio ? positionStatuses.some(item => item.paused) : Boolean(state.pausedReason);
    const staged = Boolean(state.newPositionAddress || state.phase !== 'ready' || state.nextSide || positionStatuses.some(item => item.staged));
    const canReconcilePending = Boolean(portfolio && pending && !state.pending && !staged &&
      positionStatuses.filter(item => item.pending).every(item => item.matchingPending));
    const canRecoverNetworkPause = Boolean(portfolio && !running && paused && !pending && !staged && !manualActiveOutstanding && networkRecoveryWalletReady(state) &&
      positionStatuses.filter(item => item.paused).every(item => item.canRecoverNetworkPause));
    const allSelectedClosed = Boolean(portfolio && !running && !pending && !staged && positionStatuses.length &&
      positionStatuses.every(item => item.error === CLOSED_SELECTION_REASON));
    return {
      running, starting: this.starting, stopping: running && fs.existsSync(config.stopRequestFile),
      signingWalletPresent: Boolean(config.walletFile && fs.existsSync(config.walletFile)),
      workerMode: runtimeAlive ? runtime.mode : null,
      manualActiveCapable: Boolean(runtimeAlive && runtime.script === portfolioScriptPath && runtime.manualActiveProtocolVersion === 1),
      activeModeCapable: Boolean(runtimeAlive && runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath &&
        runtime.activeModeProtocolVersion === 1 && !runtime.manualActiveRequestId),
      activeEqualCapable: !runtimeAlive || Boolean(runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath && runtime.activeEqualProtocolVersion === 2 && !runtime.manualActiveRequestId),
      activeShiftCapable: !runtimeAlive || Boolean(runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath && runtime.activeEqualProtocolVersion === 2 && runtime.activeShiftProtocolVersion === 1 && !runtime.manualActiveRequestId),
      activeRecycleCapable: !runtimeAlive || Boolean(runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath && runtime.activeRecycleProtocolVersion === 1 && !runtime.manualActiveRequestId),
      activeFeePolicyCapable: !runtimeAlive || Boolean(runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath && runtime.activeFeeProtocolVersion === 1 && !runtime.manualActiveRequestId),
      feeManagementCapable: !runtimeAlive || Boolean(runtime.feeManagementProtocolVersion === 1),
      feeCompoundRetryCapable: !runtimeAlive || Boolean(runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath && runtime.feeCompoundRetryProtocolVersion === 1 && !runtime.manualActiveRequestId),
      positionResidualCapable: !runtimeAlive || Boolean(runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath && runtime.positionResidualProtocolVersion === 1 && !runtime.manualActiveRequestId),
      edgeModeCapable: Boolean(runtimeAlive && runtime.mode === 'LIVE' && runtime.script === portfolioScriptPath &&
        runtime.edgeModeProtocolVersion === 4 && !runtime.manualActiveRequestId),
      oneShotManualActive: runtimeAlive ? runtime.manualActiveRequestId || null : null,
      manualActiveRequests: [...latestManual.values()], manualActiveOutstanding, manualSubmissionBusy: this.manualSubmitting,
      paused, pending, canReconcilePending, canRecoverNetworkPause,
      phase: portfolio ? staged ? 'needs_review' : 'ready' : state.phase, walletFundingActivated: portfolio
        ? positionStatuses.every(item => item.walletFundingActivated) : state.walletFundingActivated === true,
      portfolio, positionStatuses,
      nativeLamports: this.balanceOwner === config.ownerPublicKey ? this.nativeLamports : null,
      poolSelectionBusy: this.selecting,
      needsPoolSelection: Boolean(portfolio && portfolio.selections.length === 0) || allSelectedClosed || (!portfolio && state.pausedReason === 'Choose the pool and your manually opened position on the local page before starting management.'),
      canSelectPool: !running && !pending && !staged && !this.selecting && !this.manualSubmitting && !manualActiveOutstanding,
      canRestartClosedPosition: !portfolio && restartCandidate(config, state, running),
      owner: config.ownerPublicKey, positionAddress: portfolio
        ? portfolio.selections.length === 1 ? portfolio.selections[0].positionAddress : null : state.positionAddress || config.positionAddress,
      config: {
        activeEqualPolicyVersion: 2,
        activeShiftPolicyVersion: 1,
        activeRecyclePolicyVersion: 1,
        activeFeePolicyVersion: 1,
        feeManagementPolicyVersion: 1,
        manageFees: config.manageFees !== false,
        feeCompoundingStatusVersion: 1,
        positionResidualTrackingVersion: 1,
        positionSettingsVersion: 1,
        closedPositionCleanupVersion: 1,
        strategyModeExclusivityVersion: 1,
        binSettingsApplicabilityVersion: 1,
        standardBinsApplicable: !portfolio || positionStatuses.some(item => item.effectiveStrategy !== 'edge-range'),
        activeModeDefaultsVersion: 1,
        edgeModeDefaultsVersion: 4, edgeModeWidths: [...EDGE_BIN_COUNTS], binWidths: [...NORMAL_BIN_WIDTHS],
        edgeSwapSlippageBps: config.edgeSwapSlippageBps ?? 0,
        useWalletFunds: portfolio ? true : config.useWalletFunds, twoSided: portfolio ? true : config.twoSided,
        manageExistingOnly: portfolio ? true : config.manageExistingOnly, minReserveLamports: config.minReserveLamports.toString(),
        compoundThresholdUsdcMicro: (portfolio ? config.compoundThresholdUsdcMicro ?? 10_000_000n : config.compoundThresholdUsdcMicro)?.toString() ?? null, bins: config.width,
        compoundTriggerAsset: 'SOL',
        solFeeCompoundingCapable: !runtimeAlive || runtime.solFeeCompoundingProtocolVersion === 1,
        oneBinAssetPolicy: config.oneBinAssetPolicy,
        bootstrapWhenMissing: !portfolio && config.bootstrapWhenMissing === true,
        pool: portfolio?.selections[0]?.pool || config.pool || { ...POOL, symbolX: 'SOL', symbolY: 'USDC' },
        walletFundingLimit: portfolio ? 'positions_only' : config.walletFundingLimit,
        maxTxFeeLamports: config.maxTxFeeLamports?.toString() ?? null,
      },
      lastAction: lastAction(validRuntime ? runtime.stdoutLog : null, config),
      error: portfolio ? positionStatuses.filter(item => item.error).map(item => `${item.pool.symbolX}/${item.pool.symbolY}: ${item.error}`).join(' ') || null
        : state.pausedReason ? redactError(state.pausedReason, config) : null,
    };
  }

  async start({ restartClosedPosition = false } = {}) {
    if (this.manualSubmitting) throw new Error('Wait for the manual request to finish before starting automatic management.');
    if (this.selecting) throw new Error('Wait for pool selection to finish before starting.');
    if (typeof restartClosedPosition !== 'boolean') throw new TypeError('Closed-position restart intent must be true or false.');
    const initialStatus = this.status();
    if (restartClosedPosition && !initialStatus.canRestartClosedPosition) {
      throw new Error('This paused position is not eligible for a new-position start. Inspect its status first.');
    }
    if (initialStatus.running) return initialStatus;
    this.starting = true;
    try {
      let config = this.loadConfig();
      let state = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress).load();
      if (!fs.existsSync(config.walletFile)) throw new Error('Connect the existing wallet locally before starting.');
      const portfolio = this.loadPortfolio(config);
      if (portfolio) {
        if (!portfolio.selections.length) throw new Error('Choose and save an open LP position before starting management.');
        if (restartClosedPosition || (initialStatus.paused && !initialStatus.canReconcilePending && !initialStatus.canRecoverNetworkPause) || initialStatus.positionStatuses.some(item => item.staged) ||
            state.pending || state.newPositionAddress || state.nextSide || state.phase !== 'ready' || (initialStatus.pending && !initialStatus.canReconcilePending)) {
          throw new Error('Review the selected position journals before starting. Pending native rebalances must match their selected position.');
        }
        clearPreviousStop(config);
        if (initialStatus.canRecoverNetworkPause) {
          try {
            await recoverNetworkPauses({ config, inspectSelection: this.inspectSelection,
              verifyReserve: () => this.checkNativeReserve(config), isAlive: this.isAlive,
              hasOutstandingManual: () => this.loadManualActive(config).jobs.some(job => !isManualActiveTerminal(job.state)) });
          } catch (error) {
            throw new Error(redactError(error, config).replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL redacted]').slice(0, 1000));
          }
        } else await this.checkNativeReserve(config);
        if (!fs.existsSync(config.stopRequestFile)) {
          const record = await this.launch(config);
          fs.writeFileSync(path.join(path.dirname(config.stateFile), 'runtime.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
        }
      } else {
      if (restartClosedPosition) {
        if (!restartCandidate(config, state, false)) throw new Error('The closed-position state changed. Inspect it before starting.');
        clearPreviousStop(config);
        let recovery;
        try { recovery = await this.prepareRestart({ config }); }
        catch (error) { throw new Error(redactError(error, config)); }
        if (recovery?.restarted !== true) throw new Error('The closed-position restart could not be verified. Inspect its status.');
        config = this.loadConfig();
        state = new Journal(config.stateFile, config.ownerPublicKey, config.poolAddress).load();
      }
      const matchingPosition = Boolean(state.positionAddress) &&
        (config.positionAddress ? state.positionAddress === config.positionAddress : config.bootstrapWhenMissing === true);
      const initialBootstrap = config.walletFundingLimit !== 'positions_only' && config.bootstrapWhenMissing === true && !config.positionAddress && !state.positionAddress &&
        !state.pending && config.useWalletFunds === true && config.twoSided === true;
      if (!config.manageExistingOnly || config.executionMode !== 'rebalance' ||
          (!matchingPosition && !initialBootstrap) || state.phase !== 'ready' || state.newPositionAddress) {
        throw new Error('Select the existing position or explicitly enable a fresh-position start in native rebalance mode.');
      }
      if (state.pausedReason) throw new Error('The bot is paused. Inspect its error and status before resuming.');
      if (!restartClosedPosition) clearPreviousStop(config);
      if (config.walletFundingLimit === 'positions_only') await this.checkNativeReserve(config);
      // A fresh Stop during asynchronous closure proof cancels before spawning.
      // Never clear it a second time after the proof or archive operation.
      if (!fs.existsSync(config.stopRequestFile)) {
        const selectedPosition = state.positionAddress || config.positionAddress;
        const record = await this.launch({ ...config, positionAddress: selectedPosition || '' });
        fs.writeFileSync(path.join(path.dirname(config.stateFile), 'runtime.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
      }
      }
    } finally { this.starting = false; }
    return this.status();
  }

  stop() {
    const status = this.status();
    if (status.running) {
      const config = this.loadConfig();
      fs.writeFileSync(config.stopRequestFile, JSON.stringify({ owner: config.ownerPublicKey, requestedAt: new Date().toISOString() }), { mode: 0o600 });
    }
    return this.status();
  }

  async checkNativeReserve(config) {
    let value;
    try { value = BigInt(await this.readNativeBalance({ config })); }
    catch (error) { throw new Error(`Could not verify the native SOL reserve before starting: ${redactError(error, config)}`); }
    if (value < 0n) throw new Error('The native SOL balance could not be verified.');
    this.nativeLamports = value.toString(); this.balanceOwner = config.ownerPublicKey;
    if (value < config.minReserveLamports + config.maxTxFeeLamports) {
      throw new Error('Native SOL is below the configured SOL reserve plus the next transaction fee allowance. Add native SOL manually for the reserve, fees and rent, then refresh positions.');
    }
  }

  updateSettings({ bins } = {}) {
    if (this.selecting) throw new Error('Wait for pool selection to finish before changing bins.');
    if (!isBinWidth(bins)) throw new Error('Choose 1 through 5 bins, or 10 through 100 in steps of five.');
    const status = this.status();
    if (status.manualActiveOutstanding || status.manualSubmissionBusy) throw new Error('Resolve the manual active-bin request before changing bins.');
    if (status.running || status.stopping || status.pending) throw new Error('Stop the bot and wait for any pending transaction before changing bins.');
    if (status.config.standardBinsApplicable === false) throw new Error('Every selected position uses Edge-range mode. Change its Edge-range bin setting instead.');
    if (status.portfolio?.selections.length) throw new Error('Change each position’s bins in its own tab.');
    if (process.env.BOT_BINS !== undefined && Number(process.env.BOT_BINS) !== bins) {
      throw new Error('Remove the BOT_BINS process-environment override before changing bins here.');
    }
    const config = this.loadConfig();
    const source = fs.readFileSync(config.envFile, 'utf8');
    const pattern = /^[ \t]*(?:export[ \t]+)?BOT_BINS[ \t]*=.*$/gm;
    const updated = pattern.test(source) ? source.replace(pattern, `BOT_BINS=${bins}`) : `${source.trimEnd()}\nBOT_BINS=${bins}\n`;
    const temporary = `${config.envFile}.${process.pid}.settings.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, updated); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, config.envFile);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    return this.status();
  }

  async updatePositionSettings({ positionAddress, bins, expectedRevision } = {}) {
    if (this.selecting || this.starting || this.manualSubmitting) throw new Error('Wait for the current control request before changing position bins.');
    const status = this.status();
    if (status.running || status.stopping || status.pending || status.manualActiveOutstanding || status.manualSubmissionBusy || status.phase !== 'ready') {
      throw new Error('Stop the bot and resolve pending or staged operations before changing position bins.');
    }
    const selected = status.positionStatuses.find(item => item.positionAddress === positionAddress);
    if (!selected) throw new Error('Select and save this position before changing its bins.');
    if (selected.effectiveStrategy === 'edge-range') throw new Error('This position uses Edge-range bins. Change its Edge-range setting instead.');
    this.selecting = true;
    const config = this.loadConfig();
    try { await savePositionBins({ config, positionAddress, bins, expectedRevision, isAlive: this.isAlive }); }
    catch (error) { throw new Error(redactError(error, config)); }
    finally { this.selecting = false; }
    return this.status();
  }

  async inspectPool({ pool } = {}) {
    const status = this.status();
    if (!status.canSelectPool) throw new Error('Stop the bot and resolve pending or staged actions before loading another pool.');
    const config = this.loadConfig();
    this.selecting = true;
    try { return await this.inspectSelection({ config, pool }); }
    catch (error) { throw new Error(redactError(error, config)); }
    finally { this.selecting = false; }
  }

  async discoverPositions() {
    const status = this.status();
    if (!status.canSelectPool) throw new Error('Stop the bot and resolve pending or staged actions before refreshing positions.');
    const config = this.loadConfig();
    this.selecting = true;
    try {
      const found = await this.discoverOwned({ config });
      if (found?.complete !== true || found.owner !== config.ownerPublicKey || !Array.isArray(found.positions)) {
        throw new Error('The wallet position scan was incomplete. Try refreshing again.');
      }
      if (typeof found.nativeLamports === 'string' && /^\d+$/.test(found.nativeLamports)) {
        this.nativeLamports = found.nativeLamports; this.balanceOwner = config.ownerPublicKey;
      }
      const cleanup = this.loadPortfolio(config)
        ? await this.pruneClosedPositions({ config, discovery: found, isAlive: this.isAlive }) : null;
      this.liquidityOwner = found.owner;
      this.positionLiquidity = new Map(found.positions.map(item => [item.address,
        { poolAddress: item.poolAddress, values: publicLiquidity(item, found.scannedAt) }]));
      return { owner: found.owner, complete: true, scannedAt: found.scannedAt,
        nativeLamports: this.balanceOwner === config.ownerPublicKey ? this.nativeLamports : null,
        ...(cleanup?.changed ? { removedClosedPositions: cleanup.removed, portfolio: cleanup.portfolio } : {}),
        positions: found.positions.map(item => ({ address: item.address, poolAddress: item.poolAddress,
          pool: item.pool || null, eligible: item.eligible === true, reason: item.reason || null,
          hasLiquidity: item.hasLiquidity === true, fundedBinCount: item.fundedBinCount ?? null,
          minBinId: item.minBinId ?? null, maxBinId: item.maxBinId ?? null,
          ...publicLiquidity(item, found.scannedAt) })) };
    } catch (error) { throw new Error(redactError(error, config)); }
    finally { this.selecting = false; }
  }

  async rebalanceActive({ positionAddress, requestId } = {}) {
    if (this.manualInFlight?.requestId === requestId && this.manualInFlight.positionAddress === positionAddress) return this.manualInFlight.promise;
    const promise = this.performManualActive({ positionAddress, requestId });
    if (this.manualInFlight) return promise;
    const tracked = { positionAddress, requestId, promise };
    this.manualInFlight = tracked;
    try { return await promise; }
    finally { if (this.manualInFlight === tracked) this.manualInFlight = null; }
  }

  setActiveMode({ positionAddress, enabled, expectedRevision, expectedModeId } = {}) {
    if (typeof positionAddress !== 'string' || typeof enabled !== 'boolean') throw new Error('Choose a selected position and ON or OFF.');
    const config = this.loadConfig();
    if (enabled) {
      if (this.selecting || this.manualSubmitting || this.starting) throw new Error('Wait for the current startup or selection request before enabling active-bin mode.');
      const status = this.status();
      if (status.running && !status.activeModeCapable) throw new Error('Stop this older, unsigned, or one-time worker first. Save the mode while stopped, then Start Bot to load support.');
    }
    const mode = this.saveActiveMode({ config, positionAddress, enabled, expectedRevision, expectedModeId });
    return { ...this.status(), activeMode: mode };
  }

  setEdgeMode({ positionAddress, enabled, width, expectedRevision, expectedModeId } = {}) {
    if (typeof positionAddress !== 'string' || typeof enabled !== 'boolean' ||
        (width !== undefined && !isEdgeBinWidth(width))) throw new Error('Choose a selected position, ON or OFF, and a supported edge-range bin count.');
    const config = this.loadConfig();
    // OFF without a width is a cancellation and must remain available during a pending operation.
    if (enabled || width !== undefined) {
      if (this.selecting || this.manualSubmitting || this.starting) throw new Error('Wait for the current control request before changing edge-range mode.');
      const status = this.status();
      const target = status.positionStatuses.find(item => item.positionAddress === positionAddress);
      if (status.running || status.stopping || status.pending || status.phase !== 'ready' ||
          status.manualActiveOutstanding || !target || target.paused || target.staged) {
        throw new Error('Stop the bot and resolve pending or staged actions before enabling edge-range mode or changing its bins.');
      }
    }
    const mode = this.saveEdgeMode({ config, positionAddress, enabled,
      ...(width === undefined ? {} : { width }), expectedRevision, expectedModeId });
    return { ...this.status(), edgeMode: mode };
  }

  async performManualActive({ positionAddress, requestId } = {}) {
    if (!validManualActiveId(requestId) || typeof positionAddress !== 'string') throw new Error('Use a valid one-time request ID and selected position.');
    const config = this.loadConfig();
    const portfolio = this.loadPortfolio(config);
    const selected = portfolio?.selections.find(item => item.positionAddress === positionAddress);
    if (!selected) throw new Error('Save this owned position in the portfolio before requesting an active-bin rebalance.');
    const previous = this.loadManualActive(config).jobs.find(job => job.id === requestId);
    if (previous) {
      if (previous.positionAddress !== positionAddress || previous.owner !== config.ownerPublicKey ||
          previous.portfolioFingerprint !== portfolioFingerprint(portfolio)) throw new Error('This request ID belongs to another selection.');
      return { ...this.status(), manualActiveRequest: manualPublic(previous, config) };
    }
    if (this.selecting || this.starting || this.manualSubmitting) throw new Error('Wait for the current control request before submitting a manual action.');
    const before = this.status();
    const target = before.positionStatuses.find(item => item.positionAddress === positionAddress);
    if (!target || target.paused || target.staged || before.phase !== 'ready' || before.stopping) throw new Error('Review this selected position before requesting an active-bin rebalance.');
    if (before.running && (before.workerMode !== 'LIVE' || !before.manualActiveCapable || before.oneShotManualActive)) throw new Error('Stop this older, unsigned, unverified, or one-time worker first. Restart the bot to load these controls, or use the action while stopped.');
    if (before.pending && (!before.running || !before.canReconcilePending)) throw new Error('Reconcile the pending transaction before requesting a stopped one-time rebalance.');
    if (!before.running && before.manualActiveOutstanding) throw new Error('Resolve the outstanding manual request before launching another one-time worker.');
    const standalone = !before.running;
    this.manualSubmitting = true;
    if (standalone) this.starting = true;
    let job = null;
    try {
      if (standalone) {
        if (!fs.existsSync(config.walletFile)) throw new Error('Connect the existing wallet locally before requesting this live action.');
        clearPreviousStop(config);
      }
      const inspected = await this.inspectSelection({ config, pool: selected.pool.address });
      const identityFields = ['address', 'tokenX', 'tokenY', 'decimalsX', 'decimalsY', 'programX', 'programY'];
      if (inspected.owner !== config.ownerPublicKey || identityFields.some(field => inspected.pool?.[field] !== selected.pool[field]) ||
          !inspected.positions?.some(item => item.address === positionAddress && item.eligible)) {
        throw new Error('Fresh inspection did not find this eligible owned position in the saved pool. Refresh positions before retrying.');
      }
      if (fs.existsSync(config.stopRequestFile)) throw new Error('Stop was requested. The manual action was not queued.');
      await this.checkNativeReserve(config);
      if (fs.existsSync(config.stopRequestFile)) throw new Error('Stop was requested. The manual action was not launched.');
      if (!standalone) {
        const current = this.status();
        if (!current.running || current.workerMode !== 'LIVE' || !current.manualActiveCapable || current.stopping || current.oneShotManualActive) throw new Error('The live worker stopped or changed during inspection. Check status before retrying the manual action.');
      }
      if (portfolioFingerprint(this.loadPortfolio(config)) !== portfolioFingerprint(portfolio)) throw new Error('The selected portfolio changed during inspection. Refresh before retrying.');
      job = this.queueManual({ config, positionAddress, requestId });
      if (standalone && job.state === 'queued') {
        if (fs.existsSync(config.stopRequestFile)) {
          job = this.cancelManual({ config, requestId, message: 'Stop was requested before the one-time worker launched.' });
        } else {
          const record = await this.launch(config, { manualActiveRequestId: requestId });
          fs.writeFileSync(path.join(path.dirname(config.stateFile), 'runtime.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
          if (fs.existsSync(config.stopRequestFile)) {
            try { job = this.cancelManual({ config, requestId, message: 'Stop was requested during one-time worker startup.' }); }
            catch { /* A prepared signature remains exclusively owned by its worker for reconciliation. */ }
          }
        }
      }
    } catch (error) {
      if (job?.state === 'queued') {
        try { this.failManual({ config, requestId, state: 'failed', message: redactError(error, config).slice(0, 1000) }); }
        catch { /* A claimed or submitted job belongs to its worker and must reconcile. */ }
      }
      throw new Error(redactError(error, config));
    } finally { this.manualSubmitting = false; if (standalone) this.starting = false; }
    return { ...this.status(), manualActiveRequest: job ? manualPublic(job, config) : null };
  }

  async selectPortfolio({ selections, fundingPolicy } = {}) {
    const status = this.status();
    if (!status.canSelectPool) throw new Error('Stop the bot and resolve pending or staged actions before changing selected positions.');
    const config = this.loadConfig();
    this.selecting = true;
    try {
      const result = await this.savePortfolio({ config, selections, fundingPolicy, isAlive: this.isAlive });
      if (result?.selected !== true) throw new Error('The selected positions could not be confirmed.');
    } catch (error) { throw new Error(redactError(error, config)); }
    finally { this.selecting = false; }
    return this.status();
  }

  async selectPool({ pool, positionAddress } = {}) {
    const status = this.status();
    if (!status.canSelectPool) throw new Error('Stop the bot and resolve pending or staged actions before selecting another pool.');
    this.selecting = true;
    const config = this.loadConfig();
    try {
      const result = this.loadPortfolio(config)
        ? await this.savePortfolio({ config, selections: [{ poolAddress: parsePoolAddress(pool), positionAddress }], fundingPolicy: 'positions_only', isAlive: this.isAlive })
        : await this.saveSelection({ config, pool, positionAddress, isAlive: this.isAlive });
      if (result?.selected !== true) throw new Error('The pool selection could not be confirmed.');
    } catch (error) { throw new Error(redactError(error, config)); }
    finally { this.selecting = false; }
    return this.status();
  }
}
