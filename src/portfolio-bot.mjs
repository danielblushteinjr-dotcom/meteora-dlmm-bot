import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { readBotConfig, redactError } from './bot-config.mjs';
import { readWalletOwner, loadWallet } from './wallet.mjs';
import { readPortfolio, portfolioFingerprint, portfolioPositionConfig } from './portfolio-store.mjs';
import { createConnection, initializeAdapter } from './bot.mjs';
import { createMeteoraAdapter } from './meteora.mjs';
import { Journal, json } from './journal.mjs';
import { BotEngine } from './engine.mjs';
import { runPortfolio } from './portfolio-runtime.mjs';
import { getWalletBalances } from './balances.mjs';
import { readManualActive, claimManualActive, updateManualActive, validManualActiveId, isManualActiveTerminal } from './manual-active-store.mjs';
import { getActiveMode } from './active-mode-store.mjs';
import { getEdgeMode } from './edge-mode-store.mjs';
import { PositionResidualManager } from './position-residual-manager.mjs';

export function parsePortfolioOptions(argv = []) {
  const [command = 'run', ...args] = argv;
  if (command === '--help' || args.includes('--help')) return { help: true };
  if (!['run', 'status', 'doctor'].includes(command)) throw new Error('Use run, status or doctor for selected positions.');
  const flags = new Set(); let manualActiveRequestId;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (flags.has(arg)) throw new Error('Unsupported or duplicate portfolio option.');
    flags.add(arg);
    if (arg === '--manual-active') {
      manualActiveRequestId = args[++index];
      if (!validManualActiveId(manualActiveRequestId)) throw new Error('--manual-active requires a valid UUID request ID.');
    } else if (!['--live', '--once', '--resume', '--offline'].includes(arg)) throw new Error('Unsupported portfolio option. Deposit and create switches are disabled.');
  }
  if (command !== 'run' && ['--live', '--once', '--resume'].some(arg => flags.has(arg))) throw new Error('Trading switches require run.');
  if (flags.has('--offline') && command !== 'doctor') throw new Error('--offline requires doctor.');
  if (flags.has('--resume') && !flags.has('--live')) throw new Error('--resume requires explicit --live.');
  if (manualActiveRequestId && (command !== 'run' || !flags.has('--live') || !flags.has('--once') || flags.has('--resume'))) throw new Error('A dedicated manual request requires run --live --once and cannot resume automatic management.');
  return { command, live: flags.has('--live'), once: flags.has('--once'), resume: flags.has('--resume'), offline: flags.has('--offline'), manualActiveRequestId };
}

export function createManualActiveCoordinator({ config, entries, fingerprint, store = { readManualActive, claimManualActive, updateManualActive } }) {
  const bound = job => job.owner === config.ownerPublicKey && job.portfolioFingerprint === fingerprint && job.placement === 'active' &&
    entries.some(entry => entry.config.poolAddress === job.poolAddress && entry.config.positionAddress === job.positionAddress);
  const update = (job, state, details = {}) => store.updateManualActive({ config, requestId: job.id, state, ...details });
  return {
    async recover() {
      for (const job of store.readManualActive(config).jobs) {
        if (isManualActiveTerminal(job.state) || !bound(job)) continue;
        const entry = entries.find(item => item.config.positionAddress === job.positionAddress);
        const state = entry.engine.state;
        if (state.pending?.manualActiveRequestId === job.id) await update(job, 'uncertain', { signature: state.pending.signature });
        else if (!state.pending && state.lastManualActive?.requestId === job.id) await update(job, 'confirmed', { signature: state.lastManualActive.signature });
        else if (!state.pending && job.signature && state.lastFailure?.signature === job.signature) await update(job, 'failed', { signature: job.signature, message: 'The exact recorded manual transaction failed. A new request is required.' });
        else if (!state.pending && job.state !== 'queued' && job.claimedByPid === process.pid) await update(job, 'failed', { message: 'No verified final manual receipt exists. This request will not be executed again.' });
        else if (!state.pending && job.state === 'claimed') {
          // The store may reap a dead owner's abandoned claim. A claimed job
          // can never become queued again, so this cannot authorize a trade.
          store.claimManualActive({ config, requestId: job.id });
        }
      }
    },
    async claim(requestId) {
      if (!store.readManualActive(config).jobs.some(job => job.state === 'queued' && (!requestId || job.id === requestId))) return null;
      const job = store.claimManualActive({ config, requestId });
      if (job && !bound(job)) { await update(job, 'failed', { message: 'The selected wallet, pool or position changed before execution.' }); return null; }
      return job;
    },
    async prepared(job, pending) { return update(job, 'submitted', { signature: pending.signature }); },
    async settle(job, engine, error) {
      const state = engine.state;
      if (!state.pending && state.lastManualActive?.requestId === job.id) return update(job, 'confirmed', { signature: state.lastManualActive.signature });
      if (state.pending?.manualActiveRequestId === job.id) return update(job, 'uncertain', { signature: state.pending.signature });
      const next = error?.code === 'MANUAL_ACTIVE_EXPIRED' ? 'expired' : error?.code === 'STOP_REQUESTED' ? 'canceled' : 'failed';
      return update(job, next, { message: redactError(error ?? new Error('No final confirmed manual receipt was produced.'), config)
        .replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL redacted]').slice(0, 1000) });
    },
  };
}

/** CLI driver; injectable dependencies are used only by isolated tests. */
export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const options = parsePortfolioOptions(argv);
  const print = dependencies.print ?? console.log;
  if (options.help) {
    print('Usage: node src/portfolio-bot.mjs run [--live] [--once] [--resume] [--manual-active UUID] | status | doctor [--offline]');
    print('Default is unsigned simulation. Live strategies can swap position assets. The wallet pays costs. Fee management is optional.');
    return;
  }
  const readConfig = dependencies.readConfig ?? readBotConfig;
  const loadSelections = dependencies.readPortfolio ?? readPortfolio;
  const makeJournal = dependencies.journalFactory ?? ((file, owner, pool) => new Journal(file, owner, pool));
  const config = readConfig();
  const portfolio = loadSelections(config);
  if (!portfolio || !portfolio.selections.length) throw new Error('No selected portfolio is configured. Load and save one to three owned positions first.');
  const owner = new PublicKey(config.ownerPublicKey);
  if (portfolio.owner !== owner.toBase58()) throw new Error('The selected portfolio belongs to another wallet.');
  const selected = portfolio.selections.map(selection => ({ ...portfolioPositionConfig(config, selection,
    { count: portfolio.selections.length, fundingPolicy: portfolio.fundingPolicy }),
    positionResidualTracking: options.command === 'run' && options.live === true && !options.manualActiveRequestId }));
  const logger = dependencies.logger ?? (entry => print(json({ at: new Date().toISOString(), ...entry })));
  let dedicatedJob;
  if (options.manualActiveRequestId) {
    const job = (dependencies.manualStore?.readManualActive ?? readManualActive)(config).jobs.find(item => item.id === options.manualActiveRequestId);
    if (!job || job.portfolioFingerprint !== portfolioFingerprint(portfolio)) throw new Error('The manual request does not match the current selected portfolio.');
    if (isManualActiveTerminal(job.state)) { logger({ event: 'manual_active_terminal', requestId: job.id, state: job.state }); return; }
    dedicatedJob = job;
  }
  if (options.command === 'doctor' && options.offline) {
    print(json({ owner: owner.toBase58(), pools: selected.map(item => ({ address: item.poolAddress, position: item.positionAddress, stateFile: item.stateFile })),
      fundingPolicy: 'positions_only', reserveLamports: config.minReserveLamports, signing: false, networkRequests: false }));
    return;
  }
  const savedOwner = (dependencies.readWalletOwner ?? readWalletOwner)(config.walletFile);
  if (savedOwner && !savedOwner.equals(owner)) throw new Error('Signing wallet identity does not match the portfolio owner.');
  const connection = (dependencies.createConnection ?? createConnection)(config);
  if (options.command === 'status') {
    print(json({ owner: owner.toBase58(), fundingPolicy: 'positions_only', signing: false,
      positions: selected.map(item => ({ pool: item.pool, state: makeJournal(item.stateFile, owner.toBase58(), item.poolAddress).load() })) }));
    return;
  }
  const buildAdapter = dependencies.createAdapter ?? createMeteoraAdapter;
  if (options.command === 'doctor') {
    const results = [];
    for (const item of selected) {
      const adapter = await buildAdapter({ connection, owner, config: item });
      const snapshot = await adapter.refresh({ positionAddress: item.positionAddress, discover: false });
      const balances = await (dependencies.balanceReader ?? getWalletBalances)(connection, owner, item.pool);
      results.push({ pool: item.pool, positions: snapshot.positions.map(({ sdkPosition, ...position }) => position), balances });
    }
    print(json({ owner: owner.toBase58(), fundingPolicy: 'positions_only', signing: false, tradingEnabled: false, positions: results }));
    return;
  }
  const rootJournal = makeJournal(config.stateFile, owner.toBase58(), config.poolAddress);
  const journals = [];
  rootJournal.lock();
  try {
    const walletState = rootJournal.load();
    const residualManager = options.live ? (dependencies.residualManagerFactory ?? (args => new PositionResidualManager(args)))({
      connection, journal: rootJournal, walletState, owner: owner.toBase58(), logger }) : null;
    if (walletState.pending || walletState.phase !== 'ready' || walletState.newPositionAddress || walletState.nextSide) {
      throw new Error('Resolve the wallet journal pending or staged operation before starting selected positions.');
    }
    if (portfolioFingerprint(loadSelections(config)) !== portfolioFingerprint(portfolio)) throw new Error('Selected pools changed before startup. Reload the selection.');
    if (process.env.BOT_CONTROLLED_START !== 'true' && config.stopRequestFile && fs.existsSync(config.stopRequestFile)) {
      const stop = JSON.parse(fs.readFileSync(config.stopRequestFile, 'utf8'));
      if (stop.owner !== owner.toBase58()) throw new Error('Unrecognized global Stop request.');
      fs.unlinkSync(config.stopRequestFile);
    }
    const stopped = () => Boolean(config.stopRequestFile && fs.existsSync(config.stopRequestFile));
    if (stopped()) return;
    const states = selected.map(item => {
      const journal = makeJournal(item.stateFile, owner.toBase58(), item.poolAddress);
      journal.lock(); journals.push(journal);
      const state = journal.load();
      if (state.positionAddress && state.positionAddress !== item.positionAddress) throw new Error('A selected journal tracks another position.');
      if (state.phase !== 'ready' || state.newPositionAddress || state.nextSide ||
          (state.pending && (state.pending.kind !== 'rebalance' || state.pending.positionAddress !== item.positionAddress))) {
        throw new Error('Selected positions must be manually created, ready and free of staged creation or closure.');
      }
      if (options.resume) { state.pausedReason = null; state.consecutiveFailures = 0; journal.save(state); }
      return { config: item, journal, state };
    });
    const makeEngine = dependencies.engineFactory ?? (args => new BotEngine(args));
    const entries = [];
    for (const item of states) {
      if (dedicatedJob && item.config.positionAddress !== dedicatedJob.positionAddress && !item.state.pending) { entries.push({ ...item, adapter: null }); continue; }
      if (item.state.pausedReason && !item.state.pending) { entries.push({ ...item, adapter: null }); continue; }
      let adapter;
      try {
        if (dedicatedJob) {
          if (!item.state.pending && dedicatedJob.state === 'queued' &&
              (!Number.isSafeInteger(dedicatedJob.expiresAtMs) || Date.now() >= dedicatedJob.expiresAtMs)) {
            throw Object.assign(new Error('The manual request expired during startup.'), { code: 'MANUAL_ACTIVE_EXPIRED' });
          }
          adapter = await buildAdapter({ connection, owner, config: item.config });
        } else adapter = await initializeAdapter({ config: item.config, logger,
          createAdapter: () => buildAdapter({ connection, owner, config: item.config }) });
      } catch (error) {
        if (stopped()) return;
        if (item.state.pending) throw new Error('A selected position with an unresolved transaction could not initialize. All portfolio spending remains blocked.');
        if (dedicatedJob) {
          const message = redactError(error, config).replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL redacted]').slice(0, 1000);
          (dependencies.manualStore?.updateManualActive ?? updateManualActive)({ config, requestId: dedicatedJob.id,
            state: error.code === 'MANUAL_ACTIVE_EXPIRED' ? 'expired' : 'failed', message });
          logger({ event: 'manual_active_startup_failed', requestId: dedicatedJob.id, message });
          return;
        }
        item.state.pausedReason = `Position startup failed: ${redactError(error, item.config)}`;
        if (options.live) item.journal.save(item.state);
        logger({ event: 'position_paused', stage: 'startup', pool: item.config.poolAddress,
          position: item.config.positionAddress, message: item.state.pausedReason });
        entries.push({ ...item, adapter: null });
        continue;
      }
      if (!adapter || stopped()) return;
      entries.push({ ...item, adapter });
    }
    if (entries.every(item => item.state.pausedReason && !item.state.pending)) {
      logger({ event: 'portfolio_all_paused', message: 'All selected positions require inspection. No signing wallet was loaded.' });
      return { pending: [], paused: entries.map(item => item.config.positionAddress), errors: [] };
    }
    const wallet = options.live ? (dependencies.loadWallet ?? loadWallet)(config.walletFile) : undefined;
    if (wallet && !wallet.publicKey.equals(owner)) throw new Error('Signing wallet identity does not match the portfolio owner.');
    if (stopped()) return;
    for (const item of entries) item.engine = makeEngine({ connection, owner, wallet, config: item.config,
      journal: item.journal, state: item.state, adapter: item.adapter, live: options.live,
      residualManager,
      activeModeReader: dependencies.activeModeReader ?? getActiveMode,
      edgeModeReader: dependencies.edgeModeReader ?? getEdgeMode,
      logger: entry => logger({ pool: item.config.poolAddress, position: item.config.positionAddress, ...entry }) });
    const manualActive = options.live ? (dependencies.manualCoordinatorFactory ?? createManualActiveCoordinator)({
      config, entries, fingerprint: portfolioFingerprint(portfolio), ...(dependencies.manualStore ? { store: dependencies.manualStore } : {}) }) : undefined;
    logger({ event: options.manualActiveRequestId ? 'manual_active_worker_start' : 'portfolio_start',
      ...(options.manualActiveRequestId ? { requestId: options.manualActiveRequestId } : {}), mode: options.live ? 'LIVE' : 'DRY_RUN', owner: owner.toBase58(),
      activeModeProtocolVersion: 1, activeEqualProtocolVersion: 2, activeShiftProtocolVersion: 1, edgeModeProtocolVersion: 4, manualActiveProtocolVersion: 1, solFeeCompoundingProtocolVersion: 1,
      activeRecycleProtocolVersion: 1,
      activeFeeProtocolVersion: 1,
      feeManagementProtocolVersion: 1, manageFees: config.manageFees !== false,
      feeCompoundRetryProtocolVersion: 1,
      positionResidualProtocolVersion: 1,
      fundingPolicy: 'positions_only', swapPolicy: 'strategy_dependent', reserveLamports: config.minReserveLamports,
      positions: selected.map(item => ({ pool: item.poolAddress, position: item.positionAddress })) });
    return await (dependencies.runPortfolio ?? runPortfolio)({ connection, baseConfig: config, entries, logger, once: options.once,
      manualActive, manualRequestId: options.manualActiveRequestId });
  } finally {
    for (const journal of journals.reverse()) journal.unlock();
    rootJournal.unlock();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { let config; try { config = readBotConfig(); } catch {} console.error(redactError(error, config)); process.exitCode = 1; });
}
