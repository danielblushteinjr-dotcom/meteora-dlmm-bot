import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, MintLayout, AccountLayout, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, decodeCloseAccountInstruction } from '@solana/spl-token';
import { buildEdgeRebalance, decodeEdgePreviewSnapshot, edgePreviewAccountAddresses } from '../src/edge-rebalance.mjs';
import { centeredEdgeRange } from '../src/edge-range.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor');
const key = () => Keypair.generate().publicKey, bn = value => new BN(String(value));
const programId = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
const mintAccount = (decimals = 9) => {
  const data = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000000n, decimals,
    isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, data);
  return { owner: TOKEN_PROGRAM_ID, data, lamports: 1500000, executable: false };
};
const reserve = (mint, owner) => {
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint, owner, amount: 1000000000n, delegateOption: 0, delegate: PublicKey.default,
    state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  return { owner: TOKEN_PROGRAM_ID, data, lamports: 1500000, executable: false };
};
const simulated = account => account === null ? null : { ...account, owner: account.owner.toBase58(), data: [account.data.toString('base64'), 'base64'] };

function fixture(width = 20) {
  const owner = key(), poolKey = key(), positionKey = key(), mintX = key(), mintY = new PublicKey('So11111111111111111111111111111111111111112');
  const descriptor = { address: poolKey.toBase58(), tokenX: mintX.toBase58(), tokenY: mintY.toBase58(),
    decimalsX: 9, decimalsY: 9, programX: TOKEN_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58() };
  const current = { address: positionKey.toBase58(), hasLiquidity: true, minBinId: 97, maxBinId: 101, allocatedMinBinId: 80, allocatedMaxBinId: 149 };
  const state = { tokenXMint: mintX, tokenYMint: mintY, reserveX: key(), reserveY: key(), activeId: 99, binStep: 4, status: sdk.PairStatus.Enabled,
    activationType: sdk.ActivationType.Slot, rewardInfos: [{ mint: PublicKey.default }, { mint: PublicKey.default }],
    parameters: { baseFactor: 0, baseFeePowerFactor: 0, filterPeriod: 30, decayPeriod: 60, reductionFactor: 0,
      maxVolatilityAccumulator: 10000, variableFeeControl: 0 },
    vParameters: { lastUpdateTimestamp: bn(0), indexReference: 99, volatilityAccumulator: 0, volatilityReference: 0 } };
  const rawPosition = { lbPair: poolKey, owner, feeOwner: PublicKey.default, lowerBinId: 80, upperBinId: 149,
    liquidityShares: Array.from({ length: 70 }, (_, index) => bn(index === 19 ? 100 : 0)), rewardInfos: [], feeInfos: [] };
  const instructionCoder = new BorshInstructionCoder(sdk.IDL);
  const decoded = new Map([['pool', state]]);
  const pool = { pubkey: poolKey, lbPair: state, program: { programId, coder: { instruction: instructionCoder,
    accounts: { decode: (name, data) => name === 'positionV2' ? rawPosition : decoded.get(data.toString()) } } }, rewards: [null, null] };
  const range = centeredEdgeRange({ activeBin: state.activeId, width });
  const addresses = edgePreviewAccountAddresses({ pool, descriptor, current, range });
  const map = Object.fromEntries(addresses.map(address => [address, null]));
  map[poolKey.toBase58()] = simulated({ owner: programId, data: Buffer.from('pool') });
  map[positionKey.toBase58()] = simulated({ owner: programId, data: Buffer.concat([
    Buffer.from(sdk.getAccountDiscriminator('positionV2')), Buffer.alloc(Number(sdk.POSITION_MIN_SIZE))]) });
  map[mintX.toBase58()] = simulated(mintAccount()); map[mintY.toBase58()] = simulated(mintAccount());
  map[state.reserveX.toBase58()] = simulated(reserve(mintX, poolKey));
  map[state.reserveY.toBase58()] = simulated(reserve(mintY, poolKey));
  const clock = Buffer.alloc(40); clock.writeBigUInt64LE(1000n, 0); clock.writeBigUInt64LE(1n, 16); clock.writeBigInt64LE(1000n, 32);
  map[SYSVAR_CLOCK_PUBKEY.toBase58()] = simulated({ owner: key(), data: clock });
  const binKeys = sdk.getBinArrayAccountMetasCoverage(bn(80), bn(149), poolKey, programId).map(meta => meta.pubkey);
  binKeys.forEach((address, index) => {
    const name = `bins${index}`;
    map[address.toBase58()] = simulated({ owner: programId, data: Buffer.from(name) });
    decoded.set(name, { lbPair: poolKey, bins: Array.from({ length: 70 }, () => ({ amountX: bn(100000), amountY: bn(100000), liquiditySupply: bn(10000) })) });
  });
  const data = { owner, feeOwner: PublicKey.default, lowerBinId: 80, upperBinId: 149, totalXAmount: '1000', totalYAmount: '2000',
    feeX: bn(0), feeY: bn(0), positionBinData: Array.from({ length: 70 }, (_, index) => ({ binId: 80 + index,
      price: '1', pricePerToken: '1', binXAmount: '100000', binYAmount: '100000', binLiquidity: '10000',
      positionLiquidity: index === 19 ? '100' : '0', positionXAmount: index === 19 ? '1000' : '0', positionYAmount: index === 19 ? '2000' : '0',
      positionFeeXAmount: '0', positionFeeYAmount: '0', positionRewardAmount: ['0', '0'] })) };
  const connection = { getMultipleAccountsInfo: () => { throw new Error('B must not reread pre-A state.'); },
    getMinimumBalanceForRentExemption: async () => 1500000 };
  const decode = changes => decodeEdgePreviewSnapshot({ connection, pool, descriptor, owner, current, range, previewAccountMap: map,
    processPosition: async () => data, ...changes });
  const ataX = getAssociatedTokenAddressSync(mintX, owner), ataY = getAssociatedTokenAddressSync(mintY, owner);
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], programId);
  const accounts = { position: positionKey, lb_pair: poolKey, bin_array_bitmap_extension: programId, user_token_x: ataX, user_token_y: ataY,
    reserve_x: state.reserveX, reserve_y: state.reserveY, token_x_mint: mintX, token_y_mint: mintY, owner, rent_payer: owner,
    token_x_program: TOKEN_PROGRAM_ID, token_y_program: TOKEN_PROGRAM_ID, memo_program: sdk.MEMO_PROGRAM_ID,
    system_program: SystemProgram.programId, event_authority: eventAuthority, program: programId };
  const layout = sdk.IDL.instructions.find(item => item.name === 'rebalance_liquidity');
  const phase = (name, changes = {}) => {
    const minimum = name === 'A' ? state.activeId : range.minBinId, maximum = name === 'A' ? state.activeId : range.maxBinId;
    const params = { active_id: state.activeId, max_active_bin_slippage: 0, should_claim_fee: false, should_claim_reward: false,
      min_withdraw_x_amount: bn(0), max_deposit_x_amount: bn(0), min_withdraw_y_amount: bn(0), max_deposit_y_amount: bn(0),
      shrink_mode: 3, padding: Array(31).fill(0), removes: [{ min_bin_id: name === 'A' ? current.minBinId : state.activeId,
        max_bin_id: name === 'A' ? current.maxBinId : state.activeId, bps: 10000, padding: Array(16).fill(0) }],
      adds: [{ min_delta_id: minimum - state.activeId, max_delta_id: maximum - state.activeId, x0: bn(100), y0: bn(100),
        delta_x: bn(0), delta_y: bn(0), bit_flag: 0, favor_x_in_active_id: true, padding: Array(16).fill(0) }] };
    const ix = new TransactionInstruction({ programId,
      data: instructionCoder.encode('rebalance_liquidity', { params, remaining_accounts_info: { slices: [] } }),
      keys: layout.accounts.map(meta => ({ pubkey: accounts[meta.name], isSigner: !!meta.signer,
        isWritable: !!meta.writable && !(meta.optional && accounts[meta.name].equals(programId)) })) });
    return { kind: 'rebalance', fundingMode: 'wallet', transactions: [new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(owner, ataX, owner, mintX),
      createAssociatedTokenAccountIdempotentInstruction(owner, ataY, owner, mintY), ix,
      createCloseAccountInstruction(ataY, owner, owner))], signers: [], positionAddress: current.address,
      expectedActiveBin: state.activeId, expectedSimulationPosition: { address: current.address }, validateSimulationPosition: () => true,
      authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n,
      nativeDebitLamports: 0n, estimatedRentLamports: 100n, claimsFees: false, ...changes };
  };
  const calls = [];
  const args = { connection, pool, descriptor, owner, current, range, buildPhaseA: async () => { calls.push('A'); return phase('A'); },
    previewPhaseA: async plan => { calls.push('preview'); assert(plan.previewAccountAddresses.includes(SYSVAR_CLOCK_PUBKEY.toBase58())); return [{ previewAccountMap: map }]; },
    buildPhaseB: async snapshot => { calls.push('B'); assert(snapshot.positionData === data); return phase('B'); },
    decodePreviewSnapshot: async options => { assert.equal(options.previewAccountMap, map); return decode(); } };
  return { owner, pool, descriptor, current, range, map, state, rawPosition, binKeys, data, connection, decode, phase, args, calls, ataY, instructionCoder };
}

test('edge pipeline uses actual unsigned post-A state and combines two native stages atomically', async () => {
  const f = fixture(), result = await buildEdgeRebalance(f.args);
  assert.deepEqual(f.calls, ['A', 'preview', 'B']);
  assert.equal(result.transaction.instructions.filter(ix => ix.programId.equals(programId)).length, 2);
  assert.equal(result.transaction.instructions.filter(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).length, 2);
  const closes = result.transaction.instructions.filter(ix => ix.programId.equals(TOKEN_PROGRAM_ID));
  assert.equal(closes.length, 1); assert(decodeCloseAccountInstruction(closes[0]).keys.account.pubkey.equals(f.ataY));
  assert.equal(result.transaction.instructions.at(-1), closes[0]);
  assert.equal(result.estimatedRentLamports, 200n); assert.equal(result.claimsFees, false);
  for (const side of ['X', 'Y']) {
    const ata = getAssociatedTokenAddressSync(new PublicKey(f.descriptor[`token${side}`]), f.owner);
    assert(result.previewAccountAddresses.includes(ata.toBase58()), 'actual preview must request the owner token accounts');
  }
});

test('edge stages reject unrelated wallet capital, extra signers, missing proofs, changed ranges and extra claims', async () => {
  for (const change of [{ authorizedWalletXRaw: 1n }, { actualWalletYRaw: 1n }, { nativeDebitLamports: 1n },
    { signers: [{}] }, { expectedSimulationPosition: null }, { validateSimulationPosition: undefined }, { positionAddress: key().toBase58() }]) {
    const f = fixture(); f.args.buildPhaseA = async () => f.phase('A', change);
    await assert.rejects(buildEdgeRebalance(f.args)); assert.deepEqual(f.calls, []);
  }
  const changed = fixture(); changed.args.buildPhaseB = async () => changed.phase('B', { claimsFees: true });
  await assert.rejects(buildEdgeRebalance(changed.args));
  const range = fixture(); range.args.range = { ...range.range, minBinId: range.range.minBinId + 1 };
  await assert.rejects(buildEdgeRebalance(range.args), /exact centered/);
});

test('edge stages reject positive wallet limits, relaxed active guards, principal-range changes and LP closing', async () => {
  for (const mutate of [p => { p.max_deposit_x_amount = bn(1); }, p => { p.max_active_bin_slippage = 1; },
    p => { p.removes[0].min_bin_id--; }, p => { p.removes[0].bps = 9999; }, p => { p.adds[0].max_delta_id++; }]) {
    const f = fixture(); f.args.buildPhaseA = async () => {
      const plan = f.phase('A'), ix = plan.transactions[0].instructions[2];
      const decoded = f.instructionCoder.decode(ix.data); mutate(decoded.data.params);
      ix.data = f.instructionCoder.encode(decoded.name, decoded.data); return plan;
    };
    await assert.rejects(buildEdgeRebalance(f.args));
  }
});

test('missing preview and unrelated program or wallet SOL transfers never reach a final atomic plan', async () => {
  const missing = fixture(); missing.args.previewPhaseA = async () => [{}];
  await assert.rejects(buildEdgeRebalance(missing.args), /actual account state/);
  for (const external of [new TransactionInstruction({ programId: key(), keys: [], data: Buffer.alloc(0) }),
    SystemProgram.transfer({ fromPubkey: key(), toPubkey: key(), lamports: 1 })]) {
    const f = fixture(); f.args.buildPhaseB = async () => {
      const plan = f.phase('B'); plan.transactions[0].add(external); return plan;
    };
    await assert.rejects(buildEdgeRebalance(f.args), /unrelated|wallet SOL/);
  }
});

test('actual preview decoder validates LP, pool, mint, reserve and bin-array identities before quoting B', async () => {
  const f = fixture(), snapshot = await f.decode();
  assert.notEqual(snapshot.pool, f.pool); assert.equal(snapshot.pool.lbPair, f.state);
  assert.equal(snapshot.sdkPosition.publicKey.toBase58(), f.current.address);
  assert.equal(snapshot.positionData.totalXAmount, '1000'); assert.equal(snapshot.activeBin.amountY.toString(), '100000');
  assert.equal(f.pool.tokenX, undefined, 'live pool state must not be overwritten by its preview');
  const badOwner = fixture(); badOwner.rawPosition.owner = key();
  await assert.rejects(badOwner.decode(), /another pool or wallet/);
  const badMint = fixture(); badMint.state.tokenYMint = key(); await assert.rejects(badMint.decode(), /identity/);
  const badBins = fixture(); badBins.map[badBins.binKeys[0].toBase58()].owner = key().toBase58();
  await assert.rejects(badBins.decode(), /bin array/);
  const absent = fixture(); delete absent.map[SYSVAR_CLOCK_PUBKEY.toBase58()]; await assert.rejects(absent.decode(), /missing/);
});

test('historical phase-A preview requires actual narrow allocation and ignores absent unallocated legacy padding', async () => {
  const f = fixture(5);
  f.rawPosition.lowerBinId = 97; f.rawPosition.upperBinId = 101;
  f.rawPosition.liquidityShares = Array.from({ length: 70 }, (_, index) => bn(index === 2 ? 100 : 0));
  f.map[f.binKeys[1].toBase58()] = null;
  let processed = 0;
  const processPosition = async (...args) => {
    processed++;
    assert.deepEqual([...args[8].keys()], [f.binKeys[0].toBase58()]);
    return { ...f.data, lowerBinId: 97, upperBinId: 101,
      positionBinData: f.data.positionBinData.filter(bin => bin.binId >= 97 && bin.binId <= 101) };
  };
  const snapshot = await f.decode({ processPosition });
  assert.equal(snapshot.positionData.lowerBinId, 97); assert.equal(snapshot.positionData.upperBinId, 101);
  assert.equal(processed, 1);
  f.map[f.binKeys[0].toBase58()] = null;
  await assert.rejects(f.decode({ processPosition }), /missing/);
  assert.equal(processed, 1, 'a missing actual allocated array never reaches SDK processing');
});

test('a one-sided post-A position cannot silently open an incompletely funded centered range', async () => {
  const f = fixture(); await assert.rejects(f.decode({ processPosition: async () => ({ ...f.data, totalYAmount: '0' }) }), { code: 'EDGE_WAIT' });
  const shifted = fixture(); shifted.rawPosition.liquidityShares[19] = bn(0); shifted.rawPosition.liquidityShares[18] = bn(100);
  await assert.rejects(shifted.decode(), /exclusively in the active bin/);
});

test('phase-B local quote uses the actual simulated pool, position and active-bin data without chain-state rereads', async () => {
  const f = fixture(5), snapshot = await f.decode();
  const parameters = sdk.buildLiquidityStrategyParameters(bn(1000), bn(2000), bn(-2), bn(2), bn(4), true, bn(99),
    sdk.getLiquidityStrategyParameterBuilder(sdk.StrategyType.Spot));
  const response = await snapshot.pool.simulateRebalancePosition(snapshot.sdkPosition.publicKey, snapshot.positionData, false, false,
    [{ minDeltaId: bn(-2), maxDeltaId: bn(2), ...parameters, favorXInActiveBin: true }],
    [{ minBinId: bn(99), maxBinId: bn(99), bps: bn(10000) }]);
  assert.equal(response.rebalancePosition.lbPair, f.state); assert.equal(response.binArrayCount, 0);
  assert.equal(response.bitmapExtensionCost, 0, 'the SDK program-ID sentinel does not require a bitmap allocation');
  assert.equal(response.simulationResult.actualAmountXDeposited.toString(), '0');
  assert.equal(response.simulationResult.actualAmountYDeposited.toString(), '0');
  await assert.rejects(snapshot.pool.simulateRebalancePosition(snapshot.sdkPosition.publicKey, snapshot.positionData, true, false, [], []), /leave fees/);
});
