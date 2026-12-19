import fs from 'node:fs';
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { isRpcRateLimitError, isRpcUnavailableError } from './rpc.mjs';
import { compileV1Transaction } from './v1-transaction.mjs';
import { assertProtectedWalletBalances } from './position-balance-guards.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { TransactionFailureError, rpcPreviewSettings, copyPreviewInstructions, validatePreviewLookupTables,
  guardedPreviewTransaction, isUnsignedDlmmSlippage, isUnsignedDlmmSwapQuoteChanged, simulationDiagnostics } from './transactions.mjs';

const failure = (message, code, details = {}) => new TransactionFailureError(message, { code, ...details });
const canonicalKey = value => typeof value === 'string' && new PublicKey(value).toBase58() === value;

/** Actual unsigned intermediate accounts only; every signable plan still uses the full executor. */
export async function previewEqualPrefix({ connection, owner, config: inputConfig, plan, minContextSlot }) {
  const config = rpcPreviewSettings(inputConfig), ownerKey = owner instanceof PublicKey ? owner : new PublicKey(owner);
  const selected = plan?.expectedSimulationPosition;
  const addresses = plan?.previewAccountAddresses;
  const useV1 = plan?.transactionVersion === 1;
  const active = plan?.activeFollow === true && plan.placement === 'active-range' && [5, 6, 7, 8].includes(plan.strategyVersion);
  const activeShift = active && plan.strategyVersion === 6;
  const recycle = active && [7, 8].includes(plan.strategyVersion);
  const activePolicy = active && plan.activeEqual === undefined && plan.activeRecycle === undefined &&
    plan.activeConversionPolicy === (recycle ? 'recycled-only' : 'full') && (!recycle || plan.feeDistribution === 'spot') && isBinWidth(plan.activeWidth) &&
    (plan.strategyVersion !== 8 || plan.feeReinvestmentPolicy === 'no-swap-compatible' && plan.combinedFeeThresholdUsdMicro === '20000000') &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(plan.activeModeId ?? '') &&
    Number.isSafeInteger(plan.activeModeRevision) && plan.activeModeRevision >= 1 && /^[0-9a-f]{64}$/.test(plan.activeModePortfolioFingerprint ?? '') &&
    ['edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction', 'conversionPolicy']
      .every(field => plan[field] === undefined) && typeof plan.assertActiveModeAuthorized === 'function';
  const edgePolicy = !active && plan?.edgeFollow === true && plan.placement === 'edge-range' && plan.strategyVersion === 4 &&
    ['activeEqual', 'activeModeId', 'activeModeRevision', 'activeModePortfolioFingerprint', 'activeWidth', 'activeAction', 'activeConversionPolicy']
      .every(field => plan[field] === undefined) && plan.activeFollow !== true && typeof plan.assertEdgeModeAuthorized === 'function';
  let valid = (activePolicy || edgePolicy) && plan.targetPolicy === (recycle ? 'one-bin-step' : activeShift ? 'post-swap-edge' : 'post-swap-center') &&
    plan.distribution === (recycle ? 'spot' : 'equal-value') && plan.movement === (recycle ? 'bin-recycle' : activeShift ? 'minimal-shift' : 'recenter') && plan.edgeEqual !== true && plan.live !== true &&
    ['manualActive', 'manualActiveRequestId', 'manualActiveExpiresAtMs'].every(field => plan[field] === undefined) &&
    Array.isArray(plan.transactions) && plan.transactions.length === 1 &&
    Array.isArray(plan.signers) && plan.signers.length === 0 && selected?.owner === ownerKey.toBase58() &&
    selected?.address === plan.positionAddress && selected?.poolAddress === plan.pool?.address &&
    plan.positionAddress !== ownerKey.toBase58() && plan.pool?.address !== ownerKey.toBase58() && plan.pool?.address !== plan.positionAddress &&
    typeof plan.validateSimulationPosition === 'function' &&
    Array.isArray(addresses) && addresses.length >= 1 && addresses.length <= 16 &&
    new Set(addresses).size === addresses.length && Number.isSafeInteger(minContextSlot) && minContextSlot >= 0 &&
    ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports'].every(field => plan[field] === 0n) &&
    (plan.transactionVersion === undefined || plan.transactionVersion === 1) &&
    (!useV1 || plan.addressLookupTables === undefined || (Array.isArray(plan.addressLookupTables) && plan.addressLookupTables.length === 0));
  if (valid) {
    try {
      valid = canonicalKey(plan.positionAddress) && canonicalKey(plan.pool?.address) && [...addresses].every(address =>
        canonicalKey(address) && address !== ownerKey.toBase58() && address !== plan.positionAddress);
    } catch { valid = false; }
  }
  if (!valid) throw failure('Equal-value previews require one unsigned, bound zero-wallet prefix and complete public accounts.', 'PREVIEW_INVALID');
  let protectedBalances = null;
  if (plan.positionCarry !== undefined) {
    if (typeof plan.assertPositionCarryAuthorized !== 'function') throw failure('Position-credit previews require a current credit authorization.', 'PREVIEW_INVALID');
    protectedBalances = assertProtectedWalletBalances({ owner: ownerKey, pool: plan.pool,
      protectedWalletBalances: plan.protectedWalletBalances, minReserveLamports: config.minReserveLamports });
  }
  const checkAllowed = async () => {
    if (config.stopRequestFile && fs.existsSync(config.stopRequestFile)) {
      throw failure('Stop requested; the unsigned equal-value preview was canceled.', 'STOP_REQUESTED');
    }
    let authorized = false;
    try { authorized = await (active ? plan.assertActiveModeAuthorized() : plan.assertEdgeModeAuthorized()); } catch {}
    if (authorized !== true) throw failure(`${active ? 'Active-bin' : 'Edge-range'} authorization changed before the unsigned account preview.`, active ? 'ACTIVE_MODE_CHANGED' : 'EDGE_MODE_CHANGED');
    if (plan.positionCarry !== undefined) {
      let allowed = false;
      try { allowed = await plan.assertPositionCarryAuthorized(); }
      catch (error) { if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error; }
      if (allowed !== true) throw failure('The selected position residual credit changed before the unsigned preview.', 'STALE_PLAN', { replanReason: 'position_carry_changed' });
    }
    if (config.stopRequestFile && fs.existsSync(config.stopRequestFile)) {
      throw failure('Stop requested; the unsigned equal-value preview was canceled.', 'STOP_REQUESTED');
    }
  };
  await checkAllowed();
  const source = plan.transactions[0], instructions = copyPreviewInstructions(source, ownerKey), tables = useV1 ? null : validatePreviewLookupTables(plan);
  if (source.signatures.some(entry => entry.signature !== null)) throw failure('Equal-value planning cannot reuse signed transactions.', 'PREVIEW_INVALID');
  const guarded = guardedPreviewTransaction(source, instructions, ownerKey,
    protectedBalances ? { ...config, minReserveLamports: protectedBalances.nativeLamports } : config,
    { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 0 });
  let transaction;
  try {
    transaction = useV1 ? compileV1Transaction({ owner: ownerKey, blockhash: PublicKey.default.toBase58(), instructions: guarded.instructions, config })
      : new VersionedTransaction(new TransactionMessage({ payerKey: ownerKey,
        recentBlockhash: PublicKey.default.toBase58(), instructions: guarded.instructions }).compileToV0Message(tables ?? []));
    if (transaction.message.header.numRequiredSignatures !== 1 || !transaction.message.staticAccountKeys[0]?.equals(ownerKey)) {
      throw new Error('Additional signing authority is not supported.');
    }
    if (transaction.serialize().length > (useV1 ? 4096 : 1232)) throw new Error('Packet exceeds its bound.');
  } catch {
    throw failure('The guarded equal-value preview cannot fit one unsigned transaction.', 'EQUAL_WAIT');
  }
  const messageBytes = Buffer.from(transaction.message.serialize());
  const finalInstructions = useV1 ? transaction.instructions : guarded.instructions;
  const simulationAddresses = [ownerKey.toBase58(), plan.positionAddress, ...addresses];
  await checkAllowed();
  let simulation;
  try {
    simulation = await connection.simulateTransaction(transaction, {
      commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: true, minContextSlot,
      accounts: { encoding: 'base64', addresses: simulationAddresses },
    });
  } catch (error) {
    if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
    throw failure('Could not preview the guarded equal-value prefix; nothing was submitted.', 'SIMULATION_FAILED');
  }
  await checkAllowed();
  if (!Buffer.from(transaction.message.serialize()).equals(messageBytes)) {
    throw failure('The unsigned preview message changed during simulation.', 'PREVIEW_INVALID');
  }
  if (!simulation?.value || !Object.hasOwn(simulation.value, 'err') || simulation.value.err !== null) {
    const diagnostics = simulationDiagnostics(simulation?.value, finalInstructions);
    if (isUnsignedDlmmSlippage(simulation?.value?.err, finalInstructions) || isUnsignedDlmmSwapQuoteChanged(simulation?.value?.err, finalInstructions)) {
      const swapChanged = diagnostics.customCode === 6039, amountChanged = diagnostics.customCode === 6003;
      throw failure(swapChanged ? 'The same-pool swap quote changed during the unsigned account preview. Refresh and replan.'
        : amountChanged ? 'The position amounts changed during the unsigned account preview. Refresh and replan.'
          : 'The pool active bin changed during the unsigned account preview. Refresh and replan.', 'STALE_PLAN', {
        replanReason: swapChanged ? 'swap_quote_changed_before_submission' : amountChanged ? 'position_amounts_changed_before_submission' : 'active_bin_changed_before_submission',
        simulationDiagnostics: diagnostics,
      });
    }
    throw failure('The guarded equal-value account preview failed; nothing was submitted.', 'SIMULATION_FAILED', { simulationDiagnostics: diagnostics });
  }
  const accounts = simulation.value.accounts, slot = simulation.context?.slot;
  if (!Array.isArray(accounts) || accounts.length !== simulationAddresses.length || [...accounts].some(account => account === undefined) ||
      !Number.isSafeInteger(slot) || slot < minContextSlot) {
    throw failure('The unsigned equal-value account preview was incomplete or older than its source.', 'PREVIEW_INCOMPLETE');
  }
  const native = accounts[0];
  if (!native || native.owner !== SystemProgram.programId.toBase58() || native.executable !== false ||
      !Array.isArray(native.data) || native.data.length !== 2 || native.data[0] !== '' || native.data[1] !== 'base64' ||
      !Number.isSafeInteger(native.lamports) || native.lamports < 0 || BigInt(native.lamports) < config.minReserveLamports) {
    throw failure('The actual unsigned preview did not preserve the native SOL wallet and protected reserve.', 'PREVIEW_RESERVE_MISMATCH');
  }
  let positionVerified = false;
  try { positionVerified = await plan.validateSimulationPosition(accounts[1]); } catch {}
  if (positionVerified !== true) throw failure('The unsigned preview did not prove the authorized selected-position state.', 'SIMULATION_POSITION_MISMATCH');
  await checkAllowed();
  const loaded = simulation.value.loadedAccountsDataSize;
  if (loaded !== undefined && (!Number.isSafeInteger(loaded) || loaded < 0 || loaded > 64 * 1024 * 1024)) {
    throw failure('The unsigned equal-value preview returned an invalid loaded-account metric.', 'PREVIEW_INCOMPLETE');
  }
  return { previewAccounts: Object.fromEntries(simulationAddresses.map((address, index) => [address, accounts[index]])),
    simulationContext: { slot }, simulatedBalanceLamports: BigInt(native.lamports), ...(loaded === undefined ? {} : { loadedAccountsDataSize: loaded }) };
}
