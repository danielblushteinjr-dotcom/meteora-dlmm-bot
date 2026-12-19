import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { planFeeOnlyDeposits } from '../src/fee-compounding.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
import { createMeteoraAdapter, normalizePosition, DLMM_PROGRAM_ID } from '../src/meteora.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { Keypair, PublicKey, SystemProgram, AddressLookupTableProgram } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, AccountLayout, getAssociatedTokenAddressSync, decodeCloseAccountInstruction,
  ExtensionType, TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE } = require('@solana/spl-token');
const { BorshInstructionCoder } = require('@coral-xyz/anchor');
const owner = Keypair.generate().publicKey, programId = new PublicKey(DLMM_PROGRAM_ID), Q64 = 1n << 64n;

const realFeeAdds = p => p.adds.filter(add => !add.x0.isZero() || !add.y0.isZero());
function assertFullFeeCoverage(f, p) {
  let next = f.data.lowerBinId;
  for (const add of p.adds) {
    const minimum = add.min_delta_id + p.active_id, maximum = add.max_delta_id + p.active_id;
    assert.equal(minimum, next, 'allocated fee coverage must be contiguous, ordered and non-overlapping');
    assert.ok(maximum >= minimum && maximum <= f.data.upperBinId);
    assert.equal(add.delta_x.toString(), '0'); assert.equal(add.delta_y.toString(), '0');
    assert.equal(add.bit_flag, 0);
    if (add.x0.isZero() && add.y0.isZero()) assert.equal(add.favor_x_in_active_id, false);
    else assert.equal(minimum, maximum, 'only single-bin real fee targets receive additional liquidity');
    next = maximum + 1;
  }
  assert.equal(next, f.data.upperBinId + 1, 'historical fee bins at the allocation end must be covered');
  assert.equal(realFeeAdds(p).length, Number(BigInt(f.data.feeX.toString()) > 0n) + Number(BigInt(f.data.feeY.toString()) > 0n));
}

function fixture({ feesX = 0n, feesY = 10_000_001n, active = true, activeBin = 99, rent = 1_488_440n, nativeSide = 'Y', token2022 = false, missingOther = false, missingNative = true } = {}) {
  const poolAddress = Keypair.generate().publicKey, address = Keypair.generate().publicKey;
  const nativeMint = 'So11111111111111111111111111111111111111112';
  const descriptor = { address: poolAddress.toBase58(), tokenX: nativeSide === 'X' ? nativeMint : Keypair.generate().publicKey.toBase58(),
    tokenY: nativeSide === 'Y' ? nativeMint : Keypair.generate().publicKey.toBase58(), decimalsX: 9, decimalsY: 9,
    programX: (token2022 && nativeSide === 'Y' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(),
    programY: (token2022 && nativeSide === 'X' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(), symbolX: 'X', symbolY: 'SOL' };
  const data = { owner, feeOwner: PublicKey.default, lowerBinId: 80, upperBinId: 100, totalXAmount: '30000000', totalYAmount: '20000000',
    feeX: new BN(feesX.toString()), feeY: new BN(feesY.toString()), totalClaimedFeeXAmount: new BN(0), totalClaimedFeeYAmount: new BN(0),
    positionBinData: Array.from({ length: 21 }, (_, i) => ({ binId: 80 + i, price: '1', pricePerToken: '1',
      positionLiquidity: i >= 19 ? '100' : '0', positionXAmount: i === 19 ? '20000000' : i === 20 ? '10000000' : '0',
      positionYAmount: i === 19 ? '20000000' : '0', positionFeeXAmount: i === 0 ? String(feesX) : '0',
      positionFeeYAmount: i === 0 ? String(feesY) : '0', positionRewardAmount: ['0', '0'] })) };
  const position = normalizePosition({ publicKey: address, positionData: data }, owner), calls = {};
  const raw = { lbPair: poolAddress, owner, feeOwner: PublicKey.default, lowerBinId: 80, upperBinId: 100,
    liquidityShares: Array.from({ length: 70 }, (_, i) => new BN(i === 19 ? 101 : i === 20 ? 100 : 0)), rewardInfos: [], feeInfos: [],
    totalClaimedFeeXAmount: new BN(feesX.toString()), totalClaimedFeeYAmount: new BN(feesY.toString()) };
  const coder = new BorshInstructionCoder(sdk.IDL);
  const atas = ['X', 'Y'].map(side => getAssociatedTokenAddressSync(new PublicKey(descriptor[`token${side}`]), owner, false, new PublicKey(descriptor[`program${side}`])));
  const accounts = ['X', 'Y'].map(side => {
    if (side === nativeSide ? missingNative : missingOther) return null;
    const bytes = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({ mint: new PublicKey(descriptor[`token${side}`]), owner, amount: side === nativeSide ? 0n : 123456n,
      delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n,
      delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, bytes);
    return { owner: new PublicKey(descriptor[`program${side}`]), data: bytes };
  });
  const connection = { getMultipleAccountsInfo: async () => { calls.accountReads = (calls.accountReads ?? 0) + 1; return accounts; },
    getMinimumBalanceForRentExemption: async size => { (calls.rentSizes ??= []).push(size); return Number(rent); } };
  const pool = { pubkey: poolAddress, program: { programId, coder: { instruction: coder, accounts: { decode: () => raw } } },
    lbPair: { tokenXMint: new PublicKey(descriptor.tokenX), tokenYMint: new PublicKey(descriptor.tokenY), activeId: activeBin, binStep: 4,
      reserveX: Keypair.generate().publicKey, reserveY: Keypair.generate().publicKey,
      vParameters: { lastUpdateTimestamp: new BN(0), indexReference: 99, volatilityAccumulator: 0, volatilityReference: 0 },
      parameters: { filterPeriod: 30, decayPeriod: 60, reductionFactor: 0, maxVolatilityAccumulator: 10000 } },
    tokenX: { owner: new PublicKey(descriptor.programX), mint: { decimals: 9, isInitialized: true, tlvData: Buffer.alloc(0) } },
    tokenY: { owner: new PublicKey(descriptor.programY), mint: { decimals: 9, isInitialized: true, tlvData: Buffer.alloc(0) } },
    simulateRebalancePosition: () => { throw new Error('Fee-only transaction parameters must be built and verified directly.'); },
    rebalancePosition: () => { throw new Error('Fee-only compounding must not withdraw principal.'); } };
  const config = { pool: descriptor, compoundThresholdUsdcMicro: 10_000_000n, oneBinAssetPolicy: 'larger', minReserveLamports: 500_000_000n, maxTxFeeLamports: 100_000n };
  const valuation = { available: true, poolAddress: descriptor.address, tokenX: descriptor.tokenX, tokenY: descriptor.tokenY,
    activePriceQ64Raw: sdk.getQPriceFromId(new BN(activeBin), new BN(4)).toString(), xUsdMicroPerRawQ64: Q64, yUsdMicroPerRawQ64: Q64,
    asOfMs: Date.now(), source: 'Synthetic fee valuation' };
  const mode = { id: '11111111-1111-4111-8111-111111111111', revision: 1, enabled: true, placement: 'active-range',
    owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: address.toBase58(), portfolioFingerprint: 'a'.repeat(64), updatedAtMs: Date.now() };
  const args = () => ({ position, nativeWalletLamports: 700_000_000n, walletXRaw: nativeSide === 'X' ? 0n : 123456n, walletYRaw: nativeSide === 'Y' ? 0n : 123456n,
    usdValuation: valuation, width: 2, activeModeAuthorization: active ? mode : null });
  const account = () => ({ owner: programId.toBase58(), data: [Buffer.concat([Buffer.from(sdk.getAccountDiscriminator('positionV2')),
    Buffer.alloc(Number(sdk.POSITION_MIN_SIZE))]).toString('base64'), 'base64'] });
  const protocol = plan => plan.transactions[0].instructions.filter(ix => ix.programId.equals(programId));
  const params = plan => coder.decode(protocol(plan)[0].data).data.params;
  return { data, position, pool, config, calls, raw, valuation, mode, args, account, coder, descriptor, connection, atas, accounts, protocol, params,
    adapter: () => createMeteoraAdapter({ connection, owner, config, poolClient: pool }) };
}

test('fee planner uses existing inactive bins first and active only with enabled consent', () => {
  const base = { activeBin: 10, fundedBinIds: [9, 10, 11], feeXRaw: 10n, feeYRaw: 20n };
  assert.deepEqual(planFeeOnlyDeposits(base).deposits.map(d => d.minBinId), [9, 11]);
  const on = planFeeOnlyDeposits({ ...base, fundedBinIds: [10, 11], allowActive: true });
  assert.deepEqual(on.deposits.map(d => [d.side, d.minBinId]), [['Y', 10], ['X', 11]]);
  for (const input of [{ ...base, fundedBinIds: [10, 11] }, { ...base, fundedBinIds: [10], allowActive: true },
    { ...base, fundedBinIds: [10], feeYRaw: 0n, allowActive: true, oneBinAssetPolicy: 'Y' }]) {
    assert.throws(() => planFeeOnlyDeposits(input), { code: 'COMPOUND_WAIT' });
  }
});

test('wide fee planner preserves every existing funded bin and adds only own fees to compatible bins', () => {
  const feeXRaw = (1n << 200n) + 1n, feeYRaw = (1n << 180n) + 3n;
  for (const width of NORMAL_BIN_WIDTHS.filter(width => width > 5)) {
    const lower = -Math.floor(width / 2), ids = Array.from({ length: width }, (_, index) => lower + index);
    const plan = planFeeOnlyDeposits({ activeBin: 0, fundedBinIds: ids, feeXRaw, feeYRaw });
    assert.deepEqual(plan.fundedBinIds, ids); assert.equal(plan.deposits.length, 2);
    assert.deepEqual(plan.deposits.map(deposit => [deposit.side, deposit.minBinId, deposit.maxBinId, deposit.amountRaw]),
      [['Y', -1, -1, feeYRaw], ['X', 1, 1, feeXRaw]]);
    assert.equal(plan.deposits.some(deposit => deposit.minBinId === 0), false);
    assert.deepEqual(planFeeOnlyDeposits({ activeBin: 0, fundedBinIds: ids, feeXRaw, feeYRaw, maxFundedBins: width }), plan);
  }
  const ids = Array.from({ length: 100 }, (_, index) => index - 50);
  assert.throws(() => planFeeOnlyDeposits({ activeBin: 0, fundedBinIds: ids, feeXRaw, feeYRaw, maxFundedBins: 95 }), { code: 'COMPOUND_WAIT' });
  assert.throws(() => planFeeOnlyDeposits({ activeBin: 0, fundedBinIds: [...ids, 50], feeXRaw, feeYRaw }), { code: 'COMPOUND_WAIT' });
  for (const maxFundedBins of [0, 6, 11, 101, 2.5, '100']) assert.throws(() => planFeeOnlyDeposits({ activeBin: 0, fundedBinIds: ids, feeXRaw, feeYRaw, maxFundedBins }), /bin limit/);
});

function resizedFeeFixture(existingCount, selectedWidth) {
  const f = fixture({ active: false, feesX: 7123456n }), lower = existingCount === 3 ? 98 : 50, upper = lower + existingCount - 1;
  Object.assign(f.config, { width: selectedWidth, walletFundingLimit: 'positions_only', manageExistingOnly: true, twoSided: true });
  f.data.lowerBinId = lower; f.data.upperBinId = upper;
  const xIds = Array.from({ length: existingCount }, (_, index) => lower + index).filter(id => id > 99), yCount = existingCount - xIds.length;
  f.data.positionBinData = Array.from({ length: existingCount }, (_, index) => {
    const binId = lower + index; return { binId, price: '1', pricePerToken: '1', positionLiquidity: '100',
      positionXAmount: binId > 99 ? String(30000000 / xIds.length) : '0', positionYAmount: binId <= 99 ? String(20000000 / yCount) : '0',
      positionFeeXAmount: index === 0 ? f.data.feeX.toString() : '0', positionFeeYAmount: index === 0 ? f.data.feeY.toString() : '0', positionRewardAmount: ['0', '0'] };
  });
  Object.assign(f.position, normalizePosition(f.position.sdkPosition, owner));
  f.raw.lowerBinId = lower; f.raw.upperBinId = upper;
  f.raw.liquidityShares = Array.from({ length: Math.max(70, existingCount) }, (_, index) => new BN(index < existingCount ? 100 : 0));
  f.raw.liquidityShares[98 - lower] = new BN(101); f.raw.liquidityShares[100 - lower] = new BN(101);
  f.pool.program.coder.accounts.decode = () => ({ ...f.raw, liquidityShares: f.raw.liquidityShares.slice(0, 70) });
  f.pool.program.coder.types = { decode: (_name, bytes) => ({ liquidityShare: f.raw.liquidityShares[bytes.readUInt32LE(0)], feeInfo: {}, rewardInfo: {} }) };
  f.account = () => {
    const extensions = Array.from({ length: Math.max(0, existingCount - 70) }, (_, index) => {
      const bytes = Buffer.alloc(Number(sdk.POSITION_BIN_DATA_SIZE)); bytes.writeUInt32LE(index + 70); return bytes;
    });
    return { owner: programId.toBase58(), data: [Buffer.concat([Buffer.from(sdk.getAccountDiscriminator('positionV2')),
      Buffer.alloc(Number(sdk.POSITION_MIN_SIZE)), ...extensions]).toString('base64'), 'base64'] };
  };
  const lookup = new PublicKey(sdk.ALT_ADDRESS['mainnet-beta']), lookupData = Buffer.alloc(56 + 32 * 3);
  lookupData.writeUInt32LE(1); lookupData.writeBigUInt64LE((1n << 64n) - 1n, 4);
  const [event] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], programId);
  for (const [index, address] of [sdk.MEMO_PROGRAM_ID, new PublicKey(f.descriptor.tokenY), event].entries()) address.toBuffer().copy(lookupData, 56 + index * 32);
  f.connection.getAccountInfo = async address => {
    assert.ok(address.equals(lookup)); f.calls.lookupReads = (f.calls.lookupReads ?? 0) + 1;
    return { owner: AddressLookupTableProgram.programId, data: lookupData, executable: false };
  };
  return f;
}

test('fee-only compounding preserves current 100 or 3 bins while the selected future width is 2 or 1', async () => {
  for (const [existingCount, selectedWidth] of [[100, 2], [3, 1]]) {
    const f = resizedFeeFixture(existingCount, selectedWidth), before = f.data.positionBinData.map(bin => [bin.binId, bin.positionLiquidity]);
    const args = f.args(); assert.equal(args.activeModeAuthorization, null);
    const plan = await (await f.adapter()).buildFeeOnlyCompound(args), p = f.params(plan);
    const ids = f.data.positionBinData.map(bin => bin.binId);
    assert.equal(f.config.width, selectedWidth); assert.equal(plan.compoundOnly, true); assert.equal(plan.activeFollow, undefined); assert.equal(plan.noSwap, true);
    assert.deepEqual(plan.fundedBinIds, ids); assert.equal(plan.fundedBinIds.length, existingCount);
    assert.equal(plan.principalWithdrawalBps, 0); assert.deepEqual(p.removes, []); assert.equal(p.shrink_mode, sdk.ShrinkMode.NoShrinkBoth);
    assert.equal(p.should_claim_fee, true); assert.equal(p.should_claim_reward, false); assertFullFeeCoverage(f, p);
    assert.deepEqual(realFeeAdds(p).map(add => [add.min_delta_id + 99, add.max_delta_id + 99]), [[98, 98], [100, 100]]);
    for (const key of ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw', 'nativeDebitLamports']) assert.equal(plan[key], 0n);
    assert.equal(p.max_deposit_x_amount.toString(), '0'); assert.equal(p.max_deposit_y_amount.toString(), '0');
    assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, 7123456n); assert.equal(plan.grossTargetYRaw + plan.withdrawnToWalletYRaw, 10000001n);
    assert.deepEqual(f.data.positionBinData.map(bin => [bin.binId, bin.positionLiquidity]), before, 'the original principal snapshot is unchanged');
    assert.equal(plan.validateSimulationPosition(f.account()), true);
    assert.equal(f.protocol(plan).length, 1); assert.equal(f.coder.decode(f.protocol(plan)[0].data).name, 'rebalance_liquidity');
    assert.equal(plan.positionAddress, f.position.address); assert.equal(plan.signers.length, 0, 'the existing position is reused');
    assert.equal(plan.transactions[0].instructions.filter(ix => ix.programId.equals(TOKEN_PROGRAM_ID)).length, 1, 'only the native receiving ATA is closed');
    if (existingCount === 100) {
      assert.equal(plan.addressLookupTables.length, 1); assert.ok(plan.addressLookupTables[0].key.equals(new PublicKey(sdk.ALT_ADDRESS['mainnet-beta'])));
      assert.equal(f.calls.lookupReads, 1, 'actual existing count triggers ALT loading despite a two-bin target');
      f.raw.liquidityShares[99] = new BN(99);
      assert.throws(() => plan.validateSimulationPosition(f.account()), /reduced existing principal/);
      f.raw.liquidityShares[99] = new BN(100);
      f.config.manageExistingOnly = false;
      await assert.rejects((await f.adapter()).buildFeeOnlyCompound(f.args()), /positions-only management/);
    } else {
      assert.equal(plan.addressLookupTables, undefined); assert.equal(f.calls.lookupReads, undefined);
      f.raw.liquidityShares[1] = new BN(99);
      assert.throws(() => plan.validateSimulationPosition(f.account()), /reduced existing principal/);
      f.raw.liquidityShares[1] = new BN(100);
    }
    f.raw.totalClaimedFeeYAmount = new BN(0);
    assert.throws(() => plan.validateSimulationPosition(f.account()), /real fee claim/);
  }
});

test('fee-only native instruction harvests historical bins through zero-amount adds and zero wallet caps', async () => {
  const f = fixture({ feesX: 7_123_456n }); const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  assert.equal(plan.compoundOnly, true); assert.equal(plan.principalWithdrawalBps, 0); assert.equal(plan.claimsFees, true);
  assert.equal(plan.transactions.length, 1); assert.equal(plan.activeFollow, true); assert.equal(plan.allowsCompositionFee, true);
  assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n); assert.equal(plan.nativeDebitLamports, 0n);
  assert.ok(plan.grossTargetXRaw > 0n); assert.equal(plan.grossTargetYRaw, 10_000_001n); assert.equal(plan.claimedFeeYRaw, 10_000_001n);
  assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, plan.claimedFeeXRaw);
  assert.equal(plan.grossTargetYRaw + plan.withdrawnToWalletYRaw, plan.claimedFeeYRaw);
  assert.equal(plan.solFeeQuoteUsdMicro, 10_000_001n); assert.equal(plan.feeQuoteUsdMicro, 17_123_457n);
  assert.deepEqual(plan.fundedBinIds, [99, 100]); assert.equal(plan.withdrawnToWalletYRaw, 0n);
  assert.equal(plan.feeOnlyMethod, 'native_zero_wallet_claim_add'); assert.equal(plan.estimatedRentLamports, 1_488_440n);
  const instructions = plan.transactions[0].instructions;
  const system = instructions.filter(ix => ix.programId.equals(SystemProgram.programId));
  assert.equal(system.length, 0);
  assert.equal(instructions.filter(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).length, 1);
  const tokens = instructions.filter(ix => ix.programId.equals(TOKEN_PROGRAM_ID));
  assert.equal(tokens.length, 1);
  const close = decodeCloseAccountInstruction(tokens[0]);
  assert.ok(close.keys.account.pubkey.equals(f.atas[1])); assert.ok(close.keys.destination.pubkey.equals(owner));
  const dlmm = instructions.filter(ix => ix.programId.equals(programId));
  assert.equal(dlmm.length, 1);
  const decoded = f.coder.decode(dlmm[0].data), p = decoded.data.params;
  assert.equal(decoded.name, 'rebalance_liquidity'); assert.deepEqual(p.removes, []);
  assertFullFeeCoverage(f, p);
  assert.equal(p.should_claim_fee, true); assert.equal(p.should_claim_reward, false);
  assert.equal(p.max_deposit_x_amount.toString(), '0'); assert.equal(p.max_deposit_y_amount.toString(), '0');
  assert.equal(p.max_active_bin_slippage, 0); assert.equal(p.active_id, 99); assert.equal(p.shrink_mode, sdk.ShrinkMode.NoShrinkBoth);
  assert.equal(p.adds.length, 3); assert.deepEqual(realFeeAdds(p).map(add => add.min_delta_id), [0, 1]);
  assert.equal(p.min_withdraw_x_amount.toString(), String(plan.withdrawnToWalletXRaw));
  assert.equal(p.min_withdraw_y_amount.toString(), String(plan.withdrawnToWalletYRaw));
  const coverage = sdk.getBinArrayAccountMetasCoverage(new BN(80), new BN(100), f.pool.pubkey, programId);
  assert.deepEqual(dlmm[0].keys.slice(-coverage.length).map(key => key.pubkey.toBase58()), coverage.map(key => key.pubkey.toBase58()));
  // Unrelated wallet capital cannot cover a racing reduction in fee credit:
  // the protocol's encoded external funding caps are exactly zero on both sides.
  const second = await (await f.adapter()).buildFeeOnlyCompound({ ...f.args(), nativeWalletLamports: 100_000_000_000n, walletXRaw: 99_000_000_000n });
  assert.equal(second.grossTargetXRaw, plan.grossTargetXRaw);
  assert.equal(second.grossTargetYRaw, plan.grossTargetYRaw);
  assert.equal(f.params(second).max_deposit_x_amount.toString(), '0');
  assert.equal(plan.validateSimulationPosition(f.account()), true);
  f.raw.liquidityShares[19] = new BN(100);
  assert.throws(() => plan.validateSimulationPosition(f.account()), /real fee claim and increased LP shares/);
  f.raw.liquidityShares[19] = new BN(101); f.raw.liquidityShares[20] = new BN(99);
  assert.throws(() => plan.validateSimulationPosition(f.account()), /reduced existing principal/);
  f.raw.liquidityShares[20] = new BN(100); f.raw.totalClaimedFeeYAmount = new BN(0);
  assert.throws(() => plan.validateSimulationPosition(f.account()), /real fee claim/);
  f.raw.totalClaimedFeeYAmount = new BN(String(plan.claimedFeeYRaw)); f.raw.lowerBinId = 81;
  assert.throws(() => plan.validateSimulationPosition(f.account()), /changed the existing position allocation/);
});

test('fee-only OFF never adds to active and incompatible fee assets remain unclaimed', async () => {
  const unsupported = fixture({ active: false });
  await assert.rejects((await unsupported.adapter()).buildFeeOnlyCompound(unsupported.args()), { code: 'COMPOUND_WAIT' });
  assert.equal(unsupported.calls.simulation, undefined);
  const f = fixture({ active: false, activeBin: 101 });
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  assert.equal(plan.allowsCompositionFee, false); assert.equal(plan.activeFollow, undefined); assert.equal(plan.noSwap, true);
  assert.deepEqual(realFeeAdds(f.params(plan)).map(add => add.min_delta_id + 101), [100]);
});

test('fee-only refuses below-threshold, stale or unavailable USD quotes before claiming', async () => {
  const f = fixture({ feesY: 10_000_000n });
  await assert.rejects((await f.adapter()).buildFeeOnlyCompound(f.args()), { code: 'COMPOUND_WAIT' });
  const eligible = fixture(), adapter = await eligible.adapter();
  await assert.rejects(adapter.buildFeeOnlyCompound({ ...eligible.args(), usdValuation: { available: false } }), { code: 'COMPOUND_WAIT' });
  await assert.rejects(adapter.buildFeeOnlyCompound({ ...eligible.args(), usdValuation: { ...eligible.valuation, asOfMs: Date.now() - 30001 } }), { code: 'COMPOUND_WAIT' });
  eligible.config.compoundThresholdUsdcMicro = undefined;
  await assert.rejects(adapter.buildFeeOnlyCompound(eligible.args()), { code: 'COMPOUND_WAIT' });
});

test('non-SOL fees alone cannot trigger compounding and native rent cannot consume the reserve', async () => {
  const nonNative = fixture({ feesX: 10_000_001n, feesY: 0n });
  await assert.rejects((await nonNative.adapter()).buildFeeOnlyCompound(nonNative.args()), { code: 'COMPOUND_WAIT' });
  assert.equal(nonNative.calls.accountReads, undefined, 'ineligible SOL fees must remain unclaimed before constructing receiving accounts');
  const f = fixture({ rent: 20_000_000n });
  await assert.rejects((await f.adapter()).buildFeeOnlyCompound({ ...f.args(), nativeWalletLamports: 510_000_000n }), /protected reserve/);
});

test('native SOL on token X uses its own threshold and reinvests mixed Y fees', async () => {
  const f = fixture({ nativeSide: 'X', feesX: 10_000_001n, feesY: 5_000_000n });
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  assert.equal(plan.solFeeQuoteUsdMicro, 10_000_001n);
  assert.ok(plan.grossTargetXRaw > 0n); assert.ok(plan.grossTargetYRaw > 0n);
  const close = decodeCloseAccountInstruction(plan.transactions[0].instructions.at(-1));
  assert.ok(close.keys.account.pubkey.equals(f.atas[0]));
  assert.equal(f.params(plan).max_deposit_y_amount.toString(), '0');
});

test('other fees cannot trigger SOL-only eligibility and mixed assets do not block it', async () => {
  for (const feesY of [0n, 9_999_999n, 10_000_000n]) {
    const f = fixture({ feesX: 100_000_000n, feesY });
    await assert.rejects((await f.adapter()).buildFeeOnlyCompound(f.args()), { code: 'COMPOUND_WAIT' });
    assert.equal(f.calls.accountReads, undefined);
  }
  const f = fixture({ feesX: 100_000_000n, feesY: 10_000_001n });
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  assert.ok(plan.grossTargetXRaw > 0n); assert.ok(plan.grossTargetYRaw > 0n);
});

test('metadata-only Token2022 asset uses its program and missing-account rent budget', async () => {
  const f = fixture({ token2022: true, missingOther: true, feesX: 50_000_000n });
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  const layout = sdk.IDL.instructions.find(ix => ix.name === 'rebalance_liquidity');
  const tokenXIndex = layout.accounts.findIndex(account => account.name === 'token_x_program');
  assert.ok(f.protocol(plan)[0].keys[tokenXIndex].pubkey.equals(TOKEN_2022_PROGRAM_ID));
  assert.equal(f.params(plan).max_deposit_x_amount.toString(), '0');
  assert.ok(f.calls.rentSizes.some(size => size > 165));
  assert.equal(plan.estimatedRentLamports, 2n * 1_488_440n);
});

function enableTransferFeeFixture(f) {
  const side = f.descriptor.tokenX === 'So11111111111111111111111111111111111111112' ? 'Y' : 'X';
  const index = side === 'X' ? 0 : 1, tlv = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE);
  tlv.writeUInt16LE(ExtensionType.TransferFeeConfig, 0); tlv.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
  TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default, withdrawWithheldAuthority: PublicKey.default,
    withheldAmount: 0n, olderTransferFee: { epoch: 10n, maximumFee: 1_000_000_000n, transferFeeBasisPoints: 100 },
    newerTransferFee: { epoch: 12n, maximumFee: 1_000_000_000n, transferFeeBasisPoints: 100 } }, tlv.subarray(4));
  f.pool[`token${side}`].mint.tlvData = tlv;
  f.connection.getEpochInfo = async () => ({ epoch: 12, slotsInEpoch: 432_000, slotIndex: 1000 });
  f.connection.getMultipleAccountsInfo = async keys => {
    f.calls.accountReads = (f.calls.accountReads ?? 0) + 1;
    return keys.map(key => f.accounts[f.atas.findIndex(ata => ata.equals(key))]);
  };
  f.simulatedTokenAccount = amount => {
    const data = Buffer.alloc(182);
    AccountLayout.encode({ mint: new PublicKey(f.descriptor[`token${side}`]), owner, amount, delegateOption: 0, delegate: PublicKey.default,
      state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    data[165] = 2; data.writeUInt16LE(ExtensionType.ImmutableOwner, 166);
    data.writeUInt16LE(ExtensionType.TransferFeeAmount, 170); data.writeUInt16LE(8, 172);
    return { owner: TOKEN_2022_PROGRAM_ID.toBase58(), data: [data.toString('base64'), 'base64'] };
  };
  return { side, index, baseline: f.accounts[index] === null ? 0n : 123456n };
}

test('transfer-fee mixed compounding reinvests gross fee credits and taxes only external rounding residual', async () => {
  for (const nativeSide of ['X', 'Y']) {
    const f = fixture({ token2022: true, nativeSide, feesX: nativeSide === 'X' ? 10_000_001n : 7_123_456n,
      feesY: nativeSide === 'Y' ? 10_000_001n : 7_123_456n });
    const { side, index, baseline } = enableTransferFeeFixture(f);
    const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
    assert.equal(plan.claimsFees, true); assert.ok(plan.grossTargetXRaw > 0n); assert.ok(plan.grossTargetYRaw > 0n);
    assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
    assert.equal(plan.actualWalletXRaw, 0n); assert.equal(plan.actualWalletYRaw, 0n);
    assert.equal(plan.grossTargetXRaw + plan.withdrawnToWalletXRaw, BigInt(f.data.feeX.toString()));
    assert.equal(plan.grossTargetYRaw + plan.withdrawnToWalletYRaw, BigInt(f.data.feeY.toString()));
    const settlement = plan.transferFeeSettlements[side], grossResidual = plan[`withdrawnToWallet${side}Raw`];
    assert.equal(settlement.grossAmountRaw, grossResidual);
    assert.equal(settlement.transferFeeRaw, (grossResidual + 99n) / 100n);
    assert.equal(plan[`netWithdrawnToWallet${side}Raw`], grossResidual - settlement.transferFeeRaw);
    assert.deepEqual(plan.expectedSimulationTokenAccounts, [f.atas[index].toBase58()]);
    assert.equal(plan.validateSimulationTokenAccounts([f.simulatedTokenAccount(baseline + settlement.netAmountRaw)]), true);
    assert.equal(plan.validateSimulationTokenAccounts([f.simulatedTokenAccount(baseline - 1n)]), false);
    assert.equal(plan.validateSimulationPosition(f.account()), true);
    const params = f.params(plan);
    assert.equal(params.max_deposit_x_amount.toString(), '0'); assert.equal(params.max_deposit_y_amount.toString(), '0');
    assert.equal(params.min_withdraw_x_amount.toString(), String(plan.netWithdrawnToWalletXRaw));
    assert.equal(params.min_withdraw_y_amount.toString(), String(plan.netWithdrawnToWalletYRaw));
    assert.deepEqual(params.removes, []); assertFullFeeCoverage(f, params);
    if (side === 'X') {
      assert.equal(grossResidual, 1n);
      assert.equal(settlement.transferFeeRaw, 1n);
      assert.equal(settlement.netAmountRaw, 0n, 'one raw unit is entirely withheld while fee redeposit remains gross');
    }
  }
});

test('missing transfer-fee receiving ATA budgets its full 182-byte account and verifies newly created spendable balance', async () => {
  const f = fixture({ token2022: true, missingOther: true, feesX: 7_123_456n });
  const { side, index } = enableTransferFeeFixture(f);
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  assert.deepEqual([...f.calls.rentSizes].sort((a, b) => a - b), [165, 182]);
  assert.equal(plan.estimatedRentLamports, 2n * 1_488_440n);
  assert.deepEqual(plan.expectedSimulationTokenAccounts, [f.atas[index].toBase58()]);
  assert.equal(plan.validateSimulationTokenAccounts([null]), false);
  assert.equal(plan.validateSimulationTokenAccounts([f.simulatedTokenAccount(plan[`netWithdrawnToWallet${side}Raw`])]), true);
});

test('fee-only validates receiving accounts and blocks preexisting wrapped SOL', async () => {
  const f = fixture({ missingNative: false });
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  assert.equal(plan.estimatedRentLamports, 0n);
  f.accounts[0].owner = Keypair.generate().publicKey;
  await assert.rejects((await f.adapter()).buildFeeOnlyCompound(f.args()), { name: 'TokenInvalidAccountOwnerError' });
  const wrapped = fixture();
  await assert.rejects((await wrapped.adapter()).buildFeeOnlyCompound({ ...wrapped.args(), walletYRaw: 1n }), /Unwrap existing wrapped SOL/);
});

test('static fee-only verification rejects wallet caps, removals and changed zero-gap coverage', async () => {
  const changes = [p => { p.max_deposit_x_amount = new BN(1); }, p => { p.max_deposit_y_amount = new BN(1); },
    p => { p.removes = [{ min_bin_id: 80, max_bin_id: 100, bps: 1, padding: Array(16).fill(0) }]; },
    p => { p.removes = [{ min_bin_id: 80, max_bin_id: 100, bps: 0, padding: Array(16).fill(0) }]; },
    p => { p.adds[0].x0 = new BN(1); }, p => { p.adds[0].y0 = new BN(1); },
    p => { p.adds[0].min_delta_id++; }, p => { p.adds[0].max_delta_id--; },
    p => { p.adds[0].delta_y = new BN(1); }, p => { p.adds[0].bit_flag = 1; },
    p => { p.adds[0].favor_x_in_active_id = true; }, p => { p.adds.shift(); },
    p => { p.should_claim_fee = false; }, p => { p.should_claim_reward = true; },
    p => { p.max_active_bin_slippage = 1; }, p => { p.shrink_mode = sdk.ShrinkMode.ShrinkBoth; },
    p => { p.adds.at(-1).x0 = p.adds.at(-1).x0.addn(1); }];
  for (const change of changes) {
    const f = fixture({ feesX: 7_123_456n }), decode = f.coder.decode.bind(f.coder);
    f.coder.decode = (...args) => { const decoded = decode(...args); change(decoded.data.params); return decoded; };
    await assert.rejects((await f.adapter()).buildFeeOnlyCompound(f.args()), /Fee compounding (weakened|changed)/);
  }
});

test('historical fee harvest coverage adds zero capital outside the actual fee target', async () => {
  const f = fixture({ active: false, activeBin: 101, feesY: 10_000_001n });
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  const p = f.params(plan);
  assertFullFeeCoverage(f, p);
  assert.deepEqual(p.removes, []);
  assert.equal(f.data.positionBinData[0].positionLiquidity, '0');
  assert.equal(f.data.positionBinData[0].positionFeeYAmount, '10000001');
  assert.deepEqual(plan.fundedBinIds, [99, 100]);
  assert.equal(p.adds[0].min_delta_id + p.active_id, 80);
  assert.equal(p.adds[0].max_delta_id + p.active_id, 99);
  const amounts = p.adds.flatMap(add => sdk.toAmountIntoBins(new BN(p.active_id), new BN(add.min_delta_id),
    new BN(add.max_delta_id), add.delta_x, add.delta_y, add.x0, add.y0, new BN(4), add.favor_x_in_active_id));
  for (const amount of amounts) {
    assert.equal(amount.amountX.toString(), '0');
    assert.equal(amount.amountY.toString(), amount.binId.toNumber() === 100 ? '10000001' : '0');
  }
  assert.equal(plan.grossTargetYRaw, 10_000_001n);
  assert.equal(plan.authorizedWalletXRaw, 0n); assert.equal(plan.authorizedWalletYRaw, 0n);
  assert.equal(plan.validateSimulationPosition(f.account()), true);
  // SDK off-chain empty-removes quotes do not model the deployed program's
  // touched-bin fee harvesting. Native behavior is validated separately by SVM.
});

test('historical fee coverage includes the overflow bitmap even when fee deposits stay in default bins', async () => {
  const f = fixture({ activeBin: 35839 });
  f.data.lowerBinId = 35820; f.data.upperBinId = 35840;
  for (const [index, bin] of f.data.positionBinData.entries()) {
    bin.binId = f.data.lowerBinId + index;
    bin.positionLiquidity = index === 18 || index === 19 ? '100' : '0';
    bin.positionXAmount = index === 18 ? '20000000' : index === 19 ? '10000000' : '0';
    bin.positionYAmount = index === 18 ? '20000000' : '0';
    bin.positionFeeYAmount = index === 20 ? '10000001' : '0';
  }
  const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
  const p = f.params(plan);
  assert.deepEqual(plan.fundedBinIds, [35838, 35839]);
  assertFullFeeCoverage(f, p);
  assert.equal(realFeeAdds(p).length, 1);
  assert.equal(realFeeAdds(p)[0].min_delta_id + p.active_id, 35838);
  assert.equal(sdk.isOverflowDefaultBinArrayBitmap(sdk.binIdToBinArrayIndex(new BN(35838))), false);
  assert.equal(sdk.isOverflowDefaultBinArrayBitmap(sdk.binIdToBinArrayIndex(new BN(35840))), true);
  assert.deepEqual(p.removes, []);
  assert.equal(p.adds.at(-1).max_delta_id + p.active_id, 35840);
  const layout = sdk.IDL.instructions.find(ix => ix.name === 'rebalance_liquidity');
  const bitmapIndex = layout.accounts.findIndex(account => account.name === 'bin_array_bitmap_extension');
  assert.ok(f.protocol(plan)[0].keys[bitmapIndex].pubkey.equals(sdk.deriveBinArrayBitmapExtension(f.pool.pubkey, programId)[0]));
  const coverage = sdk.getBinArrayAccountMetasCoverage(new BN(35820), new BN(35840), f.pool.pubkey, programId);
  assert.deepEqual(f.protocol(plan)[0].keys.slice(-coverage.length).map(key => key.pubkey.toBase58()), coverage.map(key => key.pubkey.toBase58()));
});

test('encoded single-bin fee amounts match pinned SDK raw precision conversion', async () => {
  for (const activeBin of [-500, -1, 0, 99]) {
    const f = fixture({ activeBin, feesX: 7_123_456n, feesY: 10_000_001n });
    f.data.lowerBinId = activeBin; f.data.upperBinId = activeBin + 1;
    f.data.positionBinData = [activeBin, activeBin + 1].map(binId => ({ ...f.data.positionBinData[19], binId }));
    const plan = await (await f.adapter()).buildFeeOnlyCompound(f.args());
    let x = 0n, y = 0n;
    for (const add of f.params(plan).adds) {
      assert.equal(add.bit_flag, 0);
      const amounts = sdk.toAmountIntoBins(new BN(activeBin), new BN(add.min_delta_id), new BN(add.max_delta_id),
        add.delta_x, add.delta_y, add.x0, add.y0, new BN(4), add.favor_x_in_active_id);
      for (const amount of amounts) { x += BigInt(amount.amountX.toString()); y += BigInt(amount.amountY.toString()); }
    }
    assert.equal(x, plan.grossTargetXRaw); assert.equal(y, plan.grossTargetYRaw);
    assert.equal(x + plan.withdrawnToWalletXRaw, plan.claimedFeeXRaw);
    assert.equal(y + plan.withdrawnToWalletYRaw, plan.claimedFeeYRaw);
  }
});
