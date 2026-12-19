import { createRequire } from 'node:module';
import { PublicKey, Transaction, ComputeBudgetProgram, SystemProgram, SystemInstruction, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, unpackAccount, decodeCloseAccountInstruction, TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { assertPositionAccount, inspectMintAccount, DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { centeredEdgeRange } from './edge-range.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';
import { requiredPositionBinArrayKeys } from './position-bin-coverage.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), DLMM = sdk.default ?? sdk, BN = require('bn.js');
const bn = value => new BN(String(value)), key = value => value instanceof PublicKey ? value : new PublicKey(value);
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const nativeMint = 'So11111111111111111111111111111111111111112';
const raw = value => {
  const result = String(value);
  if (!/^\d+$/.test(result)) throw new Error('Invalid edge-range token amount.');
  return BigInt(result);
};
const field = (object, name) => {
  const found = Object.entries(object ?? {}).filter(([key]) => key.replaceAll('_', '').toLowerCase() === name);
  if (found.length !== 1) throw new Error('Invalid edge-range native instruction layout.');
  return found[0][1];
};

/** Accounts requested from the actual unsigned phase-A simulation. */
export function edgePreviewAccountAddresses({ pool, descriptor, owner, current, range }) {
  const active = pool.lbPair.activeId;
  const intervals = [[current.allocatedMinBinId, current.allocatedMaxBinId], [range.minBinId, range.maxBinId], [active - 70, active + 70]];
  const bins = intervals.flatMap(([lower, upper]) => sdk.getBinArrayAccountMetasCoverage(bn(lower), bn(upper), pool.pubkey,
    pool.program.programId).map(meta => meta.pubkey));
  const atas = owner ? ['X', 'Y'].map(side => getAssociatedTokenAddressSync(key(descriptor[`token${side}`]), key(owner),
    false, key(descriptor[`program${side}`]))) : [];
  return [...new Map([pool.pubkey, key(current.address), SYSVAR_CLOCK_PUBKEY, key(descriptor.tokenX), key(descriptor.tokenY),
    pool.lbPair.reserveX, pool.lbPair.reserveY, sdk.deriveBinArrayBitmapExtension(pool.pubkey, pool.program.programId)[0],
    ...bins, ...atas].map(address => [text(address), text(address)])).values()];
}

function previewAccount(map, address, { optional = false } = {}) {
  const addressText = text(address);
  const present = map instanceof Map ? map.has(addressText) : Object.hasOwn(map ?? {}, addressText);
  const value = map instanceof Map ? map.get(addressText) : map?.[addressText];
  if (!present || value === undefined || (value === null && !optional)) throw new Error('An actual phase-A simulation account is missing.');
  if (value === null) return null;
  if (!Array.isArray(value.data) || value.data[1] !== 'base64' || typeof value.data[0] !== 'string') {
    throw new Error('Invalid phase-A simulated account data.');
  }
  return { ...value, owner: key(value.owner), data: Buffer.from(value.data[0], 'base64') };
}

/** Decode only accounts returned by the guarded, unsigned phase-A simulation. */
export async function decodeEdgePreviewSnapshot({ connection, pool, descriptor, owner, current, range, previewAccountMap,
  processPosition = (...args) => DLMM.processPosition(...args) }) {
  const ownerKey = key(owner), program = pool.program;
  if (text(program.programId) !== DLMM_PROGRAM_ADDRESS || text(pool.pubkey) !== descriptor.address) throw new Error('Unexpected edge pool identity.');
  const poolAccount = previewAccount(previewAccountMap, pool.pubkey);
  if (text(poolAccount.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Simulated edge pool has another program owner.');
  const state = sdk.decodeAccount(program, 'lbPair', poolAccount.data);
  if (text(state.tokenXMint) !== descriptor.tokenX || text(state.tokenYMint) !== descriptor.tokenY ||
      text(state.reserveX) !== text(pool.lbPair.reserveX) || text(state.reserveY) !== text(pool.lbPair.reserveY) ||
      state.activeId !== pool.lbPair.activeId || !Number.isSafeInteger(state.binStep) || state.binStep <= 0 || state.status === sdk.PairStatus.Disabled) {
    throw new Error('The phase-A pool identity or active price changed.');
  }
  const positionAccount = previewAccount(previewAccountMap, current.address);
  const wrapped = assertPositionAccount(program, current.address, positionAccount, descriptor.address, ownerKey);
  const lower = wrapped.lowerBinId().toNumber(), upper = wrapped.upperBinId().toNumber();
  if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || upper < lower || upper - lower + 1 > 512) {
    throw new Error('The simulated edge position allocation is unsupported.');
  }
  const funded = wrapped.liquidityShares().flatMap((share, index) => share.isZero() ? [] : [lower + index]);
  if (funded.length !== 1 || funded[0] !== state.activeId) throw new Error('Phase A did not place this position exclusively in the active bin.');
  const clock = sdk.ClockLayout.decode(previewAccount(previewAccountMap, SYSVAR_CLOCK_PUBKEY).data);
  if (clock.slot.isNeg() || clock.epoch.isNeg()) throw new Error('Invalid simulated phase-A Clock.');
  const tokens = {};
  for (const side of ['X', 'Y']) {
    const metadata = inspectMintAccount(descriptor[`token${side}`], previewAccount(previewAccountMap, descriptor[`token${side}`]));
    if (metadata.program !== descriptor[`program${side}`] || metadata.decimals !== descriptor[`decimals${side}`]) {
      throw new Error('Simulated edge mint metadata differs from the selected pool.');
    }
    const reserve = previewAccount(previewAccountMap, state[`reserve${side}`]);
    const account = unpackAccount(key(state[`reserve${side}`]), reserve, key(metadata.program));
    if (text(account.mint) !== descriptor[`token${side}`]) throw new Error('Simulated edge reserve belongs to another token.');
    assertPublicTokenAccountExtensions(account);
    tokens[side] = { publicKey: key(descriptor[`token${side}`]), owner: key(metadata.program), mint: metadata.mint,
      reserve: key(state[`reserve${side}`]), amount: account.amount, transferHookAccountMetas: [] };
  }
  const binMap = new Map();
  for (const address of requiredPositionBinArrayKeys(wrapped, program.programId)) {
    const account = previewAccount(previewAccountMap, address);
    if (text(account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Simulated edge bin array has another program owner.');
    const bin = sdk.decodeAccount(program, 'binArray', account.data);
    if (text(bin.lbPair) !== descriptor.address) throw new Error('Simulated edge bin array belongs to another pool.');
    binMap.set(text(address), bin);
  }
  const positionData = await processPosition(program, state, clock, wrapped, tokens.X.mint, tokens.Y.mint,
    pool.rewards?.[0]?.mint ?? null, pool.rewards?.[1]?.mint ?? null, binMap);
  if (!positionData || text(positionData.owner) !== text(owner)) throw new Error('Simulated edge position totals have another owner.');
  if (raw(positionData.totalXAmount) <= 0n || raw(positionData.totalYAmount) <= 0n) {
    throw Object.assign(new Error('The active bin did not provide both assets needed for a centered range.'), { code: 'EDGE_WAIT' });
  }
  const activeIndex = sdk.binIdToBinArrayIndex(bn(state.activeId));
  const activeArray = sdk.deriveBinArray(pool.pubkey, activeIndex, program.programId)[0];
  const activeArrayState = binMap.get(text(activeArray));
  if (!activeArrayState) throw new Error('The actual post-A active-bin state is missing.');
  const [arrayLower] = sdk.getBinArrayLowerUpperBinId(activeIndex);
  const activeBin = activeArrayState.bins[state.activeId - arrayLower.toNumber()];
  if (!activeBin) throw new Error('The actual post-A active bin could not be decoded.');
  const bitmapKey = sdk.deriveBinArrayBitmapExtension(pool.pubkey, program.programId)[0];
  const rawBitmap = previewAccount(previewAccountMap, bitmapKey, { optional: true });
  let bitmap = null;
  if (rawBitmap) {
    if (text(rawBitmap.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Simulated edge bitmap has another program owner.');
    const bitmapState = sdk.decodeAccount(program, 'binArrayBitmapExtension', rawBitmap.data);
    if (text(bitmapState.lbPair) !== descriptor.address) throw new Error('Simulated edge bitmap belongs to another pool.');
    bitmap = { publicKey: bitmapKey, account: bitmapState };
  }
  const sdkPosition = { publicKey: key(current.address), positionData, version: wrapped.version() };
  const previewPool = Object.assign(Object.create(Object.getPrototypeOf(pool)), pool,
    { lbPair: state, clock, tokenX: tokens.X, tokenY: tokens.Y, binArrayBitmapExtension: bitmap });
  // SDK create() rereads pre-A chain state. Use its constructor with actual
  // returned state; only rent queries may touch the network during this quote.
  previewPool.simulateRebalancePosition = async (address, data, claimFees, claimRewards, deposits, withdraws) => {
    if (text(address) !== current.address || data !== positionData || claimFees !== false || claimRewards !== false) {
      throw new Error('Phase B must use only its actual phase-A principal snapshot and leave fees/rewards unclaimed.');
    }
    const rebalancePosition = new sdk.RebalancePosition(key(address), data, state, activeBin, false, false, clock.unixTimestamp);
    const simulationResult = await rebalancePosition.simulateRebalance(connection, bn(state.binStep), bn(descriptor.decimalsX),
      bn(descriptor.decimalsY), withdraws, deposits);
    const quote = sdk.getRebalanceBinArrayIndexesAndBitmapCoverage(simulationResult.depositParams,
      simulationResult.withdrawParams, state.activeId, pool.pubkey, program.programId);
    const binArrayExistence = new Set();
    for (const index of quote.binArrayIndexes) {
      const address = sdk.deriveBinArray(pool.pubkey, index, program.programId)[0];
      if (previewAccount(previewAccountMap, address, { optional: true })) binArrayExistence.add(text(address));
    }
    const binArrayCount = quote.binArrayIndexes.length - binArrayExistence.size;
    return { rebalancePosition, simulationResult, binArrayExistence, binArrayCount,
      binArrayCost: binArrayCount * sdk.BIN_ARRAY_FEE,
      bitmapExtensionCost: quote.binArrayBitmap.equals(program.programId) || bitmap ? 0 : sdk.BIN_ARRAY_BITMAP_FEE };
  };
  return { pool: previewPool, sdkPosition, positionData, wrapped, activeBin, clock, binArrayMap: binMap,
    accountMap: previewAccountMap, range, tokens, bitmap };
}

function assertNativeStage(plan, pool, current, phase, range) {
  if (!plan || !Array.isArray(plan.transactions) || !plan.transactions.length || plan.positionAddress !== current.address ||
      (plan.signers?.length ?? 0) !== 0 || plan.fundingMode !== 'wallet' ||
      plan.expectedSimulationPosition?.address !== current.address || typeof plan.validateSimulationPosition !== 'function') {
    throw new Error(`Invalid edge phase ${phase} plan.`);
  }
  for (const name of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) {
    if (plan[name] !== 0n) throw new Error('Edge recentering cannot add unrelated wallet capital.');
  }
  let rebalances = 0;
  for (const transaction of plan.transactions) {
    if (!(transaction instanceof Transaction)) throw new Error('Edge stages must use legacy instruction containers.');
    for (const instruction of transaction.instructions) {
      if (!instruction.programId.equals(pool.program.programId)) continue;
      const decoded = pool.program.coder.instruction.decode(instruction.data), name = decoded?.name.replaceAll('_', '').toLowerCase();
      if (['initializebinarray', 'initializebinarraybitmapextension'].includes(name)) continue;
      if (name !== 'rebalanceliquidity') throw new Error('Edge stages cannot close a position or invoke another liquidity instruction.');
      const params = decoded.data.params;
      if (raw(field(params, 'maxdepositxamount')) !== 0n || raw(field(params, 'maxdeposityamount')) !== 0n ||
          Number(field(params, 'maxactivebinslippage')) !== 0 || field(params, 'activeid') !== plan.expectedActiveBin ||
          field(params, 'shouldclaimreward') !== false || field(params, 'shouldclaimfee') !== plan.claimsFees) {
        throw new Error('An edge stage weakened its wallet, price or fee limits.');
      }
      const adds = field(params, 'adds'), removes = field(params, 'removes');
      if (adds.length !== 1 || removes.length !== 1 || Number(field(removes[0], 'bps')) !== 10000) throw new Error('Edge stages require one exact principal-recycling range and one Spot segment.');
      const removeMinimum = Number(field(removes[0], 'minbinid')), removeMaximum = Number(field(removes[0], 'maxbinid'));
      const expectedMinimum = phase === 'B' ? plan.expectedActiveBin : plan.claimsFees ? current.allocatedMinBinId : current.minBinId;
      const expectedMaximum = phase === 'B' ? plan.expectedActiveBin : plan.claimsFees ? current.allocatedMaxBinId : current.maxBinId;
      if (removeMinimum !== expectedMinimum || removeMaximum !== expectedMaximum) throw new Error('An edge stage changed its authorized principal removal range.');
      const minimum = Number(field(adds[0], 'mindeltaid')) + plan.expectedActiveBin;
      const maximum = Number(field(adds[0], 'maxdeltaid')) + plan.expectedActiveBin;
      if (minimum !== (phase === 'A' ? plan.expectedActiveBin : range.minBinId) ||
          maximum !== (phase === 'A' ? plan.expectedActiveBin : range.maxBinId)) throw new Error('An edge stage changed its authorized target.');
      rebalances++;
    }
  }
  if (rebalances !== 1 || (phase === 'B' && plan.claimsFees !== false)) throw new Error('Invalid edge stage fee or instruction count.');
}

function identicalInstruction(left, right) {
  return left.programId.equals(right.programId) && left.data.equals(right.data) && left.keys.length === right.keys.length &&
    left.keys.every((key, index) => key.pubkey.equals(right.keys[index].pubkey) && key.isSigner === right.keys[index].isSigner && key.isWritable === right.keys[index].isWritable);
}

/** Atomic native composition A -> centered Spot B. No chain state is changed by the preview. */
export async function buildEdgeRebalance({ connection, pool, descriptor, owner, current, range,
  buildPhaseA, previewPhaseA, buildPhaseB, decodePreviewSnapshot = decodeEdgePreviewSnapshot }) {
  const expectedRange = centeredEdgeRange({ activeBin: pool.lbPair.activeId, width: range.width });
  if (range.minBinId !== expectedRange.minBinId || range.maxBinId !== expectedRange.maxBinId ||
      current.address === undefined || !current.hasLiquidity) throw new Error('Edge recentering requires a funded position and its exact centered target.');
  for (const callback of [buildPhaseA, previewPhaseA, buildPhaseB, decodePreviewSnapshot]) if (typeof callback !== 'function') throw new TypeError('Edge builder callbacks must be functions.');
  const phaseA = await buildPhaseA();
  assertNativeStage(phaseA, pool, current, 'A', range);
  const previewAddresses = edgePreviewAccountAddresses({ pool, descriptor, owner, current, range });
  const preview = await previewPhaseA({ ...phaseA, previewAccountAddresses: previewAddresses });
  const lastPreview = Array.isArray(preview) ? preview.at(-1) : preview;
  if (!lastPreview?.previewAccountMap) throw new Error('The unsigned edge preview did not return actual account state.');
  const snapshot = await decodePreviewSnapshot({ connection, pool, descriptor, owner, current, range,
    previewAccountMap: lastPreview.previewAccountMap });
  const phaseB = await buildPhaseB(snapshot);
  assertNativeStage(phaseB, pool, current, 'B', range);
  if (phaseB.expectedActiveBin !== phaseA.expectedActiveBin) throw new Error('The active price changed between edge stages.');
  const nativeSide = descriptor.tokenX === nativeMint ? 'X' : descriptor.tokenY === nativeMint ? 'Y' : null;
  const nativeAta = nativeSide ? getAssociatedTokenAddressSync(key(descriptor[`token${nativeSide}`]), key(owner), false, TOKEN_PROGRAM_ID) : null;
  const sourceA = phaseA.transactions.flatMap(transaction => transaction.instructions).filter(instruction => {
    if (!nativeAta || !instruction.programId.equals(TOKEN_PROGRAM_ID)) return true;
    try {
      const closed = decodeCloseAccountInstruction(instruction, TOKEN_PROGRAM_ID);
      return !(closed.keys.account.pubkey.equals(nativeAta) && closed.keys.destination.pubkey.equals(key(owner)) &&
        closed.keys.authority.pubkey.equals(key(owner)) && closed.keys.authority.isSigner && closed.keys.multiSigners.length === 0);
    } catch { return true; }
  });
  const instructions = [];
  for (const instruction of [...sourceA, ...phaseB.transactions.flatMap(transaction => transaction.instructions)]) {
    if (instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
    if (instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) && instruction.data.equals(Buffer.from([1])) &&
        instructions.some(previous => identicalInstruction(previous, instruction))) continue;
    const allowed = [pool.program.programId, SystemProgram.programId, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID];
    if (!allowed.some(program => program.equals(instruction.programId))) throw new Error('Atomic edge recentering contains an unrelated program.');
    if (instruction.programId.equals(SystemProgram.programId)) {
      const type = SystemInstruction.decodeInstructionType(instruction);
      if (type !== 'Transfer') throw new Error('Atomic edge recentering cannot create or fund unrelated System accounts.');
      const transfer = SystemInstruction.decodeTransfer(instruction);
      if (transfer.lamports !== 0n || !transfer.fromPubkey.equals(key(owner)) || !transfer.toPubkey.equals(key(owner))) {
        throw new Error('Atomic edge recentering cannot wrap unrelated wallet SOL.');
      }
    }
    instructions.push(instruction);
  }
  if (nativeAta) {
    const closes = instructions.flatMap((instruction, index) => {
      if (!instruction.programId.equals(TOKEN_PROGRAM_ID)) return [];
      try {
        const close = decodeCloseAccountInstruction(instruction);
        return close.keys.account.pubkey.equals(nativeAta) && close.keys.destination.pubkey.equals(key(owner)) &&
          close.keys.authority.pubkey.equals(key(owner)) && close.keys.authority.isSigner && close.keys.multiSigners.length === 0 ? [index] : [];
      } catch { return []; }
    });
    if (closes.length !== 1 || closes[0] !== instructions.length - 1) throw new Error('Atomic edge recentering must return wrapped SOL and rent after its final stage.');
  }
  const transaction = new Transaction().add(...instructions);
  return { transaction, phaseA, phaseB, snapshot, previewAccountAddresses: previewAddresses,
    estimatedRentLamports: raw(phaseA.estimatedRentLamports ?? 0n) + raw(phaseB.estimatedRentLamports ?? 0n),
    claimsFees: phaseA.claimsFees, claimedFeeXRaw: raw(phaseA.claimedFeeXRaw ?? 0n), claimedFeeYRaw: raw(phaseA.claimedFeeYRaw ?? 0n) };
}
