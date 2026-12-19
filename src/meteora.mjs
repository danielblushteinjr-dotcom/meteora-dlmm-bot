import { createRequire } from 'node:module';
import { POOL } from './config.mjs';
import { MIN_RESERVE_LAMPORTS, DEFAULT_RESERVE_LAMPORTS } from './strategy.mjs';
import { planSplitSpotFunding, planSplitTokenFunding, quoteFeesUsdcMicro, shouldClaimFees } from './funding-strategy.mjs';
import { DEFAULT_POOL, normalizePoolDescriptor, sideForAsset } from './pool-config.mjs';
import { assertSupportedMint, inspectMintAccount, assertPositionAccount } from './pool-inspection.mjs';
import { assertUsdValuation, quoteTokenFeesUsdMicro, shouldClaimNativeSolFees, quoteNativeSolFeesUsdMicro } from './usd-pricing.mjs';
import { validateActivePlacementRequest, planActiveBinFunding, compositionFeeProtocolBound } from './active-placement.mjs';
import { planActiveRangeFunding, validateActiveRangeAuthorization } from './active-range.mjs';
import { planFeeOnlyDeposits, compoundWait } from './fee-compounding.mjs';
import { buildNativeFeeRebalanceTransaction } from './native-fee-rebalance.mjs';
import { readTransferFeeConfig, associatedTokenAccountSize } from './transfer-fees.mjs';
import { attachTransferFeeProof } from './transfer-fee-proof.mjs';
import { refreshTrackedSnapshot, getTrackedEqualSource } from './position-snapshot.mjs';
import { validateEdgeRangeAuthorization, edgeRangeReadiness } from './edge-range.mjs';
import { buildManagedEdgeRange, edgePlanFields, loadEdgeLookupTables } from './edge-adapter.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { boundedSpotBuilder } from './spot-parameters.mjs';
import { buildNativeRebalanceInstructions } from './native-rebalance-builder.mjs';
import { equalInstructionAccounts } from './equal-edge-instructions.mjs';
import { equalRentExemption } from './equal-rent-cache.mjs';
import { buildEqualActiveRange } from './equal-edge-adapter.mjs';
import { buildActiveRecycleRange } from './active-recycle-adapter.mjs';
import { getActiveMode } from './active-mode-store.mjs';

const require = createRequire(import.meta.url);
// The SDK's CommonJS entry avoids an Anchor directory-import issue on Node 22.
const sdk = require('@meteora-ag/dlmm');
const DLMM = sdk.default ?? sdk;
const {
  StrategyType,
  POSITION_MAX_LENGTH,
  buildLiquidityStrategyParameters,
  getQPriceFromId,
} = sdk;
const BN = require('bn.js');
const { PublicKey, Keypair, Transaction, ComputeBudgetProgram, SystemProgram } = require('@solana/web3.js');
const { getAssociatedTokenAddressSync, ACCOUNT_SIZE, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require('@solana/spl-token');

export const DLMM_PROGRAM_ID = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
const bn = (value) => new BN(String(value));
const Q64 = 1n << 64n;

function requireRaw(value, name) {
  if (typeof value !== 'bigint' || value < 0n) throw new Error(`${name} must be a nonnegative BigInt.`);
  return value;
}

function integerString(value, name) {
  const text = String(value);
  if (!/^\d+$/.test(text)) throw new Error(`Invalid ${name}: expected a nonnegative integer.`);
  return text;
}

function positiveRaw(value, name) {
  const amount = BigInt(integerString(value, name));
  if (amount <= 0n) throw new Error(`${name} must be greater than zero.`);
  return amount;
}

function solCostToLamports(value) {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount) || amount < 0) throw new Error('Invalid SDK rent estimate.');
  return BigInt(Math.ceil(amount * 1_000_000_000));
}

function publicKeyText(value) {
  return value?.toBase58 ? value.toBase58() : String(value);
}

export function normalizePosition(sdkPosition, owner) {
  const data = sdkPosition?.positionData;
  if (!data || !Array.isArray(data.positionBinData)) throw new Error('Invalid SDK position data.');
  if (publicKeyText(data.owner) !== publicKeyText(owner)) throw new Error('Position owner does not match the bot wallet.');
  const fundedBins = data.positionBinData.filter((bin) => BigInt(integerString(bin.positionLiquidity, 'position liquidity')) > 0n);
  const binIds = fundedBins.map((bin) => bin.binId).sort((a, b) => a - b);
  if (binIds.some((id) => !Number.isSafeInteger(id))) throw new Error('Invalid funded bin ID.');
  return {
    address: publicKeyText(sdkPosition.publicKey),
    minBinId: binIds[0] ?? data.lowerBinId,
    maxBinId: binIds.at(-1) ?? data.upperBinId,
    allocatedMinBinId: data.lowerBinId,
    allocatedMaxBinId: data.upperBinId,
    fundedBinIds: binIds,
    hasLiquidity: fundedBins.length > 0,
    amountXRaw: integerString(data.totalXAmount, 'position token X amount'),
    amountYRaw: integerString(data.totalYAmount, 'position token Y amount'),
    feeXRaw: integerString(data.feeX, 'unclaimed token X fees'),
    feeYRaw: integerString(data.feeY, 'unclaimed token Y fees'),
    sdkPosition,
  };
}

function validateRange(activeBin, side, minBinId, maxBinId) {
  if (!['SOL', 'USDC', 'X', 'Y'].includes(side)) throw new Error('Position side must identify token X or token Y.');
  if (![activeBin, minBinId, maxBinId].every(Number.isSafeInteger)) throw new Error('Bin IDs must be safe integers.');
  const width = maxBinId - minBinId + 1;
  if (!isBinWidth(width)) throw new Error('Choose 1 through 5 bins, or a multiple of five from 10 through 100 bins.');
  if ((['SOL', 'X'].includes(side) && minBinId !== activeBin + 1) ||
      (['USDC', 'Y'].includes(side) && maxBinId !== activeBin - 1)) {
    const error = new Error('The requested range is no longer adjacent on the correct asset side. Refresh and replan.');
    error.code = 'STALE_PLAN';
    throw error;
  }
}

function patchActiveBinSlippage(value) {
  let count = 0;
  if (!value || typeof value !== 'object' || BN.isBN(value) || Buffer.isBuffer(value)) return count;
  for (const key of Object.keys(value)) {
    if (key.replaceAll('_', '').toLowerCase() === 'maxactivebinslippage') {
      value[key] = 0;
      count++;
    } else {
      count += patchActiveBinSlippage(value[key]);
    }
  }
  return count;
}

export function enforceZeroActiveBinSlippage(transaction, pool) {
  let patched = 0;
  for (const instruction of transaction.instructions) {
    if (!instruction.programId.equals(pool.program.programId)) continue;
    const decoded = pool.program.coder.instruction.decode(instruction.data);
    if (!decoded || decoded.name.replaceAll('_', '').toLowerCase() !== 'addliquiditybystrategy2') continue;
    if (patchActiveBinSlippage(decoded.data) !== 1) throw new Error('Unexpected add-liquidity instruction layout; refusing an unguarded deposit.');
    instruction.data = pool.program.coder.instruction.encode(decoded.name, decoded.data);
    patched++;
  }
  if (patched !== 1) throw new Error('Expected exactly one guarded add-liquidity instruction.');
  return transaction;
}

export function assertPrincipalOnlyRebalance(instructions, pool, expectedActiveBin) {
  let checked = 0;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(pool.program.programId)) continue;
    const decoded = pool.program.coder.instruction.decode(instruction.data);
    if (!decoded || decoded.name.replaceAll('_', '').toLowerCase() !== 'rebalanceliquidity') continue;
    const parameters = decoded.data?.params;
    const field = (name) => {
      const matches = Object.entries(parameters ?? {}).filter(([key]) => key.replaceAll('_', '').toLowerCase() === name);
      if (matches.length !== 1) throw new Error('Unexpected native rebalance instruction layout.');
      return matches[0][1];
    };
    if (BigInt(integerString(field('maxdepositxamount'), 'native SOL deposit limit')) !== 0n ||
        BigInt(integerString(field('maxdeposityamount'), 'native USDC deposit limit')) !== 0n) {
      throw new Error('Native rebalance permits fresh wallet funding; refusing to add liquidity capital.');
    }
    if (field('shouldclaimfee') !== false || field('shouldclaimreward') !== false) {
      throw new Error('Ordinary native rebalance must leave fees and rewards unclaimed.');
    }
    if (field('activeid') !== expectedActiveBin || Number(field('maxactivebinslippage')) !== 0) {
      throw new Error('Native rebalance has an unexpected active-bin guard.');
    }
    checked++;
  }
  if (checked !== 1) throw new Error('Expected exactly one principal-only native rebalance instruction.');
}

export function assertWalletFundedRebalance(instructions, pool, {
  expectedActiveBin, authorizedWalletXRaw, authorizedWalletYRaw, compoundFees,
  simulation, deposits, withdraw,
}) {
  let checked = 0;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(pool.program.programId)) continue;
    const decoded = pool.program.coder.instruction.decode(instruction.data);
    const name = decoded?.name.replaceAll('_', '').toLowerCase();
    if (name === 'initializebinarraybitmapextension') continue;
    if (name !== 'rebalanceliquidity') throw new Error('Unexpected DLMM instruction in a wallet-funded rebalance.');
    const field = (object, name) => {
      const entries = Object.entries(object ?? {}).filter(([key]) => key.replaceAll('_', '').toLowerCase() === name);
      if (entries.length !== 1) throw new Error('Unexpected wallet-funded rebalance instruction layout.');
      return entries[0][1];
    };
    const parameters = decoded.data?.params;
    const read = name => field(parameters, name);
    const raw = (object, name) => BigInt(integerString(field(object, name), name));
    const maxX = raw(parameters, 'maxdepositxamount');
    const maxY = raw(parameters, 'maxdeposityamount');
    if (maxX > authorizedWalletXRaw || maxY > authorizedWalletYRaw ||
        maxX !== BigInt(simulation.actualAmountXDeposited.toString()) ||
        maxY !== BigInt(simulation.actualAmountYDeposited.toString())) {
      throw new Error('Encoded wallet funding exceeds its authorized or simulated limit.');
    }
    if (raw(parameters, 'minwithdrawxamount') !== BigInt(simulation.actualAmountXWithdrawn.toString()) ||
        raw(parameters, 'minwithdrawyamount') !== BigInt(simulation.actualAmountYWithdrawn.toString())) {
      throw new Error('Encoded withdrawal limits do not preserve the quoted principal and fees.');
    }
    if (read('shouldclaimfee') !== compoundFees || read('shouldclaimreward') !== false ||
        read('activeid') !== expectedActiveBin || Number(read('maxactivebinslippage')) !== 0) {
      throw new Error('Wallet-funded rebalance changed its fee policy or active-bin guard.');
    }
    const adds = read('adds');
    const removes = read('removes');
    if (!Array.isArray(adds) || adds.length !== deposits.length || !Array.isArray(removes) || removes.length !== 1) {
      throw new Error('Unexpected wallet-funded add/remove instruction count.');
    }
    for (let index = 0; index < deposits.length; index++) {
      const minimum = Number(field(adds[index], 'mindeltaid')) + expectedActiveBin;
      const maximum = Number(field(adds[index], 'maxdeltaid')) + expectedActiveBin;
      if (minimum !== deposits[index].minBinId || maximum !== deposits[index].maxBinId ||
          (minimum <= expectedActiveBin && maximum >= expectedActiveBin)) {
        throw new Error('Wallet-funded rebalance would fund an unexpected or active bin.');
      }
    }
    if (field(removes[0], 'minbinid') !== withdraw.minBinId || field(removes[0], 'maxbinid') !== withdraw.maxBinId ||
        Number(field(removes[0], 'bps')) !== 10_000) {
      throw new Error('Wallet-funded rebalance changed the quoted withdrawal coverage.');
    }
    checked++;
  }
  if (checked !== 1) throw new Error('Expected exactly one bounded wallet-funded rebalance instruction.');
}

function validatePool(pool, descriptor = DEFAULT_POOL, canonical = false) {
  if (publicKeyText(pool.pubkey) !== descriptor.address || publicKeyText(pool.program.programId) !== DLMM_PROGRAM_ID) {
    throw new Error('Meteora pool/program identity does not match this bot.');
  }
  if (publicKeyText(pool.lbPair.tokenXMint) !== descriptor.tokenX || publicKeyText(pool.lbPair.tokenYMint) !== descriptor.tokenY ||
      pool.tokenX.mint.decimals !== descriptor.decimalsX || pool.tokenY.mint.decimals !== descriptor.decimalsY) {
    throw new Error('Pool token mints or decimals differ from the verified descriptor.');
  }
  if ((pool.tokenX.publicKey && publicKeyText(pool.tokenX.publicKey) !== descriptor.tokenX) ||
      (pool.tokenY.publicKey && publicKeyText(pool.tokenY.publicKey) !== descriptor.tokenY) ||
      (pool.tokenX.mint.address && publicKeyText(pool.tokenX.mint.address) !== descriptor.tokenX) ||
      (pool.tokenY.mint.address && publicKeyText(pool.tokenY.mint.address) !== descriptor.tokenY)) {
    throw new Error('SDK token accounts differ from the selected pool mints.');
  }
  if (publicKeyText(pool.tokenX.owner) !== descriptor.programX || publicKeyText(pool.tokenY.owner) !== descriptor.programY) {
    throw new Error('Pool token programs differ from the verified descriptor.');
  }
  if (canonical) { assertSupportedMint(pool.tokenX.mint, pool.tokenX.owner); assertSupportedMint(pool.tokenY.mint, pool.tokenY.owner); }
}

function assertFeeOwner(data, owner) {
  const feeOwner = publicKeyText(data.feeOwner);
  if (feeOwner !== PublicKey.default.toBase58() && feeOwner !== owner.toBase58()) {
    throw new Error('Position fees belong to another wallet; this bot will not manage it.');
  }
}

function assertSimulationActive(response, expectedActiveBin) {
  if (response.rebalancePosition?.lbPair?.activeId !== expectedActiveBin) {
    const error = new Error('The active bin changed during SDK simulation. Refresh and replan.');
    error.code = 'STALE_PLAN';
    throw error;
  }
}

export async function createMeteoraAdapter({ connection, owner, config = {}, poolClient, trackedSnapshotReader = refreshTrackedSnapshot,
  nativeRebalanceBuilder = buildNativeRebalanceInstructions }) {
  if (typeof trackedSnapshotReader !== 'function') throw new TypeError('The tracked snapshot reader must be a function.');
  if (typeof nativeRebalanceBuilder !== 'function') throw new TypeError('The native rebalance builder must be a function.');
  owner = owner instanceof PublicKey ? owner : new PublicKey(owner);
  const canonical = Boolean(config.pool);
  const descriptor = canonical ? normalizePoolDescriptor(config.pool) : DEFAULT_POOL;
  if (config.poolAddress && config.poolAddress !== descriptor.address) throw new Error('Pool address differs from its verified descriptor.');
  const pool = poolClient ?? await DLMM.create(connection, new PublicKey(descriptor.address), { cluster: 'mainnet-beta' });
  validatePool(pool, descriptor, canonical);
  const verifiedMints = { X: pool.tokenX.mint, Y: pool.tokenY.mint };
  const hasTransferFees = () => canonical && ['X', 'Y'].some(side => readTransferFeeConfig(verifiedMints[side]));
  async function protectSettlement(plan) {
    if (!hasTransferFees()) return plan;
    await attachTransferFeeProof({ plan, connection, descriptor, owner, mints: verifiedMints });
    let checked = 0;
    for (const transaction of plan.transactions) for (const instruction of transaction.instructions) {
      if (!instruction.programId.equals(pool.program.programId)) continue;
      const decoded = pool.program.coder.instruction.decode(instruction.data);
      if (decoded?.name.replaceAll('_', '').toLowerCase() !== 'rebalanceliquidity') continue;
      const params = decoded.data?.params;
      const key = name => {
        const matches = Object.keys(params ?? {}).filter(key => key.replaceAll('_', '').toLowerCase() === name);
        if (matches.length !== 1) throw new Error('Invalid native transfer-fee settlement instruction.');
        return matches[0];
      };
      if (BigInt(params[key('maxdepositxamount')].toString()) !== 0n || BigInt(params[key('maxdeposityamount')].toString()) !== 0n) {
        throw new Error('Transfer-fee settlement cannot authorize external wallet deposits.');
      }
      for (const side of ['X', 'Y']) {
        const field = key(`minwithdraw${side.toLowerCase()}amount`);
        if (BigInt(params[field].toString()) !== plan[`withdrawnToWallet${side}Raw`]) {
          throw new Error('Transfer-fee settlement differs from the verified gross withdrawal.');
        }
        // The protocol minimum protects spendable wallet proceeds, after transfer tax.
        params[field] = bn(plan[`netWithdrawnToWallet${side}Raw`]);
      }
      instruction.data = pool.program.coder.instruction.encode(decoded.name, decoded.data);
      checked++;
    }
    if (checked !== 1) throw new Error('Transfer-fee settlement requires exactly one verified native rebalance.');
    return plan;
  }
  const sideX = canonical ? 'X' : 'SOL';
  const sideY = canonical ? 'Y' : 'USDC';
  const tokenSide = side => canonical ? sideForAsset(side, descriptor) : side === 'X' ? 'SOL' : side === 'Y' ? 'USDC' : side;

  function assertWideManagement(width) {
    if (!isBinWidth(width)) throw new Error('Unsupported funded-bin width.');
    if (width > 5 && (!canonical || config.walletFundingLimit !== 'positions_only' ||
        config.manageExistingOnly !== true || config.twoSided !== true)) {
      throw new Error('Wide ranges require verified positions-only management of an existing position.');
    }
  }

  function decodeActiveBin(accountInfo) {
    if (!accountInfo || publicKeyText(accountInfo.owner) !== DLMM_PROGRAM_ID || !Buffer.isBuffer(accountInfo.data)) {
      throw new Error('Invalid Meteora pool account update.');
    }
    const state = pool.program.coder.accounts.decode('lbPair', accountInfo.data);
    if (publicKeyText(state.tokenXMint) !== descriptor.tokenX || publicKeyText(state.tokenYMint) !== descriptor.tokenY ||
        !Number.isSafeInteger(state.activeId)) {
      throw new Error('Unexpected selected pool account update.');
    }
    return state.activeId;
  }

  async function ataRentBudget() {
    const ataX = getAssociatedTokenAddressSync(new PublicKey(descriptor.tokenX), owner, false, new PublicKey(descriptor.programX));
    const ataY = getAssociatedTokenAddressSync(new PublicKey(descriptor.tokenY), owner, false, new PublicKey(descriptor.programY));
    const accounts = await connection.getMultipleAccountsInfo([ataX, ataY], 'confirmed');
    const sizes = [pool.tokenX, pool.tokenY].map((token, index) => canonical ? assertSupportedMint(verifiedMints[index === 0 ? 'X' : 'Y'], token.owner).accountSize : ACCOUNT_SIZE);
    const missingSizes = sizes.filter((_size, index) => accounts[index] === null);
    if (!missingSizes.length) return 0n;
    const unique = [...new Set(missingSizes)];
    const rents = await Promise.all(unique.map(size => connection.getMinimumBalanceForRentExemption(size, 'confirmed')));
    return missingSizes.reduce((total, size) => total + BigInt(rents[unique.indexOf(size)]), 0n);
  }

  async function estimateCreateRent({ minBinId, maxBinId }) {
    const quote = await pool.quoteCreatePosition({ strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot } });
    const positionAndBinRent = ['positionCost', 'positionReallocCost', 'bitmapExtensionCost', 'binArrayCost']
      .reduce((total, key) => total + solCostToLamports(quote[key]), 0n);
    return positionAndBinRent + await ataRentBudget();
  }

  async function refresh({ positionAddress = null, discover = true, equalSource = false } = {}) {
    let response, edgeSourceBalances;
    if (canonical && positionAddress !== null) {
      const tracked = await trackedSnapshotReader({ connection, pool, descriptor, owner, positionAddress,
        ...(equalSource === true ? { includeEqualSource: true } : {}) });
      if (!tracked?.verifiedMints?.X || !tracked?.verifiedMints?.Y || !Object.hasOwn(tracked, 'sdkPosition') ||
          (tracked.sdkPosition !== null && (!tracked.sdkPosition?.positionData || publicKeyText(tracked.sdkPosition.publicKey) !== publicKeyText(positionAddress)))) {
        throw new Error('The tracked snapshot reader returned incomplete or mismatched position data.');
      }
      validatePool(pool, descriptor, canonical);
      verifiedMints.X = tracked.verifiedMints.X; verifiedMints.Y = tracked.verifiedMints.Y;
      edgeSourceBalances = tracked.edgeSourceBalances;
      response = { userPositions: tracked.sdkPosition === null ? [] : [tracked.sdkPosition] };
    } else {
      await pool.refetchStates();
      validatePool(pool, descriptor, canonical);
      if (canonical) {
        const mintKeys = [new PublicKey(descriptor.tokenX), new PublicKey(descriptor.tokenY)];
        const accounts = await connection.getMultipleAccountsInfo(mintKeys, 'confirmed');
        if (accounts.length !== mintKeys.length) throw new Error('Incomplete selected-pool identity refresh.');
        for (const [index, side] of ['X', 'Y'].entries()) {
          const metadata = inspectMintAccount(mintKeys[index], accounts[index]);
          if (metadata.program !== descriptor[`program${side}`] || metadata.decimals !== descriptor[`decimals${side}`]) {
            throw new Error('Live token metadata differs from the selected pool descriptor.');
          }
          verifiedMints[side] = metadata.mint;
        }
      }
      if (positionAddress !== null) {
        const positionKey = positionAddress instanceof PublicKey ? positionAddress : new PublicKey(positionAddress);
        let sdkPosition;
        try {
          sdkPosition = await pool.getPosition(positionKey);
          if (!sdkPosition) throw new Error('SDK returned no tracked position.');
        } catch (error) {
          // Confirm absence independently. A network failure must never look like
          // an empty account and cause the runtime to open a duplicate position.
          const account = await connection.getAccountInfo(positionKey, 'confirmed');
          if (account !== null) throw error;
        }
        response = { userPositions: sdkPosition ? [sdkPosition] : [] };
      } else if (discover) {
        response = await pool.getPositionsByUserAndLbPair(owner);
      } else {
        response = { userPositions: [] };
      }
    }
    const activeBin = pool.lbPair.activeId;
    if (!Number.isSafeInteger(activeBin)) throw new Error('Invalid active bin in the refreshed pool snapshot.');
    const activePriceQ64Raw = getQPriceFromId(bn(activeBin), bn(pool.lbPair.binStep)).toString();
    // Display conversion is separate from the exact raw Y/X funding price.
    const decimalDifference = descriptor.decimalsX - descriptor.decimalsY;
    const displayMicros = BigInt(activePriceQ64Raw) * 1_000_000n * 10n ** BigInt(Math.max(0, decimalDifference)) /
      (Q64 * 10n ** BigInt(Math.max(0, -decimalDifference)));
    const fraction = (displayMicros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
    const priceUsdc = (displayMicros / 1_000_000n).toString() + (fraction ? `.${fraction}` : '');
    const positions = response.userPositions.map((position) => normalizePosition(position, owner));
    return {
      activeBin,
      positions,
      pool: descriptor,
      poolAddress: descriptor.address,
      tokenX: descriptor.tokenX,
      tokenY: descriptor.tokenY,
      decimalsX: descriptor.decimalsX, decimalsY: descriptor.decimalsY, nativeSolSide: descriptor.nativeSolSide,
      binStepBps: pool.lbPair.binStep,
      priceYPerX: priceUsdc,
      ...(descriptor.tokenX === POOL.tokenX && descriptor.tokenY === POOL.tokenY ? { priceUsdc } : {}),
      activePriceQ64Raw,
      ...(edgeSourceBalances ? { edgeSourceBalances } : {}),
    };
  }

  async function buildCreate({ side, minBinId, maxBinId, amountRaw, positionKeypair = Keypair.generate() }) {
    if (config.walletFundingLimit === 'positions_only') throw new Error('Positions-only management cannot create a position or deposit wallet capital.');
    if (descriptor.address !== DEFAULT_POOL.address) throw new Error('Custom pools require a manually created existing position; automatic creation is disabled.');
    side = tokenSide(side);
    const activeBin = pool.lbPair.activeId;
    validateRange(activeBin, side, minBinId, maxBinId);
    if (maxBinId - minBinId + 1 > 5) throw new Error('Wide ranges require an existing manually created position.');
    const amount = positiveRaw(amountRaw, 'Position deposit');
    const estimatedRentLamports = await estimateCreateRent({ minBinId, maxBinId });
    const transaction = await pool.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: positionKeypair.publicKey,
      user: owner,
      totalXAmount: bn(side === sideX ? amount : 0),
      totalYAmount: bn(side === sideY ? amount : 0),
      strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot },
      slippage: 0,
    });
    // SDK 1.9.14 interprets `slippage: 0` as its default active-bin tolerance.
    // Encode an explicit zero so an adjacent deposit cannot silently become active.
    enforceZeroActiveBinSlippage(transaction, pool);
    return {
      kind: 'create',
      transactions: [transaction],
      signers: [positionKeypair],
      estimatedRentLamports,
      nativeDebitLamports: side === (canonical ? descriptor.nativeSolSide : 'SOL') ? amount : 0n,
      positionAddress: positionKeypair.publicKey.toBase58(),
      expectedActiveBin: activeBin,
      minBinId, maxBinId, side,
      claimsFees: false,
    };
  }

  async function buildRebalance({ position, side, minBinId, maxBinId }) {
    if (hasTransferFees()) throw new Error('Transfer-fee pools require positions-only management with the verified settlement proof.');
    side = tokenSide(side);
    const activeBin = pool.lbPair.activeId;
    validateRange(activeBin, side, minBinId, maxBinId);
    if (maxBinId - minBinId + 1 > 5) throw new Error('Wide ranges require verified positions-only two-sided management.');
    const current = normalizePosition(position.sdkPosition, owner);
    const data = current.sdkPosition.positionData;
    assertFeeOwner(data, owner);
    if (!current.hasLiquidity) throw new Error('Cannot rebalance an empty position.');
    if (activeBin >= current.minBinId && activeBin <= current.maxBinId) throw new Error('The active bin is inside the funded range; leave the position to trade.');
    const opposite = side === sideX ? current.amountYRaw : current.amountXRaw;
    if (BigInt(opposite) !== 0n) throw new Error('Principal is not fully one-sided. Refresh before attempting a swapless rebalance.');

    // Fees retain their historical bins until a new position is created.
    const feeBins = data.positionBinData.filter((bin) =>
      BigInt(bin.positionFeeXAmount) > 0n || BigInt(bin.positionFeeYAmount) > 0n ||
      (bin.positionRewardAmount ?? []).some((amount) => BigInt(amount) > 0n)).map((bin) => bin.binId);
    const requiredSpan = Math.max(maxBinId, ...feeBins) - Math.min(minBinId, ...feeBins) + 1;
    if (requiredSpan > POSITION_MAX_LENGTH.toNumber()) {
      const error = new Error('Unclaimed fees make the position span too wide; a new position is required.');
      error.code = 'RECREATE_REQUIRED';
      throw error;
    }

    const minDeltaId = bn(minBinId - activeBin);
    const maxDeltaId = bn(maxBinId - activeBin);
    const parameters = buildLiquidityStrategyParameters(
      bn(current.amountXRaw), bn(current.amountYRaw), minDeltaId, maxDeltaId,
      bn(pool.lbPair.binStep), false, bn(activeBin), boundedSpotBuilder(),
    );
    const response = await pool.simulateRebalancePosition(
      current.sdkPosition.publicKey, data,
      false, false,
      [{ minDeltaId, maxDeltaId, ...parameters, favorXInActiveBin: false }],
      [{ minBinId: bn(current.minBinId), maxBinId: bn(current.maxBinId), bps: bn(10_000) }],
    );
    assertSimulationActive(response, activeBin);
    if (!response.simulationResult.actualAmountXDeposited.isZero() || !response.simulationResult.actualAmountYDeposited.isZero()) {
      throw new Error('Rebalance requests fresh wallet funding; refusing to reinvest wallet fees during a range move.');
    }
    const built = await pool.rebalancePosition(response, bn(0), owner, 0);
    assertPrincipalOnlyRebalance(built.rebalancePositionInstruction, pool, activeBin);
    const transactions = built.initBinArrayInstructions.map((instruction) => new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction,
    ));
    transactions.push(new Transaction().add(...built.rebalancePositionInstruction));
    const positionRent = BigInt(response.simulationResult.rentalCostLamports.toString());
    return {
      kind: 'rebalance', transactions, signers: [],
      estimatedRentLamports: (positionRent > 0n ? positionRent : 0n) +
        solCostToLamports(response.binArrayCost) + solCostToLamports(response.bitmapExtensionCost) + await ataRentBudget(),
      nativeDebitLamports: 0n,
      positionAddress: current.address,
      expectedActiveBin: activeBin,
      minBinId, maxBinId, side,
      claimsFees: false,
    };
  }

  async function buildFundedRebalance({ position, walletNativeLamports, walletUsdcRaw,
    walletXRaw, walletYRaw, nativeWalletLamports, usdValuation, compoundFees = false, width = 3,
    maxNativeDepositLamports, maxWalletDepositXRaw, maxWalletDepositYRaw }) {
    if (config.useWalletFunds !== true || config.twoSided !== true) {
      throw new Error('Wallet-funded two-sided rebalancing must be explicitly enabled.');
    }
    assertWideManagement(width);
    const addressLookupTables = width > 5 ? await loadEdgeLookupTables(connection) : undefined;
    const legacyArguments = descriptor.address === DEFAULT_POOL.address && walletXRaw === undefined && walletYRaw === undefined;
    const nativeBalance = requireRaw(canonical ? nativeWalletLamports ?? (legacyArguments ? walletNativeLamports : undefined) : walletNativeLamports, 'Wallet native SOL balance');
    const nativeSide = canonical ? descriptor.nativeSolSide : 'X';
    const ataXRaw = canonical ? requireRaw(walletXRaw ?? (legacyArguments ? 0n : undefined), 'Wallet token X balance') : 0n;
    const ataYRaw = canonical ? requireRaw(walletYRaw ?? (legacyArguments ? walletUsdcRaw : undefined), 'Wallet token Y balance') : requireRaw(walletUsdcRaw, 'Wallet USDC balance');
    if ((nativeSide === 'X' && ataXRaw !== 0n) || (nativeSide === 'Y' && ataYRaw !== 0n)) {
      throw new Error('Unwrap the existing wrapped-SOL token-account balance before starting; native SOL and wrapped SOL must not be counted twice.');
    }
    if (typeof compoundFees !== 'boolean') throw new Error('compoundFees must be an explicit boolean.');
    const reserve = requireRaw(config.minReserveLamports ?? DEFAULT_RESERVE_LAMPORTS, 'Native SOL reserve');
    const buffer = requireRaw(config.executionBufferLamports ?? 10_000_000n, 'Execution buffer');
    const maximumFee = requireRaw(config.maxTxFeeLamports ?? 100_000n, 'Maximum transaction fee');
    const configuredThreshold = config.compoundThresholdUsdMicro ?? config.compoundThresholdUsdcMicro;
    if (compoundFees && configuredThreshold === undefined) {
      throw new Error('LP-fee compounding must be explicitly enabled with a threshold.');
    }
    const threshold = requireRaw(configuredThreshold ?? 10_000_000n, 'Fee compounding threshold');
    if (reserve < MIN_RESERVE_LAMPORTS) throw new Error('The native SOL reserve cannot be below 0.05 SOL.');
    if (threshold < 10_000_000n) throw new Error('The fee compounding threshold cannot be below 10 USD.');
    if (nativeBalance < reserve + maximumFee) throw new Error('Insufficient native SOL for the reserve and expected fees.');
    const activeBin = pool.lbPair.activeId;
    const activePriceQ64 = BigInt(getQPriceFromId(bn(activeBin), bn(pool.lbPair.binStep)).toString());
    const current = normalizePosition(position.sdkPosition, owner);
    const data = current.sdkPosition.positionData;
    assertFeeOwner(data, owner);
    const principalX = BigInt(current.amountXRaw);
    const principalY = BigInt(current.amountYRaw);
    const pendingX = BigInt(current.feeXRaw);
    const pendingY = BigInt(current.feeYRaw);
    const feeValue = { feeSolLamports: pendingX, feeUsdcMicro: pendingY, activePriceQ64, thresholdUsdcMicro: threshold };
    let valuationAvailable = false;
    let valuationReason = 'USD valuation is unavailable; LP fees remain unclaimed.';
    if (canonical && usdValuation?.available) {
      try { assertUsdValuation(usdValuation, { pool: descriptor, activePriceQ64Raw: activePriceQ64.toString() }); valuationAvailable = true; }
      catch (error) { if (compoundFees) throw error; valuationReason = error.message; }
    }
    const claimEligible = (feeXRaw, feeYRaw) => canonical
      ? valuationAvailable && shouldClaimNativeSolFees({ pool: descriptor, feeXRaw, feeYRaw, valuation: usdValuation, thresholdUsdMicro: threshold })
      : shouldClaimFees({ feeSolLamports: feeXRaw, feeUsdcMicro: 0n, activePriceQ64, thresholdUsdcMicro: threshold });
    if (compoundFees && !claimEligible(pendingX, pendingY)) throw new Error('Unclaimed LP fees must exceed the configured USD threshold with a fresh verified valuation before compounding.');
    const withdraw = {
      minBinId: compoundFees || !current.hasLiquidity ? current.allocatedMinBinId : current.minBinId,
      maxBinId: compoundFees || !current.hasLiquidity ? current.allocatedMaxBinId : current.maxBinId,
    };
    const retainedBins = data.positionBinData.filter(bin =>
      (!compoundFees && (BigInt(bin.positionFeeXAmount) > 0n || BigInt(bin.positionFeeYAmount) > 0n)) ||
      (bin.positionRewardAmount ?? []).some(amount => BigInt(amount) > 0n)).map(bin => bin.binId);
    // Retain a target runway when adding capital, then allow maintenance costs
    // to consume that runway. Only the reserve is an absolute execution floor.
    const initialCap = nativeBalance - reserve - buffer - maximumFee;
    let walletXCap = nativeSide === 'X' ? (initialCap > 0n ? initialCap : 0n) : ataXRaw;
    let walletYCap = nativeSide === 'Y' ? (initialCap > 0n ? initialCap : 0n) : ataYRaw;
    const limit = (value, name) => value === undefined ? undefined : requireRaw(value, name);
    const nativeLimit = limit(maxNativeDepositLamports, 'Maximum native SOL deposit');
    const xLimit = limit(maxWalletDepositXRaw, 'Maximum token X deposit');
    const yLimit = limit(maxWalletDepositYRaw, 'Maximum token Y deposit');
    if (nativeLimit !== undefined && nativeSide === 'X' && walletXCap > nativeLimit) walletXCap = nativeLimit;
    if (nativeLimit !== undefined && nativeSide === 'Y' && walletYCap > nativeLimit) walletYCap = nativeLimit;
    if (xLimit !== undefined && walletXCap > xLimit) walletXCap = xLimit;
    if (yLimit !== undefined && walletYCap > yLimit) walletYCap = yLimit;
    if (config.walletFundingLimit === 'positions_only') { walletXCap = 0n; walletYCap = 0n; }
    if (hasTransferFees() && (walletXCap !== 0n || walletYCap !== 0n)) {
      throw new Error('Transfer-fee pools support only the selected position\'s own funds; external wallet deposits are disabled.');
    }
    let associatedAccountRent;
    for (let pass = 0; pass < 3; pass++) {
      const grossAvailableXRaw = principalX + (compoundFees ? pendingX : 0n) + walletXCap;
      const grossAvailableYRaw = principalY + (compoundFees ? pendingY : 0n) + walletYCap;
      const policy = config.oneBinAssetPolicy ?? 'larger';
      const split = canonical ? planSplitTokenFunding({ activeBin, width, xRaw: grossAvailableXRaw, yRaw: grossAvailableYRaw,
        activePriceQ64, oneBinAssetPolicy: policy === 'larger' ? policy : sideForAsset(policy, descriptor) })
        : planSplitSpotFunding({ activeBin, width, solLamports: grossAvailableXRaw, usdcMicro: grossAvailableYRaw,
          activePriceQ64, oneBinAssetPolicy: policy });
      const grossTargetXRaw = split.deposits.filter(deposit => deposit.side === sideX).reduce((total, deposit) => total + deposit.amountRaw, 0n);
      const grossTargetYRaw = split.deposits.filter(deposit => deposit.side === sideY).reduce((total, deposit) => total + deposit.amountRaw, 0n);
      const authorizedWalletXRaw = grossTargetXRaw > 0n ? walletXCap : 0n;
      const authorizedWalletYRaw = grossTargetYRaw > 0n ? walletYCap : 0n;
      const requiredSpan = Math.max(split.maxBinId, ...retainedBins) - Math.min(split.minBinId, ...retainedBins) + 1;
      if (requiredSpan > POSITION_MAX_LENGTH.toNumber()) {
        const error = new Error('Retained fees or rewards make the position too wide; recreation requires a separate decision.');
        error.code = 'RECREATE_REQUIRED';
        throw error;
      }
      const depositParameters = split.deposits.map(deposit => {
        const minDeltaId = bn(deposit.minBinId - activeBin);
        const maxDeltaId = bn(deposit.maxBinId - activeBin);
        const parameters = buildLiquidityStrategyParameters(
          bn(deposit.side === sideX ? deposit.amountRaw : 0), bn(deposit.side === sideY ? deposit.amountRaw : 0),
          minDeltaId, maxDeltaId, bn(pool.lbPair.binStep), false, bn(activeBin), boundedSpotBuilder(),
        );
        return { minDeltaId, maxDeltaId, ...parameters, favorXInActiveBin: false };
      });
      const response = await pool.simulateRebalancePosition(
        current.sdkPosition.publicKey, data, compoundFees, false, depositParameters,
        [{ minBinId: bn(withdraw.minBinId), maxBinId: bn(withdraw.maxBinId), bps: bn(10_000) }],
      );
      assertSimulationActive(response, activeBin);
      const simulation = response.simulationResult;
      const netX = BigInt(integerString(simulation.actualAmountXDeposited, 'Simulated wallet token X funding'));
      const netY = BigInt(integerString(simulation.actualAmountYDeposited, 'Simulated wallet token Y funding'));
      if (netX > authorizedWalletXRaw || netY > authorizedWalletYRaw) throw new Error('Simulation exceeds authorized wallet liquidity funding.');
      const claimedX = BigInt(simulation.amountXDeposited.toString()) - netX + BigInt(simulation.actualAmountXWithdrawn.toString()) - principalX;
      const claimedY = BigInt(simulation.amountYDeposited.toString()) - netY + BigInt(simulation.actualAmountYWithdrawn.toString()) - principalY;
      if (claimedX !== (compoundFees ? pendingX : 0n) || claimedY !== (compoundFees ? pendingY : 0n)) {
        throw new Error('Simulated fee claim does not match the quoted withdrawal coverage.');
      }
      if (compoundFees && !claimEligible(claimedX, claimedY)) {
        throw new Error('Simulated claimed LP fees do not exceed the compounding threshold.');
      }
      const bins = response.rebalancePosition.rebalancePositionBinData;
      if (!Array.isArray(bins)) throw new Error('SDK omitted funded-bin simulation data.');
      if (bins.some(bin => !Number.isSafeInteger(bin.binId) || !BN.isBN(bin.amountX) || !BN.isBN(bin.amountY) || bin.amountX.isNeg() || bin.amountY.isNeg())) {
        throw new Error('SDK returned invalid funded-bin amounts.');
      }
      const fundedBinIds = bins.filter(bin => bin.amountX.gtn(0) || bin.amountY.gtn(0)).map(bin => bin.binId).sort((a, b) => a - b);
      if (JSON.stringify(fundedBinIds) !== JSON.stringify(split.fundedBinIds) || fundedBinIds.includes(activeBin)) {
        throw new Error('Simulated funded bins do not match the requested inactive Spot bins.');
      }
      const positionRent = BigInt(simulation.rentalCostLamports.toString());
      associatedAccountRent ??= await ataRentBudget();
      const estimatedRentLamports = (positionRent > 0n ? positionRent : 0n) + solCostToLamports(response.binArrayCost) +
        solCostToLamports(response.bitmapExtensionCost) + associatedAccountRent;
      const binArrayCount = response.binArrayCount ?? 0;
      if (!Number.isSafeInteger(binArrayCount) || binArrayCount < 0) throw new Error('Invalid SDK bin-array initialization count.');
      const costQuote = estimatedRentLamports + maximumFee * BigInt(width > 5 ? 1 : binArrayCount + 1);
      const nextCap = nativeBalance > reserve + buffer + costQuote ? nativeBalance - reserve - buffer - costQuote : 0n;
      if (nativeSide === 'X' && walletXCap > nextCap) { walletXCap = nextCap; continue; }
      if (nativeSide === 'Y' && walletYCap > nextCap) { walletYCap = nextCap; continue; }
      const nativeDebit = nativeSide === 'X' ? netX : nativeSide === 'Y' ? netY : 0n;
      if (nativeBalance < reserve + costQuote + nativeDebit) throw new Error('Insufficient SOL for funded rebalance costs and reserve.');
      const built = await pool.rebalancePosition(response, bn(0), owner, 0);
      assertWalletFundedRebalance(built.rebalancePositionInstruction, pool, {
        expectedActiveBin: activeBin, authorizedWalletXRaw, authorizedWalletYRaw,
        compoundFees, simulation, deposits: split.deposits, withdraw,
      });
      const transactions = width > 5 ? [] : built.initBinArrayInstructions.map(instruction => new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction,
      ));
      transactions.push(new Transaction().add(...(width > 5 ? built.initBinArrayInstructions : []), ...built.rebalancePositionInstruction));
      if (width > 5) {
        const allowed = [pool.program.programId, SystemProgram.programId, ComputeBudgetProgram.programId,
          TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID];
        if (transactions[0].instructions.some(instruction => !allowed.some(program => program.equals(instruction.programId)))) {
          throw new Error('Wide adjacent management cannot include an external swap or unrelated program.');
        }
      }
      const transactionFeeBudgetLamports = maximumFee * BigInt(transactions.length);
      const finalCap = nativeBalance > reserve + buffer + estimatedRentLamports + transactionFeeBudgetLamports
        ? nativeBalance - reserve - buffer - estimatedRentLamports - transactionFeeBudgetLamports : 0n;
      if (nativeSide === 'X' && walletXCap > finalCap) { walletXCap = finalCap; continue; }
      if (nativeSide === 'Y' && walletYCap > finalCap) { walletYCap = finalCap; continue; }
      if (nativeBalance < reserve + estimatedRentLamports + transactionFeeBudgetLamports + nativeDebit) {
        throw new Error('The final funded transaction would consume the native SOL reserve.');
      }
      return protectSettlement({
        kind: 'rebalance', fundingMode: 'wallet', transactions, signers: [], positionAddress: current.address,
        ...(addressLookupTables ? { addressLookupTables } : {}),
        side: split.deposits.length === 2 ? 'BOTH' : split.deposits[0].side,
        expectedActiveBin: activeBin, minBinId: split.minBinId, maxBinId: split.maxBinId, fundedBinIds,
        deposits: split.deposits, estimatedRentLamports, nativeDebitLamports: nativeDebit, nativeSolSide: nativeSide, pool: descriptor,
        authorizedWalletXRaw, authorizedWalletYRaw, actualWalletXRaw: netX, actualWalletYRaw: netY,
        claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY, grossTargetXRaw, grossTargetYRaw,
        grossAvailableXRaw, grossAvailableYRaw,
        withdrawnToWalletXRaw: BigInt(simulation.actualAmountXWithdrawn.toString()),
        withdrawnToWalletYRaw: BigInt(simulation.actualAmountYWithdrawn.toString()),
        unselectedWithdrawnXRaw: grossTargetXRaw === 0n ? BigInt(simulation.actualAmountXWithdrawn.toString()) : 0n,
        unselectedWithdrawnYRaw: grossTargetYRaw === 0n ? BigInt(simulation.actualAmountYWithdrawn.toString()) : 0n,
        ...(canonical ? { feeQuoteUsdMicro: valuationAvailable ? quoteTokenFeesUsdMicro({ feeXRaw: pendingX, feeYRaw: pendingY, valuation: usdValuation }) : null,
          solFeeQuoteUsdMicro: valuationAvailable ? quoteNativeSolFeesUsdMicro({ pool: descriptor, feeXRaw: pendingX, feeYRaw: pendingY, valuation: usdValuation }) : null,
          usdValuation: valuationAvailable ? usdValuation : { available: false, reason: valuationReason }, feeValuationAvailable: valuationAvailable }
          : { feeQuoteUsdcMicro: quoteFeesUsdcMicro(feeValue), feeValueNumeratorQ64: pendingX * activePriceQ64 + pendingY * Q64 }),
        activePriceQ64Raw: activePriceQ64.toString(),
        transactionFeeBudgetLamports, claimsFees: compoundFees, noSwap: true, externalSwaps: false,
        ...(width > 5 || hasTransferFees() ? {
          expectedSimulationPosition: { address: current.address, owner: owner.toBase58(), poolAddress: descriptor.address, fundedBinIds },
          validateSimulationPosition(account) {
            if (!account || !Array.isArray(account.data) || account.data[1] !== 'base64') return false;
            const wrapped = assertPositionAccount(pool.program, current.address, { ...account, owner: new PublicKey(account.owner),
              data: Buffer.from(account.data[0], 'base64') }, descriptor.address, owner);
            const lower = wrapped.lowerBinId().toNumber();
            const upper = wrapped.upperBinId().toNumber();
            if (lower > split.minBinId || upper < split.maxBinId || upper - lower + 1 > POSITION_MAX_LENGTH.toNumber()) return false;
            const ids = wrapped.liquidityShares().flatMap((share, index) => share.isZero() ? [] : [lower + index]);
            return JSON.stringify(ids) === JSON.stringify(fundedBinIds);
          },
        } : {}),
      });
    }
    throw new Error('Could not stabilize the wallet-funded rent and transaction budget; refresh and replan.');
  }

  async function buildClose({ position }) {
    if (config.walletFundingLimit === 'positions_only') throw new Error('Positions-only management cannot close or replace a position.');
    if (descriptor.address !== DEFAULT_POOL.address) throw new Error('Custom-pool positions cannot be automatically closed or recreated.');
    const activeBin = pool.lbPair.activeId;
    const current = normalizePosition(position.sdkPosition, owner);
    assertFeeOwner(current.sdkPosition.positionData, owner);
    if (current.hasLiquidity && activeBin >= current.minBinId && activeBin <= current.maxBinId) {
      throw new Error('The active bin is inside the funded range; leave the position to trade.');
    }
    let transactions;
    let estimatedRentLamports = await ataRentBudget();
    if (!current.hasLiquidity && BigInt(current.feeXRaw) === 0n && BigInt(current.feeYRaw) === 0n &&
        current.sdkPosition.positionData.rewardOne.isZero() && current.sdkPosition.positionData.rewardTwo.isZero()) {
      transactions = [await pool.closePosition({ owner, position: current.sdkPosition })];
    } else {
      const response = await pool.simulateRebalancePosition(
        current.sdkPosition.publicKey, current.sdkPosition.positionData,
        true, true, [],
        [{ minBinId: bn(current.allocatedMinBinId), maxBinId: bn(current.allocatedMaxBinId), bps: bn(10_000) }],
      );
      assertSimulationActive(response, activeBin);
      if (!response.simulationResult.actualAmountXDeposited.isZero() || !response.simulationResult.actualAmountYDeposited.isZero()) {
        throw new Error('Withdrawal-only close unexpectedly requests wallet funding.');
      }
      const built = await pool.rebalancePosition(response, bn(0), owner, 0);
      const closeTransaction = await pool.closePosition({ owner, position: current.sdkPosition });
      const closeInstructions = closeTransaction.instructions.filter((instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId));
      const close = closeInstructions[0];
      const decoded = close && close.programId.equals(pool.program.programId) && pool.program.coder.instruction.decode(close.data);
      if (closeInstructions.length !== 1 || !decoded || decoded.name.replaceAll('_', '').toLowerCase() !== 'closeposition2') {
        throw new Error('Unexpected SDK close instruction; cannot build an atomic guarded close.');
      }
      const atomicClose = new Transaction().add(...built.rebalancePositionInstruction, close);
      try {
        // The executor adds its own balance guards and checks the final packet.
        // Reject a withdrawal that already cannot fit with the close attached.
        new Transaction({ feePayer: owner, recentBlockhash: PublicKey.default.toBase58() })
          .add(...atomicClose.instructions).serialize({ requireAllSignatures: false, verifySignatures: false });
      } catch (cause) {
        const error = new Error('The atomic guarded withdrawal and close cannot fit in one transaction.', { cause });
        error.code = 'GUARDED_CLOSE_UNAVAILABLE';
        throw error;
      }
      transactions = built.initBinArrayInstructions.map((instruction) => new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction,
      ));
      transactions.push(atomicClose);
      const positionRent = BigInt(response.simulationResult.rentalCostLamports.toString());
      estimatedRentLamports += (positionRent > 0n ? positionRent : 0n) +
        solCostToLamports(response.binArrayCost) + solCostToLamports(response.bitmapExtensionCost);
    }
    return {
      kind: 'close', transactions: Array.isArray(transactions) ? transactions : [transactions], signers: [],
      estimatedRentLamports, nativeDebitLamports: 0n,
      positionAddress: current.address,
      expectedActiveBin: activeBin,
      claimsFees: true,
    };
  }

  async function buildActivePlacement({ position, nativeWalletLamports, walletXRaw, walletYRaw,
    usdValuation, compoundFees = false, width = 1, manualRequest, activeModeAuthorization, persistent = false,
    edgeModeAuthorization = null }) {
    if (!canonical || (!persistent && width !== 1)) throw new Error('Manual active placement requires a verified pair and exactly one funded bin.');
    if (!edgeModeAuthorization) assertWideManagement(width);
    const current = normalizePosition(position.sdkPosition, owner);
    const binding = { owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: current.address };
    const assertAuthorization = () => edgeModeAuthorization ? validateEdgeRangeAuthorization(edgeModeAuthorization, binding)
      : persistent ? validateActiveRangeAuthorization(activeModeAuthorization, binding)
      : validateActivePlacementRequest(manualRequest, binding);
    assertAuthorization();
    if (!current.hasLiquidity) throw new Error('Manual active placement requires an existing funded position.');
    assertFeeOwner(current.sdkPosition.positionData, owner);
    requireRaw(nativeWalletLamports, 'Wallet native SOL balance');
    requireRaw(walletXRaw, 'Wallet token X balance'); requireRaw(walletYRaw, 'Wallet token Y balance');
    if ((descriptor.nativeSolSide === 'X' && walletXRaw !== 0n) || (descriptor.nativeSolSide === 'Y' && walletYRaw !== 0n)) {
      throw new Error('Unwrap the existing wrapped-SOL token-account balance before manual placement.');
    }
    if (typeof compoundFees !== 'boolean') throw new Error('Manual fee-claim intent must be an explicit boolean.');
    const reserve = requireRaw(config.minReserveLamports ?? DEFAULT_RESERVE_LAMPORTS, 'Native SOL reserve');
    const maximumFee = requireRaw(config.maxTxFeeLamports ?? 100000n, 'Maximum transaction fee');
    if (reserve < MIN_RESERVE_LAMPORTS || nativeWalletLamports < reserve + maximumFee) throw new Error('Insufficient native SOL for the protected reserve and manual transaction fee.');
    const activeBin = pool.lbPair.activeId;
    const activePriceQ64 = BigInt(getQPriceFromId(bn(activeBin), bn(pool.lbPair.binStep)).toString());
    const principalX = BigInt(current.amountXRaw), principalY = BigInt(current.amountYRaw);
    const pendingX = BigInt(current.feeXRaw), pendingY = BigInt(current.feeYRaw);
    const configuredThreshold = config.compoundThresholdUsdMicro ?? config.compoundThresholdUsdcMicro;
    let verifiedValuation = null;
    if (usdValuation?.available) {
      try { verifiedValuation = assertUsdValuation(usdValuation, { pool: descriptor, activePriceQ64Raw: activePriceQ64.toString() }); }
      catch (error) { if (compoundFees) throw error; }
    }
    if (compoundFees) {
      const threshold = requireRaw(configuredThreshold, 'Enabled USD fee threshold');
      if (threshold < 10000000n || !verifiedValuation || !shouldClaimNativeSolFees({ pool: descriptor, feeXRaw: pendingX, feeYRaw: pendingY,
        valuation: verifiedValuation, thresholdUsdMicro: threshold })) throw new Error('Manual fee compounding requires verified own LP fees strictly above the enabled USD threshold.');
    }
    const xRaw = principalX + (compoundFees ? pendingX : 0n), yRaw = principalY + (compoundFees ? pendingY : 0n);
    const policy = edgeModeAuthorization ? 'larger' : config.oneBinAssetPolicy ?? 'larger';
    const strategyPolicy = policy === 'larger' ? policy : sideForAsset(policy, descriptor);
    const single = persistent ? null : planActiveBinFunding({ activeBin, xRaw, yRaw, activePriceQ64, oneBinAssetPolicy: strategyPolicy });
    const placement = persistent ? planActiveRangeFunding({ activeBin, width, xRaw, yRaw, activePriceQ64, oneBinAssetPolicy: strategyPolicy })
      : { ...single, deposits: [single], activeAsset: single.side };
    const data = current.sdkPosition.positionData;
    const retained = data.positionBinData.filter(bin => (!compoundFees && (BigInt(bin.positionFeeXAmount) > 0n || BigInt(bin.positionFeeYAmount) > 0n)) ||
      (bin.positionRewardAmount ?? []).some(amount => BigInt(amount) > 0n)).map(bin => bin.binId);
    if (Math.max(placement.maxBinId, ...retained) - Math.min(placement.minBinId, ...retained) + 1 > POSITION_MAX_LENGTH.toNumber()) {
      throw new Error('Historical fees or rewards make this atomic active placement too wide; adjust the position manually.');
    }
    const depositParameters = placement.deposits.map(deposit => {
      const minDeltaId = bn(deposit.minBinId - activeBin), maxDeltaId = bn(deposit.maxBinId - activeBin);
      const parameters = buildLiquidityStrategyParameters(bn(deposit.side === 'X' ? deposit.amountRaw : 0),
        bn(deposit.side === 'Y' ? deposit.amountRaw : 0), minDeltaId, maxDeltaId, bn(pool.lbPair.binStep),
        deposit.favorXInActiveBin, bn(activeBin), boundedSpotBuilder());
      return { minDeltaId, maxDeltaId, ...parameters, favorXInActiveBin: deposit.favorXInActiveBin };
    });
    const withdraw = { minBinId: compoundFees ? current.allocatedMinBinId : current.minBinId,
      maxBinId: compoundFees ? current.allocatedMaxBinId : current.maxBinId };
    const response = await pool.simulateRebalancePosition(current.sdkPosition.publicKey, data, compoundFees, false,
      depositParameters,
      [{ minBinId: bn(withdraw.minBinId), maxBinId: bn(withdraw.maxBinId), bps: bn(10000) }]);
    assertSimulationActive(response, activeBin);
    const simulation = response.simulationResult;
    const netX = BigInt(integerString(simulation.actualAmountXDeposited, 'Manual token X wallet debit'));
    const netY = BigInt(integerString(simulation.actualAmountYDeposited, 'Manual token Y wallet debit'));
    if (netX !== 0n || netY !== 0n) throw new Error('Manual active placement cannot add unrelated wallet liquidity capital.');
    const depositedX = BigInt(integerString(simulation.amountXDeposited, 'Manual token X gross deposit'));
    const depositedY = BigInt(integerString(simulation.amountYDeposited, 'Manual token Y gross deposit'));
    const withdrawnX = BigInt(integerString(simulation.actualAmountXWithdrawn, 'Manual token X residual'));
    const withdrawnY = BigInt(integerString(simulation.actualAmountYWithdrawn, 'Manual token Y residual'));
    const hasX = placement.deposits.some(deposit => deposit.side === 'X'), hasY = placement.deposits.some(deposit => deposit.side === 'Y');
    if ((hasX ? depositedX <= 0n || depositedX > xRaw : depositedX !== 0n) ||
        (hasY ? depositedY <= 0n || depositedY > yRaw : depositedY !== 0n)) throw new Error('Manual deposit differs from the authorized own-asset budgets.');
    const claimedX = depositedX + withdrawnX - principalX, claimedY = depositedY + withdrawnY - principalY;
    if (claimedX !== (compoundFees ? pendingX : 0n) || claimedY !== (compoundFees ? pendingY : 0n)) throw new Error('Manual fee claims do not match the authorized position fees.');
    if (compoundFees && !shouldClaimNativeSolFees({ pool: descriptor, feeXRaw: claimedX, feeYRaw: claimedY, valuation: verifiedValuation,
      thresholdUsdMicro: configuredThreshold })) throw new Error('Simulated manual fee claim no longer exceeds the USD threshold.');
    const localNativeBuild = persistent && !edgeModeAuthorization && config.walletFundingLimit === 'positions_only';
    const built = localNativeBuild
      ? await nativeRebalanceBuilder({ connection, pool, descriptor, owner, current, response, compoundFees })
      : await pool.rebalancePosition(response, bn(0), owner, 0);
    const rental = BigInt(simulation.rentalCostLamports.toString());
    const estimatedRentLamports = localNativeBuild ? built.estimatedRentLamports : (rental > 0n ? rental : 0n) +
      solCostToLamports(response.binArrayCost) + solCostToLamports(response.bitmapExtensionCost) + await ataRentBudget();
    if (nativeWalletLamports < reserve + estimatedRentLamports + maximumFee) throw new Error('Insufficient native SOL for atomic active-placement rent, fees and protected reserve.');
    let checked = 0;
    for (const instruction of built.rebalancePositionInstruction) {
      if (!instruction.programId.equals(pool.program.programId)) continue;
      const decoded = pool.program.coder.instruction.decode(instruction.data);
      const name = decoded?.name.replaceAll('_', '').toLowerCase();
      if (name === 'initializebinarraybitmapextension') continue;
      if (name !== 'rebalanceliquidity') throw new Error('Unexpected protocol instruction in manual active placement.');
      const field = (object, key) => {
        const entries = Object.entries(object ?? {}).filter(([name]) => name.replaceAll('_', '').toLowerCase() === key);
        if (entries.length !== 1) throw new Error('Unexpected manual active-placement instruction layout.');
        return entries[0][1];
      };
      const params = decoded.data?.params, read = key => field(params, key);
      if (BigInt(read('maxdepositxamount').toString()) !== 0n || BigInt(read('maxdeposityamount').toString()) !== 0n ||
          BigInt(read('minwithdrawxamount').toString()) !== withdrawnX || BigInt(read('minwithdrawyamount').toString()) !== withdrawnY ||
          read('activeid') !== activeBin || Number(read('maxactivebinslippage')) !== 0 ||
          read('shouldclaimfee') !== compoundFees || read('shouldclaimreward') !== false) throw new Error('Manual active placement weakened wallet, fee or active-bin limits.');
      const adds = read('adds'), removes = read('removes');
      if (adds.length !== placement.deposits.length || removes.length !== 1 ||
          Number(field(removes[0], 'minbinid')) !== withdraw.minBinId || Number(field(removes[0], 'maxbinid')) !== withdraw.maxBinId ||
          Number(field(removes[0], 'bps')) !== 10000) throw new Error('Manual placement changed its single active-bin target or principal withdrawal coverage.');
      for (let index = 0; index < adds.length; index++) {
        const deposit = placement.deposits[index];
        if (Number(field(adds[index], 'mindeltaid')) !== deposit.minBinId - activeBin ||
            Number(field(adds[index], 'maxdeltaid')) !== deposit.maxBinId - activeBin ||
            field(adds[index], 'favorxinactiveid') !== deposit.favorXInActiveBin) throw new Error('Manual placement changed an authorized active-range segment.');
        for (const key of ['x0', 'y0', 'deltax', 'deltay', 'bitflag']) {
          if (BigInt(field(adds[index], key).toString()) !== BigInt(field(simulation.depositParams[index], key).toString())) {
            throw new Error('Manual placement changed the authorized deposit strategy amounts.');
          }
        }
      }
      checked++;
    }
    if (checked !== 1) throw new Error('Manual active placement requires exactly one native rebalance instruction.');
    const transaction = new Transaction().add(...built.initBinArrayInstructions, ...built.rebalancePositionInstruction);
    const allowedPrograms = [pool.program.programId, SystemProgram.programId, ComputeBudgetProgram.programId,
      TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID];
    if (transaction.instructions.some(instruction => !allowedPrograms.some(program => program.equals(instruction.programId)))) {
      throw new Error('Manual active placement cannot include an external swap or unrelated program.');
    }
    const addressLookupTables = width > 5 || edgeModeAuthorization ? await loadEdgeLookupTables(connection) : undefined;
    try { if (!addressLookupTables) new Transaction({ feePayer: owner, recentBlockhash: PublicKey.default.toBase58() }).add(...transaction.instructions)
      .serialize({ requireAllSignatures: false, verifySignatures: false }); }
    catch { throw new Error('Atomic active placement exceeds the transaction packet limit; no setup or rebalance was submitted.'); }
    assertAuthorization();
    const input = placement.activeAsset === 'X' ? depositedX : depositedY;
    const bound = compositionFeeProtocolBound({ amountRaw: input, maximumFeeRate: BigInt(sdk.MAX_FEE_RATE.toString()),
      feePrecision: BigInt(sdk.FEE_PRECISION.toString()) });
    const expectedFundedIds = Object.freeze([...placement.fundedBinIds]);
    return protectSettlement({ kind: 'rebalance', fundingMode: 'wallet', transactions: [transaction], signers: [],
      ...(addressLookupTables ? { addressLookupTables } : {}),
      positionAddress: current.address, pool: descriptor, side: placement.side,
      ...(edgeModeAuthorization ? edgePlanFields(edgeModeAuthorization) : persistent ? { activeFollow: true, placement: 'active-range', activeModeId: activeModeAuthorization.id,
        activeModeRevision: activeModeAuthorization.revision, activeModePortfolioFingerprint: activeModeAuthorization.portfolioFingerprint }
        : { placement: 'active', manualActive: true, manualActiveRequestId: manualRequest.id, manualActiveExpiresAtMs: manualRequest.expiresAtMs }),
      expectedActiveBin: activeBin, minBinId: placement.minBinId, maxBinId: placement.maxBinId, fundedBinIds: [...expectedFundedIds],
      authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
      nativeSolSide: descriptor.nativeSolSide, estimatedRentLamports, transactionFeeBudgetLamports: maximumFee,
      claimsFees: compoundFees, claimedFeeXRaw: claimedX, claimedFeeYRaw: claimedY,
      grossTargetXRaw: depositedX, grossTargetYRaw: depositedY, grossAvailableXRaw: xRaw, grossAvailableYRaw: yRaw,
      withdrawnToWalletXRaw: withdrawnX, withdrawnToWalletYRaw: withdrawnY,
      unselectedWithdrawnXRaw: hasX ? 0n : withdrawnX, unselectedWithdrawnYRaw: hasY ? 0n : withdrawnY,
      activePriceQ64Raw: activePriceQ64.toString(), usdValuation: verifiedValuation ?? { available: false },
      feeQuoteUsdMicro: verifiedValuation ? quoteTokenFeesUsdMicro({ feeXRaw: pendingX, feeYRaw: pendingY, valuation: verifiedValuation }) : null,
      solFeeQuoteUsdMicro: verifiedValuation ? quoteNativeSolFeesUsdMicro({ pool: descriptor, feeXRaw: pendingX, feeYRaw: pendingY, valuation: verifiedValuation }) : null,
      allowsCompositionFee: true, externalSwaps: false, compositionFeeEstimate: null,
      compositionFeeEstimateUnavailableReason: 'Pinned SDK active-bin composition estimates are not reliable; final protocol simulation is required.',
      compositionFeeProtocolMaximum: { asset: placement.activeAsset, maximumFeeRaw: bound.maximumFeeRaw.toString(),
        maximumBasisPoints: bound.maximumBasisPoints, maximumFeeRate: bound.maximumFeeRate.toString(),
        feePrecision: bound.feePrecision.toString(), formula: bound.formula, inputScope: 'entire_active_asset_segment' },
      expectedSimulationPosition: { address: current.address, ...binding, fundedBinIds: [...expectedFundedIds] },
      validateSimulationPosition(account) {
        if (!account || !Array.isArray(account.data) || account.data[1] !== 'base64' || typeof account.data[0] !== 'string') throw new Error('Missing simulated manual position account.');
        const wrapped = assertPositionAccount(pool.program, current.address, { ...account,
          owner: new PublicKey(account.owner), data: Buffer.from(account.data[0], 'base64') }, descriptor.address, owner);
        const lower = wrapped.lowerBinId().toNumber();
        if (lower > placement.minBinId || wrapped.upperBinId().toNumber() < placement.maxBinId) throw new Error('Simulated position does not cover the authorized active range.');
        const ids = wrapped.liquidityShares().flatMap((share, index) => share.isZero() ? [] : [lower + index]);
        if (ids.length !== expectedFundedIds.length || ids.some((id, index) => id !== expectedFundedIds[index])) {
          throw new Error(persistent ? 'Final simulation did not produce exactly the authorized funded active range.' : 'Final simulation did not produce exactly one funded active bin.');
        }
        return true;
      },
    });
  }

  function buildActiveBinRebalance(args) { return buildActivePlacement({ ...args, persistent: false }); }
  async function buildActiveRangeRebalance(args) {
    if (![5, 6, 7, 8].includes(args.activeModeAuthorization?.strategyVersion)) return buildActivePlacement({ ...args, width: args.width ?? 2, persistent: true });
    if (!canonical || config.walletFundingLimit !== 'positions_only') throw new Error('Equal-value active ranges require verified positions-only management.');
    const current = normalizePosition(args.position.sdkPosition, owner), mode = args.activeModeAuthorization;
    if (args.position.address !== current.address || (config.positionAddress && config.positionAddress !== current.address)) throw new Error('Active equal-value management identifies another position.');
    const sourceSnapshot = getTrackedEqualSource(current.sdkPosition, { owner, poolAddress: descriptor.address, positionAddress: current.address });
    const recycled = [7, 8].includes(mode.strategyVersion);
    const check = args.assertActiveModeAuthorized ?? (() => {
      const latest = getActiveMode(config, current.address);
      if (!latest?.enabled || latest.id !== mode.id || latest.revision !== mode.revision || latest.portfolioFingerprint !== mode.portfolioFingerprint ||
          latest.strategyVersion !== mode.strategyVersion || latest.distribution !== (recycled ? 'spot' : 'equal-value') || latest.activeConversionPolicy !== (recycled ? 'recycled-only' : 'full') ||
          latest.strategyVersion === 6 && (latest.movement !== 'minimal-shift' || latest.targetPolicy !== 'post-swap-edge') ||
          recycled && (latest.movement !== 'bin-recycle' || latest.targetPolicy !== 'one-bin-step' || latest.feeDistribution !== 'spot') ||
          mode.strategyVersion === 8 && (latest.feeReinvestmentPolicy !== 'no-swap-compatible' || latest.combinedFeeThresholdUsdMicro !== '20000000')) {
        throw Object.assign(new Error('Active-bin equal-value mode changed.'), { code: 'ACTIVE_MODE_CHANGED' });
      }
      return true;
    });
    try {
      return await (recycled ? buildActiveRecycleRange : buildEqualActiveRange)({ connection, pool, descriptor, owner, config, current,
        args: { ...args, width: args.width ?? config.width, sourceSnapshot, requireCoherentSource: trackedSnapshotReader === refreshTrackedSnapshot }, assertActiveModeAuthorized: check });
    } catch (error) {
      if (['INSUFFICIENT_BIN_FUNDING', 'TRANSACTION_PACKET_TOO_LARGE', 'SWAP_QUOTE_INSUFFICIENT_LIQUIDITY'].includes(error?.code)) {
        throw Object.assign(new Error(error.message), { code: 'EQUAL_WAIT' });
      }
      throw error;
    }
  }

  async function buildFeeOnlyCompound({ position, nativeWalletLamports, walletXRaw, walletYRaw, usdValuation,
    activeModeAuthorization = null, edgeModeAuthorization = null }) {
    if (!canonical) throw new Error('Fee-only compounding requires a verified selected pool descriptor.');
    const current = normalizePosition(position.sdkPosition, owner), data = current.sdkPosition.positionData;
    if (!current.hasLiquidity) throw compoundWait('Fee compounding waits for an existing funded position.');
    if (current.fundedBinIds.length > 5) assertWideManagement(100);
    assertFeeOwner(data, owner);
    const binding = { owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: current.address };
    const activeFollow = activeModeAuthorization !== null;
    const edgeFollow = edgeModeAuthorization !== null;
    if (activeFollow && edgeFollow) throw new Error('Fee compounding must use exactly one position strategy.');
    if (edgeFollow) validateEdgeRangeAuthorization(edgeModeAuthorization, binding);
    if (activeFollow) validateActiveRangeAuthorization(activeModeAuthorization, binding);
    requireRaw(nativeWalletLamports, 'Native SOL balance'); requireRaw(walletXRaw, 'Wallet token X balance'); requireRaw(walletYRaw, 'Wallet token Y balance');
    if ((descriptor.nativeSolSide === 'X' && walletXRaw !== 0n) || (descriptor.nativeSolSide === 'Y' && walletYRaw !== 0n)) throw new Error('Unwrap existing wrapped SOL before fee compounding.');
    const activeBin = pool.lbPair.activeId, price = getQPriceFromId(bn(activeBin), bn(pool.lbPair.binStep)).toString();
    const threshold = config.compoundThresholdUsdMicro ?? config.compoundThresholdUsdcMicro;
    if (threshold === undefined) throw compoundWait('LP-fee compounding is disabled.');
    requireRaw(threshold, 'USD compounding threshold');
    if (threshold < 10000000n) throw new Error('The USD fee threshold cannot be below ten dollars.');
    let valuation;
    try { valuation = assertUsdValuation(usdValuation, { pool: descriptor, activePriceQ64Raw: price }); }
    catch { throw compoundWait('A fresh verified USD fee valuation is required before compounding.'); }
    const feeX = BigInt(current.feeXRaw), feeY = BigInt(current.feeYRaw);
    if (!shouldClaimNativeSolFees({ pool: descriptor, feeXRaw: feeX, feeYRaw: feeY, valuation, thresholdUsdMicro: threshold })) throw compoundWait('Own unclaimed SOL fees have not strictly exceeded the configured USD threshold.');
    const policy = config.oneBinAssetPolicy ?? 'larger';
    const placement = planFeeOnlyDeposits({ activeBin, fundedBinIds: current.fundedBinIds, feeXRaw: feeX, feeYRaw: feeY,
      allowActive: activeFollow || edgeFollow, maxFundedBins: edgeFollow ? edgeModeAuthorization.width : 100,
      oneBinAssetPolicy: policy === 'larger' ? policy : sideForAsset(policy, descriptor) });
    const built = await buildNativeFeeRebalanceTransaction({ connection, pool, descriptor, owner, current, placement, feeXRaw: feeX, feeYRaw: feeY });
    const transaction = built.transaction, grossX = built.grossTargetXRaw, grossY = built.grossTargetYRaw;
    const protocolInstructions = transaction.instructions.filter(instruction => instruction.programId.equals(pool.program.programId));
    if (protocolInstructions.length !== 1) throw new Error('Fee compounding requires exactly one atomic protocol instruction.');
    const decoded = pool.program.coder.instruction.decode(protocolInstructions[0].data);
    const field = (object, key) => {
      const found = Object.entries(object ?? {}).filter(([name]) => name.replaceAll('_', '').toLowerCase() === key);
      if (found.length !== 1) throw new Error('Unexpected fee-only instruction layout.');
      return found[0][1];
    };
    if (decoded?.name.replaceAll('_', '').toLowerCase() !== 'rebalanceliquidity') throw new Error('Fee compounding requires the native rebalance instruction.');
    const params = decoded.data?.params, read = key => field(params, key);
    if (read('removes').length !== 0 || read('adds').length !== built.adds.length || read('activeid') !== activeBin ||
        Number(read('maxactivebinslippage')) !== 0 || read('shouldclaimfee') !== true || read('shouldclaimreward') !== false ||
        Number(read('shrinkmode')) !== sdk.ShrinkMode.NoShrinkBoth || BigInt(read('maxdepositxamount').toString()) !== 0n ||
        BigInt(read('maxdeposityamount').toString()) !== 0n || BigInt(read('minwithdrawxamount').toString()) !== built.residualXRaw ||
        BigInt(read('minwithdrawyamount').toString()) !== built.residualYRaw) throw new Error('Fee compounding weakened its zero-principal, zero-wallet or claim limits.');
    for (let index = 0; index < built.adds.length; index++) {
      const actual = read('adds')[index], expected = built.adds[index];
      for (const key of ['mindeltaid', 'maxdeltaid', 'x0', 'y0', 'deltax', 'deltay', 'bitflag']) {
        if (String(field(actual, key)) !== String(field(expected, key))) throw new Error('Fee compounding changed an authorized fee deposit.');
      }
      if (field(actual, 'favorxinactiveid') !== field(expected, 'favorxinactiveid')) throw new Error('Fee compounding changed the active-bin asset.');
    }
    const reserve = requireRaw(config.minReserveLamports ?? DEFAULT_RESERVE_LAMPORTS, 'Native reserve');
    const maximumFee = requireRaw(config.maxTxFeeLamports ?? 100000n, 'Maximum transaction fee');
    const estimatedRentLamports = built.estimatedRentLamports;
    if (reserve < MIN_RESERVE_LAMPORTS || nativeWalletLamports < reserve + estimatedRentLamports + maximumFee) throw new Error('Insufficient native SOL for fee-compounding rent, fees and protected reserve.');
    const allowed = [pool.program.programId, SystemProgram.programId, ComputeBudgetProgram.programId, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID];
    if (transaction.instructions.some(instruction => !allowed.some(program => program.equals(instruction.programId)))) throw new Error('Fee-only compounding cannot include an external swap program.');
    const addressLookupTables = edgeFollow || current.fundedBinIds.length > 5 ? await loadEdgeLookupTables(connection) : undefined;
    try { if (!addressLookupTables) new Transaction({ feePayer: owner, recentBlockhash: PublicKey.default.toBase58() }).add(...transaction.instructions).serialize({ requireAllSignatures: false, verifySignatures: false }); }
    catch { throw compoundWait('The fee-only claim and deposit cannot fit in one atomic transaction.'); }
    if (activeFollow) validateActiveRangeAuthorization(activeModeAuthorization, binding);
    const ids = Object.freeze([...placement.fundedBinIds]);
    const beforeShares = new Map(data.positionBinData.map(bin => [bin.binId, BigInt(integerString(bin.positionLiquidity, 'Existing LP shares'))]));
    const beforeClaimedX = BigInt(integerString(data.totalClaimedFeeXAmount, 'Existing claimed token X fees'));
    const beforeClaimedY = BigInt(integerString(data.totalClaimedFeeYAmount, 'Existing claimed token Y fees'));
    const hasX = BigInt(current.amountXRaw) + grossX > 0n, hasY = BigInt(current.amountYRaw) + grossY > 0n;
    const side = hasX && hasY ? 'BOTH' : hasX ? 'X' : 'Y';
    return protectSettlement({ kind: 'rebalance', fundingMode: 'wallet', compoundOnly: true, principalWithdrawalBps: 0, transactions: [transaction], signers: [],
      ...(addressLookupTables ? { addressLookupTables } : {}),
      positionAddress: current.address, pool: descriptor, side, expectedActiveBin: activeBin, minBinId: placement.minBinId, maxBinId: placement.maxBinId,
      fundedBinIds: [...ids], estimatedRentLamports, transactionFeeBudgetLamports: maximumFee, nativeDebitLamports: 0n,
      authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n,
      claimsFees: true, claimedFeeXRaw: feeX, claimedFeeYRaw: feeY, grossTargetXRaw: grossX, grossTargetYRaw: grossY,
      feeOnlyMethod: built.method,
      withdrawnToWalletXRaw: built.residualXRaw, withdrawnToWalletYRaw: built.residualYRaw, nativeSolSide: descriptor.nativeSolSide,
      withdrawnPrincipalXRaw: 0n, withdrawnPrincipalYRaw: 0n,
      activePriceQ64Raw: price, usdValuation: valuation, feeQuoteUsdMicro: quoteTokenFeesUsdMicro({ feeXRaw: feeX, feeYRaw: feeY, valuation }),
      solFeeQuoteUsdMicro: quoteNativeSolFeesUsdMicro({ pool: descriptor, feeXRaw: feeX, feeYRaw: feeY, valuation }),
      allowsCompositionFee: activeFollow || edgeFollow, externalSwaps: false, compositionFeeEstimate: activeFollow || edgeFollow ? null : 0n,
      ...(edgeFollow ? edgePlanFields(edgeModeAuthorization)
        : activeFollow ? { activeFollow: true, placement: 'active-range', activeModeId: activeModeAuthorization.id,
        activeModeRevision: activeModeAuthorization.revision, activeModePortfolioFingerprint: activeModeAuthorization.portfolioFingerprint } : { noSwap: true }),
      expectedSimulationPosition: { address: current.address, ...binding, fundedBinIds: [...ids] },
      validateSimulationPosition(account) {
        if (!account || !Array.isArray(account.data) || account.data[1] !== 'base64') throw new Error('Missing simulated fee-compounding position.');
        const wrapped = assertPositionAccount(pool.program, current.address, { ...account, owner: new PublicKey(account.owner), data: Buffer.from(account.data[0], 'base64') }, descriptor.address, owner);
        const lower = wrapped.lowerBinId().toNumber(), shares = wrapped.liquidityShares();
        if (lower !== data.lowerBinId || wrapped.upperBinId().toNumber() !== data.upperBinId) throw new Error('Fee-only simulation changed the existing position allocation.');
        const afterIds = shares.flatMap((share, index) => share.isZero() ? [] : [lower + index]);
        if (afterIds.length !== ids.length || afterIds.some((id, index) => id !== ids[index]) || ids.some(id => {
          const index = id - lower; return index < 0 || index >= shares.length || BigInt(shares[index].toString()) < beforeShares.get(id);
        })) throw new Error('Fee-only simulation changed funded bins or reduced existing principal LP shares.');
        if (!ids.some(id => BigInt(shares[id - lower].toString()) > beforeShares.get(id)) ||
            BigInt(wrapped.totalClaimedFeeXAmount().toString()) < beforeClaimedX + feeX ||
            BigInt(wrapped.totalClaimedFeeYAmount().toString()) < beforeClaimedY + feeY) {
          throw new Error('Fee-only simulation did not prove a real fee claim and increased LP shares.');
        }
        return true;
      },
    });
  }

  async function buildEdgeRangeRebalance(args) {
    if (!canonical || config.walletFundingLimit !== 'positions_only') throw new Error('Edge ranges require verified positions-only management.');
    const current = normalizePosition(args.position.sdkPosition, owner);
    const sourceSnapshot = getTrackedEqualSource(current.sdkPosition, { owner, poolAddress: descriptor.address, positionAddress: current.address });
    return buildManagedEdgeRange({ connection, pool, descriptor, owner, config, current,
      args: { ...args, sourceSnapshot, requireCoherentSource: trackedSnapshotReader === refreshTrackedSnapshot },
      buildPhaseA: () => buildActivePlacement({ ...args, width: 1, persistent: true, activeModeAuthorization: null }) });
  }

  /** Warm reusable public addresses and rent only; no funded plan or simulation. */
  async function prepareEdgeRange({ position, edgeModeAuthorization, triggerBinId, side, assertEdgeModeAuthorized }) {
    if (!canonical || config.walletFundingLimit !== 'positions_only' || config.manageExistingOnly !== true || config.twoSided !== true) {
      throw new Error('Edge preparation requires verified positions-only management.');
    }
    validatePool(pool, descriptor, canonical);
    const current = normalizePosition(position?.sdkPosition, owner);
    if (position.address !== current.address || !current.hasLiquidity ||
        (config.positionAddress && config.positionAddress !== current.address)) throw new Error('Edge preparation identifies another position.');
    validateEdgeRangeAuthorization(edgeModeAuthorization, { owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: current.address });
    const readiness = edgeRangeReadiness({ activeBin: pool.lbPair.activeId, fundedBinIds: current.fundedBinIds, width: edgeModeAuthorization.width });
    if (!readiness.prepare || readiness.side !== side || readiness.triggerBinId !== triggerBinId) {
      throw Object.assign(new Error('The early preparation boundary changed.'), { code: 'STALE_PLAN' });
    }
    const check = async () => {
      if (assertEdgeModeAuthorized && await assertEdgeModeAuthorized() !== true) {
        throw Object.assign(new Error('Edge-range mode changed.'), { code: 'EDGE_MODE_CHANGED' });
      }
    };
    await check();
    const source = getTrackedEqualSource(current.sdkPosition, { owner, poolAddress: descriptor.address, positionAddress: current.address });
    if (!source) throw new Error('Early preparation requires a current verified source snapshot.');
    const accounts = equalInstructionAccounts({ pool, descriptor, owner, current });
    const sizes = new Set();
    for (const asset of ['X', 'Y']) {
      const address = accounts[asset === 'X' ? 'user_token_x' : 'user_token_y'].toBase58();
      if (!Object.hasOwn(source.accounts, address)) throw new Error('Early preparation has incomplete receiving-account coverage.');
      if (source.accounts[address] === null) {
        sizes.add(associatedTokenAccountSize(verifiedMints[asset], new PublicKey(descriptor[`program${asset}`])));
      }
    }
    for (const size of sizes) { await check(); await equalRentExemption(connection, size); }
    await check();
    return { prepared: true, cachedRentSizes: [...sizes] };
  }

  return { refresh, decodeActiveBin, estimateCreateRent, buildCreate, buildRebalance, buildFundedRebalance, buildActiveBinRebalance, buildActiveRangeRebalance, buildFeeOnlyCompound, buildEdgeRangeRebalance, prepareEdgeRange, buildClose,
    poolAddress: descriptor.address, pool: descriptor };
}
