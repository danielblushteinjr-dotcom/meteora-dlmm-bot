import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram } from '@solana/web3.js';
import { MintLayout, MINT_SIZE, AccountLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { createMeteoraAdapter, normalizePosition, DLMM_PROGRAM_ID } from '../src/meteora.mjs';
import { refreshTrackedSnapshot } from '../src/position-snapshot.mjs';
import { equalAtaSetup } from '../src/equal-edge-instructions.mjs';
import { EDGE_STRATEGY } from '../src/edge-range.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const key = () => Keypair.generate().publicKey, programId = new PublicKey(DLMM_PROGRAM_ID);

async function fixture() {
  const owner = key(), address = key(), positionKey = key(), x = key(), y = key(), reserveX = key(), reserveY = key();
  const binKey = sdk.deriveBinArray(address, new BN(0), programId)[0];
  const descriptor = { address: address.toBase58(), tokenX: x.toBase58(), tokenY: y.toBase58(), decimalsX: 6, decimalsY: 9,
    programX: TOKEN_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58() };
  const mint = decimals => {
    const data = Buffer.alloc(MINT_SIZE); MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000n,
      decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, data);
    return { owner: TOKEN_PROGRAM_ID, data };
  };
  const reserve = asset => {
    const data = Buffer.alloc(AccountLayout.span); AccountLayout.encode({ mint: asset, owner: address, amount: 1000000n,
      delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
      closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    return { owner: TOKEN_PROGRAM_ID, data };
  };
  const state = { tokenXMint: x, tokenYMint: y, reserveX, reserveY, oracle: key(), activeId: 1, binStep: 4,
    activationType: sdk.ActivationType.Slot, status: sdk.PairStatus.Enabled,
    rewardInfos: Array.from({ length: 2 }, () => ({ mint: PublicKey.default, vault: PublicKey.default })) };
  const pool = { pubkey: address, program: { programId }, lbPair: state,
    tokenX: { owner: TOKEN_PROGRAM_ID, mint: { decimals: 6, isInitialized: true, tlvData: Buffer.alloc(0) } },
    tokenY: { owner: TOKEN_PROGRAM_ID, mint: { decimals: 9, isInitialized: true, tlvData: Buffer.alloc(0) } } };
  const values = new Map([[address.toBase58(), { owner: programId, data: Buffer.from('pool') }],
    [positionKey.toBase58(), { owner: programId, data: Buffer.from('position') }],
    [x.toBase58(), mint(6)], [y.toBase58(), mint(9)], [reserveX.toBase58(), reserve(x)], [reserveY.toBase58(), reserve(y)],
    [binKey.toBase58(), { owner: programId, data: Buffer.from('bin') }], [SYSVAR_CLOCK_PUBKEY.toBase58(), { data: Buffer.from('clock') }],
    [owner.toBase58(), { owner: SystemProgram.programId, executable: false, data: Buffer.alloc(0), lamports: 2000000000 }]]);
  const calls = { reads: 0, rents: [], checks: 0 }, connection = {
    async getMultipleAccountsInfoAndContext(keys) { calls.reads++; return { context: { slot: 1 }, value: keys.map(k => values.get(k.toBase58()) ?? null) }; },
    async getMinimumBalanceForRentExemption(size) { calls.rents.push(size); return size * 1000; },
  };
  const wrapper = { owner: () => owner, lbPair: () => address, feeOwner: () => PublicKey.default, lowerBinId: () => new BN(0),
    upperBinId: () => new BN(69), lockReleasePoint: () => new BN(0), getBinArrayKeysCoverage: () => [binKey], version: () => 1 };
  const result = await refreshTrackedSnapshot({ connection, pool, descriptor, owner, positionAddress: positionKey, includeEqualSource: true,
    decodeAccount: (_program, name) => name === 'lbPair' ? state : { lbPair: address }, wrapPosition: () => wrapper,
    clockDecoder: () => ({ slot: new BN(1), epoch: new BN(1), unixTimestamp: new BN(1000) }),
    processPosition: async () => ({ owner, lowerBinId: 0, upperBinId: 69, totalXAmount: '10000', totalYAmount: '10000', feeX: '0', feeY: '0',
      positionBinData: Array.from({ length: 5 }, (_, binId) => ({ binId, positionLiquidity: '100' })) }) });
  const position = normalizePosition(result.sdkPosition, owner), config = { pool: descriptor, poolAddress: descriptor.address,
    positionAddress: position.address, walletFundingLimit: 'positions_only', manageExistingOnly: true, twoSided: true };
  const mode = { ...EDGE_STRATEGY, id: randomUUID(), revision: 1, enabled: true, width: 5, edgeBps: 2000, conversionPolicy: 'full',
    placement: 'edge-range', owner: owner.toBase58(), poolAddress: descriptor.address, positionAddress: position.address,
    updatedAtMs: Date.now(), portfolioFingerprint: 'a'.repeat(64) };
  const adapter = await createMeteoraAdapter({ connection, poolClient: pool, owner, config });
  const args = { position, edgeModeAuthorization: mode, triggerBinId: 0, side: 'low', assertEdgeModeAuthorized: () => { calls.checks++; return true; } };
  return { adapter, args, position, pool, descriptor, owner, connection, calls, config };
}

test('actual adapter early preparation performs only bounded rent RPC and actual rebuild setup reuses it', async () => {
  const f = await fixture(), before = f.calls.reads;
  const result = await f.adapter.prepareEdgeRange(f.args);
  assert.deepEqual(result, { prepared: true, cachedRentSizes: [165] }); assert.deepEqual(f.calls.rents, [165]);
  assert.equal(f.calls.reads, before, 'preparation does not issue a new pool/account refresh'); assert(f.calls.checks >= 2);
  const setup = await equalAtaSetup({ connection: f.connection, pool: f.pool, descriptor: f.descriptor, owner: f.owner,
    accountSnapshot: Object.fromEntries(['X', 'Y'].map(side => {
      return [getAssociatedTokenAddressSync(new PublicKey(f.descriptor[`token${side}`]), f.owner).toBase58(), null];
    })) });
  assert.equal(setup.estimatedRentLamports, 330000n); assert.deepEqual(f.calls.rents, [165]);
});

test('early preparation rejects changed authorization and changed boundaries without requesting rent', async () => {
  for (const change of [args => { args.edgeModeAuthorization.enabled = false; }, args => { args.triggerBinId = 4; },
    args => { args.side = 'high'; }, args => { args.position = { ...args.position, address: key().toBase58() }; },
    args => { args.assertEdgeModeAuthorized = () => false; }]) {
    const f = await fixture(); change(f.args); await assert.rejects(f.adapter.prepareEdgeRange(f.args)); assert.deepEqual(f.calls.rents, []);
  }
  const f = await fixture(); f.pool.lbPair.activeId = 2;
  await assert.rejects(f.adapter.prepareEdgeRange(f.args), { code: 'STALE_PLAN' }); assert.deepEqual(f.calls.rents, []);
});

test('mode cancellation during rent warmup prevents a prepared acknowledgement', async () => {
  const f = await fixture(); let allowed = true;
  f.args.assertEdgeModeAuthorized = () => allowed;
  f.connection.getMinimumBalanceForRentExemption = async () => { allowed = false; return 165000; };
  await assert.rejects(f.adapter.prepareEdgeRange(f.args), { code: 'EDGE_MODE_CHANGED' });
});

test('an arbitrary SDK-position copy cannot be treated as a verified preparation source', async () => {
  const f = await fixture(); f.args.position = { ...f.position, sdkPosition: { ...f.position.sdkPosition } };
  await assert.rejects(f.adapter.prepareEdgeRange(f.args), /verified source/); assert.deepEqual(f.calls.rents, []);
});
