import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { previewEqualPrefix } from '../src/equal-prefix-preview.mjs';
import { createTransactionExecutor } from '../src/transactions.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';
import { decodeV1Transaction } from '../src/v1-transaction.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

function fixture({ includeSwap = true } = {}) {
  const f = positionCreditFixture(), calls = [], extra = f.pool.toBase58();
  const source = new Transaction().add(...f.plan.transactions[0].instructions.slice(0, includeSwap ? 2 : 1));
  const native = { owner: SystemProgram.programId.toBase58(), executable: false, data: ['', 'base64'], lamports: 1_999_945_000 };
  const position = { owner: f.program.toBase58(), executable: false, data: ['AA==', 'base64'], lamports: 1000 };
  const plan = { ...f.plan, edgeEqual: undefined, transactions: [source], previewAccountAddresses: [extra],
    expectedSimulationPosition: { owner: f.owner.toBase58(), address: f.position.toBase58(), poolAddress: f.pool.toBase58() },
    validateSimulationPosition: account => account === position };
  delete plan.simulationStateAccounts; delete plan.validateSimulationState;
  const connection = {
    async getLatestBlockhash() { calls.push('getLatestBlockhash'); return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 1000 }; },
    async getBalance() { calls.push('getBalance'); return 2_000_000_000; },
    async getFeeForMessage() { calls.push('getFeeForMessage'); return { value: 55_000 }; },
    async simulateTransaction(transaction, options) { calls.push({ method: 'simulateTransaction', transaction, options });
      return { context: { slot: 100 }, value: { err: null, accounts: [native, position, null] } }; },
    async sendRawTransaction() { assert.fail('An unsigned preview cannot submit.'); },
  };
  return { ...f, source, plan, calls, native, positionAccount: position, connection,
    args: changes => ({ connection, owner: f.owner, plan, minContextSlot: 90, ...changes }) };
}

function activePrefix() {
  const f = fixture(), modeId = f.plan.edgeModeId;
  for (const field of ['edgeEqual','edgeFollow','edgeModeId','edgeModeRevision','edgeModePortfolioFingerprint','edgeWidth','edgeAction','conversionPolicy','assertEdgeModeAuthorized']) delete f.plan[field];
  Object.assign(f.plan, { activeFollow: true, placement: 'active-range', activeModeId: modeId, activeModeRevision: 2,
    activeModePortfolioFingerprint: 'a'.repeat(64), activeWidth: 5, activeConversionPolicy: 'full', strategyVersion: 5,
    assertActiveModeAuthorized: () => true });
  return f;
}

test('Active v7 Spot prefixes preserve distinct non-rebuilding authorization and cannot masquerade as equal plans', async () => {
  for (const width of [1, 5, 10, 100]) {
    const f = activePrefix();
    Object.assign(f.plan, { strategyVersion: 7, distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step',
      activeConversionPolicy: 'recycled-only', feeDistribution: 'spot', activeWidth: width });
    const result = await previewEqualPrefix(f.args({ config: { minReserveLamports: 50_000_000n } }));
    assert.equal(result.simulationContext.slot, 100);
    f.plan.activeRecycle = true;
    await assert.rejects(previewEqualPrefix(f.args()), { code: 'PREVIEW_INVALID' });
  }
});

test('Active v8 prefixes bind combined-fee no-swap policy independently of historical modes', async () => {
  const f = activePrefix();
  Object.assign(f.plan, { strategyVersion: 8, distribution: 'spot', movement: 'bin-recycle', targetPolicy: 'one-bin-step',
    activeConversionPolicy: 'recycled-only', feeDistribution: 'spot', feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' });
  assert.equal((await previewEqualPrefix(f.args())).simulationContext.slot, 100);
  for (const change of [{ feeReinvestmentPolicy: 'swap' }, { combinedFeeThresholdUsdMicro: '10000000' }, { activeRecycle: true }]) {
    const original = { ...f.plan }; Object.assign(f.plan, change);
    await assert.rejects(previewEqualPrefix(f.args()), { code: 'PREVIEW_INVALID' }); Object.assign(f.plan, original);
    for (const key of Object.keys(change)) if (!(key in original)) delete f.plan[key];
  }
});

test('carry prefixes recheck authorization and use the higher unrelated native-wallet floor', async () => {
  const f = activePrefix(); let checks = 0;
  f.plan.positionCarry = { version: 1, receiptId: 'b'.repeat(64), owner: f.owner.toBase58(), poolAddress: f.pool.toBase58(),
    positionAddress: f.position.toBase58(), xRaw: '100', yRaw: '0' };
  f.plan.protectedWalletBalances = { xRaw: '9900', yRaw: '0', nativeLamports: '900000000' };
  f.plan.assertPositionCarryAuthorized = async () => { checks++; return true; };
  await previewEqualPrefix(f.args({ config: { minReserveLamports: 50_000_000n } }));
  assert(checks >= 3);
  const transaction = f.calls[0].transaction;
  const data = Buffer.from(transaction.message.serialize());
  assert(data.length > 0);
  delete f.plan.assertPositionCarryAuthorized;
  await assert.rejects(previewEqualPrefix(f.args()), { code: 'PREVIEW_INVALID' });
  f.plan.assertPositionCarryAuthorized = async () => false;
  await assert.rejects(previewEqualPrefix(f.args()), error => error.code === 'STALE_PLAN' && error.replanReason === 'position_carry_changed');
});

test('Active v6 unsigned prefixes retain distinct edge placement and require compatible policy metadata', async () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    const f = activePrefix();
    Object.assign(f.plan, { strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge', activeWidth: width });
    const result = await previewEqualPrefix(f.args({ config: { minReserveLamports: 50_000_000n } }));
    assert.equal(result.simulationContext.slot, 100); assert.equal(f.calls.length, 1);
  }
  for (const change of [{ movement: 'recenter' }, { targetPolicy: 'post-swap-center' }, { strategyVersion: 5 }]) {
    const f = activePrefix();
    Object.assign(f.plan, { strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge', ...change });
    await assert.rejects(previewEqualPrefix(f.args()), { code: 'PREVIEW_INVALID' });
    assert.equal(f.calls.length, 0);
  }
});

test('Active equal prefixes use the distinct Active authorization for every normal width', async () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    const f = activePrefix(); f.plan.activeWidth = width;
    const result = await previewEqualPrefix(f.args({ config: { minReserveLamports: 50_000_000n } }));
    assert.equal(result.simulationContext.slot, 100); assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].transaction.signatures.every(signature => signature.every(byte => byte === 0)), true);
  }
});

test('Active prefixes reject final/mixed/partial metadata and honor Active revocation', async () => {
  for (const change of [f => { f.plan.activeEqual = true; }, f => { f.plan.edgeEqual = true; }, f => { f.plan.edgeFollow = true; },
    f => { f.plan.edgeWidth = 5; }, f => { f.plan.conversionPolicy = 'full'; }, f => { f.plan.strategyVersion = 4; },
    f => { f.plan.manualActive = true; }, f => { f.plan.manualActive = false; },
    f => { f.plan.manualActiveRequestId = f.plan.activeModeId; }, f => { f.plan.manualActiveExpiresAtMs = 1000; },
    f => { f.plan.activeWidth = 6; }, f => { f.plan.activeModeId = undefined; }, f => { f.plan.activeModeRevision = 0; },
    f => { f.plan.activeModePortfolioFingerprint = undefined; }, f => { f.plan.assertActiveModeAuthorized = undefined; }]) {
    const f = activePrefix(); change(f);
    await assert.rejects(previewEqualPrefix(f.args()), { code: 'PREVIEW_INVALID' }); assert.equal(f.calls.length, 0);
  }
  const revoked = activePrefix(); let checks = 0;
  revoked.plan.assertActiveModeAuthorized = () => ++checks < 3;
  await assert.rejects(previewEqualPrefix(revoked.args()), { code: 'ACTIVE_MODE_CHANGED' });
  assert.equal(revoked.calls.length, 1);
});

test('prefix preview uses one RPC and the exact old executor guarded message without claiming a fee or expiry', async () => {
  const f = fixture();
  const old = createTransactionExecutor({ connection: f.connection, owner: f.owner, live: false });
  await old.execute(f.plan);
  assert.deepEqual(f.calls.slice(0, 3).sort(), ['getBalance', 'getFeeForMessage', 'getLatestBlockhash']);
  const previous = f.calls.find(call => call.method === 'simulateTransaction').transaction;
  f.calls.length = 0;
  const result = await previewEqualPrefix(f.args());
  assert.equal(f.calls.length, 1);
  const { transaction, options } = f.calls[0];
  assert.deepEqual(Buffer.from(transaction.message.serialize()), Buffer.from(previous.message.serialize()));
  assert.equal(options.replaceRecentBlockhash, true); assert.equal(options.sigVerify, false); assert.equal(options.minContextSlot, 90);
  assert.equal(options.commitment, 'confirmed'); assert.equal(options.accounts.encoding, 'base64');
  assert.deepEqual(options.accounts.addresses, [f.owner.toBase58(), f.position.toBase58(), f.pool.toBase58()]);
  assert.deepEqual(result.previewAccounts, { [f.owner.toBase58()]: f.native, [f.position.toBase58()]: f.positionAccount, [f.pool.toBase58()]: null });
  assert.equal(result.simulationContext.slot, 100); assert.equal(result.simulatedBalanceLamports, 1_999_945_000n);
  assert.equal(Object.hasOwn(result, 'feeLamports'), false); assert.equal(Object.hasOwn(result, 'blockhash'), false);
  assert.equal(transaction.signatures.every(signature => signature.every(byte => byte === 0)), true);
});

test('V1 prefixes keep every native reserve guard, remain unsigned, and return measured account data in one RPC', async () => {
  const f = fixture();
  f.plan.transactionVersion = 1; delete f.plan.addressLookupTables;
  const simulate = f.connection.simulateTransaction;
  f.connection.simulateTransaction = async (transaction, options) => {
    const decoded = decodeV1Transaction(transaction.serialize());
    assert.equal(decoded.version, 1);
    assert.equal(decoded.signatures[0].some(byte => byte !== 0), false);
    assert.equal(decoded.instructions.length, 5);
    for (const index of [0, 2, 4]) {
      assert.equal(decoded.instructions[index].programId.toBase58(), SystemProgram.programId.toBase58());
      assert.equal(decoded.instructions[index].data.readBigUInt64LE(4), 500000000n);
    }
    const result = await simulate(transaction, options);
    result.value.loadedAccountsDataSize = 3141592;
    return result;
  };
  const result = await previewEqualPrefix(f.args());
  assert.equal(f.calls.length, 1);
  assert.equal(result.loadedAccountsDataSize, 3141592);
  assert.equal(result.simulationContext.slot, 100);
});

test('V1 prefix error indices omit ComputeBudget entries and reject malformed resource metrics', async () => {
  for (const [index, code, reason] of [[1, 6003, 'position_amounts_changed_before_submission'], [3, 6039, 'swap_quote_changed_before_submission']]) {
    const f = fixture(); f.plan.transactionVersion = 1; delete f.plan.addressLookupTables;
    f.connection.simulateTransaction = async () => ({ context: { slot: 100 }, value: { err: { InstructionError: [index, { Custom: code }] } } });
    await assert.rejects(previewEqualPrefix(f.args()), error => error.code === 'STALE_PLAN' && error.replanReason === reason);
  }
  const f = fixture(); f.plan.transactionVersion = 1; delete f.plan.addressLookupTables;
  const simulate = f.connection.simulateTransaction;
  f.connection.simulateTransaction = async (...args) => {
    const result = await simulate(...args); result.value.loadedAccountsDataSize = -1; return result;
  };
  await assert.rejects(previewEqualPrefix(f.args()), error => error.code === 'PREVIEW_INCOMPLETE');
});

test('malformed, funded, final, multisigner, and unbound plans fail before any network attempt', async () => {
  for (const change of [f => { f.plan.edgeEqual = true; }, f => { f.plan.live = true; }, f => { f.plan.signers = [f.wallet]; },
    f => { f.plan.authorizedWalletXRaw = 1n; }, f => { f.plan.actualWalletYRaw = 1n; }, f => { f.plan.nativeDebitLamports = 1n; },
    f => { f.plan.expectedSimulationPosition.owner = f.pool.toBase58(); }, f => { f.plan.expectedSimulationPosition.poolAddress = f.position.toBase58(); },
    f => { f.plan.positionAddress = f.owner.toBase58(); f.plan.expectedSimulationPosition.address = f.owner.toBase58(); },
    f => { f.plan.assertEdgeModeAuthorized = undefined; },
    f => { f.plan.previewAccountAddresses = [f.owner.toBase58()]; }, f => { f.plan.previewAccountAddresses.push(f.pool.toBase58()); },
    f => { f.plan.previewAccountAddresses = Array(1); }, f => { f.plan.validateSimulationPosition = undefined; },
    f => { f.source.signatures = [{ publicKey: f.owner, signature: Buffer.alloc(64, 1) }]; },
    f => { f.source.add(new TransactionInstruction({ programId: f.program, keys: [{ pubkey: f.pool, isSigner: true, isWritable: false }], data: Buffer.alloc(0) })); }]) {
    const f = fixture(); change(f); await assert.rejects(previewEqualPrefix(f.args())); assert.equal(f.calls.length, 0);
  }
  const f = fixture(); await assert.rejects(previewEqualPrefix(f.args({ minContextSlot: NaN })), { code: 'PREVIEW_INVALID' });
  assert.equal(f.calls.length, 0);
});

test('incomplete accounts, stale contexts, wrong wallet identity and a breached reserve never produce a preview', async () => {
  for (const change of [result => { result.context.slot = 89; }, result => { result.context = {}; },
    result => { delete result.value.accounts[2]; }, result => { result.value.accounts.pop(); },
    result => { result.value.accounts[0] = null; }, result => { result.value.accounts[0].owner = 'invalid'; },
    result => { result.value.accounts[0].executable = true; }, result => { result.value.accounts[0].data = ['AA==', 'base64']; },
    result => { result.value.accounts[0].lamports = 499_999_999; }, result => { result.value.accounts[0].lamports = Number.MAX_SAFE_INTEGER + 1; }]) {
    const f = fixture(), simulate = f.connection.simulateTransaction;
    f.connection.simulateTransaction = async (...args) => { const result = await simulate(...args); change(result); return result; };
    await assert.rejects(previewEqualPrefix(f.args())); assert.equal(f.calls.length, 1);
  }
  const f = fixture(); f.plan.validateSimulationPosition = () => false;
  await assert.rejects(previewEqualPrefix(f.args()), { code: 'SIMULATION_POSITION_MISMATCH' });
});

test('6039 only replans the actual canonical same-pool swap while 6003/6004 preserve exact typed stale reasons', async () => {
  for (const [code, index, reason] of [[6003, 3, 'position_amounts_changed_before_submission'], [6004, 3, 'active_bin_changed_before_submission'],
    [6039, 5, 'swap_quote_changed_before_submission']]) {
    const f = fixture(); f.connection.simulateTransaction = async () => ({ context: { slot: 100 }, value: { err: { InstructionError: [index, { Custom: code }] }, accounts: [] } });
    await assert.rejects(previewEqualPrefix(f.args()), error => error.code === 'STALE_PLAN' && error.replanReason === reason);
  }
  const nonSwap = fixture(); nonSwap.connection.simulateTransaction = async () => ({ context: { slot: 100 }, value: { err: { InstructionError: [3, { Custom: 6039 }] } } });
  await assert.rejects(previewEqualPrefix(nonSwap.args()), { code: 'SIMULATION_FAILED' });
});

test('Stop and mode revocation are checked before and after the RPC and never create a signable result', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'equal-prefix-stop-'));
  t.after(() => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert(path.basename(directory).startsWith('equal-prefix-stop-')); fs.rmSync(directory, { recursive: true, force: true }); });
  const stopRequestFile = path.join(directory, 'stop');
  fs.writeFileSync(stopRequestFile, 'stopped');
  const before = fixture();
  await assert.rejects(previewEqualPrefix(before.args({ config: { stopRequestFile } })), { code: 'STOP_REQUESTED' });
  assert.equal(before.calls.length, 0); fs.unlinkSync(stopRequestFile);
  const after = fixture(), simulate = after.connection.simulateTransaction;
  after.connection.simulateTransaction = async (...args) => { const result = await simulate(...args); fs.writeFileSync(stopRequestFile, 'stopped'); return result; };
  await assert.rejects(previewEqualPrefix(after.args({ config: { stopRequestFile } })), { code: 'STOP_REQUESTED' });
  assert.equal(after.calls.length, 1); fs.unlinkSync(stopRequestFile);
  const revoked = fixture(); let checks = 0;
  revoked.plan.assertEdgeModeAuthorized = () => ++checks < 3;
  await assert.rejects(previewEqualPrefix(revoked.args()), { code: 'EDGE_MODE_CHANGED' }); assert.equal(revoked.calls.length, 1);
});

test('mutated message bytes after RPC and unclassified provider bodies cannot be returned as genuine previews', async () => {
  const f = fixture(), simulate = f.connection.simulateTransaction;
  f.connection.simulateTransaction = async (...args) => { const result = await simulate(...args); args[0].message.compiledInstructions[3].data[0] ^= 1; return result; };
  await assert.rejects(previewEqualPrefix(f.args()), { code: 'PREVIEW_INVALID' });
  const failed = fixture(); failed.connection.simulateTransaction = async () => { throw new Error('secret-provider-body https://secret.invalid/key'); };
  await assert.rejects(previewEqualPrefix(failed.args()), error => error.code === 'SIMULATION_FAILED' && !error.message.includes('secret'));
});
