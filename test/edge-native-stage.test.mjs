import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, AccountLayout,
  getAssociatedTokenAddressSync, decodeCloseAccountInstruction, ExtensionType, TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE } from '@solana/spl-token';
import { buildCenteredEdgeStage, quoteActiveBinSpotDeposit } from '../src/edge-native-stage.mjs';
import { EDGE_BIN_WIDTHS, centeredEdgeRange } from '../src/edge-range.mjs';
import { normalizePosition } from '../src/meteora.mjs';
import { DLMM_PROGRAM_ADDRESS } from '../src/pool-inspection.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor');
const owner = Keypair.generate().publicKey, programId = new PublicKey(DLMM_PROGRAM_ADDRESS), Q64 = 1n << 64n;

function fixture({ width = 20, activeBin = 100, nativeSide = 'Y', token2022 = false, feeX = 123n, feeY = 456n,
  x = 300000000n, y = 200000000n, missingOther = false, missingNative = true, missingArrays = false,
  sdkRental = 0n, rentRate = 10, bitmap = false } = {}) {
  const poolKey = Keypair.generate().publicKey, positionKey = Keypair.generate().publicKey;
  const descriptor = { address: poolKey.toBase58(), tokenX: nativeSide === 'X' ? NATIVE_MINT.toBase58() : Keypair.generate().publicKey.toBase58(),
    tokenY: nativeSide === 'Y' ? NATIVE_MINT.toBase58() : Keypair.generate().publicKey.toBase58(), decimalsX: 9, decimalsY: 9,
    programX: (token2022 && nativeSide !== 'X' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(),
    programY: (token2022 && nativeSide === 'X' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58() };
  const minimum = activeBin - 20, maximum = activeBin + 3;
  const data = { owner, feeOwner: PublicKey.default, lowerBinId: minimum, upperBinId: maximum,
    totalXAmount: String(x), totalYAmount: String(y), feeX: new BN(String(feeX)), feeY: new BN(String(feeY)),
    rewardOne: new BN(0), rewardTwo: new BN(0), positionBinData: Array.from({ length: maximum - minimum + 1 }, (_, index) => {
      const binId = minimum + index; return { binId, price: '1', pricePerToken: '1', positionLiquidity: binId === activeBin + 1 ? '100' : '0',
        positionXAmount: binId === activeBin + 1 ? String(x) : '0', positionYAmount: binId === activeBin + 1 ? String(y) : '0',
        positionFeeXAmount: binId === minimum ? String(feeX) : '0', positionFeeYAmount: binId === minimum ? String(feeY) : '0', positionRewardAmount: ['0', '0'] };
    }) };
  const calls = {}, coder = new BorshInstructionCoder(sdk.IDL), target = centeredEdgeRange({ activeBin, width });
  const post = { lbPair: poolKey, owner, feeOwner: PublicKey.default, lowerBinId: target.minBinId, upperBinId: target.maxBinId,
    liquidityShares: target.fundedBinIds.map(() => new BN(100)), rewardInfos: [], feeInfos: [] };
  const pool = { pubkey: poolKey, program: { programId, coder: { instruction: coder,
    accounts: { decode: () => ({ ...post, liquidityShares: post.liquidityShares.slice(0, 70) }) },
    types: { decode: () => ({ liquidityShare: new BN(100), feeInfo: {}, rewardInfo: {} }) } } },
    lbPair: { tokenXMint: new PublicKey(descriptor.tokenX), tokenYMint: new PublicKey(descriptor.tokenY), activeId: activeBin, binStep: 4,
      reserveX: Keypair.generate().publicKey, reserveY: Keypair.generate().publicKey,
      vParameters: { lastUpdateTimestamp: new BN(0), indexReference: activeBin, volatilityAccumulator: 0, volatilityReference: 0 },
      parameters: { filterPeriod: 30, decayPeriod: 60, reductionFactor: 0, maxVolatilityAccumulator: 10000 } },
    tokenX: { owner: new PublicKey(descriptor.programX), mint: { decimals: 9, isInitialized: true, tlvData: Buffer.alloc(0) } },
    tokenY: { owner: new PublicKey(descriptor.programY), mint: { decimals: 9, isInitialized: true, tlvData: Buffer.alloc(0) } },
    rebalancePosition: () => { throw new Error('Do not call the RPC SDK builder.'); } };
  pool.simulateRebalancePosition = async (...args) => {
    calls.args = args; const rebalancePosition = new sdk.RebalancePosition(args[0], args[1], pool.lbPair, calls.activeBin ?? null, args[2], args[3], new BN(0));
    const simulationResult = await rebalancePosition.simulateRebalance({ getMinimumBalanceForRentExemption: async () => 0 },
      new BN(4), new BN(9), new BN(9), args[5], args[4]);
    simulationResult.rentalCostLamports = new BN(String(sdkRental));
    const coverage = sdk.getRebalanceBinArrayIndexesAndBitmapCoverage(simulationResult.depositParams, simulationResult.withdrawParams, activeBin, poolKey, programId);
    const binArrayExistence = new Set(missingArrays ? [] : coverage.binArrayIndexes.map(index => sdk.deriveBinArray(poolKey, index, programId)[0].toBase58()));
    if (bitmap && !coverage.binArrayBitmap.equals(programId)) pool.binArrayBitmapExtension = { publicKey: coverage.binArrayBitmap, account: { lbPair: poolKey } };
    const response = { rebalancePosition, simulationResult, binArrayExistence, bitmapExtensionCost: 99, binArrayCost: 99 };
    calls.response = response; calls.coverage = coverage; calls.mutate?.(response); return response;
  };
  const atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(new PublicKey(descriptor[`token${side}`]), owner, false, new PublicKey(descriptor[`program${side}`])));
  const accounts = ['X', 'Y'].map(side => {
    if (side === nativeSide ? missingNative : missingOther) return null;
    const bytes = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({ mint: new PublicKey(descriptor[`token${side}`]), owner, amount: side === nativeSide ? 0n : 123456789n,
      delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n,
      delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, bytes);
    return { owner: new PublicKey(descriptor[`program${side}`]), data: bytes };
  });
  const connection = { getMultipleAccountsInfo: async keys => { calls.accountReads = (calls.accountReads ?? 0) + 1; return keys.map(key => accounts[atas.findIndex(ata => ata.equals(key))]); },
    getMinimumBalanceForRentExemption: async size => { (calls.rentSizes ??= []).push(size); return size * rentRate; },
    getEpochInfo: async () => ({ epoch: 10, slotIndex: 1000, slotsInEpoch: 432000 }) };
  const config = { ownerPublicKey: owner.toBase58(), minReserveLamports: 500000000n, maxTxFeeLamports: 100000n, compoundThresholdUsdMicro: 10000000n };
  const mode = { id: '11111111-1111-4111-8111-111111111111', revision: 1, enabled: true, placement: 'edge-range', width, edgeBps: 2000,
    strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center',
    conversionPolicy: 'full', owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: positionKey.toBase58(), portfolioFingerprint: 'a'.repeat(64), updatedAtMs: Date.now() };
  const valuation = { available: true, poolAddress: descriptor.address, tokenX: descriptor.tokenX, tokenY: descriptor.tokenY,
    activePriceQ64Raw: sdk.getQPriceFromId(new BN(activeBin), new BN(4)).toString(), xUsdMicroPerRawQ64: Q64, yUsdMicroPerRawQ64: Q64, asOfMs: Date.now() };
  const args = () => ({ connection, pool, descriptor, owner, config, current: normalizePosition({ publicKey: positionKey, positionData: data }, owner),
    edgeModeAuthorization: mode, compoundFees: false, usdValuation: valuation, nativeWalletLamports: 2000000000n });
  const account = () => ({ owner: programId.toBase58(), data: [Buffer.concat([Buffer.from(sdk.getAccountDiscriminator('positionV2')), Buffer.alloc(Number(sdk.POSITION_MIN_SIZE))]).toString('base64'), 'base64'] });
  const core = plan => plan.transactions[0].instructions.filter(ix => ix.programId.equals(programId)).find(ix => coder.decode(ix.data)?.name === 'rebalance_liquidity');
  const params = plan => coder.decode(core(plan).data).data.params;
  return { pool, descriptor, data, post, mode, calls, accounts, atas, config, valuation, connection, args, account, core, params, target };
}

test('centered edge stage supports every selected width with one globally funded Spot add and no wallet principal', async () => {
  for (const width of EDGE_BIN_WIDTHS) {
    const f = fixture({ width }); const plan = await buildCenteredEdgeStage(f.args()), p = f.params(plan);
    assert.equal(plan.transactions.length, 1); assert.equal(plan.edgeFollow, true); assert.equal(plan.placement, 'edge-range');
    assert.equal(plan.edgeWidth, width); assert.equal(plan.conversionPolicy, 'full'); assert.equal(plan.fundingMode, 'wallet');
    assert.equal(p.adds.length, 1); assert.equal(p.adds[0].min_delta_id, f.target.minBinId - 100); assert.equal(p.adds[0].max_delta_id, f.target.maxBinId - 100);
    assert.equal(p.adds[0].delta_x.toString(), '0'); assert.equal(p.adds[0].delta_y.toString(), '0');
    const canonical = sdk.buildLiquidityStrategyParameters(new BN('300000000'), new BN('200000000'), new BN(f.target.minBinId - 100),
      new BN(f.target.maxBinId - 100), new BN(4), true, new BN(100), sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.Spot));
    assert.equal(p.adds[0].x0.toString(), canonical.x0.toString(), 'bounded search retains the SDK Spot base amount');
    assert.equal(p.adds[0].y0.toString(), canonical.y0.toString());
    assert.equal(p.removes.length, 1); assert.equal(p.removes[0].bps, 10000); assert.equal(p.removes[0].min_bin_id, 101); assert.equal(p.removes[0].max_bin_id, 101);
    assert.equal(p.should_claim_fee, false); assert.equal(p.should_claim_reward, false); assert.equal(p.max_active_bin_slippage, 0); assert.equal(p.shrink_mode, 0);
    for (const field of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) assert.equal(plan[field], 0n);
    assert.equal(p.max_deposit_x_amount.toString(), '0'); assert.equal(p.max_deposit_y_amount.toString(), '0');
    assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 300000000n); assert.equal(plan.grossTargetYRaw + plan.withdrawnToWalletYRaw, 200000000n);
    assert.deepEqual(plan.fundedBinIds, f.target.fundedBinIds); assert.equal(plan.validateSimulationPosition(f.account()), true);
    const ix = f.core(plan), layout = sdk.IDL.instructions.find(ix => ix.name === 'rebalance_liquidity');
    for (const [name, expected] of [['position', plan.positionAddress], ['lb_pair', f.descriptor.address], ['owner', owner.toBase58()],
      ['rent_payer', owner.toBase58()], ['token_x_mint', f.descriptor.tokenX], ['token_y_mint', f.descriptor.tokenY]]) {
      assert.equal(ix.keys[layout.accounts.findIndex(meta => meta.name === name)].pubkey.toBase58(), expected);
    }
    assert.deepEqual(ix.keys.slice(layout.accounts.length).map(key => key.pubkey.toBase58()), f.calls.coverage.binArrayIndexes.map(index => sdk.deriveBinArray(f.pool.pubkey, index, programId)[0].toBase58()));
    assert.equal(plan.transactions[0].instructions.filter(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).length, 1, 'validated existing non-native ATA is reused');
    assert.equal(plan.transactions[0].instructions.filter(ix => ix.programId.equals(SystemProgram.programId)).length, 0, 'there is no native SOL wallet wrap');
    const close = decodeCloseAccountInstruction(plan.transactions[0].instructions.at(-1)); assert.ok(close.keys.account.pubkey.equals(f.atas[1]));
  }
});

test('own SOL fees must strictly exceed ten dollars; eligible claims compound both assets without rewards', async () => {
  for (const nativeSide of ['X', 'Y']) {
    const at = fixture({ nativeSide, feeX: 10000000n, feeY: 10000000n });
    await assert.rejects(buildCenteredEdgeStage({ ...at.args(), compoundFees: true }), /strictly above/); assert.equal(at.calls.args, undefined);
    const f = fixture({ nativeSide, feeX: 10000001n, feeY: 20000001n }), plan = await buildCenteredEdgeStage({ ...f.args(), compoundFees: true }), p = f.params(plan);
    assert.equal(p.should_claim_fee, true); assert.equal(p.should_claim_reward, false); assert.equal(p.removes[0].min_bin_id, f.data.lowerBinId); assert.equal(p.removes[0].max_bin_id, f.data.upperBinId);
    assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 310000001n); assert.equal(plan.grossTargetYRaw + plan.withdrawnToWalletYRaw, 220000001n);
    assert.equal(plan.claimedFeeXRaw, 10000001n); assert.equal(plan.claimedFeeYRaw, 20000001n);
    await assert.rejects(buildCenteredEdgeStage({ ...f.args(), compoundFees: true, usdValuation: { ...f.valuation, asOfMs: Date.now() - 30001 } }), /fresh verified/);
  }
  const f = fixture({ feeX: 100000000n, feeY: 0n }); await assert.rejects(buildCenteredEdgeStage({ ...f.args(), compoundFees: true }), /strictly above/);
});

test('rent uses verified missing arrays and bitmap metadata rather than the SDK overcharge', async () => {
  const f = fixture({ width: 100, missingArrays: true, missingOther: true, sdkRental: 12345n });
  const plan = await buildCenteredEdgeStage(f.args());
  const count = f.calls.coverage.binArrayIndexes.length;
  assert.equal(plan.estimatedRentLamports, 2n * 1650n + BigInt(count) * 101360n + 12345n);
  assert.equal(plan.transactions[0].instructions.filter(ix => ix.programId.equals(programId)).length, count + 1);
  assert.ok(!f.calls.rentSizes.includes(1576), 'normal-range bitmap is an optional program-ID sentinel');
  await assert.rejects(buildCenteredEdgeStage({ ...f.args(), nativeWalletLamports: 500100001n }), /rent, fees and protected reserve/);
  const outside = fixture({ activeBin: 40000, width: 100, x: 10000n, y: 10000n, missingArrays: true, missingNative: false });
  const outsidePlan = await buildCenteredEdgeStage(outside.args()); assert.ok(outside.calls.rentSizes.includes(1576));
  assert.equal(outsidePlan.transactions[0].instructions.filter(ix => ix.programId.equals(programId)).length, outside.calls.coverage.binArrayIndexes.length + 2);
  const present = fixture({ activeBin: 40000, width: 100, x: 10000n, y: 10000n, missingNative: false, bitmap: true });
  assert.equal((await buildCenteredEdgeStage(present.args())).estimatedRentLamports, 0n);
});

test('invalid authorization, owners, reserve and missing or dust assets fail before preparing an instruction', async () => {
  const f = fixture();
  for (const change of [{ enabled: false }, { width: 16 }, { owner: Keypair.generate().publicKey.toBase58() }, { conversionPolicy: 'partial' }, { revision: 0 }]) {
    await assert.rejects(buildCenteredEdgeStage({ ...f.args(), edgeModeAuthorization: { ...f.mode, ...change } }), /authorization/);
  }
  await assert.rejects(buildCenteredEdgeStage({ ...f.args(), nativeWalletLamports: 500000000n }), /reserve/);
  f.data.feeOwner = Keypair.generate().publicKey; await assert.rejects(buildCenteredEdgeStage(f.args()), /fees belong/);
  for (const amount of [0n, 1n, 48n]) {
    const small = fixture({ width: 100, y: amount }); await assert.rejects(buildCenteredEdgeStage(small.args()), { code: 'INSUFFICIENT_BIN_FUNDING' });
  }
});

test('centered edge stage honors explicit 0.05 SOL reserve while retaining setup and fee headroom', async () => {
  const f = fixture({ missingNative: false });
  f.config.minReserveLamports = 50_000_000n;
  const plan = await buildCenteredEdgeStage({ ...f.args(), nativeWalletLamports: 50_100_000n });
  assert.equal(plan.nativeDebitLamports, 0n);
  assert.equal(plan.estimatedRentLamports, 0n);
  await assert.rejects(buildCenteredEdgeStage({ ...f.args(), nativeWalletLamports: 50_099_999n }), /reserve/);
  await assert.rejects(buildCenteredEdgeStage({ ...f.args(), config: { ...f.config, minReserveLamports: 49_999_999n } }), /reserve/);
});

test('quote mutations cannot spend wallet funds, change Spot bounds or fabricate a funded layout', async () => {
  for (const mutate of [r => { r.simulationResult.actualAmountXDeposited = new BN(1); },
    r => { r.simulationResult.amountYDeposited = r.simulationResult.amountYDeposited.addn(1); },
    r => { r.simulationResult.depositParams[0].maxDeltaId += 1; },
    r => { r.simulationResult.depositParams[0].x0 = r.simulationResult.depositParams[0].x0.addn(1); },
    r => { r.simulationResult.withdrawParams[0].bps = 9999; },
    r => { r.binArrayExistence = []; },
    r => { r.rebalancePosition.rebalancePositionBinData.push({ binId: 1000, amountX: new BN(1), amountY: new BN(0) }); }]) {
    const f = fixture(); f.calls.mutate = mutate; await assert.rejects(buildCenteredEdgeStage(f.args()));
  }
  const rounding = fixture(); rounding.calls.mutate = r => { const bin = r.rebalancePosition.rebalancePositionBinData.find(bin => bin.binId === rounding.target.minBinId); bin.amountX = new BN(0); bin.amountY = new BN(0); };
  await assert.rejects(buildCenteredEdgeStage(rounding.args()), { code: 'INSUFFICIENT_BIN_FUNDING' });
});

test('final LP proof requires the exact funded bins and correct wallet and pair', async () => {
  const f = fixture({ width: 100 }), plan = await buildCenteredEdgeStage(f.args());
  assert.equal(plan.validateSimulationPosition(f.account()), true); f.post.liquidityShares[5] = new BN(0); assert.equal(plan.validateSimulationPosition(f.account()), false);
  f.post.liquidityShares[5] = new BN(1); f.post.lbPair = Keypair.generate().publicKey; assert.throws(() => plan.validateSimulationPosition(f.account()), /another pool or wallet/);
  f.post.lbPair = f.pool.pubkey; f.post.owner = Keypair.generate().publicKey; assert.throws(() => plan.validateSimulationPosition(f.account()), /another pool or wallet/);
  assert.equal(plan.validateSimulationPosition(null), false);
});

test('Token-2022 transfer-fee settlements encode net residuals while internal gross credit stays conserved', async () => {
  const f = fixture({ token2022: true, missingOther: true, width: 100, x: 300000001n });
  const tlv = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE); tlv.writeUInt16LE(ExtensionType.TransferFeeConfig, 0); tlv.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
  TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default, withdrawWithheldAuthority: PublicKey.default,
    withheldAmount: 0n, olderTransferFee: { epoch: 10n, maximumFee: 1000000000n, transferFeeBasisPoints: 100 },
    newerTransferFee: { epoch: 20n, maximumFee: 1000000000n, transferFeeBasisPoints: 200 } }, tlv.subarray(4));
  f.pool.tokenX.mint.tlvData = tlv;
  const plan = await buildCenteredEdgeStage(f.args()), p = f.params(plan);
  assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 300000001n);
  assert.ok(plan.transferFeeSettlements.X); assert.equal(p.min_withdraw_x_amount.toString(), String(plan.netWithdrawnToWalletXRaw));
  assert.equal(plan.transferFeeSettlements.X.grossAmountRaw, plan.withdrawnToWalletXRaw);
  assert.equal(p.max_deposit_x_amount.toString(), '0'); assert.equal(p.max_deposit_y_amount.toString(), '0');
  assert.ok(f.calls.rentSizes.includes(182)); assert.equal(plan.expectedSimulationTokenAccounts.length, 1);
  await plan.assertTransferFeeQuoteFresh();
});

test('active-bin quote multiplies Q64 LP shares before division and subtracts composition fees', () => {
  const bin = { amountX: new BN(100000), amountY: new BN(100000), liquiditySupply: new BN(200000).shln(64) };
  const input = { priceQ64Raw: Q64, inputXRaw: 1000n, inputYRaw: 0n, bin };
  const quote = quoteActiveBinSpotDeposit(input);
  assert.equal(quote.liquidityShareRaw, 1000n * Q64); assert.equal(quote.grossXRaw, 502n); assert.equal(quote.grossYRaw, 497n);
  assert.equal(quote.amountXRaw, 502n); assert.equal(quote.amountYRaw, 497n);
  assert.equal(quote.liquidityShareRaw * (100000n + 1000n) / (200000n * Q64 + quote.liquidityShareRaw), quote.grossXRaw);
  const withFee = quoteActiveBinSpotDeposit({ ...input, feeRateRaw: 20000000n });
  assert.equal(withFee.feeXRaw, 10n); assert.equal(withFee.feeYRaw, 0n); assert.equal(withFee.amountXRaw, 492n); assert.equal(withFee.amountYRaw, 497n);
  const symmetric = quoteActiveBinSpotDeposit({ ...input, inputXRaw: 0n, inputYRaw: 1000n, feeRateRaw: 20000000n });
  assert.equal(symmetric.amountXRaw, 497n); assert.equal(symmetric.amountYRaw, 492n); assert.equal(symmetric.feeYRaw, 10n);
  const afterWithdrawal = quoteActiveBinSpotDeposit({ ...input, withdrawnLiquidityShareRaw: 100000n * Q64 });
  assert.equal(afterWithdrawal.withdrawnXRaw, 50000n); assert.equal(afterWithdrawal.withdrawnYRaw, 50000n);
  assert.equal(afterWithdrawal.liquidityShareRaw, 1000n * Q64); assert.equal(afterWithdrawal.grossXRaw, 504n); assert.equal(afterWithdrawal.grossYRaw, 495n);
  const emptied = quoteActiveBinSpotDeposit({ ...input, withdrawnLiquidityShareRaw: 200000n * Q64 });
  assert.equal(emptied.amountXRaw, 1000n); assert.equal(emptied.amountYRaw, 0n);
  assert.throws(() => quoteActiveBinSpotDeposit({ ...input, withdrawnLiquidityShareRaw: 200001n * Q64 }), /owns more/);
  assert.equal(bin.amountX.toString(), '100000'); assert.equal(bin.liquiditySupply.toString(), String(200000n * Q64), 'input metadata stays untouched');
});

test('local active quote removes only the selected active LP shares before adding the centered range', async () => {
  const f = fixture({ activeBin: 0, x: 50000n, y: 50000n, width: 20 });
  const bin = f.data.positionBinData.find(bin => bin.binId === 0), old = f.data.positionBinData.find(bin => bin.binId === 1);
  old.positionLiquidity = '0'; old.positionXAmount = '0'; old.positionYAmount = '0';
  bin.positionLiquidity = String(100000n * Q64); bin.positionXAmount = '50000'; bin.positionYAmount = '50000';
  f.calls.activeBin = { amountX: new BN(100000), amountY: new BN(100000), liquiditySupply: new BN(200000).shln(64) };
  f.pool.lbPair.parameters = { ...f.pool.lbPair.parameters, baseFactor: 0, baseFeePowerFactor: 0, variableFeeControl: 0 };
  const plan = await buildCenteredEdgeStage(f.args());
  assert.equal(plan.activeBinDepositQuote.withdrawnLiquidityShareRaw, 100000n * Q64);
  assert.equal(plan.activeBinDepositQuote.withdrawnXRaw, 50000n); assert.equal(plan.activeBinDepositQuote.withdrawnYRaw, 50000n);
  assert.ok(plan.activeBinDepositQuote.amountXRaw > 0n); assert.ok(plan.activeBinDepositQuote.amountYRaw > 0n);
  assert.equal(f.calls.activeBin.amountX.toString(), '100000'); assert.equal(f.calls.activeBin.liquiditySupply.toString(), String(200000n * Q64));
  bin.positionXAmount = '49999'; f.data.totalXAmount = '49999';
  await assert.rejects(buildCenteredEdgeStage(f.args()), /does not match the selected position withdrawal/);
});

test('real SDK zero-active quote from Q64 supply is corrected locally while exact final SVM proof remains required', async () => {
  for (const baseFactor of [0, 20000]) {
    const f = fixture();
    f.pool.lbPair.parameters = { ...f.pool.lbPair.parameters, baseFactor, baseFeePowerFactor: 0, variableFeeControl: 0 };
    f.calls.activeBin = { amountX: new BN('10000000000'), amountY: new BN('10000000000'), liquiditySupply: new BN('20000000000').shln(64) };
    const original = { X: f.calls.activeBin.amountX.toString(), Y: f.calls.activeBin.amountY.toString(), supply: f.calls.activeBin.liquiditySupply.toString() };
    const plan = await buildCenteredEdgeStage(f.args());
    const sdkActive = f.calls.response.rebalancePosition.rebalancePositionBinData.find(bin => bin.binId === f.pool.lbPair.activeId);
    assert.equal(sdkActive.amountX.toString(), '0'); assert.equal(sdkActive.amountY.toString(), '0', 'SDK output is never rewritten');
    assert.ok(plan.activeBinDepositQuote.amountXRaw > 0n); assert.ok(plan.activeBinDepositQuote.amountYRaw > 0n);
    if (baseFactor) assert.ok(plan.activeBinDepositQuote.feeXRaw > 0n);
    assert.deepEqual({ X: f.calls.activeBin.amountX.toString(), Y: f.calls.activeBin.amountY.toString(), supply: f.calls.activeBin.liquiditySupply.toString() }, original);
    assert.equal(plan.validateSimulationPosition(f.account()), true);
    f.post.liquidityShares[f.pool.lbPair.activeId - f.post.lowerBinId] = new BN(0);
    assert.equal(plan.validateSimulationPosition(f.account()), false, 'the actual final LP must still fund the active bin');
    assert.equal(f.params(plan).max_deposit_x_amount.toString(), '0'); assert.equal(f.params(plan).max_deposit_y_amount.toString(), '0');
  }
});
