import { createRequire } from 'node:module';
import { PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { createSyncNativeInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { MIN_RESERVE_LAMPORTS, DEFAULT_RESERVE_LAMPORTS } from './strategy.mjs';
import { activeRecycleWindowTarget, planRecycleSpotDeposit, compatibleSpotFeeCredits, activeRecycleOperationSide, assertRecycleShares, recycleWait } from './active-recycle-plan.mjs';
import { equalAccount, equalStateAddresses, decodeEqualState } from './equal-edge-state.mjs';
import { equalAtaSetup, equalBinSetup, equalNativeInstruction, equalSwapInstruction } from './equal-edge-instructions.mjs';
import { appendEqualDepositSourceCoverage } from './equal-deposit-coverage.mjs';
import { previewEqualPrefix } from './equal-prefix-preview.mjs';
import { assertPositionAccount } from './pool-inspection.mjs';
import { positionCreditBudget, positionCreditInstructionDigest, assertPositionCreditLedger } from './position-credit-ledger.mjs';
import { transferFeeSettlement } from './transfer-fees.mjs';
import { buildPositionBalanceGuards } from './position-balance-guards.mjs';
import { createEqualProofFreshness } from './equal-proof-freshness.mjs';
import { assertSwapSlippageBps, boundedNetSwapQuote } from './swap-slippage.mjs';
import { assertUsdValuation, shouldClaimNativeSolFees, shouldClaimCombinedFees, quoteNativeSolFeesUsdMicro, quoteTokenFeesUsdMicro } from './usd-pricing.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const bn = value => new BN(String(value)), key = value => value instanceof PublicKey ? value : new PublicKey(value), text = value => value?.toBase58 ? value.toBase58() : String(value);
const raw = value => { const string = String(value); if (!/^(0|[1-9]\d*)$/.test(string)) throw Error('Invalid recycle raw amount.'); return BigInt(string); };
const stale = (message, reason = 'position_source_changed_before_planning') => Object.assign(new Error(message), { code: 'STALE_PLAN', replanReason: reason });
const price = snapshot => raw(sdk.getQPriceFromId(bn(snapshot.state.activeId), bn(snapshot.state.binStep)));
const fingerprint = account => `${text(account.owner)}:${account.data.toString('base64')}`;
const shares = wrapped => new Map(wrapped.liquidityShares().map((share, index) => [wrapped.lowerBinId().toNumber() + index, raw(share)]));
const zeroAdd = (minimum, maximum, active) => ({ min_delta_id: minimum - active, max_delta_id: maximum - active,
  x0: bn(0), y0: bn(0), delta_x: bn(0), delta_y: bn(0), bit_flag: 0, favor_x_in_active_id: false, padding: Array(16).fill(0) });

function requiredSingleAsset(target, active, sourcePrincipal, credits, descriptor) {
  if (target.maxBinId < active) return 'Y';
  if (target.minBinId > active) return 'X';
  if (target.minBinId !== target.maxBinId) return null;
  if (sourcePrincipal.X > 0n && sourcePrincipal.Y === 0n) return 'X';
  if (sourcePrincipal.Y > 0n && sourcePrincipal.X === 0n) return 'Y';
  return descriptor.nativeSolSide ?? (credits.X > 0n ? 'X' : 'Y');
}

function assertPolicy(mode, { owner, descriptor, current, config, args }) {
  if (!mode || ![7, 8].includes(mode.strategyVersion) || mode.enabled !== true || mode.owner !== text(owner) || mode.positionAddress !== current.address ||
      mode.poolAddress !== descriptor.address || mode.placement !== 'active-range' || mode.distribution !== 'spot' || mode.movement !== 'bin-recycle' ||
      mode.targetPolicy !== 'one-bin-step' || mode.activeConversionPolicy !== 'recycled-only' || mode.feeDistribution !== 'spot' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(mode.id ?? '') ||
      !Number.isSafeInteger(mode.revision) || mode.revision < 1 || !/^[0-9a-f]{64}$/.test(mode.portfolioFingerprint ?? '') || args.edgeModeAuthorization ||
      args.width !== config.width || config.walletFundingLimit !== 'positions_only' || config.manageExistingOnly !== true || config.twoSided !== true ||
      typeof args.compoundFees !== 'boolean' || mode.strategyVersion === 8 && (mode.feeReinvestmentPolicy !== 'no-swap-compatible' || mode.combinedFeeThresholdUsdMicro !== '20000000') ||
      !current.hasLiquidity) throw Error('Active recycling requires its exact selected Spot policy and position-only authorization.');
}

/** Only one outgoing endpoint, or claim-and-Spot-add only. Never rebuild retained principal. */
export async function buildActiveRecycleRange({ connection, pool, descriptor, owner, config, current, args, assertActiveModeAuthorized }) {
  owner = key(owner);
  if (typeof assertActiveModeAuthorized !== 'function' || await assertActiveModeAuthorized() !== true) throw Object.assign(Error('Active recycle authorization changed.'), { code: 'ACTIVE_MODE_CHANGED' });
  const mode = args.activeModeAuthorization;
  assertPolicy(mode, { owner, descriptor, current, config, args });
  const noSwapFeePolicy = mode.strategyVersion === 8;
  const target = activeRecycleWindowTarget({ activeBin: pool.lbPair.activeId, fundedBinIds: current.fundedBinIds, width: args.width,
    compoundFees: args.compoundFees, strategyVersion: mode.strategyVersion, reinvestFees: args.reinvestFees ?? false });
  if (!target.rebalance || args.activeAction !== target.action || args.targetRange?.minBinId !== target.minBinId || args.targetRange?.maxBinId !== target.maxBinId ||
      JSON.stringify(args.targetRange?.fundedBinIds) !== JSON.stringify(target.fundedBinIds)) throw stale('The recycle action or source interval changed.');
  const compound = target.action === 'compound_spot';
  const feeAction = compound || target.action === 'reinvest_spot';
  if (compound !== args.compoundFees) throw Error('Only the separate Spot fee action may claim fees.');
  const carryFields = ['version', 'receiptId', 'owner', 'poolAddress', 'positionAddress', 'xRaw', 'yRaw'], carry = args.positionCarry ?? null;
  if (noSwapFeePolicy && !feeAction && args.positionCarry !== undefined) throw Error('Active v8 rotations cannot consume deferred fee or position carry.');
  if (target.action === 'reinvest_spot' && !carry) throw recycleWait('Deferred Spot reinvestment requires verified same-position credits.');
  if (args.positionCarry !== undefined && (!carry || Object.keys(carry).length !== carryFields.length || carryFields.some(field => !Object.hasOwn(carry, field)) ||
      carry.version !== 1 || !/^[0-9a-f]{64}$/.test(carry.receiptId ?? '') || carry.owner !== text(owner) || carry.poolAddress !== descriptor.address ||
      carry.positionAddress !== current.address || ['xRaw', 'yRaw'].some(field => typeof carry[field] !== 'string' || !/^(0|[1-9]\d*)$/.test(carry[field]) || raw(carry[field]) > (1n << 64n) - 1n) ||
      raw(carry.xRaw) + raw(carry.yRaw) === 0n)) throw Error('The recycle carry must identify positive verified proceeds of this exact position.');
  if (carry && (typeof args.assertPositionCarryAuthorized !== 'function' || await args.assertPositionCarryAuthorized() !== true)) throw stale('The position leftover reservation changed.');
  const ownCarry = carry ? Object.freeze({ ...carry }) : null, carryX = carry ? raw(carry.xRaw) : 0n, carryY = carry ? raw(carry.yRaw) : 0n;
  const stateAddresses = equalStateAddresses({ pool, descriptor, owner, current, target }), allAddresses = [text(owner), current.address, ...stateAddresses];
  let fetched, coherentSlot = null;
  if (args.sourceSnapshot) {
    const source = args.sourceSnapshot, age = Date.now() - source.fetchedAtMs;
    if (source.owner !== text(owner) || source.poolAddress !== descriptor.address || source.positionAddress !== current.address || !Number.isSafeInteger(source.slot) || source.slot < 0 ||
        !Number.isSafeInteger(source.fetchedAtMs) || age < 0 || age > 10000 || !source.accounts || allAddresses.some(address => !Object.hasOwn(source.accounts, address))) throw stale('A fresh complete coherent recycle source is required.');
    fetched = allAddresses.map(address => source.accounts[address]); coherentSlot = source.slot;
  } else {
    if (args.requireCoherentSource) throw stale('A fresh coherent source snapshot is required for bin recycling.');
    fetched = await connection.getMultipleAccountsInfo(allAddresses.map(key), 'confirmed');
  }
  if (!Array.isArray(fetched) || fetched.length !== allAddresses.length || fetched.some(account => account === undefined)) throw Error('The recycle source is incomplete.');
  const initialMap = Object.fromEntries(allAddresses.map((address, index) => [address, fetched[index]]));
  const initial = await decodeEqualState({ accounts: initialMap, pool, descriptor, owner, current, expectedActiveBin: pool.lbPair.activeId });
  if (coherentSlot !== null && initial.clock.slot.toNumber() !== coherentSlot || initial.wrapped.lowerBinId().toNumber() !== current.allocatedMinBinId ||
      initial.wrapped.upperBinId().toNumber() !== current.allocatedMaxBinId || raw(initial.positionData.totalXAmount) !== raw(current.amountXRaw) ||
      raw(initial.positionData.totalYAmount) !== raw(current.amountYRaw)) throw stale('The coherent recycle principal or allocated range changed.');
  const sourceActiveBin = initial.state.activeId, sourcePrice = price(initial), epoch = initial.clock.epoch.toNumber(), before = shares(initial.wrapped);
  if (JSON.stringify([...before].filter(([, value]) => value > 0n).map(([id]) => id)) !== JSON.stringify(current.fundedBinIds)) throw stale('The exact funded source shares changed.');
  const sourceRecord = feeAction ? null : initial.positionData.positionBinData.find(item => item.binId === target.outgoingBinId);
  if (!feeAction && (!sourceRecord || raw(sourceRecord.positionLiquidity) === 0n || target.outgoingBinId === sourceActiveBin)) throw stale('The outgoing endpoint is no longer an inactive funded bin.');
  const principal = { X: feeAction ? 0n : raw(sourceRecord.positionXAmount), Y: feeAction ? 0n : raw(sourceRecord.positionYAmount) };
  const feeX = raw(current.feeXRaw), feeY = raw(current.feeYRaw);
  if (compound && (raw(initial.positionData.feeX) !== feeX || raw(initial.positionData.feeY) !== feeY)) throw stale('Claimable fees changed before Spot compounding.');
  let valuation = null;
  if (args.usdValuation?.available) valuation = assertUsdValuation(args.usdValuation, { pool: descriptor, activePriceQ64Raw: String(sourcePrice) });
  const thresholdMet = value => noSwapFeePolicy
    ? shouldClaimCombinedFees({ feeXRaw: feeX, feeYRaw: feeY, valuation: value, thresholdUsdMicro: 20000000n })
    : shouldClaimNativeSolFees({ pool: descriptor, feeXRaw: feeX, feeYRaw: feeY, valuation: value, thresholdUsdMicro: config.compoundThresholdUsdcMicro ?? 10000000n });
  if (compound && (!valuation || !thresholdMet(valuation))) throw recycleWait(noSwapFeePolicy
    ? 'Combined position fees must reach $20 before claiming both fee assets.' : 'Own SOL fees must strictly exceed the configured threshold before Spot compounding.');
  const sourceX = principal.X + (compound ? feeX : 0n), sourceY = principal.Y + (compound ? feeY : 0n);
  const net = (side, amount) => transferFeeSettlement({ mint: initial.tokens[side].mint, epoch, grossAmountRaw: amount }).netAmountRaw;
  const withdrawnX = net('X', sourceX), withdrawnY = net('Y', sourceY), credits = { X: withdrawnX + carryX, Y: withdrawnY + carryY };
  if (credits.X > (1n << 64n) - 1n || credits.Y > (1n << 64n) - 1n) throw Error('Recycle credit overflow.');
  const sourceMin = current.allocatedMinBinId, sourceMax = current.allocatedMaxBinId;
  const removes = feeAction ? [] : [{ min_bin_id: target.outgoingBinId, max_bin_id: target.outgoingBinId, bps: 10000, padding: Array(16).fill(0) }];
  const ata = await equalAtaSetup({ connection, pool: initial.pool, descriptor, owner, accountSnapshot: initialMap });
  const a = equalNativeInstruction({ pool: initial.pool, descriptor, owner, current, activeBin: sourceActiveBin,
    minXRaw: withdrawnX, minYRaw: withdrawnY, claimFees: compound, removes, adds: feeAction ? [zeroAdd(sourceMin, sourceMax, sourceActiveBin)] : [], shrinkMode: 3 });
  const sourceSetup = await equalBinSetup({ connection, pool: initial.pool, descriptor, owner, coverage: a.coverage, accounts: initialMap });
  const nativeCarry = descriptor.nativeSolSide === 'X' ? carryX : descriptor.nativeSolSide === 'Y' ? carryY : 0n;
  if (carry && raw(args.nativeWalletLamports) !== raw(initialMap[text(owner)].lamports)) throw stale('The native carry balance changed.');
  const floors = { X: descriptor.nativeSolSide === 'X' ? 0n : ata.baseline.X - carryX, Y: descriptor.nativeSolSide === 'Y' ? 0n : ata.baseline.Y - carryY };
  if (floors.X < 0n || floors.Y < 0n) throw stale('The authorized own leftovers are no longer in the receiving accounts.');
  const wrap = nativeCarry ? [SystemProgram.transfer({ fromPubkey: owner, toPubkey: ata.addresses[descriptor.nativeSolSide === 'X' ? 0 : 1], lamports: nativeCarry }),
    createSyncNativeInstruction(ata.addresses[descriptor.nativeSolSide === 'X' ? 0 : 1], TOKEN_PROGRAM_ID)] : [];
  const prefix = [...ata.instructions, ...sourceSetup.instructions, ...wrap, a.instruction], withdrawalIndex = prefix.length - 1;
  const reserve = config.minReserveLamports ?? DEFAULT_RESERVE_LAMPORTS, maxFee = config.maxTxFeeLamports ?? 100000n;
  if (reserve < MIN_RESERVE_LAMPORTS || raw(args.nativeWalletLamports) < reserve + nativeCarry + ata.estimatedRentLamports + sourceSetup.estimatedRentLamports + maxFee) throw recycleWait('Recycle setup would breach the protected SOL reserve.');
  const authFields = { activeFollow: true, placement: 'active-range', activeModeId: mode.id, activeModeRevision: mode.revision,
    activeModePortfolioFingerprint: mode.portfolioFingerprint, activeWidth: args.width, activeConversionPolicy: 'recycled-only', strategyVersion: mode.strategyVersion,
    distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step', feeDistribution: 'spot',
    ...(noSwapFeePolicy ? { feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' } : {}) };
  const prefixFloor = raw(args.nativeWalletLamports) - nativeCarry - maxFee - ata.estimatedRentLamports - sourceSetup.estimatedRentLamports;
  const prefixPWB = carry ? { xRaw: String(floors.X), yRaw: String(floors.Y), nativeLamports: String(prefixFloor > reserve ? prefixFloor : reserve) } : null;
  const expectedAfterA = new Map(before); if (!feeAction) expectedAfterA.set(target.outgoingBinId, 0n);
  const validatePrefixPosition = account => {
    try {
      const wrapped = assertPositionAccount(pool.program, current.address, equalAccount({ [current.address]: account }, current.address), descriptor.address, owner);
      const actual = shares(wrapped);
      return wrapped.lowerBinId().toNumber() === sourceMin && wrapped.upperBinId().toNumber() === sourceMax &&
        [...expectedAfterA].every(([id, value]) => (actual.get(id) ?? 0n) === value);
    } catch { return false; }
  };
  let previewSlot = initial.clock.slot.toNumber(), loadedDataSize = null;
  const preview = async instructions => {
    if (carry && await args.assertPositionCarryAuthorized() !== true) throw stale('The leftover reservation changed during recycling.');
    const result = await previewEqualPrefix({ connection, owner, config, minContextSlot: previewSlot, plan: {
      kind: 'rebalance', fundingMode: 'wallet', transactions: [new Transaction().add(...instructions)], signers: [], positionAddress: current.address, pool: descriptor,
      ...authFields, assertActiveModeAuthorized, transactionVersion: 1, estimatedRentLamports: ata.estimatedRentLamports + sourceSetup.estimatedRentLamports,
      authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n, nativeDebitLamports: 0n, claimsFees: compound,
      ...(carry ? { positionCarry: ownCarry, authorizedPositionCreditsXRaw: carryX, authorizedPositionCreditsYRaw: carryY,
        protectedWalletBalances: prefixPWB, assertPositionCarryAuthorized: args.assertPositionCarryAuthorized } : {}),
      expectedSimulationPosition: { address: current.address, owner: text(owner), poolAddress: descriptor.address },
      validateSimulationPosition: validatePrefixPosition, previewAccountAddresses: stateAddresses } });
    previewSlot = result.simulationContext.slot;
    if (result.loadedAccountsDataSize !== undefined) loadedDataSize = Math.max(loadedDataSize ?? 0, result.loadedAccountsDataSize);
    return result.previewAccounts;
  };
  let afterMap = await preview(prefix), after = await decodeEqualState({ accounts: afterMap, pool, descriptor, owner, current, expectedActiveBin: sourceActiveBin });
  for (const side of ['X', 'Y']) if (after.atas[side].amount < (carry ? floors[side] : ata.baseline[side]) + credits[side]) throw Error('The selective withdrawal did not prove its own guaranteed proceeds.');
  const depositRange = feeAction ? { minBinId: target.minBinId, maxBinId: target.maxBinId } : { minBinId: target.newBinId, maxBinId: target.newBinId };
  let required = noSwapFeePolicy && feeAction ? null : requiredSingleAsset(depositRange, after.state.activeId, principal, credits, descriptor), selected = null;
  if (required && credits[required === 'X' ? 'Y' : 'X'] > 0n) {
    const inputSide = required === 'X' ? 'Y' : 'X', amountInRaw = credits[inputSide], quote = after.pool.swapQuote(bn(amountInRaw), inputSide === 'X', bn(0), after.binArrays, false);
    const actualArrays = new Set(after.binArrays.map(item => text(item.publicKey))), consumed = raw(quote.consumedInAmount);
    if (consumed <= 0n || consumed > amountInRaw || !quote.binArraysPubkey?.length || quote.binArraysPubkey.some(address => !actualArrays.has(text(address)))) throw recycleWait('The same-pool conversion cannot use only this bin’s exact proceeds.');
    const bounded = boundedNetSwapQuote(quote, assertSwapSlippageBps(config.edgeSwapSlippageBps));
    selected = { inputSide, amountInRaw: consumed, ...bounded, binArrays: quote.binArraysPubkey, quote, wantedSide: required };
    const swapInstruction = equalSwapInstruction({ pool: after.pool, descriptor, owner, current, ...selected });
    afterMap = await preview([...prefix, swapInstruction]);
    after = await decodeEqualState({ accounts: afterMap, pool, descriptor, owner, current });
    credits[inputSide] -= consumed; credits[required] += bounded.minOutRaw;
  }
  const finalActive = after.state.activeId;
  if (!feeAction && (target.action === 'recycle_up' ? finalActive <= target.sourceFundedMaxBinId : finalActive >= target.sourceFundedMinBinId)) throw recycleWait('The conversion reentered the original range; retained bins were left untouched.');
  required = noSwapFeePolicy && feeAction ? null : requiredSingleAsset(depositRange, finalActive, principal, credits, descriptor);
  if (selected && required && required !== selected.wantedSide) throw recycleWait('The conversion moved price beyond the compatible Spot deposit; refreshing before any spend.');
  // Transfer-tax inversion may leave an unconsumed integer input remainder.
  // Preserve it as this position's residual instead of spending it in a wrong bin.
  const depositCredits = { ...credits };
  if (required && depositCredits[required === 'X' ? 'Y' : 'X'] > 0n) {
    if (!selected || selected.wantedSide !== required) throw recycleWait('The Spot deposit still has an incompatible asset.');
    depositCredits[required === 'X' ? 'Y' : 'X'] = 0n;
  }
  const netX = transferFeeSettlement({ mint: after.tokens.X.mint, epoch, grossAmountRaw: depositCredits.X }).netAmountRaw;
  const netY = transferFeeSettlement({ mint: after.tokens.Y.mint, epoch, grossAmountRaw: depositCredits.Y }).netAmountRaw;
  const allocation = noSwapFeePolicy && feeAction
    ? compatibleSpotFeeCredits({ activeBin: finalActive, ...depositRange, binStep: after.state.binStep, xBudgetRaw: netX, yBudgetRaw: netY })
    : planRecycleSpotDeposit({ activeBin: finalActive, ...depositRange, binStep: after.state.binStep,
      xBudgetRaw: netX, yBudgetRaw: netY, ...(required ? { favorXInActiveBin: required === 'X' } : {}) });
  const gross = (side, amount) => raw(sdk.calculateTransferFeeIncludedAmount(bn(amount), after.tokens[side].mint, epoch).amount);
  const predictedGrossX = gross('X', allocation.depositedXRaw), predictedGrossY = gross('Y', allocation.depositedYRaw);
  if (predictedGrossX > depositCredits.X || predictedGrossY > depositCredits.Y) throw Error('The Spot add would require unrelated wallet funds.');
  const hasDeposit = allocation.depositedXRaw + allocation.depositedYRaw > 0n;
  if (!hasDeposit && (!noSwapFeePolicy || !compound)) throw recycleWait('No verified fee asset can currently fund a compatible Spot bin.');
  if (noSwapFeePolicy && feeAction) { depositCredits.X = predictedGrossX; depositCredits.Y = predictedGrossY; }
  const b = hasDeposit ? equalNativeInstruction({ pool: after.pool, descriptor, owner, current, activeBin: finalActive,
    maxXRaw: depositCredits.X, maxYRaw: depositCredits.Y, adds: allocation.adds, removes: [], shrinkMode: compound ? 0 : 3 }) : null;
  if (b) b.instruction = appendEqualDepositSourceCoverage({ instruction: b.instruction, pool: after.pool, descriptor, current, snapshot: after,
    accounts: afterMap, compoundFees: compound }).instruction;
  const setup = b ? await equalBinSetup({ connection, pool: after.pool, descriptor, owner, coverage: b.coverage, accounts: afterMap })
    : { instructions: [], estimatedRentLamports: 0n };
  const retainedHistorical = current.sdkPosition.positionData.positionBinData.filter(bin => (!compound && (raw(bin.positionFeeXAmount) > 0n || raw(bin.positionFeeYAmount) > 0n)) ||
    (bin.positionRewardAmount ?? []).some(value => raw(value) > 0n)).map(bin => bin.binId);
  const oldWidth = sourceMax - sourceMin + 1, newWidth = compound && b
    ? Math.max(target.maxBinId, ...retainedHistorical) - Math.min(target.minBinId, ...retainedHistorical) + 1
    : Math.max(sourceMax, target.maxBinId) - Math.min(sourceMin, target.minBinId) + 1;
  if (newWidth > 512) throw recycleWait('Unclaimed historical fees need more than the supported position allocation span.');
  let positionRent = 0n;
  const extra = Math.max(70, newWidth) - Math.max(70, oldWidth);
  if (extra > 0) {
    const [zero, more] = await Promise.all([connection.getMinimumBalanceForRentExemption(0), connection.getMinimumBalanceForRentExemption(extra * sdk.POSITION_BIN_DATA_SIZE)]);
    if (![zero, more].every(value => Number.isSafeInteger(value) && value >= 0)) throw Error('Invalid recycle rent estimate.');
    positionRent = BigInt(more - zero);
  }
  const instructions = [...prefix], swapIndex = selected ? instructions.length : null;
  if (selected) instructions.push(equalSwapInstruction({ pool: after.pool, descriptor, owner, current, ...selected }));
  if (b) instructions.push(...setup.instructions, b.instruction); const depositIndex = b ? instructions.length - 1 : null;
  const estimatedRentLamports = ata.estimatedRentLamports + sourceSetup.estimatedRentLamports + setup.estimatedRentLamports + positionRent;
  if (raw(args.nativeWalletLamports) < reserve + nativeCarry + estimatedRentLamports + maxFee) throw recycleWait('The recycle rent and fees would breach the protected SOL reserve.');
  const nativeFloor = raw(args.nativeWalletLamports) - nativeCarry - maxFee - estimatedRentLamports;
  const protectedWalletBalances = carry ? Object.freeze({ xRaw: String(floors.X), yRaw: String(floors.Y), nativeLamports: String(nativeFloor > reserve ? nativeFloor : reserve) }) : null;
  if (carry) instructions.push(...buildPositionBalanceGuards({ owner, pool: descriptor, protectedWalletBalances }));
  if (ata.close) instructions.push(ata.close);
  const ledger = { version: 1, ...(noSwapFeePolicy ? { strategyVersion: 8 } : {}), kind: feeAction ? 'active_spot' : 'active_recycle', owner: text(owner), poolAddress: descriptor.address, positionAddress: current.address,
    sourceMinBinId: sourceMin, sourceMaxBinId: sourceMax,
    withdrawal: { instructionIndex: withdrawalIndex, minXRaw: withdrawnX, minYRaw: withdrawnY, ranges: removes.map(item => ({ minBinId: item.min_bin_id, maxBinId: item.max_bin_id })) },
    swap: selected ? { instructionIndex: swapIndex, inputSide: selected.inputSide, amountInRaw: selected.amountInRaw, minOutRaw: selected.minOutRaw } : null,
    deposit: b ? { instructionIndex: depositIndex, maxXRaw: depositCredits.X, maxYRaw: depositCredits.Y, grossDebitXRaw: depositCredits.X, grossDebitYRaw: depositCredits.Y, capSemantics: 'gross' } : null,
    epoch, mints: { X: initial.tokens.X.mint, Y: initial.tokens.Y.mint }, instructionDigest: positionCreditInstructionDigest(instructions) };
  if (carry) {
    ledger.positionCarry = ownCarry; ledger.protectedWalletBalances = protectedWalletBalances;
    ledger.walletBaseline = { xRaw: String(ata.baseline.X), yRaw: String(ata.baseline.Y), nativeLamports: String(args.nativeWalletLamports) };
    if (nativeCarry) ledger.nativeCarryWrap = { transferInstructionIndex: ata.instructions.length + sourceSetup.instructions.length,
      syncInstructionIndex: ata.instructions.length + sourceSetup.instructions.length + 1, amountRaw: nativeCarry };
  }
  const budget = positionCreditBudget(ledger), proof = createEqualProofFreshness({ epoch }), finalPrice = price(after), mintFingerprints = { X: fingerprint(initial.mintAccounts.X), Y: fingerprint(initial.mintAccounts.Y) };
  const retainedBinShares = target.retainedBinIds.map(binId => ({ binId, liquidityShareRaw: String(before.get(binId)) }));
  const sourceClaimedX = raw(initial.wrapped.totalClaimedFeeXAmount()), sourceClaimedY = raw(initial.wrapped.totalClaimedFeeYAmount());
  const validatePosition = account => {
    try {
      const wrapped = assertPositionAccount(pool.program, current.address, equalAccount({ [current.address]: account }, current.address), descriptor.address, owner);
      assertRecycleShares({ before, after: shares(wrapped), target, compound: feeAction, allowUnchanged: !hasDeposit });
      if (!hasDeposit && [...before].some(([id, value]) => (shares(wrapped).get(id) ?? 0n) !== value)) return false;
      if (compound) return raw(wrapped.totalClaimedFeeXAmount()) >= sourceClaimedX + feeX && raw(wrapped.totalClaimedFeeYAmount()) >= sourceClaimedY + feeY;
      return raw(wrapped.totalClaimedFeeXAmount()) === sourceClaimedX && raw(wrapped.totalClaimedFeeYAmount()) === sourceClaimedY;
    } catch { return false; }
  };
  const plan = { kind: 'rebalance', fundingMode: 'wallet', transactions: [new Transaction().add(...instructions)], signers: [],
    positionAddress: current.address, pool: descriptor, ...authFields, activeRecycle: true, activeAction: target.action,
    outgoingBinId: target.outgoingBinId, newBinId: target.newBinId, retainedBinIds: [...target.retainedBinIds], retainedBinShares,
    sourceFundedBinIds: [...current.fundedBinIds], sourceFundedMinBinId: current.minBinId, sourceFundedMaxBinId: current.maxBinId,
    sourceAllocatedMinBinId: sourceMin, sourceAllocatedMaxBinId: sourceMax, sourceActiveBin, expectedActiveBin: finalActive,
    minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: [...target.fundedBinIds], positionCreditLedger: ledger,
    transactionVersion: 1, v1LoadedAccountsDataSizeLimit: loadedDataSize === null ? 8 * 1024 * 1024 : Math.min(64 * 1024 * 1024, Math.max(32768, Math.ceil((loadedDataSize + 262144) / 32768) * 32768)),
    estimatedRentLamports, transactionFeeBudgetLamports: maxFee, nativeDebitLamports: 0n, authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n,
    assertActiveModeAuthorized, ...(carry ? { positionCarry: ownCarry, authorizedPositionCreditsXRaw: carryX, authorizedPositionCreditsYRaw: carryY,
      protectedWalletBalances, assertPositionCarryAuthorized: args.assertPositionCarryAuthorized } : {}),
    claimsFees: compound, claimedFeeXRaw: compound ? feeX : 0n, claimedFeeYRaw: compound ? feeY : 0n,
    ...(noSwapFeePolicy && feeAction ? { feeDepositBinIds: [...allocation.feeDepositBinIds], feeDepositedXRaw: allocation.depositedXRaw,
      feeDepositedYRaw: allocation.depositedYRaw, feeClaimOnly: !hasDeposit } : {}),
    principalWithdrawnXRaw: principal.X, principalWithdrawnYRaw: principal.Y,
    grossAvailableXRaw: sourceX + carryX, grossAvailableYRaw: sourceY + carryY, grossTargetXRaw: depositCredits.X, grossTargetYRaw: depositCredits.Y,
    withdrawnToWalletXRaw: budget.residualXRaw, withdrawnToWalletYRaw: budget.residualYRaw,
    predictedDepositGrossXRaw: predictedGrossX, predictedDepositGrossYRaw: predictedGrossY,
    side: activeRecycleOperationSide({ depositedXRaw: allocation.depositedXRaw, depositedYRaw: allocation.depositedYRaw,
      claimedFeeXRaw: compound ? feeX : 0n, claimedFeeYRaw: compound ? feeY : 0n }), externalSwaps: false,
    allowsCompositionFee: noSwapFeePolicy && feeAction ? false : true,
    activePriceQ64Raw: String(sourcePrice), finalSimulationPriceQ64Raw: String(finalPrice), nativeSolSide: descriptor.nativeSolSide, swapSlippageBps: assertSwapSlippageBps(config.edgeSwapSlippageBps),
    usdValuation: valuation ?? { available: false }, feeQuoteUsdMicro: valuation ? quoteTokenFeesUsdMicro({ feeXRaw: feeX, feeYRaw: feeY, valuation }) : null,
    solFeeQuoteUsdMicro: valuation ? quoteNativeSolFeesUsdMicro({ pool: descriptor, feeXRaw: feeX, feeYRaw: feeY, valuation }) : null,
    swapDetails: selected ? { inputSide: selected.inputSide, inputRaw: selected.amountInRaw, quotedOutputNetRaw: selected.quotedOutputNetRaw,
      minOutputNetRaw: selected.minOutRaw, swapSlippageBps: assertSwapSlippageBps(config.edgeSwapSlippageBps), priceImpactPct: String(selected.quote.priceImpact), tradingFeeRaw: String(selected.quote.fee) } : null,
    expectedSimulationPosition: { address: current.address, owner: text(owner), poolAddress: descriptor.address, fundedBinIds: [...target.fundedBinIds] },
    validateSimulationPosition: validatePosition, simulationStateAccounts: stateAddresses,
    async validateSimulationState(accounts, context) {
      proof.invalidate();
      const actual = await decodeEqualState({ accounts, pool, descriptor, owner, current, expectedActiveBin: finalActive });
      if (actual.clock.epoch.toNumber() !== epoch || price(actual) !== finalPrice || ['X', 'Y'].some(side => fingerprint(actual.mintAccounts[side]) !== mintFingerprints[side]) ||
          !validatePosition(accounts[current.address])) return false;
      for (const side of ['X', 'Y']) {
        if (side === descriptor.nativeSolSide) { if (actual.atas[side].account !== null) return false; }
        else if (actual.atas[side].amount < (carry ? floors[side] : ata.baseline[side]) + budget[`residual${side}Raw`]) return false;
      }
      if (!compound && (raw(actual.positionData.feeX) < feeX || raw(actual.positionData.feeY) < feeY)) return false;
      proof.markVerified({ slot: context?.slot, clockSlot: actual.clock.slot.toNumber(), epoch });
      if (typeof args.onRecycleProof === 'function') args.onRecycleProof({ phase: 'final_state', passed: true, action: target.action,
        retainedBinShares, sourceBins: [...before].filter(([, share]) => share > 0n).map(([binId, share]) => ({ binId, liquidityShareRaw: String(share) })),
        sourceClaimedFeeXRaw: String(sourceClaimedX), sourceClaimedFeeYRaw: String(sourceClaimedY),
        finalClaimedFeeXRaw: String(raw(actual.wrapped.totalClaimedFeeXAmount())), finalClaimedFeeYRaw: String(raw(actual.wrapped.totalClaimedFeeYAmount())),
        sourceUnclaimedFeeXRaw: String(feeX), sourceUnclaimedFeeYRaw: String(feeY),
        finalUnclaimedFeeXRaw: String(raw(actual.positionData.feeX)), finalUnclaimedFeeYRaw: String(raw(actual.positionData.feeY)),
        fundedBinIds: target.fundedBinIds, actualBins: actual.positionData.positionBinData.filter(item => raw(item.positionLiquidity) > 0n)
          .map(item => ({ binId: item.binId, liquidityShareRaw: String(item.positionLiquidity), xRaw: String(item.positionXAmount), yRaw: String(item.positionYAmount) })) });
      return true;
    },
    async assertTransferFeeQuoteFresh() {
      if (carry && await args.assertPositionCarryAuthorized() !== true) throw stale('The leftover reservation changed before signing.');
      await proof.assertFresh(connection);
      if (compound) {
        assertUsdValuation(plan.usdValuation, { pool: descriptor, activePriceQ64Raw: String(sourcePrice) });
        if (!thresholdMet(plan.usdValuation)) throw stale('The fee claim threshold changed.', 'fee_threshold_changed');
      }
    } };
  assertPositionCreditLedger(plan, { owner: text(owner), poolAddress: descriptor.address, positionAddress: current.address });
  return plan;
}
