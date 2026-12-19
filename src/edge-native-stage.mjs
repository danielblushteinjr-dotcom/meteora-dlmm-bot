import { createRequire } from 'node:module';
import { MIN_RESERVE_LAMPORTS, DEFAULT_RESERVE_LAMPORTS } from './strategy.mjs';
import { PublicKey, Transaction, TransactionInstruction, SystemProgram, SYSVAR_RENT_PUBKEY } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction,
  unpackAccount, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { normalizePoolDescriptor } from './pool-config.mjs';
import { assertSupportedMint, assertPositionAccount, DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
import { centeredEdgeRange, planCenteredEdgeFunding, validateEdgeRangeAuthorization } from './edge-range.mjs';
import { assertUsdValuation, shouldClaimNativeSolFees, quoteTokenFeesUsdMicro, quoteNativeSolFeesUsdMicro } from './usd-pricing.mjs';
import { associatedTokenAccountSize } from './transfer-fees.mjs';
import { attachTransferFeeProof } from './transfer-fee-proof.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';
import { boundedSpotBuilder } from './spot-parameters.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor');
const coder = new BorshInstructionCoder(sdk.IDL), bn = value => new BN(String(value));
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const raw = (value, name) => {
  const string = String(value);
  if (!/^\d+$/.test(string)) throw new Error(`Invalid ${name}: expected a nonnegative raw token amount.`);
  return BigInt(string);
};
const lamports = (value, name) => {
  if (typeof value !== 'bigint' || value < 0n) throw new Error(`${name} must be nonnegative BigInt lamports.`);
  return value;
};
const field = (value, name) => {
  const keys = Object.keys(value ?? {}).filter(key => key.replaceAll('_', '').toLowerCase() === name);
  if (keys.length !== 1) throw new Error('Unexpected SDK edge-range instruction layout.');
  return value[keys[0]];
};
const wait = message => Object.assign(new Error(message), { code: 'EDGE_WAIT' });
/** Local quote only: multiplication must precede division for Q64 LP shares. */
export function quoteActiveBinSpotDeposit({ priceQ64Raw, inputXRaw, inputYRaw, bin, feeRateRaw = 0n, withdrawnLiquidityShareRaw = 0n }) {
  const Q64 = 1n << 64n, feePrecision = BigInt(sdk.FEE_PRECISION.toString());
  for (const [label, value] of [['price', priceQ64Raw], ['X input', inputXRaw], ['Y input', inputYRaw], ['fee rate', feeRateRaw], ['withdrawn shares', withdrawnLiquidityShareRaw]]) {
    if (typeof value !== 'bigint' || value < 0n) throw new Error(`Invalid active-bin ${label}.`);
  }
  if (priceQ64Raw === 0n || feeRateRaw >= feePrecision || !bin) throw new Error('Invalid active-bin price, fee rate or liquidity state.');
  const originalX = raw(bin.amountX, 'active-bin X balance'), originalY = raw(bin.amountY, 'active-bin Y balance');
  const originalSupply = raw(bin.liquiditySupply, 'active-bin liquidity supply');
  if (withdrawnLiquidityShareRaw > originalSupply) throw new Error('The selected position owns more than the active-bin LP supply.');
  const withdrawnXRaw = originalSupply === 0n ? 0n : withdrawnLiquidityShareRaw * originalX / originalSupply;
  const withdrawnYRaw = originalSupply === 0n ? 0n : withdrawnLiquidityShareRaw * originalY / originalSupply;
  const binX = originalX - withdrawnXRaw, binY = originalY - withdrawnYRaw, supply = originalSupply - withdrawnLiquidityShareRaw;
  const inLiquidity = priceQ64Raw * inputXRaw + Q64 * inputYRaw;
  const binLiquidity = priceQ64Raw * binX + Q64 * binY;
  let liquidityShareRaw = inLiquidity, grossXRaw = inputXRaw, grossYRaw = inputYRaw;
  if (supply > 0n) {
    if (binLiquidity === 0n) throw new Error('An active bin with LP supply must contain token liquidity.');
    liquidityShareRaw = inLiquidity * supply / binLiquidity;
    const updatedSupply = supply + liquidityShareRaw;
    grossXRaw = liquidityShareRaw * (binX + inputXRaw) / updatedSupply;
    grossYRaw = liquidityShareRaw * (binY + inputYRaw) / updatedSupply;
  }
  const fee = delta => delta * feeRateRaw * (feePrecision + feeRateRaw) / (feePrecision * feePrecision);
  const feeXRaw = grossYRaw > inputYRaw ? fee(inputXRaw - grossXRaw) : 0n;
  const feeYRaw = grossXRaw > inputXRaw ? fee(inputYRaw - grossYRaw) : 0n;
  if (feeXRaw < 0n || feeYRaw < 0n || feeXRaw > grossXRaw || feeYRaw > grossYRaw) throw Object.assign(new Error('Composition fees leave no representable active-bin allocation.'), { code: 'INSUFFICIENT_BIN_FUNDING' });
  return { inputXRaw, inputYRaw, liquidityShareRaw, grossXRaw, grossYRaw, feeXRaw, feeYRaw,
    withdrawnXRaw, withdrawnYRaw, withdrawnLiquidityShareRaw,
    amountXRaw: grossXRaw - feeXRaw, amountYRaw: grossYRaw - feeYRaw };
}
export function layoutSize(name) {
  const size = type => {
    if (typeof type === 'string') {
      const length = { pubkey: 32, bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, u128: 16, i128: 16 }[type];
      if (!length) throw new Error('Unsupported static DLMM account layout.');
      return length;
    }
    if (type.array) return size(type.array[0]) * type.array[1];
    if (type.defined) return struct(type.defined.name);
    throw new Error('Unsupported static DLMM account layout.');
  };
  const struct = selected => {
    const type = sdk.IDL.types.find(type => type.name === selected)?.type;
    if (type?.kind !== 'struct') throw new Error('Unsupported static DLMM account layout.');
    return type.fields.reduce((total, item) => total + size(item.type), 0);
  };
  return 8 + struct(name);
}
function encode(programId, name, args, accounts, remaining = []) {
  const layout = sdk.IDL.instructions.find(instruction => instruction.name === name);
  if (!layout) throw new Error('The pinned DLMM instruction is unavailable.');
  return new TransactionInstruction({ programId, data: coder.encode(name, args), keys: [
    ...layout.accounts.map(meta => {
      const pubkey = accounts[meta.name];
      if (!(pubkey instanceof PublicKey)) throw new Error('The edge-range instruction has a missing account binding.');
      return { pubkey, isSigner: meta.signer === true, isWritable: meta.writable === true && !(meta.optional && pubkey.equals(programId)) };
    }), ...remaining,
  ] });
}

/** One native centered Spot stage. The caller may combine it with an unsigned conversion stage. */
export async function buildCenteredEdgeStage({ connection, pool, descriptor: input, owner, config, current,
  edgeModeAuthorization, compoundFees = false, usdValuation, nativeWalletLamports }) {
  const descriptor = normalizePoolDescriptor(input); owner = owner instanceof PublicKey ? owner : new PublicKey(owner);
  const programId = pool.program?.programId, data = current?.sdkPosition?.positionData;
  if (text(programId) !== DLMM_PROGRAM_ADDRESS || text(pool.pubkey) !== descriptor.address || !data ||
      text(current.sdkPosition.publicKey) !== current.address || text(data.owner) !== owner.toBase58() || !current.hasLiquidity ||
      text(pool.lbPair.tokenXMint) !== descriptor.tokenX || text(pool.lbPair.tokenYMint) !== descriptor.tokenY ||
      (config.ownerPublicKey && config.ownerPublicKey !== owner.toBase58())) throw new Error('The centered edge stage does not match the verified pool and owned position.');
  if (![PublicKey.default.toBase58(), owner.toBase58()].includes(text(data.feeOwner))) throw new Error('Position fees belong to another wallet.');
  const binding = { owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: current.address };
  validateEdgeRangeAuthorization(edgeModeAuthorization, binding);
  for (const side of ['X', 'Y']) {
    const token = side === 'X' ? pool.tokenX : pool.tokenY, metadata = assertSupportedMint(token.mint, token.owner);
    if (metadata.program !== descriptor[`program${side}`] || metadata.decimals !== descriptor[`decimals${side}`]) throw new Error('The edge stage token metadata differs from the selected pair.');
  }
  if (typeof compoundFees !== 'boolean') throw new Error('The edge fee-claim policy must be explicit.');
  const native = lamports(nativeWalletLamports, 'Native SOL balance'), reserve = lamports(config.minReserveLamports ?? DEFAULT_RESERVE_LAMPORTS, 'Native SOL reserve');
  const maximumFee = lamports(config.maxTxFeeLamports ?? 100000n, 'Maximum transaction fee');
  if (reserve < MIN_RESERVE_LAMPORTS || native < reserve + maximumFee) throw new Error('Insufficient native SOL above the configured SOL reserve.');
  const activeBin = pool.lbPair.activeId, activePriceQ64 = BigInt(sdk.getQPriceFromId(bn(activeBin), bn(pool.lbPair.binStep)).toString());
  const principalX = raw(current.amountXRaw, 'position X principal'), principalY = raw(current.amountYRaw, 'position Y principal');
  const feeX = raw(current.feeXRaw, 'unclaimed X fees'), feeY = raw(current.feeYRaw, 'unclaimed Y fees');
  let valuation = null;
  if (usdValuation?.available) {
    try { valuation = assertUsdValuation(usdValuation, { pool: descriptor, activePriceQ64Raw: activePriceQ64.toString() }); }
    catch (error) { if (compoundFees) throw error; }
  }
  const threshold = config.compoundThresholdUsdMicro ?? config.compoundThresholdUsdcMicro;
  if (compoundFees && (typeof threshold !== 'bigint' || threshold < 10000000n || !valuation ||
      !shouldClaimNativeSolFees({ pool: descriptor, feeXRaw: feeX, feeYRaw: feeY, valuation, thresholdUsdMicro: threshold }))) {
    throw new Error('Edge compounding requires verified own SOL fees strictly above the enabled ten-dollar threshold.');
  }
  const xRaw = principalX + (compoundFees ? feeX : 0n), yRaw = principalY + (compoundFees ? feeY : 0n);
  let placement;
  try { placement = planCenteredEdgeFunding({ activeBin, width: edgeModeAuthorization.width, xRaw, yRaw, activePriceQ64 }); }
  catch (error) { if (error?.code === 'EDGE_WAIT') error.code = 'INSUFFICIENT_BIN_FUNDING'; throw error; }
  const target = centeredEdgeRange({ activeBin, width: edgeModeAuthorization.width });
  const retained = data.positionBinData.filter(bin => (!compoundFees && (raw(bin.positionFeeXAmount, 'historical X fees') > 0n || raw(bin.positionFeeYAmount, 'historical Y fees') > 0n)) ||
    (bin.positionRewardAmount ?? []).some(amount => raw(amount, 'historical rewards') > 0n)).map(bin => bin.binId);
  if (Math.max(target.maxBinId, ...retained) - Math.min(target.minBinId, ...retained) + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) {
    throw wait('Historical fees or rewards make the centered edge stage exceed supported position coverage.');
  }
  const minDeltaId = bn(target.minBinId - activeBin), maxDeltaId = bn(target.maxBinId - activeBin);
  const favorX = placement.activeAsset === 'X';
  const strategy = sdk.buildLiquidityStrategyParameters(bn(xRaw), bn(yRaw), minDeltaId, maxDeltaId,
    bn(pool.lbPair.binStep), favorX, bn(activeBin), boundedSpotBuilder());
  const withdraw = { minBinId: compoundFees ? current.allocatedMinBinId : current.minBinId,
    maxBinId: compoundFees ? current.allocatedMaxBinId : current.maxBinId };
  const response = await pool.simulateRebalancePosition(current.sdkPosition.publicKey, data, compoundFees, false,
    [{ minDeltaId, maxDeltaId, ...strategy, favorXInActiveBin: favorX }],
    [{ minBinId: bn(withdraw.minBinId), maxBinId: bn(withdraw.maxBinId), bps: bn(10000) }]);
  if (response.rebalancePosition?.lbPair?.activeId !== activeBin) throw Object.assign(new Error('The active bin changed while quoting the edge range.'), { code: 'STALE_PLAN' });
  const simulation = response.simulationResult;
  if (raw(simulation.actualAmountXDeposited, 'external X funding') !== 0n || raw(simulation.actualAmountYDeposited, 'external Y funding') !== 0n) throw new Error('The centered edge stage cannot deposit unrelated wallet capital.');
  const depositedX = raw(simulation.amountXDeposited, 'gross X deposit'), depositedY = raw(simulation.amountYDeposited, 'gross Y deposit');
  const residualX = raw(simulation.actualAmountXWithdrawn, 'gross X residual'), residualY = raw(simulation.actualAmountYWithdrawn, 'gross Y residual');
  if (depositedX > xRaw || depositedY > yRaw ||
      depositedX + residualX - principalX !== (compoundFees ? feeX : 0n) || depositedY + residualY - principalY !== (compoundFees ? feeY : 0n)) {
    throw new Error('The centered edge quote does not conserve the selected position principal and eligible fees.');
  }
  if (depositedX === 0n || depositedY === 0n) throw Object.assign(new Error('The centered range cannot represent both position assets at raw-token precision.'), { code: 'INSUFFICIENT_BIN_FUNDING' });
  const predicted = response.rebalancePosition.rebalancePositionBinData;
  if (!Array.isArray(predicted)) throw new Error('The edge quote omitted its funded-bin layout.');
  let activeBinDepositQuote = null;
  if (response.rebalancePosition.activeBin) {
    const input = sdk.toAmountIntoBins(bn(activeBin), minDeltaId, maxDeltaId, strategy.deltaX, strategy.deltaY,
      strategy.x0, strategy.y0, bn(pool.lbPair.binStep), favorX).find(bin => bin.binId.eqn(activeBin));
    if (!input) throw new Error('The centered Spot strategy omitted its active-bin input.');
    const vParameters = { ...pool.lbPair.vParameters }, parameters = { ...pool.lbPair.parameters };
    const timestamp = response.rebalancePosition.currentTimestamp?.toNumber();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('The active-bin quote has no verified timestamp.');
    const DLMM = sdk.default ?? sdk;
    DLMM.updateReference(activeBin, vParameters, parameters, timestamp);
    DLMM.updateVolatilityAccumulator(vParameters, parameters, activeBin);
    const selectedActive = data.positionBinData.filter(bin => bin.binId === activeBin);
    if (selectedActive.length > 1) throw new Error('The selected position contains duplicate active-bin liquidity.');
    const activeIsWithdrawn = activeBin >= withdraw.minBinId && activeBin <= withdraw.maxBinId;
    const withdrawnShares = activeIsWithdrawn && selectedActive.length ? raw(selectedActive[0].positionLiquidity, 'selected active LP shares') : 0n;
    activeBinDepositQuote = quoteActiveBinSpotDeposit({ priceQ64Raw: activePriceQ64, withdrawnLiquidityShareRaw: withdrawnShares,
      inputXRaw: raw(input.amountX, 'active Spot X input'), inputYRaw: raw(input.amountY, 'active Spot Y input'),
      bin: response.rebalancePosition.activeBin, feeRateRaw: raw(sdk.getTotalFee(pool.lbPair.binStep, parameters, vParameters), 'composition fee rate') });
    if (activeIsWithdrawn && selectedActive.length &&
        (activeBinDepositQuote.withdrawnXRaw !== raw(selectedActive[0].positionXAmount, 'selected active X principal') ||
         activeBinDepositQuote.withdrawnYRaw !== raw(selectedActive[0].positionYAmount, 'selected active Y principal'))) {
      throw new Error('The active-bin quote does not match the selected position withdrawal.');
    }
  }
  // The pinned SDK divides token balances by Q64 share supply before multiplying
  // and can therefore report zero for a funded active bin. Correct only this
  // local quote decision; never alter SDK output or returned SVM account data.
  const ids = predicted.filter(bin => bin.binId === activeBin && activeBinDepositQuote
    ? activeBinDepositQuote.amountXRaw > 0n || activeBinDepositQuote.amountYRaw > 0n
    : raw(bin.amountX, 'quoted bin X') > 0n || raw(bin.amountY, 'quoted bin Y') > 0n).map(bin => bin.binId).sort((a, b) => a - b);
  if (JSON.stringify(ids) !== JSON.stringify(target.fundedBinIds)) {
    if (ids.length < target.width && ids.every(id => target.fundedBinIds.includes(id))) {
      throw Object.assign(new Error('The available position assets cannot represent every selected centered bin at raw-token precision.'), { code: 'INSUFFICIENT_BIN_FUNDING' });
    }
    throw new Error('The centered edge quote changed the authorized funded-bin layout.');
  }
  if (!Array.isArray(simulation.depositParams) || simulation.depositParams.length !== 1 || !Array.isArray(simulation.withdrawParams) || simulation.withdrawParams.length !== 1) throw new Error('The centered edge quote changed its single Spot add or principal withdrawal.');
  const add = simulation.depositParams[0], remove = simulation.withdrawParams[0];
  if (Number(field(add, 'mindeltaid')) !== minDeltaId.toNumber() || Number(field(add, 'maxdeltaid')) !== maxDeltaId.toNumber() ||
      field(add, 'favorxinactiveid') !== favorX || Number(field(remove, 'minbinid')) !== withdraw.minBinId ||
      Number(field(remove, 'maxbinid')) !== withdraw.maxBinId || Number(field(remove, 'bps')) !== 10000) throw new Error('The centered edge quote changed its authorized bin bounds.');
  const encoded = sdk.buildBitFlagAndNegateStrategyParameters(strategy.x0, strategy.y0, strategy.deltaX, strategy.deltaY);
  for (const [name, value] of [['x0', encoded.x0], ['y0', encoded.y0], ['deltax', encoded.deltaX], ['deltay', encoded.deltaY], ['bitflag', encoded.bitFlag]]) {
    if (String(field(add, name)) !== String(value)) throw new Error('The centered edge quote changed the authorized Spot strategy.');
  }
  const adds = [{ min_delta_id: minDeltaId.toNumber(), max_delta_id: maxDeltaId.toNumber(), x0: encoded.x0, y0: encoded.y0,
    delta_x: encoded.deltaX, delta_y: encoded.deltaY, bit_flag: encoded.bitFlag, favor_x_in_active_id: favorX, padding: Array(16).fill(0) }];
  const removes = [{ min_bin_id: withdraw.minBinId, max_bin_id: withdraw.maxBinId, bps: 10000, padding: Array(16).fill(0) }];
  const coverage = sdk.getRebalanceBinArrayIndexesAndBitmapCoverage(simulation.depositParams, simulation.withdrawParams, activeBin, pool.pubkey, programId);
  if (!(response.binArrayExistence instanceof Set)) throw new Error('The centered edge quote omitted verified bin-array existence.');
  const binKeys = coverage.binArrayIndexes.map(index => sdk.deriveBinArray(pool.pubkey, index, programId)[0]);
  const neededBitmap = !coverage.binArrayBitmap.equals(programId);
  const existingBitmap = pool.binArrayBitmapExtension;
  if (neededBitmap && existingBitmap && (!existingBitmap.publicKey.equals(coverage.binArrayBitmap) || text(existingBitmap.account.lbPair) !== descriptor.address)) throw new Error('The edge bitmap metadata belongs to another pool.');
  const missingBitmap = neededBitmap && !existingBitmap;
  const atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(new PublicKey(descriptor[`token${side}`]), owner, false, new PublicKey(descriptor[`program${side}`])));
  const accounts = await connection.getMultipleAccountsInfo(atas, 'confirmed');
  if (!Array.isArray(accounts) || accounts.length !== 2 || [...accounts].some(account => account === undefined)) throw new Error('The edge stage could not verify its receiving token accounts.');
  const transaction = new Transaction(); let accountRent = 0n;
  const rent = async size => {
    const value = await connection.getMinimumBalanceForRentExemption(size, 'confirmed');
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('The edge-stage rent estimate is invalid.');
    return BigInt(value);
  };
  for (const [index, side] of ['X', 'Y'].entries()) {
    const mint = new PublicKey(descriptor[`token${side}`]), program = new PublicKey(descriptor[`program${side}`]);
    if (accounts[index] === null) accountRent += await rent(associatedTokenAccountSize(side === 'X' ? pool.tokenX.mint : pool.tokenY.mint, program));
    else {
      const account = unpackAccount(atas[index], accounts[index], program);
      if (!account.owner.equals(owner) || !account.mint.equals(mint) || account.isFrozen) throw new Error('Unexpected centered-edge token account identity or state.');
      assertPublicTokenAccountExtensions(account);
      if (side === descriptor.nativeSolSide && account.amount !== 0n) throw new Error('Unwrap existing wrapped SOL before centered edge management.');
    }
    if (accounts[index] === null || side === descriptor.nativeSolSide) {
      transaction.add(createAssociatedTokenAccountIdempotentInstruction(owner, atas[index], owner, mint, program));
    }
  }
  const missingArrays = binKeys.flatMap((key, index) => response.binArrayExistence.has(key.toBase58()) ? [] : [index]);
  if (missingArrays.length) {
    accountRent += await rent(layoutSize('BinArray')) * BigInt(missingArrays.length);
    for (const index of missingArrays) transaction.add(encode(programId, 'initialize_bin_array', { index: coverage.binArrayIndexes[index] },
      { lb_pair: pool.pubkey, bin_array: binKeys[index], funder: owner, system_program: SystemProgram.programId }));
  }
  if (missingBitmap) {
    accountRent += await rent(layoutSize('BinArrayBitmapExtension'));
    transaction.add(encode(programId, 'initialize_bin_array_bitmap_extension', {}, { lb_pair: pool.pubkey,
      bin_array_bitmap_extension: coverage.binArrayBitmap, funder: owner, system_program: SystemProgram.programId, rent: SYSVAR_RENT_PUBKEY }));
  }
  const rental = BigInt(simulation.rentalCostLamports.toString()), estimatedRentLamports = accountRent + (rental > 0n ? rental : 0n);
  if (native < reserve + estimatedRentLamports + maximumFee) throw new Error('Insufficient native SOL for centered edge rent, fees and protected reserve.');
  const plan = { kind: 'rebalance', fundingMode: 'wallet', edgeFollow: true, placement: 'edge-range', edgeStage: 'centered',
    edgeModeId: edgeModeAuthorization.id, edgeModeRevision: edgeModeAuthorization.revision,
    edgeModePortfolioFingerprint: edgeModeAuthorization.portfolioFingerprint, edgeWidth: target.width, conversionPolicy: 'full',
    transactions: [transaction], signers: [], positionAddress: current.address, pool: descriptor, side: 'BOTH',
    expectedActiveBin: activeBin, minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: target.fundedBinIds,
    authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n,
    nativeSolSide: descriptor.nativeSolSide, estimatedRentLamports, transactionFeeBudgetLamports: maximumFee,
    claimsFees: compoundFees, claimedFeeXRaw: compoundFees ? feeX : 0n, claimedFeeYRaw: compoundFees ? feeY : 0n,
    grossTargetXRaw: depositedX, grossTargetYRaw: depositedY, grossAvailableXRaw: xRaw, grossAvailableYRaw: yRaw,
    withdrawnToWalletXRaw: residualX, withdrawnToWalletYRaw: residualY, unselectedWithdrawnXRaw: 0n, unselectedWithdrawnYRaw: 0n,
    activePriceQ64Raw: activePriceQ64.toString(), usdValuation: valuation ?? { available: false },
    feeQuoteUsdMicro: valuation ? quoteTokenFeesUsdMicro({ feeXRaw: feeX, feeYRaw: feeY, valuation }) : null,
    solFeeQuoteUsdMicro: valuation ? quoteNativeSolFeesUsdMicro({ pool: descriptor, feeXRaw: feeX, feeYRaw: feeY, valuation }) : null,
    allowsCompositionFee: true, externalSwaps: false, activeBinDepositQuote,
    expectedSimulationPosition: { address: current.address, ...binding, fundedBinIds: [...target.fundedBinIds] },
    validateSimulationPosition(account) {
      if (!account || !Array.isArray(account.data) || account.data[1] !== 'base64') return false;
      const wrapped = assertPositionAccount(pool.program, current.address, { ...account, owner: new PublicKey(account.owner), data: Buffer.from(account.data[0], 'base64') }, descriptor.address, owner);
      const lower = wrapped.lowerBinId().toNumber(), upper = wrapped.upperBinId().toNumber();
      if (lower > target.minBinId || upper < target.maxBinId || upper - lower + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) return false;
      const funded = wrapped.liquidityShares().flatMap((share, index) => share.isZero() ? [] : [lower + index]);
      return JSON.stringify(funded) === JSON.stringify(target.fundedBinIds);
    },
  };
  await attachTransferFeeProof({ plan, connection, descriptor, owner, mints: { X: pool.tokenX.mint, Y: pool.tokenY.mint } });
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], programId);
  const params = { active_id: activeBin, max_active_bin_slippage: 0, should_claim_fee: compoundFees, should_claim_reward: false,
    min_withdraw_x_amount: bn(plan.netWithdrawnToWalletXRaw ?? residualX), max_deposit_x_amount: bn(0),
    min_withdraw_y_amount: bn(plan.netWithdrawnToWalletYRaw ?? residualY), max_deposit_y_amount: bn(0),
    shrink_mode: sdk.ShrinkMode.ShrinkBoth, padding: Array(31).fill(0), removes, adds };
  transaction.add(encode(programId, 'rebalance_liquidity', { params, remaining_accounts_info: { slices: [] } }, {
    position: new PublicKey(current.address), lb_pair: pool.pubkey, bin_array_bitmap_extension: coverage.binArrayBitmap,
    user_token_x: atas[0], user_token_y: atas[1], reserve_x: pool.lbPair.reserveX, reserve_y: pool.lbPair.reserveY,
    token_x_mint: new PublicKey(descriptor.tokenX), token_y_mint: new PublicKey(descriptor.tokenY), owner, rent_payer: owner,
    token_x_program: new PublicKey(descriptor.programX), token_y_program: new PublicKey(descriptor.programY),
    memo_program: sdk.MEMO_PROGRAM_ID, system_program: SystemProgram.programId, event_authority: eventAuthority, program: programId,
  }, binKeys.map(pubkey => ({ pubkey, isSigner: false, isWritable: true }))));
  if (descriptor.nativeSolSide) transaction.add(createCloseAccountInstruction(atas[descriptor.nativeSolSide === 'X' ? 0 : 1], owner, owner, [], TOKEN_PROGRAM_ID));
  validateEdgeRangeAuthorization(edgeModeAuthorization, binding);
  return plan;
}
