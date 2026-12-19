import { fixturePublicKey } from './support/public-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { AccountLayout, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { getWalletBalances } from '../src/balances.mjs';
import { DEFAULT_POOL, CLASSIC_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, NATIVE_SOL_MINT, normalizePoolDescriptor } from '../src/pool-config.mjs';

const key = n => fixturePublicKey(n);
const owner = key(1);
const pool = normalizePoolDescriptor({ address: key(2).toBase58(), tokenX: key(3).toBase58(), tokenY: key(4).toBase58(),
  decimalsX: 6, decimalsY: 9, programX: TOKEN_2022_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM, symbolX: 'TESTX', symbolY: 'TESTY' });

function account(mint, program, amount = 0n, holder = owner) {
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint: new PublicKey(mint), owner: holder, amount, delegateOption: 0, delegate: PublicKey.default,
    state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  return { data, owner: new PublicKey(program), executable: false, lamports: 2_039_280, rentEpoch: 0 };
}

function nativeAccount(balance = 900_000_000, changes = {}) {
  return { data: Buffer.alloc(0), owner: SystemProgram.programId, executable: false, lamports: balance, rentEpoch: 0, ...changes };
}

function connection(accounts, balance = 900_000_000) {
  const calls = [];
  return { calls, async getBalance() {
    throw new Error('A separate native balance read must not be used.');
  }, async getMultipleAccountsInfo(addresses, commitment) {
    assert.equal(commitment, 'confirmed'); calls.push(addresses); return [nativeAccount(balance), ...accounts];
  } };
}

test('one confirmed batch reads the native wallet and selected pair ATAs with each verified token program', async () => {
  const largeU64 = (1n << 60n) + 3n;
  const rpc = connection([account(pool.tokenX, pool.programX, largeU64), account(pool.tokenY, pool.programY, 42n)]);
  const balances = await getWalletBalances(rpc, owner, { pool });
  assert.equal(balances.xRaw, largeU64); assert.equal(balances.yRaw, 42n);
  assert.equal(balances.nativeLamports, 900_000_000n); assert.equal(balances.usdcRaw, 0n); assert.equal(balances.wrappedSolRaw, 0n);
  assert.equal(rpc.calls.length, 1); assert.equal(rpc.calls[0].length, 3);
  assert(rpc.calls[0][0].equals(owner));
  assert(rpc.calls[0][1].equals(getAssociatedTokenAddressSync(new PublicKey(pool.tokenX), owner, false, new PublicKey(TOKEN_2022_PROGRAM))));
  assert(rpc.calls[0][2].equals(getAssociatedTokenAddressSync(new PublicKey(pool.tokenY), owner, false, new PublicKey(CLASSIC_TOKEN_PROGRAM))));
});

test('native SOL is separate when WSOL is token Y and missing ATA is zero', async () => {
  const nativeY = normalizePoolDescriptor({ ...pool, tokenY: NATIVE_SOL_MINT, decimalsY: 9, programY: CLASSIC_TOKEN_PROGRAM });
  const balances = await getWalletBalances(connection([null, account(NATIVE_SOL_MINT, CLASSIC_TOKEN_PROGRAM, 31n)]), owner, nativeY);
  assert.equal(balances.xRaw, 0n); assert.equal(balances.yRaw, 31n);
  assert.equal(balances.wrappedSolRaw, 31n); assert.equal(balances.nativeLamports, 900_000_000n);
});

test('default legacy aliases expose only the exact WSOL and USDC selected mints', async () => {
  const balances = await getWalletBalances(connection([null, account(DEFAULT_POOL.tokenY, DEFAULT_POOL.programY, 100n)]), owner);
  assert.equal(balances.xRaw, 0n); assert.equal(balances.wrappedSolRaw, 0n); assert.equal(balances.usdcRaw, 100n);
});

test('ordinary balances reject a receiving ATA that disables non-confidential credits', async () => {
  const confidential = allowPublic => {
    const base = account(pool.tokenX, pool.programX, 9001n);
    const data = Buffer.alloc(166 + 4 + 295);
    base.data.copy(data); data[165] = 2;
    data.writeUInt16LE(5, 166); data.writeUInt16LE(295, 168);
    data[170] = 1; data[170 + 261] = 1; data[170 + 262] = Number(allowPublic);
    return { ...base, data };
  };
  const other = account(pool.tokenY, pool.programY, 42n);
  assert.equal((await getWalletBalances(connection([confidential(true), other]), owner, pool)).xRaw, 9001n);
  await assert.rejects(getWalletBalances(connection([confidential(false), other]), owner, pool), /non.confidential|public.*credit/i);
});

test('associated token accounts with a different owner, mint or program fail before funding', async () => {
  const validY = account(pool.tokenY, pool.programY, 5n);
  await assert.rejects(getWalletBalances(connection([account(pool.tokenX, pool.programX, 5n, key(5)), validY]), owner, pool), /identity/);
  await assert.rejects(getWalletBalances(connection([account(key(6), pool.programX, 5n), validY]), owner, pool), /identity/);
  await assert.rejects(getWalletBalances(connection([account(pool.tokenX, CLASSIC_TOKEN_PROGRAM, 5n), validY]), owner, pool), /program/);
  await assert.rejects(getWalletBalances(connection([undefined, validY]), owner, pool), /program/);
});

test('malformed balance responses and explicit invalid descriptors never silently use the default pair', async () => {
  for (const malformed of [null, {}, [], [nativeAccount()], [nativeAccount(), null], [nativeAccount(), null, null, null]]) {
    const rpc = { getMultipleAccountsInfo: async () => malformed };
    await assert.rejects(getWalletBalances(rpc, owner, pool), /native wallet and both selected/);
  }
  for (const balance of [Number.MAX_SAFE_INTEGER + 1, -1, NaN, Infinity, 1.5, '900000000', 900000000n, undefined]) {
    const rpc = { getMultipleAccountsInfo: async () => [nativeAccount(0, { lamports: balance }), null, null] };
    await assert.rejects(getWalletBalances(rpc, owner, pool), /unsafe native/);
  }
  const rpc = connection([null, null]);
  await assert.rejects(getWalletBalances(rpc, owner, { poolAddress: pool.address }), /pool|address/i);
  assert.equal(rpc.calls.length, 0);
});

test('missing or unexpected native wallet accounts fail instead of inventing a spendable SOL balance', async () => {
  for (const invalid of [null, undefined, nativeAccount(900000000, { owner: key(8) }),
    nativeAccount(900000000, { owner: SystemProgram.programId.toBase58() }),
    nativeAccount(900000000, { executable: true }), nativeAccount(900000000, { executable: undefined }),
    nativeAccount(900000000, { data: Buffer.alloc(80) }), nativeAccount(900000000, { data: undefined })]) {
    const rpc = { getMultipleAccountsInfo: async () => [invalid, null, null] };
    await assert.rejects(getWalletBalances(rpc, owner, pool), /native SOL wallet account/);
  }
});

test('every wallet read is fresh and missing token accounts do not hide native SOL changes', async () => {
  let native = nativeAccount(900000000);
  let reads = 0;
  const rpc = { getMultipleAccountsInfo: async () => { reads++; return [native, null, null]; } };
  assert.deepEqual(await getWalletBalances(rpc, owner, pool), {
    nativeLamports: 900000000n, xRaw: 0n, yRaw: 0n, wrappedSolRaw: 0n, usdcRaw: 0n,
  });
  native = nativeAccount(500000000);
  assert.equal((await getWalletBalances(rpc, owner, pool)).nativeLamports, 500000000n);
  assert.equal(reads, 2);
  native = nativeAccount(0);
  assert.equal((await getWalletBalances(rpc, owner, pool)).nativeLamports, 0n);
});
