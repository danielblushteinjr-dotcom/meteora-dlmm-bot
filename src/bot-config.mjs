import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { MIN_RESERVE_LAMPORTS } from './strategy.mjs';
import { poolFromEnvironment, sideForAsset, DEFAULT_POOL } from './pool-config.mjs';
import { isBinWidth } from './bin-widths.mjs';

export const APP_DIR = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'MeteoraDLMM-Standalone')
  : path.join(os.homedir(), '.config', 'meteora-dlmm-standalone');

export function solToLamports(value, label = 'SOL amount') {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,9})?$/.test(text)) throw new Error(`${label} must be a nonnegative decimal with at most 9 places.`);
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'));
}

export function usdToUsdcMicro(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) throw new Error('The USD compounding threshold must have at most six decimal places.');
  const [whole, fraction = ''] = text.split('.');
  const result = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  if (result <= 0n) throw new Error('The USD compounding threshold must be positive.');
  return result;
}

function booleanSetting(env, name) {
  const value = env[name] || 'false';
  if (!['true', 'false'].includes(value)) throw new Error(`${name} must be true or false.`);
  return value === 'true';
}

function integer(value, fallback, minimum, maximum, label) {
  const text = value ?? String(fallback);
  if (!/^\d+$/.test(text)) throw new Error(`${label} must be a whole number.`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) throw new Error(`${label} must be between ${minimum} and ${maximum}.`);
  return number;
}

export function readBotConfig(environment = process.env) {
  const envFile = path.resolve(environment.BOT_ENV_FILE || path.join(APP_DIR, 'bot.env'));
  const saved = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  const env = { ...saved, ...environment };
  const pool = poolFromEnvironment(env);
  const rpcHttpUrl = env.RPC_HTTP_URL || 'https://api.mainnet-beta.solana.com';
  const http = new URL(rpcHttpUrl);
  if (!['http:', 'https:'].includes(http.protocol)) throw new Error('RPC_HTTP_URL must use http or https.');
  const rpcWsUrl = env.RPC_WS_URL || rpcHttpUrl.replace(/^http/, 'ws');
  if (!['ws:', 'wss:'].includes(new URL(rpcWsUrl).protocol)) throw new Error('RPC_WS_URL must use ws or wss.');
  const width = integer(env.BOT_BINS, 2, 1, 100, 'BOT_BINS');
  const edgeSwapSlippageBps = integer(env.BOT_EDGE_SWAP_SLIPPAGE_BPS, 0, 0, 10, 'BOT_EDGE_SWAP_SLIPPAGE_BPS');
  if (!isBinWidth(width)) throw new Error('BOT_BINS must be 1 through 5, or a multiple of five from 10 through 100.');
  const oneBinAssetPolicy = env.BOT_ONE_BIN_ASSET || 'larger';
  if (!['larger', 'SOL', 'USDC', 'X', 'Y'].includes(oneBinAssetPolicy)) throw new Error('BOT_ONE_BIN_ASSET must be larger, X, Y, SOL, or USDC.');
  if (oneBinAssetPolicy !== 'larger') sideForAsset(oneBinAssetPolicy, pool);
  const startingSide = env.BOT_START_ASSET || (pool.address === DEFAULT_POOL.address ? 'SOL' : 'X');
  if (!['SOL', 'USDC', 'X', 'Y'].includes(startingSide)) throw new Error('BOT_START_ASSET must identify token X or Y.');
  sideForAsset(startingSide, pool);
  const executionMode = env.BOT_EXECUTION_MODE || 'rebalance';
  if (!['rebalance', 'recreate'].includes(executionMode)) throw new Error('BOT_EXECUTION_MODE must be rebalance or recreate.');
  const manageExistingText = env.BOT_MANAGE_EXISTING_ONLY || 'false';
  if (!['true', 'false'].includes(manageExistingText)) throw new Error('BOT_MANAGE_EXISTING_ONLY must be true or false.');
  const manageExistingOnly = manageExistingText === 'true';
  const positionAddress = env.BOT_POSITION_ADDRESS || '';
  const bootstrapWhenMissing = booleanSetting(env, 'BOT_BOOTSTRAP_NEW_POSITION');
  if (bootstrapWhenMissing && pool.address !== DEFAULT_POOL.address) throw new Error('Create a position manually before selecting a different DLMM pool.');
  if (manageExistingOnly && ((!positionAddress && !bootstrapWhenMissing) || executionMode !== 'rebalance')) {
    throw new Error('Existing-position-only mode requires BOT_POSITION_ADDRESS and BOT_EXECUTION_MODE=rebalance.');
  }
  const useWalletFunds = booleanSetting(env, 'BOT_USE_WALLET_FUNDS');
  const twoSided = booleanSetting(env, 'BOT_TWO_SIDED');
  const manageFees = booleanSetting(env, 'BOT_MANAGE_FEES');
  if (bootstrapWhenMissing && (!manageExistingOnly || !useWalletFunds || !twoSided || positionAddress || executionMode !== 'rebalance')) {
    throw new Error('New-position startup requires native wallet-funded management, two-sided mode, and no preselected position.');
  }
  const compoundThresholdUsdcMicro = env.BOT_COMPOUND_THRESHOLD_USD
    ? usdToUsdcMicro(env.BOT_COMPOUND_THRESHOLD_USD) : undefined;
  if (compoundThresholdUsdcMicro !== undefined && compoundThresholdUsdcMicro < 10_000_000n) {
    throw new Error('The LP-fee compounding threshold cannot be below $10.');
  }
  if ((useWalletFunds || twoSided || compoundThresholdUsdcMicro !== undefined) &&
      (!manageExistingOnly || executionMode !== 'rebalance' || (!positionAddress && !bootstrapWhenMissing))) {
    throw new Error('Wallet funding and fee compounding require a selected existing position in native rebalance mode.');
  }
  if ((twoSided || compoundThresholdUsdcMicro !== undefined) && !useWalletFunds) {
    throw new Error('Two-sided funding and compounding require BOT_USE_WALLET_FUNDS=true.');
  }
  if (useWalletFunds && !twoSided) throw new Error('Wallet-funded rebalancing requires BOT_TWO_SIDED=true.');
  const stateFile = path.resolve(env.BOT_STATE_FILE || path.join(APP_DIR, 'state.json'));
  const minReserveLamports = solToLamports(env.BOT_MIN_SOL || '0.5', 'BOT_MIN_SOL');
  if (minReserveLamports < MIN_RESERVE_LAMPORTS) throw new Error('BOT_MIN_SOL cannot be below 0.05 SOL.');
  const priorityFeeLamports = solToLamports(env.BOT_PRIORITY_FEE_SOL || '0.00005', 'BOT_PRIORITY_FEE_SOL');
  const maxTxFeeLamports = solToLamports(env.BOT_MAX_TX_FEE_SOL || '0.0001', 'BOT_MAX_TX_FEE_SOL');
  if (priorityFeeLamports >= maxTxFeeLamports) throw new Error('BOT_MAX_TX_FEE_SOL must exceed the priority fee, leaving room for signature fees.');
  return {
    envFile, rpcHttpUrl, rpcWsUrl, width, edgeSwapSlippageBps, startingSide, executionMode, manageExistingOnly, minReserveLamports,
    pool, poolAddress: pool.address,
    useWalletFunds, twoSided, manageFees, compoundThresholdUsdcMicro, oneBinAssetPolicy, bootstrapWhenMissing,
    // Every live position uses only its own principal and earned fees.
    walletFundingLimit: 'positions_only',
    portfolioFile: path.join(path.dirname(envFile), 'portfolio.json'),
    priorityFeeLamports, maxTxFeeLamports,
    walletFile: path.resolve(env.BOT_WALLET_FILE || path.join(APP_DIR, process.platform === 'win32' ? 'wallet.dpapi' : 'wallet.json')),
    ownerPublicKey: env.BOT_OWNER_PUBLIC_KEY || '',
    positionAddress,
    stateFile,
    stopRequestFile: `${stateFile}.stop`,
    executionBufferLamports: solToLamports(env.BOT_SOL_BUFFER || '0.01', 'BOT_SOL_BUFFER'),
    fallbackPollMs: integer(env.BOT_FALLBACK_POLL_MS, 5000, 250, 300000, 'BOT_FALLBACK_POLL_MS'),
    debounceMs: integer(env.BOT_WS_DEBOUNCE_MS, 40, 0, 2000, 'BOT_WS_DEBOUNCE_MS'),
    retryBackoffMs: integer(env.BOT_RETRY_BACKOFF_MS, 2000, 250, 60000, 'BOT_RETRY_BACKOFF_MS'),
    confirmationTimeoutMs: integer(env.BOT_CONFIRM_TIMEOUT_MS, 60000, 5000, 180000, 'BOT_CONFIRM_TIMEOUT_MS'),
    maxConsecutiveFailures: integer(env.BOT_MAX_CONSECUTIVE_FAILURES, 3, 1, 100, 'BOT_MAX_CONSECUTIVE_FAILURES'),
    computeUnitLimit: 1_400_000,
  };
}

export function redactError(error, config) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secretUrl of [config?.rpcHttpUrl, config?.rpcWsUrl]) {
    if (secretUrl) message = message.split(secretUrl).join('[RPC endpoint]');
  }
  return message.replace(/(api[-_]?key|token|authorization)([=:\s]+)[^\s&,]+/gi, '$1$2[redacted]');
}
