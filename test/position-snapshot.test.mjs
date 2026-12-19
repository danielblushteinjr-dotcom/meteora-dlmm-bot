import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram } from '@solana/web3.js';
import { MintLayout, MINT_SIZE, AccountLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ExtensionType, getTypeLen, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { refreshTrackedSnapshot, getTrackedEqualSource } from '../src/position-snapshot.mjs';
import { DLMM_PROGRAM_ADDRESS } from '../src/pool-inspection.mjs';
import { requiredPositionBinArrayKeys } from '../src/position-bin-coverage.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const key = () => Keypair.generate().publicKey, programId = new PublicKey(DLMM_PROGRAM_ADDRESS);
function mintAccount(decimals = 6, extension = null) {
  const base = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1_000_000n,
    decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, base);
  if (extension === null) return { owner: TOKEN_PROGRAM_ID, data: base };
  const size = getTypeLen(extension), data = Buffer.alloc(170 + size);
  base.copy(data); data[165] = 1; data.writeUInt16LE(extension, 166); data.writeUInt16LE(size, 168);
  if (extension === ExtensionType.TransferHook) key().toBuffer().copy(data, 170 + 32);
  return { owner: TOKEN_2022_PROGRAM_ID, data };
}
function reserve(mint, authority, program = TOKEN_PROGRAM_ID) {
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint, owner: authority, amount: 1_000_000n,
    delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n,
    delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  return { owner: program, data };
}
function fixture() {
  const owner = key(), address = key(), positionAddress = key(), x = key(), y = key(), reserveX = key(), reserveY = key();
  const binKeys = sdk.getBinArrayKeysCoverage(new BN(0), new BN(139), address, programId), bitmap = sdk.deriveBinArrayBitmapExtension(address, programId)[0];
  const descriptor = { address: address.toBase58(), tokenX: x.toBase58(), tokenY: y.toBase58(),
    decimalsX: 6, decimalsY: 9, programX: TOKEN_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58() };
  const noRewards = () => Array.from({ length: 2 }, () => ({ mint: PublicKey.default, vault: PublicKey.default }));
  const oldState = { tokenXMint: x, tokenYMint: y, reserveX, reserveY, activeId: 99, binStep: 4,
    activationType: sdk.ActivationType.Slot, status: sdk.PairStatus.Enabled, rewardInfos: noRewards() };
  const state = { ...oldState, activeId: 100, rewardInfos: noRewards() };
  const pool = { pubkey: address, program: { programId }, lbPair: oldState, tokenX: { old: 'X' }, tokenY: { old: 'Y' },
    clock: { old: true }, rewards: [null, null], binArrayBitmapExtension: { old: true } };
  const values = new Map(), decoded = new Map();
  const put = (k, name, result) => { values.set(k.toBase58(), { owner: programId, data: Buffer.from(name) }); decoded.set(name, result); };
  put(address, 'pool', state); put(positionAddress, 'position', null);
  put(binKeys[0], 'bin0', { lbPair: address, id: 0 }); put(binKeys[1], 'bin1', { lbPair: address, id: 1 });
  values.set(bitmap.toBase58(), null); values.set(x.toBase58(), mintAccount()); values.set(y.toBase58(), mintAccount(9));
  values.set(reserveX.toBase58(), reserve(x, address)); values.set(reserveY.toBase58(), reserve(y, address));
  values.set(SYSVAR_CLOCK_PUBKEY.toBase58(), { data: Buffer.from('clock') });
  const clock = { slot: new BN(200), epoch: new BN(10), unixTimestamp: new BN(1000) };
  const wrapper = { owner: () => owner, lbPair: () => address, feeOwner: () => PublicKey.default,
    lowerBinId: () => new BN(0), upperBinId: () => new BN(139), lockReleasePoint: () => new BN(0),
    getBinArrayKeysCoverage: () => binKeys, version: () => 1 };
  const calls = { batches: [], processes: 0 };
  const connection = { async getMultipleAccountsInfoAndContext(keys, config) {
    calls.batches.push({ keys: keys.map(k => k.toBase58()), config });
    return { context: { slot: 300 + calls.batches.length - 1 }, value: keys.map(k => values.get(k.toBase58()) ?? null) };
  } };
  const options = { connection, pool, descriptor, owner, positionAddress,
    decodeAccount: (_program, _name, data) => decoded.get(data.toString()), wrapPosition: () => wrapper,
    clockDecoder: () => clock,
    processPosition: async (_program, fresh, actualClock, actualWrapper, mintX, mintY, reward0, reward1, bins) => {
      calls.processes++;
      assert.equal(fresh, state); assert.equal(actualClock, clock); assert.equal(actualWrapper, wrapper);
      assert.equal(mintX.decimals, 6); assert.equal(mintY.decimals, 9); assert.equal(bins.size, 2);
      calls.rewardMints = [reward0, reward1];
      return { owner, totalXAmount: '12345', totalYAmount: '67890', feeX: new BN(11), feeY: new BN(22) };
    } };
  return { options, connection, owner, address, positionAddress, x, y, reserveX, reserveY, binKeys, bitmap, descriptor, oldState, state,
    pool, values, decoded, clock, wrapper, calls };
}

test('tracked refresh reads one state batch and one bin batch, then commits fresh SDK fields', async () => {
  const f = fixture(); const result = await refreshTrackedSnapshot(f.options);
  assert.equal(f.calls.batches.length, 2); assert.equal(f.calls.batches[0].keys.length, 8);
  assert.deepEqual(f.calls.batches[1].keys, f.binKeys.map(k => k.toBase58()));
  assert.deepEqual(f.calls.batches[0].config, { commitment: 'confirmed' });
  assert.deepEqual(f.calls.batches[1].config, { commitment: 'confirmed', minContextSlot: 300 });
  assert.equal(result.slot, 301); assert.equal(result.sdkPosition.publicKey.toBase58(), f.positionAddress.toBase58());
  assert.equal(result.sdkPosition.positionData.totalXAmount, '12345'); assert.equal(result.sdkPosition.positionData.feeY.toString(), '22');
  assert.equal(f.pool.lbPair, f.state); assert.equal(f.pool.clock, f.clock); assert.equal(f.pool.tokenX.amount, 1_000_000n);
  assert.equal(f.pool.tokenX.mint, result.verifiedMints.X); assert.equal(f.pool.tokenY.mint, result.verifiedMints.Y);
  assert.deepEqual(f.pool.tokenY.transferHookAccountMetas, []); assert.equal(f.pool.binArrayBitmapExtension, null);
});

function equalFixture() {
  const f = fixture();
  f.clock.slot = new BN(301);
  f.values.set(f.owner.toBase58(), { owner: SystemProgram.programId, executable: false, data: Buffer.alloc(0), lamports: 2000000000 });
  f.binding = { owner: f.owner, poolAddress: f.descriptor.address, positionAddress: f.positionAddress };
  f.options.includeEqualSource = true;
  return f;
}

test('actual position coverage excludes the legacy padding array for narrow negative and positive ranges', () => {
  const pair = key();
  for (const [min, max, count] of [[-279, -275, 1], [-280, -211, 1], [-211, -210, 2], [-1, 0, 2], [0, 4, 1], [69, 70, 2], [70, 74, 1]]) {
    const wrapped = { lowerBinId: () => new BN(min), upperBinId: () => new BN(max), lbPair: () => pair,
      getBinArrayKeysCoverage: () => assert.fail('Legacy padded coverage is not authoritative.') };
    const result = requiredPositionBinArrayKeys(wrapped, programId);
    assert.equal(result.length, count, `${min}..${max}`);
    assert.deepEqual(result.map(k => k.toBase58()), sdk.getBinArrayKeysCoverage(new BN(min), new BN(max), pair, programId).map(k => k.toBase58()));
  }
  assert.throws(() => requiredPositionBinArrayKeys({ lowerBinId: () => new BN(1), upperBinId: () => new BN(0) }, programId), /allocation/);
  assert.throws(() => requiredPositionBinArrayKeys({}, key()), /DLMM program/);
});

function narrowNegativeFixture(equal = false) {
  const f = equal ? equalFixture() : fixture();
  const actual = sdk.getBinArrayKeysCoverage(new BN(-279), new BN(-275), f.address, programId)[0];
  const padding = sdk.deriveBinArray(f.address, new BN(-3), programId)[0];
  f.values.set(actual.toBase58(), { owner: programId, data: Buffer.from('bin0') });
  f.values.set(padding.toBase58(), null);
  f.wrapper.lowerBinId = () => new BN(-279); f.wrapper.upperBinId = () => new BN(-275);
  f.wrapper.getBinArrayKeysCoverage = () => [actual, padding];
  f.options.processPosition = async (...args) => {
    f.calls.processes++;
    const bins = args[8];
    assert.equal(bins.size, 1); assert.ok(bins.has(actual.toBase58())); assert.ok(!bins.has(padding.toBase58()));
    return { owner: f.owner, totalXAmount: '12345', totalYAmount: '67890', feeX: new BN(11), feeY: new BN(22) };
  };
  return { ...f, actual, padding };
}

test('a narrow five-bin position refreshes when its unallocated legacy second array does not exist', async () => {
  const f = narrowNegativeFixture(), result = await refreshTrackedSnapshot(f.options);
  assert.equal(result.sdkPosition.positionData.totalXAmount, '12345');
  assert.equal(f.calls.processes, 1);
  assert.deepEqual(f.calls.batches[1].keys, [f.actual.toBase58()]);
  assert.ok(!f.calls.batches.flatMap(batch => batch.keys).includes(f.padding.toBase58()));
});

test('coherent equal-value sources also permit absent unallocated legacy padding without inventing accounts', async () => {
  const f = narrowNegativeFixture(true), result = await refreshTrackedSnapshot(f.options);
  const source = getTrackedEqualSource(result.sdkPosition, f.binding);
  assert.equal(source.slot, 301); assert.equal(f.calls.processes, 1);
  assert.ok(source.accounts[f.actual.toBase58()]);
  assert.ok(!Object.hasOwn(source.accounts, f.padding.toBase58()));
});

test('a missing or foreign actual allocated array still rejects narrow-position snapshots before totals or commit', async () => {
  for (const equal of [false, true]) for (const replacement of [null, { owner: key(), data: Buffer.from('bin0') }]) {
    const f = narrowNegativeFixture(equal), before = { ...f.pool };
    f.values.set(f.actual.toBase58(), replacement);
    await assert.rejects(refreshTrackedSnapshot(f.options), /bin-array/);
    assert.equal(f.calls.processes, 0);
    for (const [name, value] of Object.entries(before)) assert.equal(f.pool[name], value);
  }
});

test('equal refresh derives addresses then re-reads every source and wallet in one coherent bank', async () => {
  const f = equalFixture(), result = await refreshTrackedSnapshot(f.options);
  assert.equal(f.calls.batches.length, 2);
  const final = f.calls.batches[1];
  for (const address of [f.address, f.positionAddress, SYSVAR_CLOCK_PUBKEY, f.owner, f.x, f.y, ...f.binKeys]) {
    assert.ok(final.keys.includes(address.toBase58()));
  }
  for (const mint of [f.x, f.y]) assert.ok(final.keys.includes(getAssociatedTokenAddressSync(mint, f.owner).toBase58()));
  assert.deepEqual(result.edgeSourceBalances, { owner: f.owner.toBase58(), poolAddress: f.descriptor.address,
    positionAddress: f.positionAddress.toBase58(), nativeLamports: 2000000000n, xRaw: 0n, yRaw: 0n });
  const source = getTrackedEqualSource(result.sdkPosition, f.binding);
  assert.equal(source.slot, 301); assert.ok(source.accounts[f.owner.toBase58()]);
  source.accounts[f.address.toBase58()].data[0] = 0;
  assert.equal(getTrackedEqualSource(result.sdkPosition, f.binding).accounts[f.address.toBase58()].data.toString(), 'pool');
  assert.equal(getTrackedEqualSource({ ...result.sdkPosition }, f.binding), null, 'an arbitrary copy has no source provenance');
  assert.throws(() => getTrackedEqualSource(result.sdkPosition, { ...f.binding, owner: key() }), error => error.code === 'STALE_PLAN');
});

test('equal source rejects mixed Clock banks, bad wallet identity and foreign receiving assets before committing', async () => {
  for (const scenario of ['clock', 'wallet', 'receiving']) {
    const f = equalFixture(), before = { ...f.pool };
    if (scenario === 'clock') f.clock.slot = new BN(300);
    if (scenario === 'wallet') f.values.get(f.owner.toBase58()).owner = TOKEN_PROGRAM_ID;
    if (scenario === 'receiving') f.values.set(getAssociatedTokenAddressSync(f.x, f.owner).toBase58(), reserve(f.y, f.owner));
    await assert.rejects(refreshTrackedSnapshot(f.options));
    for (const [name, value] of Object.entries(before)) assert.equal(f.pool[name], value, `${scenario}: ${name}`);
  }
});

test('equal source cannot extend a changed position across a third incoherent account batch', async () => {
  const f = equalFixture(), original = f.options.wrapPosition;
  let wraps = 0;
  f.options.wrapPosition = (...args) => {
    const wrapped = original(...args);
    return ++wraps === 1 ? wrapped : { ...wrapped, lowerBinId: () => new BN(280), upperBinId: () => new BN(349) };
  };
  await assert.rejects(refreshTrackedSnapshot(f.options), error => error.code === 'STALE_PLAN');
  assert.equal(f.calls.batches.length, 2);
});

test('a confirmed null LP means absence, while every refresh still fetches fresh identities', async () => {
  const f = fixture(); f.values.set(f.positionAddress.toBase58(), null);
  const result = await refreshTrackedSnapshot(f.options);
  assert.equal(result.sdkPosition, null); assert.equal(f.calls.batches.length, 1); assert.equal(f.calls.processes, 0);
  f.values.set(f.positionAddress.toBase58(), { owner: programId, data: Buffer.from('position') });
  await refreshTrackedSnapshot(f.options);
  assert.equal(f.calls.batches.length, 3); assert.equal(f.calls.processes, 1);
});

test('network failures and incomplete batches never report a missing position or mutate the previous SDK snapshot', async () => {
  for (const mode of ['network', 'short', 'sparse', 'oldcontext']) {
    const f = fixture(), before = { ...f.pool };
    const original = f.connection.getMultipleAccountsInfoAndContext.bind(f.connection);
    f.connection.getMultipleAccountsInfoAndContext = async (...args) => {
      if (mode === 'network') throw new Error('synthetic unavailable');
      const response = await original(...args);
      if (mode === 'short') response.value.pop();
      if (mode === 'sparse') delete response.value[0];
      if (mode === 'oldcontext' && f.calls.batches.length === 2) response.context.slot = 299;
      return response;
    };
    await assert.rejects(refreshTrackedSnapshot(f.options));
    for (const [name, value] of Object.entries(before)) assert.equal(f.pool[name], value, `${mode}: ${name}`);
  }
});

test('raw program, mint, reserve, bitmap and bin identities are validated before SDK totals are trusted', async () => {
  const mutations = [
    f => { f.values.get(f.address.toBase58()).owner = key(); },
    f => { f.state.tokenXMint = key(); }, f => { f.state.reserveY = key(); },
    f => { f.values.set(f.x.toBase58(), mintAccount(8)); },
    f => { f.values.set(f.reserveX.toBase58(), reserve(f.y, f.address)); },
    f => { f.values.get(f.positionAddress.toBase58()).owner = key(); },
    f => { f.values.get(f.binKeys[0].toBase58()).owner = key(); },
    f => { f.decoded.get('bin1').lbPair = key(); },
    f => { f.values.set(f.bitmap.toBase58(), { owner: programId, data: Buffer.from('bitmap') }); f.decoded.set('bitmap', { lbPair: key() }); },
  ];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f); const before = { ...f.pool };
    await assert.rejects(refreshTrackedSnapshot(f.options));
    assert.equal(f.calls.processes, 0);
    for (const [name, value] of Object.entries(before)) assert.equal(f.pool[name], value);
  }
});

test('position ownership, fee owner and current timelocks are checked against the same Clock', async () => {
  for (const mutate of [f => { f.wrapper.owner = () => key(); }, f => { f.wrapper.lbPair = () => key(); },
    f => { f.wrapper.feeOwner = () => key(); }, f => { f.wrapper.lockReleasePoint = () => new BN(201); }]) {
    const f = fixture(); mutate(f); await assert.rejects(refreshTrackedSnapshot(f.options)); assert.equal(f.calls.processes, 0);
  }
  const released = fixture(); released.wrapper.lockReleasePoint = () => new BN(200);
  await assert.doesNotReject(refreshTrackedSnapshot(released.options));
});

test('new reward identities join the second batch and unused reward hooks do not restrict pool assets', async () => {
  const f = fixture(), rewardMint = key(), rewardVault = key();
  f.state.rewardInfos[0] = { mint: rewardMint, vault: rewardVault };
  f.values.set(rewardMint.toBase58(), mintAccount(6, ExtensionType.TransferHook));
  f.values.set(rewardVault.toBase58(), reserve(rewardMint, f.address, TOKEN_2022_PROGRAM_ID));
  await refreshTrackedSnapshot(f.options);
  assert.equal(f.calls.batches.length, 2);
  assert(f.calls.batches[1].keys.includes(rewardMint.toBase58())); assert(f.calls.batches[1].keys.includes(rewardVault.toBase58()));
  assert.equal(f.pool.rewards[0].mint.address.toBase58(), rewardMint.toBase58());
  assert.equal(f.calls.rewardMints[0], f.pool.rewards[0].mint);
  assert.equal(f.pool.rewards[1], null);
  const unsupportedAsset = fixture(); unsupportedAsset.values.set(unsupportedAsset.x.toBase58(), mintAccount(6, ExtensionType.TransferHook));
  await assert.rejects(refreshTrackedSnapshot(unsupportedAsset.options), /active TransferHook/);
});

test('processing errors and wrong SDK total owner cannot leave partially updated pool state', async () => {
  for (const processPosition of [async () => { throw new Error('synthetic processing failure'); }, async () => ({ owner: key() })]) {
    const f = fixture(), before = { ...f.pool };
    await assert.rejects(refreshTrackedSnapshot({ ...f.options, processPosition }));
    for (const [name, value] of Object.entries(before)) assert.equal(f.pool[name], value);
  }
});

test('minimal injected connections use confirmed batches and do not retain a cache between calls', async () => {
  const f = fixture(); delete f.connection.getMultipleAccountsInfoAndContext;
  f.connection.getMultipleAccountsInfo = async (keys, commitment) => {
    assert.equal(commitment, 'confirmed'); f.calls.batches.push(keys); return keys.map(k => f.values.get(k.toBase58()) ?? null);
  };
  await refreshTrackedSnapshot(f.options); await refreshTrackedSnapshot(f.options);
  assert.equal(f.calls.batches.length, 4);
});
