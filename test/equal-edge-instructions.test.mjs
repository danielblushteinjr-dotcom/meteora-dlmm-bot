import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, AccountLayout, unpackMint,
  getAssociatedTokenAddressSync, decodeCloseAccountInstruction } from '@solana/spl-token';
import { equalInstructionAccounts, encodeEqualInstruction, equalNativeInstruction, encodeEqualAdds, equalSwapInstruction,
  equalAtaSetup, equalBinSetup } from '../src/equal-edge-instructions.mjs';
import { equalRentExemption } from '../src/equal-rent-cache.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor'), coder = new BorshInstructionCoder(sdk.IDL);
const programId = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'), key = () => Keypair.generate().publicKey, bn = value => new BN(String(value));
const publicMint = JSON.parse(fs.readFileSync(new URL('./fixtures/modern-token2022-mint.json', import.meta.url), 'utf8'));
const entry = (type, size = 0) => { const bytes = Buffer.alloc(4 + size); bytes.writeUInt16LE(type); bytes.writeUInt16LE(size, 2); return bytes; };

function fixture() {
  const owner = key(), poolKey = key(), mintX = new PublicKey(publicMint.mint), mintY = new PublicKey('So11111111111111111111111111111111111111112');
  const descriptor = { address: poolKey.toBase58(), tokenX: mintX.toBase58(), tokenY: mintY.toBase58(), decimalsX: 9, decimalsY: 9,
    programX: TOKEN_2022_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58(), nativeSolSide: 'Y' };
  const xMint = unpackMint(mintX, { ...publicMint.account, owner: TOKEN_2022_PROGRAM_ID, data: Buffer.from(publicMint.account.data[0], 'base64') }, TOKEN_2022_PROGRAM_ID);
  const pool = { pubkey: poolKey, program: { programId }, lbPair: { activeId: 30, binStep: 4, reserveX: key(), reserveY: key(), oracle: key() },
    tokenX: { owner: TOKEN_2022_PROGRAM_ID, mint: xMint }, tokenY: { owner: TOKEN_PROGRAM_ID, mint: { decimals: 9, isInitialized: true, tlvData: Buffer.alloc(0) } } };
  const current = { address: key().toBase58() }, atas = [getAssociatedTokenAddressSync(mintX, owner, false, TOKEN_2022_PROGRAM_ID), getAssociatedTokenAddressSync(mintY, owner)];
  const snapshot = Object.fromEntries(atas.map(address => [address.toBase58(), null])), calls = { rent: [] };
  const connection = { getMultipleAccountsInfo: () => { throw new Error('Use actual prefix SVM accounts instead of rereading chain state.'); },
    getMinimumBalanceForRentExemption: async size => { calls.rent.push(size); return size * 1000; } };
  const account = (side, { amount = 0n, authority = owner, mint = new PublicKey(descriptor[`token${side}`]), state = 1, ownerProgram } = {}) => {
    const base = Buffer.alloc(AccountLayout.span); AccountLayout.encode({ mint, owner: authority, amount, delegateOption: 0, delegate: PublicKey.default,
      state, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, base);
    const data = side === 'X' ? Buffer.concat([base, Buffer.from([2]), entry(7), entry(2, 8), entry(15, 1), entry(27)]) : base;
    return { owner: (ownerProgram ?? new PublicKey(descriptor[`program${side}`])).toBase58(), data: [data.toString('base64'), 'base64'] };
  };
  const args = changes => ({ connection, pool, descriptor, owner, current, accountSnapshot: snapshot, ...changes });
  return { owner, pool, descriptor, current, atas, snapshot, calls, connection, account, args };
}
const binding = (instruction, name, account) => instruction.keys[sdk.IDL.instructions.find(item => item.name === name).accounts.findIndex(item => item.name === account)];

test('raw withdrawal encodes NET settlement minimums, zero gross funding caps and no redeposit', () => {
  const f = fixture(), result = equalNativeInstruction({ ...f.args(), activeBin: 30, minXRaw: 990n, minYRaw: 1999n, claimFees: true,
    removes: [{ min_bin_id: 20, max_bin_id: 39, bps: 10000, padding: Array(16).fill(0) }] });
  const decoded = coder.decode(result.instruction.data), p = decoded.data.params;
  assert.equal(decoded.name, 'rebalance_liquidity'); assert.equal(p.min_withdraw_x_amount.toString(), '990'); assert.equal(p.min_withdraw_y_amount.toString(), '1999');
  assert.equal(p.max_deposit_x_amount.toString(), '0'); assert.equal(p.max_deposit_y_amount.toString(), '0'); assert.deepEqual(p.adds, []);
  assert.equal(p.removes.length, 1); assert.equal(p.removes[0].bps, 10000); assert.equal(p.should_claim_fee, true); assert.equal(p.should_claim_reward, false);
  assert.equal(p.active_id, 30); assert.equal(p.max_active_bin_slippage, 0); assert.equal(p.shrink_mode, sdk.ShrinkMode.NoShrinkBoth);
  assert.deepEqual(decoded.data.remaining_accounts_info.slices, []);
  for (const [name, expected] of [['position', f.current.address], ['lb_pair', f.descriptor.address], ['owner', f.owner.toBase58()],
    ['user_token_x', f.atas[0].toBase58()], ['token_x_program', TOKEN_2022_PROGRAM_ID.toBase58()], ['token_y_program', TOKEN_PROGRAM_ID.toBase58()]]) {
    assert.equal(binding(result.instruction, decoded.name, name).pubkey.toBase58(), expected);
  }
  assert.equal(binding(result.instruction, decoded.name, 'owner').isSigner, true);
  assert.equal(binding(result.instruction, decoded.name, 'bin_array_bitmap_extension').isWritable, false, 'absent optional bitmap uses a read-only program sentinel');
  assert.deepEqual(result.arrays.map(address => address.toBase58()), sdk.getBinArrayAccountMetasCoverage(bn(20), bn(39), f.pool.pubkey, programId).map(meta => meta.pubkey.toBase58()));
});

test('native deposits preserve exact gross debit caps and signed affine strategy flags', () => {
  const f = fixture(), encoded = encodeEqualAdds([{ minDeltaId: -10, maxDeltaId: 0, x0: 0n, y0: 2000n, deltaX: 0n, deltaY: 0n, favorXInActiveBin: false },
    { minDeltaId: 1, maxDeltaId: 10, x0: -5n, y0: 0n, deltaX: 20n, deltaY: 0n, favorXInActiveBin: true }]);
  const result = equalNativeInstruction({ ...f.args(), activeBin: 30, maxXRaw: 1011n, maxYRaw: 2001n, adds: encoded });
  const data = coder.decode(result.instruction.data), p = data.data.params;
  assert.equal(p.max_deposit_x_amount.toString(), '1011'); assert.equal(p.max_deposit_y_amount.toString(), '2001');
  assert.equal(p.min_withdraw_x_amount.toString(), '0'); assert.equal(p.min_withdraw_y_amount.toString(), '0'); assert.deepEqual(p.removes, []);
  assert.equal(p.should_claim_fee, false); assert.equal(p.should_claim_reward, false);
  assert.equal(p.adds[1].x0.toString(), '5'); assert.equal(p.adds[1].bit_flag, 1); assert.equal(p.adds[1].delta_x.toString(), '20');
  assert.equal(p.adds[0].favor_x_in_active_id, false); assert.equal(p.adds[1].favor_x_in_active_id, true);
  const accounts = equalInstructionAccounts(f.args());
  assert.throws(() => encodeEqualInstruction(programId, data.name, data.data, { ...accounts, position: null }), /missing position/);
  assert.throws(() => encodeEqualInstruction(programId, 'unknown', {}, accounts), /unavailable/);
});

test('swap2 encodes exact gross input and quoted NET minimum output for both directions', () => {
  const f = fixture(), arrays = [sdk.deriveBinArray(f.pool.pubkey, bn(0), programId)[0]];
  for (const inputSide of ['X', 'Y']) {
    const instruction = equalSwapInstruction({ ...f.args(), inputSide, amountInRaw: 1000n, minOutRaw: 987n, binArrays: arrays }), decoded = coder.decode(instruction.data);
    assert.equal(decoded.name, 'swap2'); assert.equal(decoded.data.amount_in.toString(), '1000'); assert.equal(decoded.data.min_amount_out.toString(), '987');
    assert.deepEqual(decoded.data.remaining_accounts_info.slices, []);
    assert.ok(binding(instruction, 'swap2', 'user_token_in').pubkey.equals(f.atas[inputSide === 'X' ? 0 : 1]));
    assert.ok(binding(instruction, 'swap2', 'user_token_out').pubkey.equals(f.atas[inputSide === 'X' ? 1 : 0]));
    assert.ok(binding(instruction, 'swap2', 'user').pubkey.equals(f.owner)); assert.equal(binding(instruction, 'swap2', 'user').isSigner, true);
    assert.equal(binding(instruction, 'swap2', 'host_fee_in').isWritable, false); assert.ok(instruction.keys.at(-1).pubkey.equals(arrays[0]));
    assert.equal(instruction.keys.at(-1).isSigner, false); assert.equal(instruction.keys.at(-1).isWritable, true);
  }
  assert.throws(() => equalSwapInstruction({ ...f.args(), inputSide: 'typo', amountInRaw: 1n, minOutRaw: 1n, binArrays: arrays }), /X or Y/);
});

test('missing receiving ATAs use verified 191/165-byte rent, no SOL wrap and one owner-directed close', async () => {
  const f = fixture(), setup = await equalAtaSetup(f.args());
  assert.deepEqual(f.calls.rent, [191, 165]); assert.equal(setup.estimatedRentLamports, 356000n);
  assert.deepEqual(setup.baseline, { X: 0n, Y: 0n }); assert.equal(setup.instructions.length, 2);
  assert.ok(setup.instructions.every(ix => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)));
  assert.equal(setup.instructions.some(ix => ix.programId.equals(SystemProgram.programId)), false);
  const close = decodeCloseAccountInstruction(setup.close); assert.ok(close.keys.account.pubkey.equals(f.atas[1]));
  assert.ok(close.keys.destination.pubkey.equals(f.owner)); assert.ok(close.keys.authority.pubkey.equals(f.owner));
  assert.ok(setup.close.programId.equals(TOKEN_PROGRAM_ID));
  f.snapshot[f.atas[0].toBase58()] = f.account('X', { amount: 100n }); f.snapshot[f.atas[1].toBase58()] = f.account('Y');
  f.calls.rent.length = 0; const existing = await equalAtaSetup(f.args());
  assert.deepEqual(existing.baseline, { X: 100n, Y: 0n }); assert.equal(existing.instructions.length, 0); assert.equal(existing.estimatedRentLamports, 0n); assert.deepEqual(f.calls.rent, []);
});

test('receiving setup rejects missing, frozen, wrong-identity, preexisting wrapped SOL and unsafe rent snapshots', async () => {
  for (const mutate of [f => { delete f.snapshot[f.atas[0].toBase58()]; },
    f => { f.snapshot[f.atas[0].toBase58()] = f.account('X', { state: 2 }); },
    f => { f.snapshot[f.atas[0].toBase58()] = f.account('X', { authority: key() }); },
    f => { f.snapshot[f.atas[0].toBase58()] = f.account('X', { mint: key() }); },
    f => { f.snapshot[f.atas[0].toBase58()] = f.account('X', { ownerProgram: TOKEN_PROGRAM_ID }); },
    f => { f.snapshot[f.atas[1].toBase58()] = f.account('Y', { amount: 1n }); },
    f => { f.connection.getMinimumBalanceForRentExemption = async () => Number.MAX_SAFE_INTEGER + 1; }]) {
    const f = fixture(); mutate(f); await assert.rejects(equalAtaSetup(f.args()));
  }
  const incomplete = fixture(); incomplete.connection.getMultipleAccountsInfo = async () => [null];
  await assert.rejects(equalAtaSetup({ ...incomplete.args(), accountSnapshot: null }), /incomplete/);
});

test('bin setup creates only explicitly missing arrays/bitmap with correct rent and bound accounts', async () => {
  for (const activeBin of [30, 40000]) {
    const f = fixture(), adds = encodeEqualAdds([{ minDeltaId: -50, maxDeltaId: 49, x0: 1n, y0: 1n, deltaX: 0n, deltaY: 0n, favorXInActiveBin: true }]);
    const { coverage } = equalNativeInstruction({ ...f.args(), activeBin, adds });
    const accounts = Object.fromEntries(coverage.binArrayIndexes.map(index => [sdk.deriveBinArray(f.pool.pubkey, index, programId)[0].toBase58(), null]));
    const overflow = !coverage.binArrayBitmap.equals(programId);
    if (overflow) accounts[coverage.binArrayBitmap.toBase58()] = null;
    const result = await equalBinSetup({ ...f.args(), coverage, accounts });
    assert.equal(result.instructions.length, coverage.binArrayIndexes.length + Number(overflow));
    assert.equal(result.estimatedRentLamports, BigInt(coverage.binArrayIndexes.length * 10136 + Number(overflow) * 1576) * 1000n);
    for (const instruction of result.instructions) {
      const decoded = coder.decode(instruction.data); assert.ok(['initialize_bin_array', 'initialize_bin_array_bitmap_extension'].includes(decoded.name));
      assert.ok(binding(instruction, decoded.name, 'lb_pair').pubkey.equals(f.pool.pubkey)); assert.ok(binding(instruction, decoded.name, 'funder').pubkey.equals(f.owner));
      if (decoded.name === 'initialize_bin_array_bitmap_extension') assert.ok(binding(instruction, decoded.name, 'rent').pubkey.equals(SYSVAR_RENT_PUBKEY));
    }
    const missing = { ...accounts }; delete missing[Object.keys(accounts)[0]];
    await assert.rejects(equalBinSetup({ ...f.args(), coverage, accounts: missing }), /incomplete/);
  }
});

test('a prepared account layout is reused without leaking swap aliases or old public identities', () => {
  const f = fixture(), first = equalInstructionAccounts(f.args());
  first.user_token_in = key(); first.position = key();
  const next = equalInstructionAccounts(f.args());
  assert.equal(next.user_token_in, undefined); assert.equal(next.position.toBase58(), f.current.address);
  assert.notEqual(first, next);
  const clone = equalInstructionAccounts(f.args({ pool: { ...f.pool, lbPair: { ...f.pool.lbPair } } }));
  assert.notEqual(clone, next); assert.equal(clone.user_token_x, next.user_token_x,
    'verified pool clones reuse the prepared address layout through their common program namespace');
  const oracle = key(), reserve = key(), bitmap = key();
  f.pool.lbPair.oracle = oracle; f.pool.lbPair.reserveX = reserve; f.pool.binArrayBitmapExtension = { publicKey: bitmap };
  const updated = equalInstructionAccounts(f.args());
  assert.ok(updated.oracle.equals(oracle)); assert.ok(updated.reserve_x.equals(reserve)); assert.ok(updated.bin_array_bitmap_extension.equals(bitmap));
  const otherOwner = key(), ownerChanged = equalInstructionAccounts(f.args({ owner: otherOwner }));
  assert.ok(ownerChanged.owner.equals(otherOwner)); assert(!ownerChanged.user_token_x.equals(updated.user_token_x));
  const otherPosition = key().toBase58(), positionChanged = equalInstructionAccounts(f.args({ current: { address: otherPosition } }));
  assert.equal(positionChanged.position.toBase58(), otherPosition);
});

test('early rent preparation removes the matching receiving-account RPC from actual rebuild setup', async () => {
  const f = fixture();
  await equalRentExemption(f.connection, 165);
  assert.deepEqual(f.calls.rent, [165]);
  const setup = await equalAtaSetup(f.args());
  assert.equal(setup.estimatedRentLamports, 356000n);
  assert.deepEqual(f.calls.rent, [165, 191], 'the native ATA rent comes from preparation; only the other size needs a request');
  await equalAtaSetup(f.args());
  assert.deepEqual(f.calls.rent, [165, 191], 'fresh setups still validate account snapshots but share the bounded rent quote');
});
