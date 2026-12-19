import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PublicKey } from '@solana/web3.js';
import { POOL } from './config.mjs';
import { readBotConfig, redactError, solToLamports } from './bot-config.mjs';
import { readWalletOwner, loadWallet } from './wallet.mjs';
import { Journal, json } from './journal.mjs';
import { getWalletBalances } from './balances.mjs';
import { createMeteoraAdapter } from './meteora.mjs';
import { BotEngine } from './engine.mjs';
import { isRpcRateLimitError, isRpcUnavailableError } from './rpc.mjs';
import { createRpcConnection } from './rpc-connection.mjs';
import { readPortfolio } from './portfolio-store.mjs';

export function createConnection(config) {
  return createRpcConnection(config);
}

export async function initializeAdapter({ createAdapter, config, logger = () => {}, now = Date.now, sleep = delay }) {
  const stopped = () => Boolean(config.stopRequestFile && fs.existsSync(config.stopRequestFile));
  while (!stopped()) {
    try { return await createAdapter(); }
    catch (error) {
      const limited = isRpcRateLimitError(error), unavailable = isRpcUnavailableError(error);
      if (!limited && !unavailable) throw error;
      const retryAfterMs = Math.min(unavailable ? 30000 : 2147000000,
        Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : 10000);
      logger({ event: limited ? 'rpc_rate_limited' : 'rpc_unavailable', stage: 'startup', retryAfterMs,
        message: 'The RPC connection is temporarily unavailable. Waiting before connecting again; trading has not started.' });
      const retryAt = now() + retryAfterMs;
      while (!stopped() && now() < retryAt) await sleep(Math.min(250, retryAt - now()));
    }
  }
  return null;
}

function publicOwner(config) {
  const savedOwner = readWalletOwner(config.walletFile);
  const suppliedOwner = config.ownerPublicKey ? new PublicKey(config.ownerPublicKey) : null;
  if (savedOwner && suppliedOwner && !savedOwner.equals(suppliedOwner)) throw new Error('BOT_OWNER_PUBLIC_KEY does not match the configured wallet.');
  const owner = suppliedOwner || savedOwner;
  if (!owner) throw new Error('Run npm.cmd run setup with a public wallet address first.');
  return owner;
}

export function parseBotOptions(command, args, baseConfig) {
  if (!['run', 'doctor', 'status'].includes(command)) throw new Error('Unknown command. Use --help.');
  const flags = new Set();
  let initialDepositLamports;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (flags.has(arg)) throw new Error('Duplicate option. Use --help.');
    flags.add(arg);
    if (arg === '--deposit-sol') {
      const value = args[++index];
      initialDepositLamports = solToLamports(value ?? '', '--deposit-sol');
      if (initialDepositLamports <= 0n) throw new Error('--deposit-sol must be greater than zero.');
    } else if (!['--live', '--once', '--resume', '--offline'].includes(arg)) {
      throw new Error('Unknown option. Use --help.');
    }
  }
  if (flags.has('--resume') && !flags.has('--live')) throw new Error('--resume requires --live; inspect npm run status first.');
  if (command !== 'run' && ['--live', '--once', '--resume', '--deposit-sol'].some(flag => flags.has(flag))) {
    throw new Error('Trading options require the run command.');
  }
  if (flags.has('--offline') && command !== 'doctor') throw new Error('--offline requires the doctor command.');
  if (initialDepositLamports !== undefined) {
    if (baseConfig.manageExistingOnly) throw new Error('--deposit-sol cannot be used in existing-position-only mode.');
    if (!flags.has('--once') || flags.has('--resume')) throw new Error('--deposit-sol requires --once and cannot be combined with --resume.');
    if (baseConfig.startingSide !== 'SOL') throw new Error('--deposit-sol requires BOT_START_ASSET=SOL.');
    if (baseConfig.positionAddress) throw new Error('--deposit-sol creates a first position only; BOT_POSITION_ADDRESS must be empty.');
  }
  return {
    config: { ...baseConfig, ...(initialDepositLamports === undefined ? {} : { initialDepositLamports }) },
    live: flags.has('--live'), once: flags.has('--once'), resume: flags.has('--resume'), offline: flags.has('--offline'),
  };
}

export async function runLoop({ engine, connection, config, logger, once = false }) {
  const stopRequested = () => Boolean(config.stopRequestFile && fs.existsSync(config.stopRequestFile));
  if (stopRequested()) {
    logger({ event: 'stopping', message: 'Stop requested before trading started.' });
    return;
  }
  if (once) return engine.tick();
  let stop = false;
  let requested = false;
  let running = false;
  let scheduled = null;
  let failures = 0;
  let rpcWaiting = false;
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const stopLoop = () => {
    if (stop) return;
    stop = true;
    if (scheduled) clearTimeout(scheduled);
    logger({ event: 'stopping', message: 'Waiting for any submitted transaction to finish reconciliation; the position remains open.' });
    if (!running) finish();
  };
  const drain = async () => {
    scheduled = null;
    if (running || stop) return;
    running = true;
    try {
      while (requested && !stop) {
        if (stopRequested()) { stopLoop(); break; }
        requested = false;
        try {
          await engine.tick();
          if (rpcWaiting) logger({ event: 'rpc_recovered', message: 'RPC requests are working again.' });
          rpcWaiting = false;
          failures = 0;
        } catch (error) {
          const rateLimited = error?.status !== 'failed' && isRpcRateLimitError(error);
          const unavailable = error?.status !== 'failed' && isRpcUnavailableError(error);
          const waiting = rateLimited || unavailable;
          if (waiting) rpcWaiting = true;
          if (!waiting) failures++;
          logger({ event: rateLimited ? 'rpc_rate_limited' : unavailable ? 'rpc_unavailable' : 'error', stage: 'management',
            retryAfterMs: waiting ? error.retryAfterMs || 10000 : undefined,
            message: redactError(error, config), pendingSignature: engine.state.pending?.signature });
          if (engine.state.pausedReason) { stop = true; break; }
          // Retry means read and replan, or reconcile the stored exact signature.
          // It never resubmits an ambiguous transaction with a different signature.
          const backoff = waiting ? Math.min(unavailable ? 30000 : 2147000000, Math.max(1000, error.retryAfterMs || 10000))
            : Math.min(config.retryBackoffMs * 2 ** Math.min(failures - 1, 4), 30000);
          const retryAt = Date.now() + backoff;
          while (!stop && Date.now() < retryAt) {
            if (stopRequested()) { stopLoop(); break; }
            await delay(Math.min(250, retryAt - Date.now()));
          }
          if (!stop) requested = true;
        }
      }
    } finally {
      running = false;
      if (stop) finish();
      else if (requested && !scheduled) scheduled = setTimeout(drain, config.debounceMs);
    }
  };
  const request = () => {
    if (stopRequested()) { stopLoop(); return; }
    if (stop) return;
    requested = true;
    if (!running && !scheduled) scheduled = setTimeout(drain, config.debounceMs);
  };
  let lastNotifiedActiveBin;
  const onPoolUpdate = account => {
    if (typeof engine.adapter.decodeActiveBin !== 'function') return request();
    try {
      const activeBin = engine.adapter.decodeActiveBin(account);
      if (activeBin !== lastNotifiedActiveBin) {
        lastNotifiedActiveBin = activeBin;
        request();
      }
    } catch (error) {
      logger({ event: 'pool_stream_decode_error', message: redactError(error, config) });
      request();
    }
  };
  let subscription = null;
  let walletSubscription = null;
  let interval = null;
  let stopInterval = null;
  try {
    process.once('SIGINT', stopLoop);
    process.once('SIGTERM', stopLoop);
    subscription = connection.onAccountChange(new PublicKey(config.poolAddress || POOL.address), onPoolUpdate, 'confirmed');
    walletSubscription = connection.onAccountChange(engine.owner, request, 'confirmed');
    interval = setInterval(request, config.fallbackPollMs);
    if (config.stopRequestFile) {
      stopInterval = setInterval(() => {
        if (fs.existsSync(config.stopRequestFile)) stopLoop();
      }, 500);
    }
    logger({ event: 'watching', pool: config.poolAddress || POOL.address, streaming: true, fallbackPollMs: config.fallbackPollMs });
    request();
    await finished;
  }
  finally {
    stop = true;
    clearInterval(interval);
    clearInterval(stopInterval);
    if (scheduled) clearTimeout(scheduled);
    process.removeListener('SIGINT', stopLoop);
    process.removeListener('SIGTERM', stopLoop);
    await Promise.allSettled([subscription, walletSubscription]
      .filter(id => id !== null)
      .map(id => Promise.resolve().then(() => connection.removeAccountChangeListener(id))));
  }
}

async function main() {
  const [command = 'run', ...args] = process.argv.slice(2);
  if (command === '--help' || args.includes('--help')) {
    console.log('Use npm.cmd start to manage your saved portfolio through the local dashboard.');
    console.log('Usage: node src/bot.mjs run [--live] [--once] [--resume]');
    console.log('       node src/bot.mjs doctor [--offline]');
    console.log('       node src/bot.mjs status');
    console.log('Default execution is unsigned dry-run simulation. --live is the explicit trading switch.');
    console.log('The standalone profile manages existing positions only. Live strategies may swap assets.');
    return;
  }
  const baseConfig = readBotConfig();
  if (readPortfolio(baseConfig)) return (await import('./portfolio-bot.mjs')).main(process.argv.slice(2));
  const options = parseBotOptions(command, args, baseConfig);
  const { config, live } = options;
  const logger = (entry) => console.log(json({ at: new Date().toISOString(), ...(typeof entry === 'object' ? entry : { message: String(entry) }) }));
  if (command === 'doctor' && options.offline) {
    console.log(json({ sdkLoaded: true, pool: config.poolAddress || POOL.address, bins: config.width, mode: config.executionMode,
      reserveLamports: config.minReserveLamports, manageExistingOnly: config.manageExistingOnly,
      useWalletFunds: config.useWalletFunds, twoSided: config.twoSided,
      compoundThresholdUsdcMicro: config.compoundThresholdUsdcMicro, envFile: config.envFile,
      walletConfigured: fs.existsSync(config.walletFile), signing: false, networkRequests: false }));
    return;
  }
  const owner = publicOwner(config);
  const connection = createConnection(config);
  const journal = new Journal(config.stateFile, owner.toBase58(), config.poolAddress);
  if (command === 'status') {
    console.log(json({ owner: owner.toBase58(), stateFile: config.stateFile, state: journal.load(),
      balances: await getWalletBalances(connection, owner, config.pool), signing: false }));
    return;
  }
  if (command === 'doctor') {
    const adapter = await createMeteoraAdapter({ connection, owner, config });
    const [snapshot, balances] = await Promise.all([
      adapter.refresh({ positionAddress: config.positionAddress || null }),
      getWalletBalances(connection, owner, config.pool),
    ]);
    console.log(json({ owner: owner.toBase58(), pool: snapshot.poolAddress, activeBin: snapshot.activeBin,
      positions: snapshot.positions.map(({ sdkPosition, ...position }) => position), balances,
      reserveLamports: config.minReserveLamports, walletFile: config.walletFile, envFile: config.envFile,
      signing: false, tradingEnabled: false }));
    return;
  }
  journal.lock();
  try {
    // A later explicit start supersedes an old stop request, after acquiring the
    // journal lock that prevents a second process from clearing a live stop.
    if (process.env.BOT_CONTROLLED_START !== 'true' && fs.existsSync(config.stopRequestFile)) {
      const stopRequest = JSON.parse(fs.readFileSync(config.stopRequestFile, 'utf8'));
      if (stopRequest.owner !== owner.toBase58()) throw new Error('Unrecognized stop request; inspect the control file before starting.');
      fs.unlinkSync(config.stopRequestFile);
    }
    if (fs.existsSync(config.stopRequestFile)) {
      logger({ event: 'stopping', message: 'Stop requested before trading started.' });
      return;
    }
    logger({ event: 'initializing', mode: live ? 'LIVE' : 'DRY_RUN', owner: owner.toBase58(),
      message: 'Connecting to Solana before trading starts.' });
    const adapter = await initializeAdapter({ createAdapter: () => createMeteoraAdapter({ connection, owner, config }), config, logger });
    if (!adapter) return;
    if (fs.existsSync(config.stopRequestFile)) {
      logger({ event: 'stopping', message: 'Stop requested during startup; no new trade will be submitted.' });
      return;
    }
    const state = journal.load();
    if (config.initialDepositLamports !== undefined &&
        (state.phase !== 'ready' || state.positionAddress || state.newPositionAddress || state.pending)) {
      throw new Error('First-position test found an existing or unresolved position. Inspect status before another action.');
    }
    if (options.resume) {
      state.pausedReason = null;
      state.consecutiveFailures = 0;
      journal.save(state);
    }
    const wallet = live ? loadWallet(config.walletFile) : undefined;
    if (wallet && !wallet.publicKey.equals(owner)) throw new Error('Signing wallet identity does not match the selected owner.');
    const engine = new BotEngine({ connection, adapter, owner, wallet, config, journal, state, live, logger });
    logger({ event: 'start', mode: live ? 'LIVE' : 'DRY_RUN', owner: owner.toBase58(), pool: config.poolAddress || POOL.address,
      reserveLamports: config.minReserveLamports, manageExistingOnly: config.manageExistingOnly,
      initialDepositLamports: config.initialDepositLamports,
      useWalletFunds: config.useWalletFunds, twoSided: config.twoSided,
      compoundThresholdUsdcMicro: config.compoundThresholdUsdcMicro,
      feePolicy: config.manageFees === false ? 'disabled' : config.compoundThresholdUsdcMicro !== undefined ? 'threshold_compound' : 'new_position_only',
      swapPolicy: 'strategy_dependent' });
    await runLoop({ engine, connection, config, logger, once: options.once });
    if (engine.state.pausedReason) throw new Error(`Bot paused: ${engine.state.pausedReason}`);
  } finally { journal.unlock(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    let config;
    try { config = readBotConfig(); } catch { /* Report the original configuration error. */ }
    console.error(redactError(error, config));
    process.exitCode = 1;
  });
}
