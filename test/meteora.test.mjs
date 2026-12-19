import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { POOL } from '../src/config.mjs';
import { createMeteoraAdapter, DLMM_PROGRAM_ID, normalizePosition, enforceZeroActiveBinSlippage, assertPrincipalOnlyRebalance } from '../src/meteora.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

const require = createRequire(import.meta.url);
const BN = require('bn.js');
const { PublicKey, Keypair, Transaction, TransactionInstruction } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, AccountLayout, ExtensionType,
  TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const owner = Keypair.generate().publicKey;
const programId = new PublicKey(DLMM_PROGRAM_ID);

function sdkPosition({ fees = true, x = '30000000', y = '0', bins = [101, 102, 103] } = {}) {
  return {
    publicKey: Keypair.generate().publicKey,
    positionData: {
      owner, feeOwner: PublicKey.default,
      lowerBinId: 80, upperBinId: 103,
      totalXAmount: x, totalYAmount: y,
      feeX: new BN(fees ? 123 : 0), feeY: new BN(fees ? 456 : 0),
      rewardOne: new BN(0), rewardTwo: new BN(0),
      positionBinData: [
        { binId: 80, positionLiquidity: '0', positionFeeXAmount: fees ? '123' : '0', positionFeeYAmount: fees ? '456' : '0', positionRewardAmount: ['0', '0'] },
        ...bins.map((binId) => ({ binId, positionLiquidity: '100', positionFeeXAmount: '0', positionFeeYAmount: '0', positionRewardAmount: ['0', '0'] })),
      ],
    },
  };
}

function fixture() {
  const calls = {};
  const connection = {
    getMultipleAccountsInfo: async () => [{}, {}],
    getMinimumBalanceForRentExemption: async () => 2_039_280,
    getAccountInfo: async () => ({ owner: programId }),
  };
  const coder = {
    decode: (bytes) => JSON.parse(bytes.toString()),
    encode: (name, data) => Buffer.from(JSON.stringify({ name, data })),
  };
  const pool = {
    pubkey: new PublicKey(POOL.address),
    program: { programId, coder: { instruction: coder, accounts: { decode: (_name, _bytes) => pool.lbPair } } },
    lbPair: { tokenXMint: new PublicKey(POOL.tokenX), tokenYMint: new PublicKey(POOL.tokenY), activeId: 99, binStep: 4 },
    tokenX: { mint: { decimals: 9 }, owner: TOKEN_PROGRAM_ID },
    tokenY: { mint: { decimals: 6 }, owner: TOKEN_PROGRAM_ID },
    refetchStates: async () => {},
    getActiveBin: async () => {
      calls.activeBinRead = (calls.activeBinRead ?? 0) + 1;
      return { binId: 99, pricePerToken: '100' };
    },
    getPosition: async (key) => {
      calls.getPosition = key;
      return { ...sdkPosition(), publicKey: key };
    },
    getPositionsByUserAndLbPair: async () => {
      calls.discovery = true;
      return { activeBin: { binId: 99 }, userPositions: [] };
    },
    quoteCreatePosition: async () => ({ positionCost: 0.05, positionReallocCost: 0, bitmapExtensionCost: 0, binArrayCost: 0 }),
    simulateRebalancePosition: async (...args) => {
      calls.simulate = args;
      return { rebalancePosition: { lbPair: { activeId: pool.lbPair.activeId } }, simulationResult: { actualAmountXDeposited: new BN(0), actualAmountYDeposited: new BN(0), rentalCostLamports: new BN(0) }, binArrayCost: 0, bitmapExtensionCost: 0 };
    },
    rebalancePosition: async (...args) => {
      calls.build = args;
      return { initBinArrayInstructions: [], rebalancePositionInstruction: [new TransactionInstruction({ programId, keys: [], data: coder.encode('rebalance_liquidity', { params: {
        active_id: args[0].rebalancePosition.lbPair.activeId, max_active_bin_slippage: 0,
        max_deposit_x_amount: args[0].simulationResult.actualAmountXDeposited.toString(),
        max_deposit_y_amount: args[0].simulationResult.actualAmountYDeposited.toString(),
        min_withdraw_x_amount: (args[0].simulationResult.actualAmountXWithdrawn ?? new BN(0)).toString(),
        min_withdraw_y_amount: (args[0].simulationResult.actualAmountYWithdrawn ?? new BN(0)).toString(),
        adds: args[0].simulationResult.depositParams ?? [], removes: args[0].simulationResult.withdrawParams ?? [],
        should_claim_fee: calls.simulate[2], should_claim_reward: calls.simulate[3],
      } }) })] };
    },
    initializePositionAndAddLiquidityByStrategy: async (args) => {
      calls.create = args;
      return new Transaction().add(new TransactionInstruction({ programId, keys: [], data: coder.encode('add_liquidity_by_strategy2', { liquidity_parameter: { max_active_bin_slippage: 3 } }) }));
    },
    closePosition: async (args) => {
      calls.close = args;
      return new Transaction().add(new TransactionInstruction({ programId, keys: [], data: coder.encode('close_position2', {}) }));
    },
  };
  return { connection, pool, calls };
}

test('funded range excludes historical bins retained only for unclaimed fees', () => {
  const position = normalizePosition(sdkPosition(), owner);
  assert.equal(position.minBinId, 101);
  assert.equal(position.maxBinId, 103);
  assert.equal(position.allocatedMinBinId, 80);
  assert.equal(position.feeXRaw, '123');
  assert.equal(position.hasLiquidity, true);
});

function walletFundingFixture({ feeX = 123n, feeY = 456n, rentLamports = 0n } = {}) {
  const f = fixture();
  const { RebalancePosition } = require('@meteora-ag/dlmm');
  const original = sdkPosition();
  const data = original.positionData;
  data.feeX = new BN(feeX.toString());
  data.feeY = new BN(feeY.toString());
  data.positionBinData = Array.from({ length: 24 }, (_, index) => {
    const binId = 80 + index;
    return {
      binId, price: '1', pricePerToken: '1',
      positionLiquidity: binId >= 101 ? '100' : '0',
      positionXAmount: binId >= 101 ? '10000000' : '0', positionYAmount: '0',
      positionFeeXAmount: binId === 80 ? feeX.toString() : '0',
      positionFeeYAmount: binId === 80 ? feeY.toString() : '0', positionRewardAmount: ['0', '0'],
    };
  });
  f.calls.simulations = [];
  f.pool.simulateRebalancePosition = async (...args) => {
    f.calls.simulate = args;
    f.calls.simulations.push(args);
    const rebalancePosition = new RebalancePosition(args[0], args[1], f.pool.lbPair, null, args[2], args[3], new BN(0));
    const simulationResult = await rebalancePosition.simulateRebalance(
      { getMinimumBalanceForRentExemption: async () => 0 }, new BN(4), new BN(f.pool.tokenX.mint.decimals), new BN(f.pool.tokenY.mint.decimals), args[5], args[4],
    );
    simulationResult.rentalCostLamports = new BN(rentLamports.toString());
    const response = { rebalancePosition, simulationResult, binArrayCost: 0, bitmapExtensionCost: 0, binArrayCount: 0 };
    f.calls.response = response;
    return response;
  };
  f.position = () => normalizePosition(original, owner);
  f.data = data;
  f.config = { useWalletFunds: true, twoSided: true, minReserveLamports: 500_000_000n,
    executionBufferLamports: 10_000_000n, maxTxFeeLamports: 100_000n, compoundThresholdUsdcMicro: 10_000_000n };
  f.request = { walletNativeLamports: 2_000_000_000n, walletUsdcRaw: 20_000_000n, compoundFees: false, width: 3 };
  f.adapter = () => createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool, config: f.config,
    nativeRebalanceBuilder: async ({ response }) => ({ ...await f.pool.rebalancePosition(response, new BN(0), owner, 0),
      estimatedRentLamports: (BigInt(response.simulationResult.rentalCostLamports.toString()) > 0n
        ? BigInt(response.simulationResult.rentalCostLamports.toString()) : 0n) +
        BigInt(Math.ceil(Number(response.binArrayCost ?? 0) * 1e9)) + BigInt(Math.ceil(Number(response.bitmapExtensionCost ?? 0) * 1e9)) }) });
  return f;
}

function genericFundingFixture({ nativeSide = null, rentLamports = 0n, feeX = 123n, feeY = 456n, token2022 = false } = {}) {
  const f = walletFundingFixture({ rentLamports, feeX, feeY });
  const descriptor = {
    address: Keypair.generate().publicKey.toBase58(),
    tokenX: nativeSide === 'X' ? POOL.tokenX : Keypair.generate().publicKey.toBase58(),
    tokenY: nativeSide === 'Y' ? POOL.tokenX : Keypair.generate().publicKey.toBase58(),
    decimalsX: nativeSide === 'X' ? 9 : 6, decimalsY: nativeSide === 'Y' ? 9 : 6,
    programX: TOKEN_PROGRAM_ID.toBase58(), programY: token2022 ? TOKEN_2022_PROGRAM_ID.toBase58() : TOKEN_PROGRAM_ID.toBase58(),
    symbolX: 'Token X', symbolY: 'Token Y',
  };
  f.pool.pubkey = new PublicKey(descriptor.address);
  f.pool.lbPair.tokenXMint = new PublicKey(descriptor.tokenX);
  f.pool.lbPair.tokenYMint = new PublicKey(descriptor.tokenY);
  f.pool.tokenX.mint = { decimals: descriptor.decimalsX, isInitialized: true, tlvData: Buffer.alloc(0) };
  f.pool.tokenY.mint = { decimals: descriptor.decimalsY, isInitialized: true, tlvData: Buffer.alloc(0) };
  f.pool.tokenY.owner = new PublicKey(descriptor.programY);
  f.config.pool = descriptor;
  f.config.poolAddress = descriptor.address;
  f.request = { walletXRaw: nativeSide === 'X' ? 0n : 1_000_000_000n,
    walletYRaw: nativeSide === 'Y' ? 0n : 20_000_000n,
    nativeWalletLamports: 2_000_000_000n, compoundFees: false, width: 3 };
  f.descriptor = descriptor;
  return f;
}

function manualActiveFixture(options = {}) {
  const f = genericFundingFixture(options);
  const sdk = require('@meteora-ag/dlmm');
  const { BorshInstructionCoder } = require('@coral-xyz/anchor');
  const coder = new BorshInstructionCoder(sdk.IDL);
  f.pool.program.coder.instruction = coder;
  f.pool.lbPair.vParameters = { lastUpdateTimestamp: new BN(0), indexReference: 99, volatilityAccumulator: 0, volatilityReference: 0 };
  f.pool.lbPair.parameters = { filterPeriod: 30, decayPeriod: 60, reductionFactor: 0, maxVolatilityAccumulator: 10000 };
  f.data.totalYAmount = '20000000';
  f.data.positionBinData.find(bin => bin.binId === 101).positionYAmount = '20000000';
  f.config.walletFundingLimit = 'positions_only';
  const requestTime = Date.now();
  f.manualRequest = { id: 'synthetic_manual_request_123', owner: owner.toBase58(), poolAddress: f.descriptor.address,
    positionAddress: f.position().address, requestedAtMs: requestTime, expiresAtMs: requestTime + 30000, placement: 'active' };
  f.manualArgs = () => ({ ...f.request, width: 1, position: f.position(), manualRequest: f.manualRequest });
  f.pool.rebalancePosition = async (...args) => {
    f.calls.build = args;
    const r = args[0].simulationResult;
    const field = (item, name) => Object.entries(item).find(([key]) => key.replaceAll('_', '').toLowerCase() === name)?.[1];
    const adds = r.depositParams.map(add => ({ min_delta_id: field(add, 'mindeltaid'), max_delta_id: field(add, 'maxdeltaid'),
      x0: add.x0, y0: add.y0, delta_x: field(add, 'deltax'), delta_y: field(add, 'deltay'), bit_flag: field(add, 'bitflag'),
      favor_x_in_active_id: field(add, 'favorxinactiveid'), padding: Array(16).fill(0) }));
    const removes = r.withdrawParams.map(remove => ({ min_bin_id: field(remove, 'minbinid'), max_bin_id: field(remove, 'maxbinid'),
      bps: remove.bps, padding: Array(16).fill(0) }));
    const params = { active_id: f.pool.lbPair.activeId, max_active_bin_slippage: 0, should_claim_fee: f.calls.simulate[2], should_claim_reward: false,
      min_withdraw_x_amount: r.actualAmountXWithdrawn, max_deposit_x_amount: r.actualAmountXDeposited,
      min_withdraw_y_amount: r.actualAmountYWithdrawn, max_deposit_y_amount: r.actualAmountYDeposited,
      shrink_mode: 0, padding: Array(31).fill(0), adds, removes };
    f.mutateParameters?.(params);
    return { initBinArrayInstructions: [], rebalancePositionInstruction: [new TransactionInstruction({ programId,
      keys: [{ pubkey: owner, isSigner: true, isWritable: true }], data: coder.encode('rebalance_liquidity', { params, remaining_accounts_info: { slices: [] } }) })] };
  };
  f.simulatedPosition = { lbPair: new PublicKey(f.descriptor.address), owner, feeOwner: PublicKey.default,
    lowerBinId: 80, upperBinId: 103, liquidityShares: Array.from({ length: 70 }, (_, index) => new BN(index === 19 ? 1 : 0)), rewardInfos: [], feeInfos: [] };
  f.pool.program.coder.accounts.decode = name => name === 'positionV2' ? f.simulatedPosition : f.pool.lbPair;
  f.positionAccount = () => ({ owner: programId.toBase58(), data: [Buffer.concat([
    Buffer.from(sdk.getAccountDiscriminator('positionV2')), Buffer.alloc(Number(sdk.POSITION_MIN_SIZE))]).toString('base64'), 'base64'] });
  return f;
}

test('manual active placement is one atomic single-asset Spot rebalance with zero unrelated wallet capital', async () => {
  for (const nativeSide of ['X', 'Y', null]) {
    const f = manualActiveFixture({ nativeSide });
    const adapter = await f.adapter();
    const plan = await adapter.buildActiveBinRebalance(f.manualArgs());
    assert.equal(plan.side, 'X'); assert.equal(plan.transactions.length, 1);
    assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
    assert.equal(plan.actualWalletXRaw, 0n); assert.equal(plan.actualWalletYRaw, 0n);
    assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 30_000_000n); assert.equal(plan.grossTargetYRaw, 0n);
    assert.ok(plan.withdrawnToWalletXRaw <= 1n, 'only fixed-point allocation rounding may remain for the selected asset');
    assert.equal(plan.withdrawnToWalletYRaw, 20_000_000n);
    assert.equal(plan.nativeDebitLamports, 0n);
    assert.equal(plan.claimsFees, false); assert.equal(f.calls.simulate[3], false);
    assert.deepEqual(plan.fundedBinIds, [99]); assert.equal(plan.expectedActiveBin, 99);
    assert.equal(plan.manualActiveRequestId, f.manualRequest.id); assert.equal(plan.manualActiveExpiresAtMs, f.manualRequest.expiresAtMs);
    assert.equal(plan.placement, 'active'); assert.equal(plan.allowsCompositionFee, true); assert.equal(plan.externalSwaps, false);
    assert.notEqual(plan.noSwap, true); assert.equal(plan.compositionFeeEstimate, null);
    assert.equal(plan.compositionFeeProtocolMaximum.maximumBasisPoints, 1100);
    assert.equal(plan.compositionFeeProtocolMaximum.maximumFeeRaw, '3300000');
    assert.equal(plan.validateSimulationPosition(f.positionAccount()), true);
    const params = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data).data.params;
    assert.equal(params.adds[0].favor_x_in_active_id, true); assert.equal(params.adds[0].min_delta_id, 0);
    assert.equal(params.adds[0].max_delta_id, 0); assert.equal(params.max_active_bin_slippage, 0);
  }
});

test('manual one-bin Y policy retains X in wallet and validates exact simulated funded liquidity', async () => {
  const f = manualActiveFixture({ nativeSide: 'Y' }); f.config.oneBinAssetPolicy = 'Y';
  const plan = await (await f.adapter()).buildActiveBinRebalance(f.manualArgs());
  assert.equal(plan.side, 'Y'); assert.equal(plan.grossTargetYRaw, 20_000_000n); assert.equal(plan.grossTargetXRaw, 0n);
  assert.equal(plan.unselectedWithdrawnXRaw, 30_000_000n);
  assert.equal(f.calls.simulate[4][0].favorXInActiveBin, false);
  assert.throws(() => plan.validateSimulationPosition(null), /Missing simulated/);
  f.simulatedPosition.liquidityShares[20] = new BN(1);
  assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /exactly one funded/);
  f.simulatedPosition.liquidityShares[19] = new BN(0);
  assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /exactly one funded/);
  f.simulatedPosition.liquidityShares[20] = new BN(0);
  assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /exactly one funded/);
  f.simulatedPosition.liquidityShares[19] = new BN(1);
  f.simulatedPosition.owner = Keypair.generate().publicKey;
  assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /another pool or wallet/);
});

test('manual adapter rejects mismatched or expired authorization, extra funded bins and weakened encoded bounds', async () => {
  const invalid = manualActiveFixture(); const adapter = await invalid.adapter();
  await assert.rejects(adapter.buildActiveBinRebalance({ ...invalid.manualArgs(), manualRequest: undefined }), /does not match/);
  await assert.rejects(adapter.buildActiveBinRebalance({ ...invalid.manualArgs(), width: 2 }), /exactly one/);
  await assert.rejects(adapter.buildActiveBinRebalance({ ...invalid.manualArgs(), manualRequest: { ...invalid.manualRequest, expiresAtMs: Date.now() - 1 } }), /expired/);
  for (const mutate of [p => { p.max_deposit_x_amount = new BN(1); }, p => { p.max_deposit_y_amount = new BN(1); },
    p => { p.max_active_bin_slippage = 1; }, p => { p.should_claim_reward = true; }, p => { p.should_claim_fee = true; },
    p => { p.adds[0].max_delta_id = 1; }, p => { p.adds[0].favor_x_in_active_id = false; }, p => { p.adds[0].x0 = new BN(1); },
    p => { p.min_withdraw_y_amount = new BN(0); }]) {
    const f = manualActiveFixture(); f.mutateParameters = mutate;
    await assert.rejects((await f.adapter()).buildActiveBinRebalance(f.manualArgs()), /Manual/);
  }
});

test('manual active placement independently reserves rent and accepts only threshold-eligible own fees', async () => {
  const f = manualActiveFixture({ nativeSide: 'Y', rentLamports: 10_000_000n, feeX: 123n, feeY: 10_000_001n });
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildActiveBinRebalance({ ...f.manualArgs(), nativeWalletLamports: 505_000_000n }), /rent, fees and protected reserve/);
  await assert.rejects(adapter.buildActiveBinRebalance({ ...f.manualArgs(), compoundFees: true }), /verified own LP fees/);
  const { getQPriceFromId } = require('@meteora-ag/dlmm');
  const valuation = { available: true, poolAddress: f.descriptor.address, tokenX: f.descriptor.tokenX, tokenY: f.descriptor.tokenY,
    activePriceQ64Raw: getQPriceFromId(new BN(99), new BN(4)).toString(), xUsdMicroPerRawQ64: 1n << 64n,
    yUsdMicroPerRawQ64: 1n << 64n, asOfMs: Date.now(), source: 'synthetic trusted test quote' };
  const plan = await adapter.buildActiveBinRebalance({ ...f.manualArgs(), compoundFees: true, usdValuation: valuation });
  assert.equal(plan.claimsFees, true); assert.equal(plan.claimedFeeXRaw, 123n); assert.equal(plan.claimedFeeYRaw, 10_000_001n);
  assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 30_000_123n); assert.equal(plan.withdrawnToWalletYRaw, 30_000_001n);
  assert.equal(f.calls.simulate[5][0].minBinId.toNumber(), 80);
  assert.equal(f.calls.simulate[5][0].maxBinId.toNumber(), 103);
  f.config.compoundThresholdUsdcMicro = undefined;
  await assert.rejects(adapter.buildActiveBinRebalance({ ...f.manualArgs(), compoundFees: true, usdValuation: valuation }), /Enabled USD fee threshold/);
});

test('manual placement refuses positive simulated wallet funding, external programs and oversized atomic setup', async () => {
  const funding = manualActiveFixture();
  const simulate = funding.pool.simulateRebalancePosition;
  funding.pool.simulateRebalancePosition = async (...args) => {
    const response = await simulate(...args); response.simulationResult.actualAmountYDeposited = new BN(1); return response;
  };
  await assert.rejects((await funding.adapter()).buildActiveBinRebalance(funding.manualArgs()), /unrelated wallet liquidity capital/);
  assert.equal(funding.calls.build, undefined);
  for (const [program, data, pattern] of [[Keypair.generate().publicKey, Buffer.alloc(0), /external swap/],
    [programId, Buffer.alloc(1500), /packet limit/]]) {
    const f = manualActiveFixture(); const build = f.pool.rebalancePosition;
    f.pool.rebalancePosition = async (...args) => ({ ...await build(...args), initBinArrayInstructions:
      [new TransactionInstruction({ programId: program, keys: [], data })] });
    await assert.rejects((await f.adapter()).buildActiveBinRebalance(f.manualArgs()), pattern);
  }
});

test('manual request must remain unexpired after the SDK finishes building', async () => {
  const f = manualActiveFixture(); const build = f.pool.rebalancePosition;
  f.pool.rebalancePosition = async (...args) => {
    const result = await build(...args); f.manualRequest.expiresAtMs = Date.now() - 1; return result;
  };
  await assert.rejects((await f.adapter()).buildActiveBinRebalance(f.manualArgs()), { code: 'MANUAL_ACTIVE_EXPIRED' });
});

function persistentArgs(f, width = 2) {
  return { ...f.request, position: f.position(), width,
    activeModeAuthorization: { id: '11111111-1111-4111-8111-111111111111', revision: 1, enabled: true, placement: 'active-range', updatedAtMs: Date.now(),
      owner: owner.toBase58(), poolAddress: f.descriptor.address, positionAddress: f.position().address,
      portfolioFingerprint: 'a'.repeat(64) } };
}

function transferFeeTlv() {
  const data = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE);
  data.writeUInt16LE(ExtensionType.TransferFeeConfig, 0); data.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
  TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default, withdrawWithheldAuthority: PublicKey.default,
    withheldAmount: 0n, olderTransferFee: { epoch: 10n, maximumFee: 1_000_000_000n, transferFeeBasisPoints: 100 },
    newerTransferFee: { epoch: 12n, maximumFee: 1_000_000_000n, transferFeeBasisPoints: 100 } }, data.subarray(4));
  return data;
}

function transferFeeFixture() {
  const f = manualActiveFixture({ nativeSide: 'X', token2022: true });
  f.pool.tokenY.mint.tlvData = transferFeeTlv();
  f.atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(new PublicKey(f.descriptor[`token${side}`]), owner,
    false, new PublicKey(f.descriptor[`program${side}`])));
  const baseline = 543_210n;
  f.tokenAccount = (amount = baseline, simulated = false, mint = f.descriptor.tokenY, withheld = 0n) => {
    const data = Buffer.alloc(182);
    AccountLayout.encode({ mint: new PublicKey(mint), owner, amount, delegateOption: 0, delegate: PublicKey.default,
      state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    data[165] = 2; data.writeUInt16LE(ExtensionType.ImmutableOwner, 166);
    data.writeUInt16LE(ExtensionType.TransferFeeAmount, 170); data.writeUInt16LE(8, 172); data.writeBigUInt64LE(withheld, 174);
    return { owner: simulated ? TOKEN_2022_PROGRAM_ID.toBase58() : TOKEN_2022_PROGRAM_ID,
      data: simulated ? [data.toString('base64'), 'base64'] : data };
  };
  f.connection.getMultipleAccountsInfo = async keys => keys.map(key => key.equals(f.atas[1]) ? f.tokenAccount() : {});
  f.connection.getEpochInfo = async () => ({ epoch: 12, slotsInEpoch: 432_000, slotIndex: 1000 });
  f.baseline = baseline;
  return f;
}

test('transfer-fee active and adjacent native plans preserve gross own-asset budgets and prove net wallet settlement', async () => {
  for (const placement of ['active', 'adjacent']) for (const width of [1, placement === 'active' ? 2 : 3]) {
    const f = transferFeeFixture(), adapter = await f.adapter();
    const plan = placement === 'active' ? await adapter.buildActiveRangeRebalance(persistentArgs(f, width))
      : await adapter.buildFundedRebalance({ ...f.request, position: f.position(), width });
    assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
    assert.equal(plan.actualWalletXRaw, 0n); assert.equal(plan.actualWalletYRaw, 0n);
    const depositedX = placement === 'active' ? plan.grossTargetXRaw : BigInt(f.calls.response.simulationResult.amountXDeposited.toString());
    const depositedY = placement === 'active' ? plan.grossTargetYRaw : BigInt(f.calls.response.simulationResult.amountYDeposited.toString());
    assert.equal(depositedX + plan.withdrawnToWalletXRaw, 30_000_000n);
    assert.equal(depositedY + plan.withdrawnToWalletYRaw, 20_000_000n);
    assert.deepEqual(plan.expectedSimulationTokenAccounts, [f.atas[1].toBase58()]);
    assert.equal(plan.expectedSimulationPosition.address, f.position().address);
    const settlement = plan.transferFeeSettlements.Y;
    const expectedTax = (plan.withdrawnToWalletYRaw * 100n + 9999n) / 10000n;
    assert.equal(settlement.grossAmountRaw, plan.withdrawnToWalletYRaw);
    assert.equal(settlement.transferFeeRaw, expectedTax);
    assert.equal(plan.netWithdrawnToWalletYRaw, plan.withdrawnToWalletYRaw - expectedTax);
    assert.equal(plan.netWithdrawnToWalletXRaw, plan.withdrawnToWalletXRaw);
    assert.equal(plan.validateSimulationTokenAccounts([f.tokenAccount(f.baseline + plan.netWithdrawnToWalletYRaw, true)]), true);
    assert.equal(plan.validateSimulationTokenAccounts([f.tokenAccount(f.baseline + plan.netWithdrawnToWalletYRaw - 1n, true, f.descriptor.tokenY, 99_000_000n)]), false,
      'withheld tokens cannot satisfy a spendable-wallet receipt proof');
    assert.equal(plan.validateSimulationTokenAccounts([null]), false);
    assert.throws(() => plan.validateSimulationTokenAccounts([f.tokenAccount(f.baseline + plan.netWithdrawnToWalletYRaw, true,
      Keypair.generate().publicKey.toBase58())]), /identity or state/);
    f.simulatedPosition.liquidityShares = Array.from({ length: 70 }, (_, index) => new BN(plan.fundedBinIds.includes(80 + index) ? 1 : 0));
    assert.equal(plan.validateSimulationPosition(f.positionAccount()), true);
    f.simulatedPosition.liquidityShares[0] = new BN(1);
    if (placement === 'active') assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /exactly the authorized/);
    else assert.equal(plan.validateSimulationPosition(f.positionAccount()), false);
    const encoded = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data).data.params;
    assert.equal(encoded.max_deposit_x_amount.toString(), '0'); assert.equal(encoded.max_deposit_y_amount.toString(), '0');
    assert.equal(encoded.min_withdraw_x_amount.toString(), String(plan.netWithdrawnToWalletXRaw));
    assert.equal(encoded.min_withdraw_y_amount.toString(), String(plan.netWithdrawnToWalletYRaw));
    if (width === 1) {
      assert.equal(plan.withdrawnToWalletYRaw, 20_000_000n);
      assert.equal(plan.netWithdrawnToWalletYRaw, 19_800_000n);
    }
  }
});

test('transfer-fee pools reject optional wallet-funded deposits before SDK simulation or building', async () => {
  const f = transferFeeFixture(); delete f.config.walletFundingLimit;
  await assert.rejects((await f.adapter()).buildFundedRebalance({ ...f.request, position: f.position() }), /external wallet deposits are disabled/);
  assert.equal(f.calls.simulations.length, 0); assert.equal(f.calls.build, undefined);
});

test('persistent active mode defaults to two bins, deposits both own assets and preserves all three native-SOL layouts', async () => {
  for (const nativeSide of ['X', 'Y', null]) {
    const f = manualActiveFixture({ nativeSide }); const args = persistentArgs(f); delete args.width;
    const plan = await (await f.adapter()).buildActiveRangeRebalance(args);
    assert.equal(plan.activeFollow, true); assert.equal(plan.manualActive, undefined);
    assert.equal(plan.placement, 'active-range'); assert.equal(plan.activeModeId, args.activeModeAuthorization.id);
    assert.equal(plan.activeModeRevision, 1); assert.equal(plan.activeModePortfolioFingerprint, 'a'.repeat(64));
    assert.equal(plan.transactions.length, 1); assert.equal(plan.side, 'BOTH'); assert.deepEqual(plan.fundedBinIds, [98, 99]);
    assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n); assert.equal(plan.nativeDebitLamports, 0n);
    assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 30_000_000n);
    assert.equal(plan.grossTargetYRaw + plan.withdrawnToWalletYRaw, 20_000_000n);
    assert.ok(plan.grossTargetXRaw > 0n && plan.grossTargetYRaw > 0n);
    assert.equal(plan.unselectedWithdrawnXRaw, 0n); assert.equal(plan.unselectedWithdrawnYRaw, 0n);
    const params = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data).data.params;
    assert.equal(params.adds.length, 2); assert.equal(params.adds[0].min_delta_id, -1); assert.equal(params.adds[0].max_delta_id, -1);
    assert.equal(params.adds[1].min_delta_id, 0); assert.equal(params.adds[1].max_delta_id, 0); assert.equal(params.adds[1].favor_x_in_active_id, true);
    assert.equal(params.max_deposit_x_amount.toString(), '0'); assert.equal(params.max_deposit_y_amount.toString(), '0');
    f.simulatedPosition.liquidityShares[18] = new BN(1);
    assert.equal(plan.validateSimulationPosition(f.positionAccount()), true);
    f.simulatedPosition.liquidityShares[23] = new BN(1);
    assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /exactly the authorized funded active range/);
  }
});

test('persistent active SDK plans respect widths one through five and assign the active bin to the larger asset', async () => {
  for (const width of [1, 2, 3, 4, 5]) for (const dominant of ['X', 'Y']) {
    const f = manualActiveFixture();
    if (dominant === 'Y') { f.data.totalYAmount = '60000000'; f.data.positionBinData.find(bin => bin.binId === 101).positionYAmount = '60000000'; }
    const plan = await (await f.adapter()).buildActiveRangeRebalance(persistentArgs(f, width));
    assert.equal(plan.fundedBinIds.length, width); assert.equal(plan.maxBinId - plan.minBinId + 1, width);
    assert.ok(plan.fundedBinIds.includes(99)); assert.equal(plan.compositionFeeProtocolMaximum.asset, dominant);
    assert.equal(plan.side, width === 1 ? dominant : 'BOTH');
    const params = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data).data.params;
    const activeAdd = params.adds.find(add => add.min_delta_id <= 0 && add.max_delta_id >= 0);
    assert.equal(activeAdd.favor_x_in_active_id, dominant === 'X');
    f.simulatedPosition.liquidityShares = Array.from({ length: 70 }, (_, index) => new BN(plan.fundedBinIds.includes(80 + index) ? 1 : 0));
    assert.equal(plan.validateSimulationPosition(f.positionAccount()), true);
  }
});

function wideFixture() {
  const f = manualActiveFixture();
  f.config.manageExistingOnly = true;
  const sdk = require('@meteora-ag/dlmm'), { AddressLookupTableProgram } = require('@solana/web3.js');
  const lookup = new PublicKey(sdk.ALT_ADDRESS['mainnet-beta']);
  const data = Buffer.alloc(56 + 32 * 3); data.writeUInt32LE(1); data.writeBigUInt64LE((1n << 64n) - 1n, 4);
  [new PublicKey(POOL.tokenX), sdk.MEMO_PROGRAM_ID, PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], programId)[0]]
    .forEach((key, index) => key.toBuffer().copy(data, 56 + index * 32));
  f.connection.getAccountInfo = async address => {
    assert(address.equals(lookup)); return { owner: AddressLookupTableProgram.programId, data, executable: false };
  };
  // Base position data has70 fixed entries; additional entries use the real
  // installed SDK type coder and extended-position byte layout.
  f.pool.program.coder.types = sdk.createProgram(f.connection).coder.types;
  f.pool.program.coder.accounts.decode = name => name === 'positionV2'
    ? { ...f.simulatedPosition, liquidityShares: f.simulatedPosition.liquidityShares.slice(0, 70), feeInfos: [], rewardInfos: [] }
    : f.pool.lbPair;
  f.positionAccount = () => {
    const count = Math.max(0, f.simulatedPosition.upperBinId - f.simulatedPosition.lowerBinId + 1 - 70);
    const bytes = Buffer.alloc(8 + Number(sdk.POSITION_MIN_SIZE) + count * sdk.POSITION_BIN_DATA_SIZE);
    Buffer.from(sdk.getAccountDiscriminator('positionV2')).copy(bytes);
    for (let i = 0; i < count; i++) f.simulatedPosition.liquidityShares[70 + i].toArrayLike(Buffer, 'le', 16)
      .copy(bytes, 8 + Number(sdk.POSITION_MIN_SIZE) + i * sdk.POSITION_BIN_DATA_SIZE);
    return { owner: programId.toBase58(), data: [bytes.toString('base64'), 'base64'] };
  };
  f.setSimulatedLayout = plan => {
    const lower = Math.min(80, plan.minBinId), upper = Math.max(103, plan.maxBinId);
    f.simulatedPosition.lowerBinId = lower; f.simulatedPosition.upperBinId = upper;
    f.simulatedPosition.liquidityShares = Array.from({ length: upper - lower + 1 }, (_, i) => new BN(plan.fundedBinIds.includes(lower + i) ? 1 : 0));
  };
  return f;
}

test('normal active mode supports every wide selected width with one native stage and an exact funded-LP proof', async () => {
  for (const width of NORMAL_BIN_WIDTHS.filter(width => width > 5)) {
    const f = wideFixture(), plan = await (await f.adapter()).buildActiveRangeRebalance(persistentArgs(f, width));
    assert.equal(plan.transactions.length, 1); assert.equal(plan.addressLookupTables.length, 1);
    assert.equal(plan.placement, 'active-range'); assert.equal(plan.edgeFollow, undefined); assert.equal(plan.conversionStages, undefined);
    assert.equal(plan.externalSwaps, false); assert.equal(plan.fundedBinIds.length, width); assert(plan.fundedBinIds.includes(99));
    assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.actualWalletYRaw, 0n); assert.equal(plan.nativeDebitLamports, 0n);
    const params = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data).data.params;
    assert.equal(params.adds.length, 2); assert.equal(params.removes.length, 1);
    assert.equal(params.max_deposit_x_amount.toString(), '0'); assert.equal(params.max_deposit_y_amount.toString(), '0');
    f.setSimulatedLayout(plan); assert.equal(plan.validateSimulationPosition(f.positionAccount()), true);
    f.simulatedPosition.liquidityShares[plan.minBinId - f.simulatedPosition.lowerBinId] = new BN(0);
    assert.throws(() => plan.validateSimulationPosition(f.positionAccount()), /exactly the authorized/);
  }
});

test('wide one-sided normal active mode stays one-sided and includes active without a forced centered conversion stage', async () => {
  for (const side of ['X', 'Y']) {
    const f = wideFixture();
    f.data[side === 'X' ? 'totalYAmount' : 'totalXAmount'] = '0';
    for (const bin of f.data.positionBinData) bin[side === 'X' ? 'positionYAmount' : 'positionXAmount'] = '0';
    const plan = await (await f.adapter()).buildActiveRangeRebalance(persistentArgs(f, 100));
    assert.equal(plan.side, side); assert.equal(plan.fundedBinIds.length, 100); assert(plan.fundedBinIds.includes(99));
    assert.equal(plan.conversionStages, undefined); assert.equal(plan.transactions.length, 1);
    const params = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data).data.params;
    assert.equal(params.adds.length, 1);
    assert.equal(side === 'X' ? plan.minBinId : plan.maxBinId, 99);
  }
});

test('wide adjacent mode remains inactive, uses both own assets, and merges setup and core into one guarded v0 plan', async () => {
  for (const width of [10, 15, 20, 55, 100]) {
    const f = wideFixture(), original = f.pool.rebalancePosition;
    f.pool.rebalancePosition = async (...args) => {
      const built = await original(...args);
      built.initBinArrayInstructions = [new TransactionInstruction({ programId, keys: [],
        data: f.pool.program.coder.instruction.encode('initialize_bin_array', { index: new BN(0) }) })];
      return built;
    };
    const plan = await (await f.adapter()).buildFundedRebalance({ ...f.request, position: f.position(), width });
    assert.equal(plan.transactions.length, 1); assert.equal(plan.transactions[0].instructions.length, 2);
    assert.equal(plan.addressLookupTables.length, 1); assert.equal(plan.externalSwaps, false); assert.equal(plan.noSwap, true);
    assert.equal(plan.fundedBinIds.length, width); assert.equal(plan.fundedBinIds.includes(99), false);
    assert.equal(plan.side, 'BOTH'); assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
    assert.equal(plan.actualWalletXRaw, 0n); assert.equal(plan.actualWalletYRaw, 0n); assert.equal(plan.nativeDebitLamports, 0n);
    assert.equal(plan.transactionFeeBudgetLamports, f.config.maxTxFeeLamports);
    f.setSimulatedLayout(plan); assert.equal(plan.validateSimulationPosition(f.positionAccount()), true);
    f.simulatedPosition.liquidityShares[99 - f.simulatedPosition.lowerBinId] = new BN(1);
    assert.equal(plan.validateSimulationPosition(f.positionAccount()), false);
  }
});

test('wide normal adapters reject missing capital-isolation permissions, invalid widths and invalid lookup-table owner', async () => {
  for (const field of ['manageExistingOnly', 'walletFundingLimit', 'twoSided']) for (const active of [true, false]) {
    const f = wideFixture(); delete f.config[field]; const adapter = await f.adapter();
    await assert.rejects(active ? adapter.buildActiveRangeRebalance(persistentArgs(f, 20))
      : adapter.buildFundedRebalance({ ...f.request, position: f.position(), width: 20 }), /positions-only|two-sided/);
    assert.equal(f.calls.simulations.length, 0);
  }
  for (const width of [0, 6, 9, 11, 99, 101, NaN]) {
    const f = wideFixture(), adapter = await f.adapter();
    await assert.rejects(adapter.buildActiveRangeRebalance(persistentArgs(f, width)), /width/);
    assert.equal(f.calls.simulations.length, 0);
  }
  const f = wideFixture(); f.connection.getAccountInfo = async () => ({ owner: programId });
  await assert.rejects((await f.adapter()).buildActiveRangeRebalance(persistentArgs(f, 20)), /lookup table/);
  const external = wideFixture(), original = external.pool.rebalancePosition;
  external.pool.rebalancePosition = async (...args) => ({ ...(await original(...args)),
    initBinArrayInstructions: [new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.alloc(0) })] });
  await assert.rejects((await external.adapter()).buildFundedRebalance({ ...external.request, position: external.position(), width: 20 }), /external swap|unrelated program/);
});

test('persistent active mode rejects disabled, foreign or malformed authorization and encoded segment overlap', async () => {
  const f = manualActiveFixture(); const adapter = await f.adapter(); const args = persistentArgs(f);
  for (const patch of [{ enabled: false }, { owner: Keypair.generate().publicKey.toBase58() }, { revision: 0 },
    { placement: 'active' }, { portfolioFingerprint: '' }, { positionAddress: Keypair.generate().publicKey.toBase58() }]) {
    await assert.rejects(adapter.buildActiveRangeRebalance({ ...args, activeModeAuthorization: { ...args.activeModeAuthorization, ...patch } }), /authorization/);
  }
  f.mutateParameters = params => { params.adds[0].max_delta_id = 0; };
  await assert.rejects(adapter.buildActiveRangeRebalance(args), /authorized active-range segment/);
});

test('positions-only independently forbids every wallet deposit for SOL on X, SOL on Y and neither side', async () => {
  for (const nativeSide of ['X', 'Y', null]) {
    const f = genericFundingFixture({ nativeSide, rentLamports: 50_000_000n });
    f.config.walletFundingLimit = 'positions_only';
    const adapter = await f.adapter();
    // Deliberately omit caller caps: the production policy must enforce zero itself.
    const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
    assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
    assert.equal(plan.actualWalletXRaw, 0n); assert.equal(plan.actualWalletYRaw, 0n);
    assert.equal(plan.nativeDebitLamports, 0n); assert.equal(plan.grossTargetXRaw, 30_000_000n);
    assert.equal(plan.grossTargetYRaw, 0n); assert.equal(plan.claimsFees, false);
    await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request,
      nativeWalletLamports: 501_000_000n }), /costs and reserve/);
  }
});

test('positions-only legacy default adapter cannot create or close, but may recycle its own eligible fees', async () => {
  const f = walletFundingFixture({ feeX: 10_000_001n, feeY: 10_000_001n });
  f.config.walletFundingLimit = 'positions_only';
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildCreate({ side: 'SOL', minBinId: 100, maxBinId: 102, amountRaw: 1n }), /Positions-only/);
  await assert.rejects(adapter.buildClose({ position: f.position() }), /Positions-only/);
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, compoundFees: true });
  assert.equal(plan.claimedFeeYRaw, 10_000_001n); assert.equal(plan.grossTargetYRaw, 10_000_001n);
  assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
});

test('explicit native funding cap is honored independently from the real gas balance', async () => {
  const f = genericFundingFixture({ nativeSide: 'Y' });
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, maxNativeDepositLamports: 0n });
  assert.equal(plan.authorizedWalletYRaw, 0n); assert.equal(plan.nativeDebitLamports, 0n);
  assert.equal(plan.authorizedWalletXRaw, f.request.walletXRaw);
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request, maxNativeDepositLamports: -1n }), /nonnegative BigInt/);
});

test('a pair without SOL deploys both ATA balances while reserving native SOL independently', async () => {
  const f = genericFundingFixture({ rentLamports: 50_000_000n });
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, nativeWalletLamports: 600_000_000n });
  assert.equal(plan.side, 'BOTH');
  assert.equal(plan.nativeSolSide, null);
  assert.equal(plan.nativeDebitLamports, 0n);
  assert.equal(plan.authorizedWalletXRaw, f.request.walletXRaw);
  assert.equal(plan.authorizedWalletYRaw, f.request.walletYRaw);
  assert.deepEqual(plan.deposits.map(deposit => deposit.side), ['Y', 'X']);
  assert.equal(plan.fundedBinIds.includes(plan.expectedActiveBin), false);
  assert.equal(plan.usdValuation.available, false);
  assert.equal(plan.feeQuoteUsdMicro, null);
  assert.equal(plan.claimsFees, false);
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request,
    nativeWalletLamports: 501_000_000n }), /costs and reserve/);
});

test('reversed SOL-on-Y pair reduces only Y funding for rent, reserve and fees', async () => {
  const f = genericFundingFixture({ nativeSide: 'Y', rentLamports: 50_000_000n });
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  assert.equal(plan.nativeSolSide, 'Y');
  assert.equal(plan.authorizedWalletXRaw, f.request.walletXRaw);
  assert.equal(plan.authorizedWalletYRaw, 1_439_900_000n);
  assert.equal(plan.nativeDebitLamports, plan.actualWalletYRaw);
  assert.ok(f.request.nativeWalletLamports - plan.nativeDebitLamports - plan.estimatedRentLamports - plan.transactionFeeBudgetLamports >= 500_000_000n);
  assert.equal(f.calls.simulations.length, 2);
  assert.equal(plan.claimsFees, false);
});

test('generic SOL-on-X funding rejects wrapped-token double counting and excludes native reserve', async () => {
  const f = genericFundingFixture({ nativeSide: 'X' });
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  assert.equal(plan.authorizedWalletXRaw, 1_489_900_000n);
  assert.equal(plan.nativeDebitLamports, plan.actualWalletXRaw);
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request, walletXRaw: 1n }), /Unwrap/);
});

test('Token-2022 associated accounts use their token program and ImmutableOwner rent size', async () => {
  const f = genericFundingFixture({ token2022: true });
  const sizes = [];
  let ataKeys;
  f.connection.getMultipleAccountsInfo = async keys => { ataKeys = keys; return [null, null]; };
  f.connection.getMinimumBalanceForRentExemption = async size => { sizes.push(size); return size * 1000; };
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  assert.deepEqual(sizes.sort((a, b) => a - b), [165, 170]);
  assert.equal(plan.estimatedRentLamports, 335_000n);
  const { getAssociatedTokenAddressSync } = require('@solana/spl-token');
  assert.equal(ataKeys[1].toBase58(), getAssociatedTokenAddressSync(new PublicKey(f.descriptor.tokenY), owner, false, TOKEN_2022_PROGRAM_ID).toBase58());
});

test('unknown, stale and wrong-pool USD quotes never authorize generic fee claims', async () => {
  const f = genericFundingFixture({ nativeSide: 'X', feeX: 100_000_000n });
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request, compoundFees: true }), /verified valuation/);
  const { getQPriceFromId } = require('@meteora-ag/dlmm');
  const valuation = { available: true, poolAddress: f.descriptor.address, tokenX: f.descriptor.tokenX, tokenY: f.descriptor.tokenY,
    activePriceQ64Raw: getQPriceFromId(new BN(99), new BN(4)).toString(), xUsdMicroPerRawQ64: 1n << 64n,
    yUsdMicroPerRawQ64: 1n << 64n, asOfMs: Date.now(), source: 'synthetic trusted test quote' };
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request, compoundFees: true,
    usdValuation: { ...valuation, poolAddress: Keypair.generate().publicKey.toBase58() } }), /another pool/);
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request, compoundFees: true,
    usdValuation: { ...valuation, asOfMs: Date.now() - 30001 } }), /fresh/);
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, compoundFees: true, usdValuation: valuation });
  assert.equal(plan.claimsFees, true);
  assert.equal(plan.claimedFeeXRaw, 100_000_000n);
  assert.equal(plan.claimedFeeYRaw, 456n);
  assert.equal(plan.feeQuoteUsdMicro, 100_000_456n);
});

test('other-token USD value cannot authorize a claim without SOL fees strictly over ten USD', async () => {
  for (const nativeSide of [null, 'X', 'Y']) {
    const f = genericFundingFixture({ nativeSide,
      feeX: nativeSide === 'X' ? 10_000_000n : 100_000_000n,
      feeY: nativeSide === 'Y' ? 10_000_000n : 100_000_000n });
    const adapter = await f.adapter();
    const { getQPriceFromId } = require('@meteora-ag/dlmm');
    const usdValuation = { available: true, poolAddress: f.descriptor.address,
      tokenX: f.descriptor.tokenX, tokenY: f.descriptor.tokenY,
      activePriceQ64Raw: getQPriceFromId(new BN(99), new BN(4)).toString(),
      xUsdMicroPerRawQ64: 1n << 64n, yUsdMicroPerRawQ64: 1n << 64n,
      asOfMs: Date.now(), source: 'synthetic trusted test quote' };
    await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request,
      compoundFees: true, usdValuation }), /must exceed/);
    assert.equal(f.calls.simulations.length, 0);
  }
});

test('custom-pool adapters cannot create or close a position', async () => {
  const f = genericFundingFixture();
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildCreate({ side: 'X', minBinId: 100, maxBinId: 102, amountRaw: 10n }), /manually created/);
  await assert.rejects(adapter.buildClose({ position: f.position() }), /cannot be automatically closed/);
});

test('canonical tracked refresh uses the fresh batch reader without redundant SDK reads and preserves missing/error distinctions', async () => {
  const f = genericFundingFixture({ nativeSide: 'Y' });
  const tracked = Keypair.generate().publicKey;
  const noRedundantRead = () => { throw new Error('The batch reader already supplies this state.'); };
  f.pool.refetchStates = noRedundantRead; f.pool.getPosition = noRedundantRead;
  f.pool.getPositionsByUserAndLbPair = noRedundantRead;
  f.connection.getMultipleAccountsInfo = noRedundantRead; f.connection.getAccountInfo = noRedundantRead;
  const sdkPosition = { ...f.position().sdkPosition, publicKey: tracked };
  const verifiedMints = { X: f.pool.tokenX.mint, Y: f.pool.tokenY.mint };
  let result = { sdkPosition, verifiedMints, slot: 123 }, calls = 0, failure = null;
  const trackedSnapshotReader = async args => {
    calls++;
    assert.equal(args.connection, f.connection); assert.equal(args.pool, f.pool);
    assert.equal(args.descriptor.address, f.descriptor.address); assert.equal(args.owner.toBase58(), owner.toBase58());
    assert.equal(args.positionAddress, tracked);
    if (failure) throw failure;
    f.pool.lbPair.activeId = 100;
    return result;
  };
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, config: f.config, poolClient: f.pool, trackedSnapshotReader });
  const snapshot = await adapter.refresh({ positionAddress: tracked });
  assert.equal(calls, 1); assert.equal(snapshot.activeBin, 100);
  assert.equal(snapshot.poolAddress, f.descriptor.address);
  assert.equal(snapshot.nativeSolSide, 'Y');
  assert.equal(snapshot.priceUsdc, undefined);
  assert.equal(snapshot.positions[0].address, tracked.toBase58());
  result = { sdkPosition: null, verifiedMints, slot: 124 };
  assert.deepEqual((await adapter.refresh({ positionAddress: tracked })).positions, []);
  failure = new Error('synthetic network unavailable');
  await assert.rejects(adapter.refresh({ positionAddress: tracked }), error => error === failure);
  failure = null;
  for (const malformed of [{ verifiedMints }, { sdkPosition: undefined, verifiedMints }, { sdkPosition, verifiedMints: {} },
    { sdkPosition: { ...sdkPosition, publicKey: Keypair.generate().publicKey }, verifiedMints }]) {
    result = malformed;
    await assert.rejects(adapter.refresh({ positionAddress: tracked }), /incomplete or mismatched/);
  }
});

test('wallet-funded mode deploys both assets into exactly three inactive bins and leaves fees unclaimed', async () => {
  const f = walletFundingFixture();
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  assert.equal(plan.fundingMode, 'wallet');
  assert.equal(plan.side, 'BOTH');
  assert.deepEqual(plan.fundedBinIds, [98, 100, 101]);
  assert.equal(plan.fundedBinIds.includes(99), false);
  assert.equal(plan.positionAddress, f.position().address);
  assert.equal(plan.authorizedWalletXRaw, 1_489_900_000n);
  assert.equal(plan.authorizedWalletYRaw, 20_000_000n);
  assert.ok(plan.actualWalletXRaw <= plan.authorizedWalletXRaw);
  assert.ok(plan.actualWalletYRaw <= plan.authorizedWalletYRaw);
  assert.equal(plan.claimedFeeXRaw, 0n);
  assert.equal(plan.claimedFeeYRaw, 0n);
  assert.equal(plan.claimsFees, false);
  assert.equal(plan.noSwap, true);
  assert.deepEqual(f.calls.response.rebalancePosition.totalFeeAmounts().map(amount => amount.toString()), ['123', '456']);
  assert.equal(f.calls.response.rebalancePosition.lowerBinId.toNumber(), 80);
});

test('wallet-funded mode recalculates SOL allocation after actual SDK rent and ATA cost quotes', async () => {
  const f = walletFundingFixture({ rentLamports: 50_000_000n });
  let accountReads = 0;
  let rentReads = 0;
  f.connection.getMultipleAccountsInfo = async () => { accountReads++; return [null, null]; };
  f.connection.getMinimumBalanceForRentExemption = async () => { rentReads++; return 2_039_280; };
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  assert.equal(f.calls.simulations.length, 2);
  assert.equal(accountReads, 1, 'the budget passes must share one fresh ATA presence check');
  assert.equal(rentReads, 1, 'the missing-ATA rent quote must be fetched once per build');
  assert.equal(plan.estimatedRentLamports, 54_078_560n);
  assert.equal(plan.authorizedWalletXRaw, 1_435_821_440n);
  assert.ok(f.request.walletNativeLamports - plan.actualWalletXRaw - plan.estimatedRentLamports - plan.transactionFeeBudgetLamports >= 510_000_000n);
});

test('maintenance can spend the soft fee runway after the first all-wallet allocation', async () => {
  const f = walletFundingFixture();
  const adapter = await f.adapter();
  const first = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  const afterFirst = f.calls.response.rebalancePosition;
  const remainingNative = f.request.walletNativeLamports - first.actualWalletXRaw - 55_000n;
  assert.ok(remainingNative < 500_000_000n + 10_000_000n + 100_000n);
  f.data.lowerBinId = afterFirst.lowerBinId.toNumber();
  f.data.upperBinId = afterFirst.upperBinId.toNumber();
  const [newX, newY] = afterFirst.totalAmounts();
  f.data.totalXAmount = newX.toString();
  f.data.totalYAmount = newY.toString();
  f.data.positionBinData = afterFirst.rebalancePositionBinData.map(bin => ({
    binId: bin.binId, price: bin.price, pricePerToken: bin.pricePerToken,
    positionLiquidity: bin.amountX.gtn(0) || bin.amountY.gtn(0) ? '100' : '0',
    positionXAmount: bin.amountX.toString(), positionYAmount: bin.amountY.toString(),
    positionFeeXAmount: bin.claimableFeeXAmount.toString(), positionFeeYAmount: bin.claimableFeeYAmount.toString(),
    positionRewardAmount: bin.claimableRewardAmount.map(value => value.toString()),
  }));
  const second = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, walletNativeLamports: remainingNative, walletUsdcRaw: 0n });
  assert.equal(second.authorizedWalletXRaw, 0n);
  assert.equal(second.actualWalletXRaw, 0n);
  assert.ok(remainingNative - second.transactionFeeBudgetLamports >= 500_000_000n);
  assert.equal(second.claimsFees, false);
  assert.equal(second.side, 'BOTH');
});

test('maintenance still budgets temporary token-account rent before spending the soft runway', async () => {
  const f = walletFundingFixture();
  f.connection.getMultipleAccountsInfo = async () => [null, {}];
  const adapter = await f.adapter();
  const maintenance = { position: f.position(), ...f.request, walletNativeLamports: 510_045_000n, walletUsdcRaw: 0n };
  const plan = await adapter.buildFundedRebalance(maintenance);
  assert.equal(plan.authorizedWalletXRaw, 0n);
  assert.equal(plan.estimatedRentLamports, 2_039_280n);
  assert.ok(maintenance.walletNativeLamports - plan.estimatedRentLamports - plan.transactionFeeBudgetLamports >= 500_000_000n);
  f.calls.build = undefined;
  await assert.rejects(adapter.buildFundedRebalance({ ...maintenance, walletNativeLamports: 501_000_000n }), /costs and reserve/);
  assert.equal(f.calls.build, undefined, 'insufficient temporary-rent runway must stop before final transaction construction');
});

test('four-bin wallet mode funds exactly two bins per asset and still excludes the active gap', async () => {
  const f = walletFundingFixture();
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, width: 4 });
  assert.deepEqual(plan.fundedBinIds, [97, 98, 100, 101]);
  assert.equal(plan.maxBinId - plan.minBinId + 1, 5);
  assert.equal(plan.side, 'BOTH');
});

test('wallet-funded SDK plans support one, two, and five funded bins without allocating the active bin', async () => {
  for (const [width, funded] of [[1, [100]], [2, [98, 100]], [5, [97, 98, 100, 101, 102]]]) {
    const f = walletFundingFixture();
    const adapter = await f.adapter();
    const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, width });
    assert.deepEqual(plan.fundedBinIds, funded);
    assert.equal(plan.fundedBinIds.length, width);
    assert.equal(plan.fundedBinIds.includes(99), false);
    assert.equal(plan.side, width === 1 ? 'SOL' : 'BOTH');
    assert.equal(plan.noSwap, true);
    if (width === 1) {
      assert.equal(plan.authorizedWalletYRaw, 0n);
      assert.equal(plan.actualWalletYRaw, 0n);
      assert.equal(plan.grossTargetYRaw, 0n);
      assert.equal(plan.grossAvailableYRaw, f.request.walletUsdcRaw);
    }
  }
});

test('five-bin SDK plan keeps a one-micro USDC balance active with a four-SOL/one-USDC split', async () => {
  const f = walletFundingFixture();
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, width: 5, walletUsdcRaw: 1n });
  assert.deepEqual(plan.fundedBinIds, [98, 100, 101, 102, 103]);
  assert.equal(plan.side, 'BOTH');
  assert.equal(plan.authorizedWalletYRaw, 1n);
  assert.equal(plan.actualWalletYRaw, 1n);
  assert.equal(plan.grossTargetYRaw, 1n);
  assert.equal(plan.deposits.find(deposit => deposit.side === 'SOL').maxBinId - plan.deposits.find(deposit => deposit.side === 'SOL').minBinId + 1, 4);
  assert.equal(f.calls.response.rebalancePosition.rebalancePositionBinData.find(bin => bin.binId === 98).amountY.toString(), '1');
  assert.equal(plan.noSwap, true);
});

test('one-bin fixed USDC policy withdraws unselected SOL principal and leaves wallet SOL undeployed', async () => {
  const f = walletFundingFixture();
  f.config.oneBinAssetPolicy = 'USDC';
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, width: 1 });
  assert.deepEqual(plan.fundedBinIds, [98]);
  assert.equal(plan.side, 'USDC');
  assert.equal(plan.authorizedWalletXRaw, 0n);
  assert.equal(plan.actualWalletXRaw, 0n);
  assert.equal(plan.grossTargetXRaw, 0n);
  assert.equal(plan.unselectedWithdrawnXRaw, 30_000_000n);
  assert.equal(plan.claimedFeeXRaw, 0n);
  assert.equal(plan.claimedFeeYRaw, 0n);
  assert.deepEqual(f.calls.response.rebalancePosition.totalFeeAmounts().map(value => value.toString()), ['123', '456']);
});

test('one-bin compounding retains unselected principal and claimed fees in their original wallet asset', async () => {
  const f = walletFundingFixture({ feeX: 10_000_001n, feeY: 10_000_001n });
  f.config.oneBinAssetPolicy = 'SOL';
  f.data.totalXAmount = '20000000';
  f.data.totalYAmount = '9000000';
  for (const bin of f.data.positionBinData) {
    bin.positionXAmount = [101, 102].includes(bin.binId) ? '10000000' : '0';
    bin.positionYAmount = bin.binId === 98 ? '9000000' : '0';
    bin.positionLiquidity = [98, 101, 102].includes(bin.binId) ? '100' : '0';
  }
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, width: 1, compoundFees: true });
  assert.deepEqual(plan.fundedBinIds, [100]);
  assert.equal(plan.side, 'SOL');
  assert.equal(plan.claimsFees, true);
  assert.equal(plan.claimedFeeXRaw, 10_000_001n);
  assert.equal(plan.claimedFeeYRaw, 10_000_001n);
  assert.equal(plan.grossTargetYRaw, 0n);
  assert.equal(plan.authorizedWalletYRaw, 0n);
  assert.equal(plan.actualWalletYRaw, 0n);
  assert.equal(plan.unselectedWithdrawnYRaw, 19_000_001n);
  assert.equal(plan.noSwap, true);
  assert.deepEqual(f.calls.response.rebalancePosition.totalFeeAmounts().map(value => value.toString()), ['0', '0']);
});

test('one-bin larger policy preserves both original wallet budgets when rent changes the selected asset', async () => {
  const f = walletFundingFixture({ rentLamports: 2_000_000n });
  const { getQPriceFromId } = require('@meteora-ag/dlmm');
  const price = BigInt(getQPriceFromId(new BN(99), new BN(4)).toString());
  const q64 = 1n << 64n;
  const initiallyLargerSol = (100_001_000n * q64 + price - 1n) / price;
  const walletNativeLamports = 500_000_000n + 10_000_000n + 100_000n + initiallyLargerSol - 30_000_000n;
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, width: 1,
    walletNativeLamports, walletUsdcRaw: 100_000_000n });
  assert.equal(f.calls.simulations.length, 2);
  assert.equal(f.calls.simulations[0][4][0].minDeltaId.toNumber(), 1);
  assert.equal(f.calls.simulations[1][4][0].maxDeltaId.toNumber(), -1);
  assert.equal(plan.side, 'USDC');
  assert.equal(plan.authorizedWalletXRaw, 0n);
  assert.equal(plan.authorizedWalletYRaw, 100_000_000n);
  assert.equal(plan.actualWalletYRaw, 100_000_000n);
  assert.equal(plan.unselectedWithdrawnXRaw, 30_000_000n);
});

test('fixed one-bin policy fails closed when its chosen asset is unavailable', async () => {
  const f = walletFundingFixture();
  f.config.oneBinAssetPolicy = 'USDC';
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request, width: 1, walletUsdcRaw: 0n }), { code: 'INSUFFICIENT_BIN_FUNDING' });
  assert.equal(f.calls.simulations.length, 0);
});

test('SOL-fee compounding is strictly above ten USD and covers historical fee-only bins atomically', async () => {
  const { getQPriceFromId } = require('@meteora-ag/dlmm');
  const q64 = 1n << 64n, price = BigInt(getQPriceFromId(new BN(99), new BN(4)).toString());
  const boundarySolFees = 10_000_000n * q64 / price;
  const disabled = walletFundingFixture({ feeX: boundarySolFees + 1n, feeY: 12_000_000n });
  delete disabled.config.compoundThresholdUsdcMicro;
  const disabledAdapter = await disabled.adapter();
  await assert.rejects(disabledAdapter.buildFundedRebalance({ position: disabled.position(), ...disabled.request, compoundFees: true }), /explicitly enabled/);
  assert.equal(disabled.calls.simulations.length, 0);
  const atThreshold = walletFundingFixture({ feeX: boundarySolFees, feeY: 100_000_000n });
  const blocked = await atThreshold.adapter();
  await assert.rejects(blocked.buildFundedRebalance({ position: atThreshold.position(), ...atThreshold.request, compoundFees: true }), /must exceed/);
  assert.equal(atThreshold.calls.simulations.length, 0);
  const f = walletFundingFixture({ feeX: boundarySolFees + 1n, feeY: 10_000_001n });
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request, compoundFees: true });
  assert.equal(f.calls.simulate[2], true);
  assert.equal(f.calls.simulate[3], false);
  assert.equal(f.calls.simulate[5][0].minBinId.toNumber(), 80);
  assert.equal(f.calls.simulate[5][0].maxBinId.toNumber(), 103);
  assert.equal(plan.claimedFeeXRaw, boundarySolFees + 1n);
  assert.equal(plan.claimedFeeYRaw, 10_000_001n);
  assert.equal(plan.feeQuoteUsdcMicro, (boundarySolFees + 1n) * price / q64 + 10_000_001n);
  assert.equal(plan.claimsFees, true);
  assert.equal(plan.grossTargetYRaw, f.request.walletUsdcRaw + 10_000_001n);
  assert.deepEqual(f.calls.response.rebalancePosition.totalFeeAmounts().map(amount => amount.toString()), ['0', '0']);
  assert.equal(plan.transactions.length, 1);
});

test('wallet-funded mode permits an active-bin gap while keeping both token funding hard-capped', async () => {
  const f = walletFundingFixture();
  f.data.totalXAmount = '20000000';
  f.data.totalYAmount = '10000000';
  for (const bin of f.data.positionBinData) {
    bin.positionLiquidity = [98, 100, 101].includes(bin.binId) ? '100' : '0';
    bin.positionXAmount = [100, 101].includes(bin.binId) ? '10000000' : '0';
    bin.positionYAmount = bin.binId === 98 ? '10000000' : '0';
  }
  const adapter = await f.adapter();
  const plan = await adapter.buildFundedRebalance({ position: f.position(), ...f.request });
  assert.equal(plan.side, 'BOTH');
  assert.equal(plan.fundedBinIds.includes(99), false);
});

test('wallet-funded instruction checks reject weakened wallet caps, withdrawal limits, claims and active-bin allocation', async () => {
  for (const field of ['max_deposit_x_amount', 'max_deposit_y_amount', 'min_withdraw_x_amount', 'should_claim_fee', 'should_claim_reward', 'active_id', 'adds']) {
    const f = walletFundingFixture();
    const originalBuild = f.pool.rebalancePosition;
    f.pool.rebalancePosition = async (...args) => {
      const result = await originalBuild(...args);
      const instruction = result.rebalancePositionInstruction[0];
      const decoded = f.pool.program.coder.instruction.decode(instruction.data);
      const parameters = decoded.data.params;
      if (field === 'adds') parameters.adds[0].minDeltaId = 0;
      else if (field.startsWith('should_claim')) parameters[field] = true;
      else if (field === 'active_id') parameters[field] = 100;
      else parameters[field] = (BigInt(parameters[field]) + 1n).toString();
      instruction.data = f.pool.program.coder.instruction.encode(decoded.name, decoded.data);
      return result;
    };
    const adapter = await f.adapter();
    await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request }));
  }
});

test('wallet-funded rebalance refuses missing opt-in and retained fee spans beyond protocol limits', async () => {
  const f = walletFundingFixture();
  f.config.useWalletFunds = false;
  const disabled = await f.adapter();
  await assert.rejects(disabled.buildFundedRebalance({ position: f.position(), ...f.request }), /explicitly enabled/);
  f.config.useWalletFunds = true;
  f.data.positionBinData[0].binId = -5000;
  f.data.lowerBinId = -5000;
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request }), { code: 'RECREATE_REQUIRED' });
});

test('wallet-funded simulation cannot exceed either authorized token cap', async () => {
  for (const field of ['actualAmountXDeposited', 'actualAmountYDeposited']) {
    const f = walletFundingFixture();
    const simulate = f.pool.simulateRebalancePosition;
    f.pool.simulateRebalancePosition = async (...args) => {
      const response = await simulate(...args);
      response.simulationResult[field] = response.simulationResult[field].addn(10);
      return response;
    };
    const adapter = await f.adapter();
    await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request }), /exceeds authorized/);
    assert.equal(f.calls.build, undefined);
  }
});

test('wallet-funded rent estimation stops safely when its conservative budget cannot stabilize', async () => {
  const f = walletFundingFixture();
  const simulate = f.pool.simulateRebalancePosition;
  f.pool.simulateRebalancePosition = async (...args) => {
    const response = await simulate(...args);
    response.simulationResult.rentalCostLamports = new BN(f.calls.simulations.length * 10_000_000);
    return response;
  };
  const adapter = await f.adapter();
  await assert.rejects(adapter.buildFundedRebalance({ position: f.position(), ...f.request }), /Could not stabilize/);
  assert.equal(f.calls.simulations.length, 3);
  assert.equal(f.calls.build, undefined);
});

test('snapshot price is raw-token Y-per-X Q64 without decimal scaling', async () => {
  const f = fixture();
  f.pool.lbPair.activeId = 0;
  f.pool.getActiveBin = async () => ({ binId: 0 });
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const snapshot = await adapter.refresh({ discover: false });
  assert.equal(snapshot.activePriceQ64Raw, '18446744073709551616');
  assert.equal(snapshot.priceUsdc, '1000');
  assert.equal(f.calls.activeBinRead, undefined);
});

test('tracked refresh loads only the exact position rather than scanning owner positions', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const address = Keypair.generate().publicKey.toBase58();
  const snapshot = await adapter.refresh({ positionAddress: address });
  assert.equal(f.calls.getPosition.toBase58(), address);
  assert.equal(f.calls.discovery, undefined);
  assert.equal(snapshot.positions[0].address, address);
  assert.equal(snapshot.activeBin, 99);
  assert.equal(f.calls.activeBinRead, undefined, 'the refreshed pool already contains the authoritative active bin');
});

test('tracked refresh reports missing position only after an independent account lookup confirms absence', async () => {
  const f = fixture();
  f.pool.getPosition = async () => { throw new Error('SDK account unavailable'); };
  f.connection.getAccountInfo = async () => null;
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const snapshot = await adapter.refresh({ positionAddress: Keypair.generate().publicKey.toBase58() });
  assert.deepEqual(snapshot.positions, []);
  assert.equal(f.calls.discovery, undefined);
});

test('tracked refresh propagates account and network failures rather than inventing an empty wallet', async () => {
  const f = fixture();
  f.pool.getPosition = async () => { throw new Error('SDK decode failed'); };
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const address = Keypair.generate().publicKey.toBase58();
  await assert.rejects(adapter.refresh({ positionAddress: address }), /SDK decode failed/);
  f.connection.getAccountInfo = async () => { throw new Error('RPC unavailable'); };
  await assert.rejects(adapter.refresh({ positionAddress: address }), /RPC unavailable/);
});

test('creation refresh can skip owner discovery entirely', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const snapshot = await adapter.refresh({ discover: false });
  assert.deepEqual(snapshot.positions, []);
  assert.ok(Number(snapshot.priceUsdc) > 1000 && Number(snapshot.priceUsdc) < 1100);
  assert.equal(f.calls.discovery, undefined);
  assert.equal(f.calls.activeBinRead, undefined);
});

test('refresh keeps one pool-state price snapshot when discovery observes a later active bin', async () => {
  const f = fixture();
  f.pool.getPositionsByUserAndLbPair = async () => ({ activeBin: { binId: 100 }, userPositions: [] });
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const snapshot = await adapter.refresh();
  assert.equal(snapshot.activeBin, 99);
  assert.equal(f.calls.activeBinRead, undefined);
});

test('pool websocket updates decode locally and reject the wrong owner or mints', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  assert.equal(adapter.decodeActiveBin({ owner: programId, data: Buffer.from([1]) }), 99);
  assert.throws(() => adapter.decodeActiveBin({ owner: PublicKey.default, data: Buffer.from([1]) }), /Invalid Meteora/);
  f.pool.program.coder.accounts.decode = () => ({ ...f.pool.lbPair, tokenXMint: PublicKey.default });
  assert.throws(() => adapter.decodeActiveBin({ owner: programId, data: Buffer.from([1]) }), /Unexpected selected pool/);
});

test('create rent budget converts SDK SOL quotes to lamports and adds missing token-account rent', async () => {
  const f = fixture();
  f.pool.quoteCreatePosition = async () => ({ positionCost: 0.05740608, positionReallocCost: 0.000000001, bitmapExtensionCost: 0.01180416, binArrayCost: 0.07143744 });
  f.connection.getMultipleAccountsInfo = async () => [null, null];
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const budget = await adapter.estimateCreateRent({ minBinId: 100, maxBinId: 102 });
  // Math.ceil intentionally rounds any floating-point estimate upward.
  assert.ok(budget >= 144_726_241n);
  assert.ok(budget <= 144_726_245n);
});

test('native rebalance recycles principal, excludes fees, and uses zero active-bin tolerance', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const position = normalizePosition(sdkPosition(), owner);
  const plan = await adapter.buildRebalance({ position, side: 'SOL', minBinId: 100, maxBinId: 102 });
  assert.equal(f.calls.simulate[2], false);
  assert.equal(f.calls.simulate[3], false);
  assert.equal(f.calls.simulate[5][0].minBinId.toNumber(), 101);
  assert.equal(f.calls.simulate[5][0].maxBinId.toNumber(), 103);
  assert.equal(f.calls.simulate[5][0].bps.toNumber(), 10_000);
  assert.equal(f.calls.build[1].toNumber(), 0);
  assert.equal(plan.claimsFees, false);
  assert.equal(plan.positionAddress, position.address);
  assert.equal(plan.nativeDebitLamports, 0n);
});

test('ordinary rebalance cannot draw fresh wallet balances into the position', async () => {
  for (const fundedAsset of ['X', 'Y']) {
    const f = fixture();
    f.pool.simulateRebalancePosition = async () => ({ rebalancePosition: { lbPair: { activeId: 99 } }, simulationResult: {
      actualAmountXDeposited: new BN(fundedAsset === 'X' ? 1 : 0), actualAmountYDeposited: new BN(fundedAsset === 'Y' ? 1 : 0), rentalCostLamports: new BN(0),
    } });
    const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
    await assert.rejects(adapter.buildRebalance({ position: normalizePosition(sdkPosition(), owner), side: 'SOL', minBinId: 100, maxBinId: 102 }), /fresh wallet funding/);
    assert.equal(f.calls.build, undefined, 'positive wallet funding must fail before transaction construction');
  }
});

test('USDC principal rebalance needs no wallet USDC and budgets missing token accounts only as rent', async () => {
  const f = fixture();
  f.pool.lbPair.activeId = 105;
  f.connection.getMultipleAccountsInfo = async () => [null, null];
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const position = normalizePosition(sdkPosition({ x: '0', y: '30000000' }), owner);
  const plan = await adapter.buildRebalance({ position, side: 'USDC', minBinId: 102, maxBinId: 104 });
  const deposit = f.calls.simulate[4][0];
  assert.equal(deposit.x0.toString(), '0');
  assert.equal(deposit.y0.toString(), '10000000', 'Spot allocation must use principal only, excluding unclaimed fees');
  assert.equal(f.calls.simulate[2], false);
  assert.equal(f.calls.simulate[3], false);
  assert.equal(plan.nativeDebitLamports, 0n);
  assert.equal(plan.estimatedRentLamports, 4_078_560n);
  assert.equal(plan.claimsFees, false);
});

test('new position is one-sided Spot and patches SDK default active-bin tolerance', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const plan = await adapter.buildCreate({ side: 'SOL', minBinId: 100, maxBinId: 102, amountRaw: 50_000_000n });
  assert.equal(f.calls.create.totalXAmount.toString(), '50000000');
  assert.equal(f.calls.create.totalYAmount.toString(), '0');
  const decoded = f.pool.program.coder.instruction.decode(plan.transactions[0].instructions[0].data);
  assert.equal(decoded.data.liquidity_parameter.max_active_bin_slippage, 0);
  assert.equal(plan.estimatedRentLamports, 50_000_000n);
  assert.equal(plan.signers.length, 1);
});

test('stale adjacent target and mixed principal fail without building a transaction', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  await assert.rejects(adapter.buildCreate({ side: 'SOL', minBinId: 101, maxBinId: 103, amountRaw: 1n }), { code: 'STALE_PLAN' });
  await assert.rejects(adapter.buildRebalance({ position: normalizePosition(sdkPosition({ y: '1' }), owner), side: 'SOL', minBinId: 100, maxBinId: 102 }), /not fully one-sided/);
});

test('only the explicit close path claims fees for a subsequent new position', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const plan = await adapter.buildClose({ position: normalizePosition(sdkPosition(), owner) });
  assert.equal(f.calls.simulate[2], true);
  assert.equal(f.calls.simulate[3], true);
  assert.deepEqual(f.calls.simulate[4], []);
  assert.equal(f.calls.simulate[5][0].minBinId.toNumber(), 80);
  assert.equal(f.calls.simulate[5][0].maxBinId.toNumber(), 103);
  assert.equal(f.calls.build[1].toNumber(), 0);
  assert.equal(plan.transactions.length, 1);
  assert.equal(plan.transactions[0].instructions.length, 2, 'withdrawal and close must be atomic');
  assert.equal(f.pool.program.coder.instruction.decode(plan.transactions[0].instructions.at(-1).data).name, 'close_position2');
  assert.equal(plan.claimsFees, true);
});

test('native builders reject an SDK simulation that fetched a newer active bin', async () => {
  const f = fixture();
  f.pool.simulateRebalancePosition = async () => ({ rebalancePosition: { lbPair: { activeId: 100 } } });
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const position = normalizePosition(sdkPosition(), owner);
  await assert.rejects(adapter.buildRebalance({ position, side: 'SOL', minBinId: 100, maxBinId: 102 }), { code: 'STALE_PLAN' });
  await assert.rejects(adapter.buildClose({ position }), { code: 'STALE_PLAN' });
  assert.equal(f.calls.build, undefined);
});

test('guarded close waits for active-bin exit and fails safely if its atomic packet is too large', async () => {
  const f = fixture();
  const adapter = await createMeteoraAdapter({ connection: f.connection, owner, poolClient: f.pool });
  const position = normalizePosition(sdkPosition(), owner);
  f.pool.lbPair.activeId = 102;
  await assert.rejects(adapter.buildClose({ position }), /inside the funded range/);
  f.pool.lbPair.activeId = 99;
  f.pool.rebalancePosition = async () => ({ initBinArrayInstructions: [], rebalancePositionInstruction: [new TransactionInstruction({ programId, keys: [], data: Buffer.alloc(1400) })] });
  await assert.rejects(adapter.buildClose({ position }), { code: 'GUARDED_CLOSE_UNAVAILABLE' });
});

test('missing add instruction is rejected instead of permitting an unguarded deposit', () => {
  const f = fixture();
  assert.throws(() => enforceZeroActiveBinSlippage(new Transaction(), f.pool), /exactly one/);
});

test('active-bin patch round-trips the installed official Borsh instruction layout', () => {
  const { IDL } = require('@meteora-ag/dlmm');
  const { BorshInstructionCoder } = require('@coral-xyz/anchor');
  const coder = new BorshInstructionCoder(IDL);
  const data = {
    liquidity_parameter: {
      amount_x: new BN(123), amount_y: new BN(0), active_id: 100,
      max_active_bin_slippage: 3,
      strategy_parameters: {
        min_bin_id: 101, max_bin_id: 103,
        strategy_type: { SpotOneSide: {} }, parameteres: Array(64).fill(0),
      },
    },
    remaining_accounts_info: { slices: [] },
  };
  const transaction = new Transaction().add(new TransactionInstruction({
    programId, keys: [], data: coder.encode('add_liquidity_by_strategy2', data),
  }));
  enforceZeroActiveBinSlippage(transaction, { program: { programId, coder: { instruction: coder } } });
  const decoded = coder.decode(transaction.instructions[0].data).data.liquidity_parameter;
  assert.equal(decoded.max_active_bin_slippage, 0);
  assert.equal(decoded.active_id, 100);
  assert.equal(decoded.amount_x.toString(), '123');
  assert.equal(decoded.strategy_parameters.min_bin_id, 101);
});

test('official rebalance instruction must hard-cap both wallet deposits at zero and preserve fees', () => {
  const { IDL } = require('@meteora-ag/dlmm');
  const { BorshInstructionCoder } = require('@coral-xyz/anchor');
  const coder = new BorshInstructionCoder(IDL);
  const pool = { program: { programId, coder: { instruction: coder } } };
  const parameters = {
    active_id: 99, max_active_bin_slippage: 0, should_claim_fee: false, should_claim_reward: false,
    min_withdraw_x_amount: new BN(0), min_withdraw_y_amount: new BN(0),
    max_deposit_x_amount: new BN(0), max_deposit_y_amount: new BN(0),
    shrink_mode: 0, padding: Array(31).fill(0), removes: [], adds: [],
  };
  const instruction = (changes = {}) => new TransactionInstruction({
    programId, keys: [], data: coder.encode('rebalance_liquidity', {
      params: { ...parameters, ...changes }, remaining_accounts_info: { slices: [] },
    }),
  });
  assert.doesNotThrow(() => assertPrincipalOnlyRebalance([instruction()], pool, 99));
  for (const changes of [
    { max_deposit_x_amount: new BN(1) }, { max_deposit_y_amount: new BN(1) },
    { should_claim_fee: true }, { should_claim_reward: true },
    { max_active_bin_slippage: 1 }, { active_id: 100 },
  ]) assert.throws(() => assertPrincipalOnlyRebalance([instruction(changes)], pool, 99));
  assert.throws(() => assertPrincipalOnlyRebalance([], pool, 99), /exactly one/);
});

test('official rebalance simulator recycles one-sided principal without claiming historical fees', async () => {
  const { RebalancePosition, StrategyType, buildLiquidityStrategyParameters, getLiquidityStrategyParameterBuilder } = require('@meteora-ag/dlmm');
  for (const side of ['SOL', 'USDC']) {
    const active = side === 'SOL' ? 99 : 94;
    const sourceMin = side === 'SOL' ? 101 : 90;
    const sourceMax = sourceMin + 2;
    const targetMin = side === 'SOL' ? 100 : 91;
    const targetMax = targetMin + 2;
    const original = sdkPosition({ x: side === 'SOL' ? '30000000' : '0', y: side === 'USDC' ? '30000000' : '0' });
    const data = original.positionData;
    data.lowerBinId = 80;
    data.upperBinId = sourceMax;
    data.positionBinData = Array.from({ length: sourceMax - 80 + 1 }, (_, index) => {
      const binId = 80 + index;
      const funded = binId >= sourceMin && binId <= sourceMax;
      return {
        binId, price: '1', pricePerToken: '1',
        positionXAmount: funded && side === 'SOL' ? '10000000' : '0',
        positionYAmount: funded && side === 'USDC' ? '10000000' : '0',
        positionFeeXAmount: binId === 80 ? '123' : '0',
        positionFeeYAmount: binId === 80 ? '456' : '0',
        positionRewardAmount: ['0', '0'],
      };
    });
    const rebalance = new RebalancePosition(original.publicKey, data, { activeId: active, binStep: 4 }, null, false, false, new BN(0));
    const minDeltaId = new BN(targetMin - active);
    const maxDeltaId = new BN(targetMax - active);
    const parameters = buildLiquidityStrategyParameters(
      new BN(data.totalXAmount), new BN(data.totalYAmount), minDeltaId, maxDeltaId,
      new BN(4), false, new BN(active), getLiquidityStrategyParameterBuilder(StrategyType.Spot),
    );
    const simulation = await rebalance.simulateRebalance(
      { getMinimumBalanceForRentExemption: async (size) => 890_880 + size * 6_960 },
      new BN(4), new BN(9), new BN(6),
      [{ minBinId: new BN(sourceMin), maxBinId: new BN(sourceMax), bps: new BN(10_000) }],
      [{ minDeltaId, maxDeltaId, ...parameters, favorXInActiveBin: false }],
    );
    assert.equal(simulation.actualAmountXDeposited.toString(), '0');
    assert.equal(simulation.actualAmountYDeposited.toString(), '0');
    assert.deepEqual(rebalance.totalFeeAmounts().map((value) => value.toString()), ['123', '456']);
    assert.equal(rebalance.lowerBinId.toNumber(), 80, 'the historical fee bin must remain allocated');
    const funded = rebalance.rebalancePositionBinData.filter((bin) => !bin.amountX.isZero() || !bin.amountY.isZero());
    assert.deepEqual(funded.map((bin) => bin.binId), [targetMin, targetMin + 1, targetMax]);

    const closing = new RebalancePosition(original.publicKey, data, { activeId: active, binStep: 4 }, null, true, true, new BN(0));
    const withdrawal = await closing.simulateRebalance(
      { getMinimumBalanceForRentExemption: async (size) => 890_880 + size * 6_960 },
      new BN(4), new BN(9), new BN(6),
      [{ minBinId: new BN(data.lowerBinId), maxBinId: new BN(data.upperBinId), bps: new BN(10_000) }], [],
    );
    assert.deepEqual(withdrawal.depositParams, [], 'the official simulator supports withdrawal-only rebalances');
    assert.equal(withdrawal.actualAmountXDeposited.toString(), '0');
    assert.equal(withdrawal.actualAmountYDeposited.toString(), '0');
    assert.equal(withdrawal.actualAmountXWithdrawn.toString(), new BN(data.totalXAmount).addn(123).toString());
    assert.equal(withdrawal.actualAmountYWithdrawn.toString(), new BN(data.totalYAmount).addn(456).toString());
    assert.deepEqual(closing.totalAmounts().map((value) => value.toString()), ['0', '0']);
    assert.deepEqual(closing.totalFeeAmounts().map((value) => value.toString()), ['0', '0']);
  }
});
