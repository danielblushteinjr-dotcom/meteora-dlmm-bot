import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, ComputeBudgetProgram } from '@solana/web3.js';
import { AccountLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { buildNativeRebalanceInstructions } from '../src/native-rebalance-builder.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), DLMM = sdk.default ?? sdk, BN = require('bn.js');
const key = () => Keypair.generate().publicKey, bn = value => new BN(String(value));
const native = new PublicKey('So11111111111111111111111111111111111111112');
const instructionShape = instruction => ({ program: instruction.programId.toBase58(), data: instruction.data.toString('base64'),
  keys: instruction.keys.map(meta => ({ address: meta.pubkey.toBase58(), signer: meta.isSigner, writable: meta.isWritable })) });
const coreInstructions = built => [...built.initBinArrayInstructions, ...built.rebalancePositionInstruction]
  .filter(instruction => !instruction.programId.equals(ComputeBudgetProgram.programId)).map(instructionShape);

function fixture({ nativeSide = 'Y', token2022 = false, missingBins = false, missingBitmap = false, activeId = 30, claimFees = false } = {}) {
  const calls = [], accounts = new Map(), owner = key(), poolKey = key(), position = key();
  const connection = { commitment: 'confirmed',
    async getMultipleAccountsInfo(addresses) { calls.push({ method: 'getMultipleAccountsInfo', addresses: addresses.map(String) }); return addresses.map(address => accounts.get(String(address)) ?? null); },
    async getAccountInfo(address) { calls.push({ method: 'getAccountInfo', address: String(address) }); return accounts.get(String(address)) ?? null; },
    async getMinimumBalanceForRentExemption(size) { calls.push({ method: 'getMinimumBalanceForRentExemption', size }); return 1000 + size * 100; },
    async simulateTransaction() { calls.push({ method: 'simulateTransaction' }); return { value: { err: null, unitsConsumed: 200000 } }; } };
  const program = sdk.createProgram(connection), programId = program.programId;
  const mintX = nativeSide === 'X' ? native : key(), mintY = nativeSide === 'Y' ? native : key();
  const programX = token2022 && nativeSide !== 'X' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const programY = token2022 && nativeSide !== 'Y' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const descriptor = { address: String(poolKey), tokenX: String(mintX), tokenY: String(mintY), decimalsX: 9, decimalsY: 9,
    programX: String(programX), programY: String(programY), nativeSolSide: nativeSide };
  const state = { activeId, binStep: 4, tokenXMint: mintX, tokenYMint: mintY, reserveX: key(), reserveY: key(), oracle: key(), rewardInfos: [] };
  const token = (mint, ownerProgram) => ({ publicKey: mint, owner: ownerProgram, transferHookAccountMetas: [],
    mint: { address: mint, decimals: 9, tlvData: Buffer.alloc(0), isInitialized: true } });
  const pool = new DLMM(poolKey, program, state, null, token(mintX, programX), token(mintY, programY), [], {}, { cluster: 'mainnet-beta' });
  const current = { address: String(position) }, response = { rebalancePosition: { owner, address: position, lbPair: state,
    shouldClaimFee: claimFees, shouldClaimReward: false }, simulationResult: {
    actualAmountXDeposited: bn(0), actualAmountYDeposited: bn(0), actualAmountXWithdrawn: bn(7), actualAmountYWithdrawn: bn(11), rentalCostLamports: bn(0),
    depositParams: [{ minDeltaId: 0, maxDeltaId: 1, x0: bn(123), y0: bn(456), deltaX: bn(0), deltaY: bn(0), bitFlag: 0,
      favorXInActiveId: true, padding: Array(16).fill(0) }],
    withdrawParams: [{ minBinId: activeId - 2, maxBinId: activeId - 1, bps: 10000, padding: Array(16).fill(0) }] } };
  const zero = type => typeof type === 'string' ? type === 'pubkey' ? PublicKey.default : type === 'bool' ? false
    : /^(u|i)(64|128|256)$/.test(type) ? bn(0) : 0 : type.array ? Array.from({ length: type.array[1] }, () => zero(type.array[0])) : object(type.defined.name);
  const object = name => Object.fromEntries(program.idl.types.find(type => type.name === name).type.fields.map(field => [field.name, zero(field.type)]));
  const encode = (name, value) => { const layout = program.coder.accounts.accountLayouts.get(name), data = Buffer.alloc(65536), size = layout.layout.encode(value, data);
    return Buffer.concat([Buffer.from(layout.discriminator), data.subarray(0, size)]); };
  const coverage = sdk.getRebalanceBinArrayIndexesAndBitmapCoverage(response.simulationResult.depositParams, response.simulationResult.withdrawParams, activeId, poolKey, programId);
  for (const index of coverage.binArrayIndexes) {
    const address = sdk.deriveBinArray(poolKey, index, programId)[0], data = object('binArray'); Object.assign(data, { index, lbPair: poolKey, version: sdk.BIN_ARRAY_DEFAULT_VERSION });
    accounts.set(String(address), missingBins ? null : { owner: programId, data: encode('binArray', data) });
  }
  accounts.set(String(programId), { owner: key(), executable: true, data: Buffer.alloc(0) });
  if (!coverage.binArrayBitmap.equals(programId)) {
    const bitmap = object('binArrayBitmapExtension'); bitmap.lbPair = poolKey;
    accounts.set(String(coverage.binArrayBitmap), missingBitmap ? null : { owner: programId, data: encode('binArrayBitmapExtension', bitmap) });
  }
  const atas = [getAssociatedTokenAddressSync(mintX, owner, false, programX), getAssociatedTokenAddressSync(mintY, owner, false, programY)];
  for (const [index, address] of atas.entries()) {
    const data = Buffer.alloc(AccountLayout.span), mint = index === 0 ? mintX : mintY;
    AccountLayout.encode({ mint, owner, amount: 0n, delegateOption: 0, delegate: PublicKey.default, state: 1,
      isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    accounts.set(String(address), (index === 0 ? nativeSide === 'X' : nativeSide === 'Y') ? null : { owner: index === 0 ? programX : programY, data });
  }
  return { connection, calls, accounts, owner, pool, descriptor, current, response, coverage, atas,
    args: changes => ({ connection, pool, descriptor, owner, current, response, compoundFees: claimFees, ...changes }) };
}

test('local builder preserves pinned SDK core/setup bytes for both SOL sides, token programs, fee intent and bin creation', async () => {
  for (const nativeSide of ['X', 'Y']) for (const token2022 of [false, true]) for (const missingBins of [false, true]) {
    const f = fixture({ nativeSide, token2022, missingBins, claimFees: missingBins });
    const expected = await f.pool.rebalancePosition(f.response, bn(0), f.owner, 0);
    f.calls.length = 0;
    const actual = await buildNativeRebalanceInstructions(f.args());
    assert.deepEqual(coreInstructions(actual), coreInstructions(expected));
    assert.equal(f.calls.filter(call => call.method === 'getMultipleAccountsInfo').length, 1);
    assert.equal(f.calls.filter(call => call.method === 'getAccountInfo' || call.method === 'simulateTransaction').length, 0);
    assert.ok(actual.estimatedRentLamports > 0n);
    const p = f.pool.program.coder.instruction.decode(actual.rebalancePositionInstruction.find(ix => ix.programId.equals(f.pool.program.programId)).data).data.params;
    assert.equal(p.maxDepositXAmount.toString(), '0'); assert.equal(p.maxDepositYAmount.toString(), '0');
    assert.equal(p.minWithdrawXAmount.toString(), '7'); assert.equal(p.minWithdrawYAmount.toString(), '11');
    assert.equal(p.maxActiveBinSlippage, 0); assert.equal(p.shouldClaimFee, missingBins); assert.equal(p.shouldClaimReward, false);
  }
});

test('one fresh setup batch replaces five SDK builder RPCs and a separate ATA rent account read', async () => {
  const f = fixture(); await f.pool.rebalancePosition(f.response, bn(0), f.owner, 0);
  assert.deepEqual(f.calls.map(call => call.method).sort(), ['getAccountInfo', 'getAccountInfo', 'getAccountInfo', 'getMultipleAccountsInfo', 'simulateTransaction']);
  // The previous adapter additionally inspected both ATAs for its rent budget.
  await f.connection.getMultipleAccountsInfo(f.atas, 'confirmed');
  await f.connection.getMinimumBalanceForRentExemption(AccountLayout.span, 'confirmed');
  assert.equal(f.calls.length, 7);
  f.calls.length = 0;
  const built = await buildNativeRebalanceInstructions(f.args());
  assert.deepEqual(f.calls.map(call => call.method), ['getMultipleAccountsInfo', 'getMinimumBalanceForRentExemption']);
  assert.equal(built.estimatedRentLamports, 17500n);
  assert.deepEqual(new Set(f.calls[0].addresses).size, f.calls[0].addresses.length);
});

test('bitmap overflow uses the same pinned SDK instruction and independently verifies bitmap ownership', async () => {
  const f = fixture({ activeId: 40000 });
  const expected = await f.pool.rebalancePosition(f.response, bn(0), f.owner, 0);
  assert.deepEqual(coreInstructions(await buildNativeRebalanceInstructions(f.args())), coreInstructions(expected));
  f.accounts.set(String(f.coverage.binArrayBitmap), { owner: key(), data: Buffer.alloc(1) });
  await assert.rejects(buildNativeRebalanceInstructions(f.args()), /another pool or program/);
  const missing = fixture({ activeId: 40000, missingBitmap: true, missingBins: true });
  const expectedSetup = await missing.pool.rebalancePosition(missing.response, bn(0), missing.owner, 0);
  assert.deepEqual(coreInstructions(await buildNativeRebalanceInstructions(missing.args())), coreInstructions(expectedSetup));
});

test('quote identity, wallet debit, fee/reward intent and complete receiving snapshots fail closed', async () => {
  for (const change of [f => { f.response.simulationResult.actualAmountXDeposited = bn(1); },
    f => { f.response.rebalancePosition.shouldClaimReward = true; }, f => { f.response.rebalancePosition.shouldClaimFee = true; },
    f => { f.response.rebalancePosition.owner = key(); }, f => { f.response.rebalancePosition.address = key(); },
    f => { f.response.rebalancePosition.lbPair = { ...f.pool.lbPair, activeId: 31 }; },
    f => { f.response.simulationResult.actualAmountXWithdrawn = bn(-1); },
    f => { f.response.simulationResult.actualAmountXWithdrawn = Number.MAX_SAFE_INTEGER + 1; },
    f => { f.response.simulationResult.actualAmountYDeposited = 0; },
    f => { f.connection.getMultipleAccountsInfo = async addresses => Array(addresses.length); },
    f => { f.pool.getPotentialToken2022IxDataAndAccounts = () => ({ slices: [{}], accounts: [] }); }]) {
    const f = fixture(); change(f); await assert.rejects(buildNativeRebalanceInstructions(f.args()));
  }
  const f = fixture(); const account = f.accounts.get(String(f.atas[0]));
  AccountLayout.encode({ ...AccountLayout.decode(account.data), owner: key() }, account.data);
  await assert.rejects(buildNativeRebalanceInstructions(f.args()), /another wallet or mint/);
});
