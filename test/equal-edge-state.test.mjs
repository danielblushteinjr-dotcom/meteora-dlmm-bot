import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { MintLayout, AccountLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { equalAccount, equalStateAddresses, decodeEqualState } from '../src/equal-edge-state.mjs';
import { assessEqualBinValues } from '../src/equal-bin-plan.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const key = () => Keypair.generate().publicKey, bn = value => new BN(String(value)), Q64 = 1n << 64n;
const programId = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'), sysvarOwner = new PublicKey('Sysvar1111111111111111111111111111111111111');
const svm = account => account === null ? null : { executable: false, lamports: 2000000, ...account,
  owner: account.owner.toBase58(), data: [account.data.toString('base64'), 'base64'] };

function fixture({ count = 20, empty = false } = {}) {
  const program = sdk.createProgram({}), owner = key(), poolKey = key(), positionKey = key(), mintX = key(), mintY = new PublicKey('So11111111111111111111111111111111111111112');
  const zero = type => {
    if (typeof type === 'string') return type === 'pubkey' ? PublicKey.default : type === 'bool' ? false : /^(u|i)(64|128|256)$/.test(type) ? bn(0) : 0;
    if (type.array) return Array.from({ length: type.array[1] }, () => zero(type.array[0]));
    if (type.defined) return object(type.defined.name);
    throw new Error('Unexpected fixture IDL type.');
  };
  const object = name => Object.fromEntries(program.idl.types.find(type => type.name === name).type.fields.map(field => [field.name, zero(field.type)]));
  const encode = (name, value) => {
    const layout = program.coder.accounts.accountLayouts.get(name), bytes = Buffer.alloc(65536), size = layout.layout.encode(value, bytes);
    return Buffer.concat([Buffer.from(layout.discriminator), bytes.subarray(0, size)]);
  };
  const descriptor = { address: poolKey.toBase58(), tokenX: mintX.toBase58(), tokenY: mintY.toBase58(), decimalsX: 9, decimalsY: 9,
    programX: TOKEN_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58(), nativeSolSide: 'Y' };
  const state = object('lbPair');
  Object.assign(state, { tokenXMint: mintX, tokenYMint: mintY, reserveX: key(), reserveY: key(), oracle: key(), activeId: 30,
    binStep: 4, status: sdk.PairStatus.Enabled, activationType: sdk.ActivationType.Slot });
  state.parameters.functionType = 2;
  const current = { address: positionKey.toBase58(), allocatedMinBinId: 20, allocatedMaxBinId: 19 + count, minBinId: 20, maxBinId: 19 + count, hasLiquidity: true };
  const target = { minBinId: current.minBinId, maxBinId: current.maxBinId }, pool = { pubkey: poolKey, program, lbPair: state, rewards: [null, null] };
  const rawPosition = object('positionV2');
  Object.assign(rawPosition, { lbPair: poolKey, owner, lowerBinId: current.minBinId, upperBinId: current.maxBinId });
  for (let index = 0; index < Math.min(count, 70); index++) rawPosition.liquidityShares[index] = empty ? bn(0) : bn(100n * Q64);
  const extended = Array.from({ length: Math.max(0, count - 70) }, () => {
    const data = object('positionBinData'); data.liquidityShare = empty ? bn(0) : bn(100n * Q64); return data;
  });
  const accounts = Object.fromEntries(equalStateAddresses({ pool, descriptor, owner, current, target }).map(address => [address, null]));
  const refreshPool = () => { accounts[poolKey.toBase58()] = svm({ owner: programId, data: encode('lbPair', state) }); };
  const refreshPosition = () => { accounts[positionKey.toBase58()] = svm({ owner: programId,
    data: Buffer.concat([encode('positionV2', rawPosition), ...extended.map(data => program.coder.types.encode('positionBinData', data))]) }); };
  refreshPool(); refreshPosition();
  const mint = () => {
    const data = Buffer.alloc(MintLayout.span); MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000000000n,
      decimals: 9, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, data); return svm({ owner: TOKEN_PROGRAM_ID, data });
  };
  accounts[mintX.toBase58()] = mint(); accounts[mintY.toBase58()] = mint();
  const token = (mint, authority, amount, state = 1) => {
    const data = Buffer.alloc(AccountLayout.span); AccountLayout.encode({ mint, owner: authority, amount, delegateOption: 0, delegate: PublicKey.default,
      state, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    return svm({ owner: TOKEN_PROGRAM_ID, data });
  };
  accounts[state.reserveX.toBase58()] = token(mintX, poolKey, 1000000000000n); accounts[state.reserveY.toBase58()] = token(mintY, poolKey, 1000000000000n);
  const ataX = getAssociatedTokenAddressSync(mintX, owner), ataY = getAssociatedTokenAddressSync(mintY, owner);
  accounts[ataX.toBase58()] = token(mintX, owner, 123n); accounts[ataY.toBase58()] = null;
  const clock = Buffer.alloc(40); clock.writeBigUInt64LE(1000n, 0); clock.writeBigUInt64LE(10n, 16); clock.writeBigInt64LE(1000n, 32);
  accounts[SYSVAR_CLOCK_PUBKEY.toBase58()] = svm({ owner: sysvarOwner, data: clock });
  const arrays = new Map(), activePriceQ64 = BigInt(sdk.getQPriceFromId(bn(30), bn(4)).toString());
  for (const meta of sdk.getBinArrayAccountMetasCoverage(bn(current.allocatedMinBinId), bn(current.allocatedMaxBinId), poolKey, programId)) {
    const address = meta.pubkey, index = sdk.binIdToBinArrayIndex(bn(address.equals(sdk.deriveBinArray(poolKey, bn(0), programId)[0]) ? 0 : 70));
    const array = object('binArray'); array.index = index; array.lbPair = poolKey; array.version = sdk.BIN_ARRAY_DEFAULT_VERSION;
    const [lower] = sdk.getBinArrayLowerUpperBinId(index);
    for (const [offset, bin] of array.bins.entries()) {
      const binId = lower.toNumber() + offset; bin.price = sdk.getQPriceFromId(bn(binId), bn(4)); bin.liquiditySupply = bn(10000n * Q64);
      bin.amountX = bn(binId > 30 ? 1000000n * Q64 / activePriceQ64 : binId === 30 ? 500000n * Q64 / activePriceQ64 : 0n);
      bin.amountY = bn(binId < 30 ? 1000000n : binId === 30 ? 500000n : 0n);
    }
    arrays.set(address.toBase58(), array); accounts[address.toBase58()] = svm({ owner: programId, data: encode('binArray', array) });
  }
  const refreshArray = address => { accounts[address] = svm({ owner: programId, data: encode('binArray', arrays.get(address)) }); };
  const args = changes => ({ accounts, pool, descriptor, owner, current, expectedActiveBin: 30, emptyPosition: empty, ...changes });
  return { owner, pool, descriptor, current, target, rawPosition, extended, state, accounts, arrays, token, ataX, ataY,
    refreshPool, refreshPosition, refreshArray, args, activePriceQ64 };
}

test('equal state decoder uses actual IDL account bytes and real SDK principal reconstruction for mixed 20/100-bin LPs', async () => {
  for (const count of [20, 100]) {
    const f = fixture({ count }), snapshot = await decodeEqualState(f.args());
    assert.notEqual(snapshot.pool, f.pool); assert.equal(f.pool.tokenX, undefined); assert.equal(snapshot.state.activeId, 30);
    assert.equal(snapshot.clock.slot.toString(), '1000'); assert.equal(snapshot.clock.epoch.toString(), '10');
    assert.equal(snapshot.positionData.positionBinData.length, count);
    const bins = snapshot.positionData.positionBinData.map(bin => ({ binId: bin.binId, xRaw: BigInt(bin.positionXAmount), yRaw: BigInt(bin.positionYAmount) }));
    assert.ok(bins.some(bin => bin.xRaw > 0n && bin.yRaw === 0n)); assert.ok(bins.some(bin => bin.yRaw > 0n && bin.xRaw === 0n));
    assert.equal(assessEqualBinValues({ bins, expectedBinIds: bins.map(bin => bin.binId), activeBin: 30, activePriceQ64: f.activePriceQ64 }).valid, true);
    assert.equal(snapshot.atas.X.amount, 123n); assert.equal(snapshot.atas.Y.amount, 0n); assert.equal(snapshot.atas.Y.account, null);
    assert.equal(snapshot.activeBin.amountY.toString(), '500000'); assert.equal(snapshot.tokens.Y.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58());
  }
});

test('actual withdrawal snapshots must prove empty shares rather than synthesized zero totals', async () => {
  const f = fixture({ empty: true }), snapshot = await decodeEqualState(f.args());
  assert.equal(snapshot.positionData.totalXAmount, '0'); assert.equal(snapshot.positionData.totalYAmount, '0');
  f.rawPosition.liquidityShares[0] = bn(1); f.refreshPosition();
  await assert.rejects(decodeEqualState(f.args()), /did not remove/);
});

test('snapshot address list is unique, bounded and contains all pool, Clock, mint, reserve, ATA and bin coverage', () => {
  const f = fixture(), addresses = equalStateAddresses(f);
  assert.equal(new Set(addresses).size, addresses.length); assert.ok(addresses.length <= 16);
  for (const address of [f.pool.pubkey, SYSVAR_CLOCK_PUBKEY, new PublicKey(f.descriptor.tokenX), f.pool.lbPair.reserveY, f.ataX, f.ataY]) assert.ok(addresses.includes(address.toBase58()));
  assert.ok([...f.arrays.keys()].every(address => addresses.includes(address)));
  assert.throws(() => equalStateAddresses({ ...f, current: { ...f.current, allocatedMinBinId: -1000, allocatedMaxBinId: 1000 } }), { code: 'EQUAL_WAIT' });
});

test('missing, malformed, wrong-owner, wrong-mint, frozen and drifting snapshots fail closed', async () => {
  for (const mutate of [f => { delete f.accounts[SYSVAR_CLOCK_PUBKEY.toBase58()]; },
    f => { f.accounts[f.pool.pubkey.toBase58()].owner = SystemProgram.programId.toBase58(); },
    f => { f.rawPosition.owner = key(); f.refreshPosition(); },
    f => { f.state.tokenXMint = key(); f.refreshPool(); },
    f => { f.state.activeId++; f.refreshPool(); },
    f => { f.accounts[f.state.reserveX.toBase58()] = f.token(key(), f.pool.pubkey, 1n); },
    f => { f.accounts[f.ataX.toBase58()] = f.token(new PublicKey(f.descriptor.tokenX), f.owner, 1n, 2); },
    f => { const address = [...f.arrays.keys()][0]; f.accounts[address].owner = SystemProgram.programId.toBase58(); },
    f => { const address = [...f.arrays.keys()][0]; f.arrays.get(address).lbPair = key(); f.refreshArray(address); },
    f => { f.accounts[SYSVAR_CLOCK_PUBKEY.toBase58()].data = ['', 'base64']; }]) {
    const f = fixture(); mutate(f); await assert.rejects(decodeEqualState(f.args()));
  }
  const missing = fixture(); missing.accounts[[...missing.arrays.keys()][0]] = null;
  await assert.rejects(decodeEqualState(missing.args()), { code: 'EQUAL_WAIT' });
});

test('reserve authorities and Clock timestamp remain bound to real pool and chain state', async () => {
  const wrong = fixture(); wrong.accounts[wrong.state.reserveX.toBase58()] = wrong.token(new PublicKey(wrong.descriptor.tokenX), key(), 1n);
  await assert.rejects(decodeEqualState(wrong.args()), /reserve|authority/);
  const negative = fixture(), bytes = Buffer.from(negative.accounts[SYSVAR_CLOCK_PUBKEY.toBase58()].data[0], 'base64'); bytes.writeBigInt64LE(-1n, 32);
  negative.accounts[SYSVAR_CLOCK_PUBKEY.toBase58()].data = [bytes.toString('base64'), 'base64'];
  await assert.rejects(decodeEqualState(negative.args()), /Clock/);
});

test('equalAccount accepts explicit null optional entries but rejects absent or invalid snapshots', () => {
  const address = key(), map = new Map([[address.toBase58(), null]]);
  assert.equal(equalAccount(map, address, true), null); assert.throws(() => equalAccount(map, address), /incomplete/);
  assert.throws(() => equalAccount({}, address, true), /incomplete/);
  assert.throws(() => equalAccount({ [address.toBase58()]: { owner: TOKEN_2022_PROGRAM_ID, data: 'bad' } }, address), /invalid/);
});

test('only an exact closed native ATA tombstone is treated as absent after final SVM', async () => {
  const tombstone = () => ({ owner: SystemProgram.programId.toBase58(), lamports: 0, executable: false, data: ['', 'base64'] });
  const closed = fixture(); closed.accounts[closed.ataY.toBase58()] = tombstone();
  const snapshot = await decodeEqualState(closed.args());
  assert.equal(snapshot.atas.Y.account, null); assert.equal(snapshot.atas.Y.amount, 0n);
  assert.equal(snapshot.atas.X.amount, 123n, 'the other token account remains independently validated');
  for (const change of [{ owner: TOKEN_PROGRAM_ID.toBase58() }, { owner: key().toBase58() }, { lamports: 1 },
    { data: [Buffer.from([0]).toString('base64'), 'base64'] }, { executable: true }]) {
    const invalid = fixture(); invalid.accounts[invalid.ataY.toBase58()] = { ...tombstone(), ...change };
    await assert.rejects(decodeEqualState(invalid.args()));
  }
  const nonNative = fixture(); nonNative.accounts[nonNative.ataX.toBase58()] = tombstone();
  await assert.rejects(decodeEqualState(nonNative.args()), /owner|Owner/);
});
