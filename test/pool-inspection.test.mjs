import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { PublicKey, Keypair } from '@solana/web3.js';
import { assertSupportedMint, inspectMintAccount, inspectPool, assertPositionAccount, listPoolPositions,
  DLMM_PROGRAM_ADDRESS } from '../src/pool-inspection.mjs';

const require = createRequire(import.meta.url);
const sdk = require('@meteora-ag/dlmm');
const BN = require('bn.js');
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, MINT_SIZE, MintLayout, ExtensionType,
  TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE } = require('@solana/spl-token');
const key = () => Keypair.generate().publicKey;

function mintAccount(decimals, program = TOKEN_PROGRAM_ID) {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000000n,
    decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, data);
  return { owner: program, data, executable: false, lamports: 1000000 };
}

function fixture() {
  const address = key(); const tokenX = key(); const tokenY = key(); const owner = key();
  const state = { tokenXMint: tokenX, tokenYMint: tokenY, activeId: 0 };
  const program = { programId: new PublicKey(DLMM_PROGRAM_ADDRESS), coder: { accounts: { decode: () => state } } };
  const account = { owner: program.programId, data: Buffer.alloc(8) };
  const connection = { getAccountInfo: async () => account,
    getMultipleAccountsInfo: async () => [mintAccount(6), mintAccount(9)] };
  return { address, tokenX, tokenY, owner, state, program, account, connection };
}

test('pool inspection derives both decimals and token programs from mint accounts', async () => {
  const f = fixture();
  f.connection.getMultipleAccountsInfo = async () => [mintAccount(6), mintAccount(9, TOKEN_2022_PROGRAM_ID)];
  const pool = await inspectPool(f.connection, f.address, { programClient: f.program });
  assert.equal(pool.address, f.address.toBase58());
  assert.equal(pool.tokenX, f.tokenX.toBase58());
  assert.equal(pool.decimalsX, 6);
  assert.equal(pool.decimalsY, 9);
  assert.equal(pool.programY, TOKEN_2022_PROGRAM_ID.toBase58());
  assert.equal(inspectMintAccount(f.tokenY, mintAccount(9, TOKEN_2022_PROGRAM_ID)).accountSize, 170);
  f.account.owner = key();
  await assert.rejects(inspectPool(f.connection, f.address, { programClient: f.program }), /not an existing Meteora DLMM/);
  f.account.owner = f.program.programId;
  f.state.status = sdk.PairStatus.Disabled;
  await assert.rejects(inspectPool(f.connection, f.address, { programClient: f.program }), /disabled/);
});

test('transfer-altering Token-2022 extensions and unsupported precision fail before trading', () => {
  const tlv = (extension, size = 0) => { const data = Buffer.alloc(4 + size); data.writeUInt16LE(extension); data.writeUInt16LE(size, 2); return data; };
  const metadata = { decimals: 6, isInitialized: true, tlvData: Buffer.alloc(0) };
  for (const extension of [ExtensionType.NonTransferable, ExtensionType.ConfidentialTransferAccount, 65535]) {
    assert.throws(() => assertSupportedMint({ ...metadata, tlvData: tlv(extension) }, TOKEN_2022_PROGRAM_ID), /Unsupported token extensions/);
  }
  const activeHook = tlv(ExtensionType.TransferHook, 64); activeHook[36] = 1;
  assert.throws(() => assertSupportedMint({ ...metadata, tlvData: activeHook }, TOKEN_2022_PROGRAM_ID), /active TransferHook/);
  assert.equal(assertSupportedMint({ ...metadata, tlvData: tlv(ExtensionType.MetadataPointer, 64) }, TOKEN_2022_PROGRAM_ID).accountSize, 170);
  assert.throws(() => inspectMintAccount(key(), mintAccount(19)), /0 to 18/);
  assert.throws(() => assertSupportedMint(metadata, key()), /does not use/);
  assert.throws(() => assertSupportedMint({ ...metadata, tlvData: tlv(ExtensionType.TransferFeeConfig) }, TOKEN_2022_PROGRAM_ID), /configuration length/);
});

test('validated transfer-fee mint is supported with the required receiving-account rent size', () => {
  const tlvData = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE);
  tlvData.writeUInt16LE(ExtensionType.TransferFeeConfig, 0);
  tlvData.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
  const fee = { epoch: 100n, maximumFee: 1000000n, transferFeeBasisPoints: 100 };
  TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: key(), withdrawWithheldAuthority: key(),
    withheldAmount: 0n, olderTransferFee: fee, newerTransferFee: fee }, tlvData.subarray(4));
  const mint = { decimals: 6, isInitialized: true, tlvData };
  const result = assertSupportedMint(mint, TOKEN_2022_PROGRAM_ID);
  assert.equal(result.accountSize, 182);
  assert.equal(result.transferFeeConfig.newerTransferFee.transferFeeBasisPoints, 100);
  assert.throws(() => assertSupportedMint(mint, TOKEN_PROGRAM_ID), /Classic token mints/);
  const malformed = Buffer.from(tlvData);
  malformed.writeUInt16LE(10001, malformed.length - 2);
  assert.throws(() => assertSupportedMint({ ...mint, tlvData: malformed }, TOKEN_2022_PROGRAM_ID), /basis points/);
});

test('raw position verification rejects a different pool, owner, program or fee owner', () => {
  const f = fixture();
  const positionAddress = key();
  const raw = { lbPair: f.address, owner: f.owner, feeOwner: PublicKey.default, lowerBinId: 0, upperBinId: 1,
    liquidityShares: Array.from({ length: 70 }, () => new BN(0)), feeInfos: [], rewardInfos: [] };
  f.program.coder.accounts.decode = () => raw;
  const account = { owner: f.program.programId,
    data: Buffer.concat([Buffer.from(sdk.getAccountDiscriminator('positionV2')), Buffer.alloc(Number(sdk.POSITION_MIN_SIZE))]) };
  assert.equal(assertPositionAccount(f.program, positionAddress, account, f.address, f.owner).owner().toBase58(), f.owner.toBase58());
  assert.throws(() => assertPositionAccount(f.program, positionAddress, account, key(), f.owner), /another pool or wallet/);
  assert.throws(() => assertPositionAccount(f.program, positionAddress, account, f.address, key()), /another pool or wallet/);
  assert.throws(() => assertPositionAccount(f.program, positionAddress, { ...account, owner: key() }, f.address, f.owner), /another program owner/);
  raw.feeOwner = key();
  assert.throws(() => assertPositionAccount(f.program, positionAddress, account, f.address, f.owner), /another fee owner/);
});

test('position discovery returns public picker records and permits an explicitly selected wider existing range', async () => {
  const f = fixture();
  const position = { publicKey: key(), positionData: { owner: f.owner, feeOwner: PublicKey.default,
    lowerBinId: 0, upperBinId: 9, totalXAmount: '1000', totalYAmount: '2000', feeX: new BN(3), feeY: new BN(4),
    positionBinData: Array.from({ length: 10 }, (_, binId) => ({ binId, positionLiquidity: '1' })) } };
  const raw = { lbPair: f.address, owner: f.owner, feeOwner: PublicKey.default, lockReleasePoint: new BN(0),
    lowerBinId: 0, upperBinId: 9, liquidityShares: Array.from({ length: 70 }, () => new BN(0)), rewardInfos: [], feeInfos: [] };
  f.program.coder.accounts.decode = name => name === 'positionV2' ? raw : f.state;
  const rawAccount = { owner: f.program.programId,
    data: Buffer.concat([Buffer.from(sdk.getAccountDiscriminator('positionV2')), Buffer.alloc(Number(sdk.POSITION_MIN_SIZE))]) };
  let clockReads = 0;
  const clockData = Buffer.alloc(40);
  clockData.writeBigUInt64LE(100n, 0); clockData.writeBigInt64LE(1000n, 32);
  const { SYSVAR_CLOCK_PUBKEY } = require('@solana/web3.js');
  f.connection.getAccountInfo = async address => {
    if (address.equals(SYSVAR_CLOCK_PUBKEY)) { clockReads++; return { data: clockData }; }
    return f.account;
  };
  f.state.activationType = sdk.ActivationType.Slot;
  const poolClient = { pubkey: f.address, program: f.program, lbPair: f.state,
    getPositionsByUserAndLbPair: async (_owner, options) => {
      options.onChunkFetched([{ pubkey: position.publicKey, account: rawAccount }]);
      return { userPositions: [position] };
    } };
  const result = await listPoolPositions(f.connection, f.owner, f.address, { poolClient, programClient: f.program });
  assert.equal(result.positions[0].eligible, true);
  assert.equal(result.positions[0].fundedBinIds.length, 10);
  assert.equal(result.positions[0].sdkPosition, undefined);
  assert.equal(clockReads, 0, 'unlocked normal positions require no extra Clock RPC');
  raw.lockReleasePoint = new BN(101);
  const locked = await listPoolPositions(f.connection, f.owner, f.address, { poolClient, programClient: f.program });
  assert.equal(locked.positions[0].eligible, false);
  assert.equal(locked.positions[0].locked, true);
  assert.match(locked.positions[0].reason, /timelocked/);
  assert.equal(clockReads, 1);
  raw.lockReleasePoint = new BN(100);
  assert.equal((await listPoolPositions(f.connection, f.owner, f.address, { poolClient, programClient: f.program })).positions[0].eligible, true);
  f.state.activationType = sdk.ActivationType.Timestamp;
  raw.lockReleasePoint = new BN(1001);
  assert.equal((await listPoolPositions(f.connection, f.owner, f.address, { poolClient, programClient: f.program })).positions[0].eligible, false);
  raw.lockReleasePoint = new BN(1000);
  assert.equal((await listPoolPositions(f.connection, f.owner, f.address, { poolClient, programClient: f.program })).positions[0].eligible, true);
  raw.lockReleasePoint = new BN(0);
  position.positionData.feeOwner = key();
  assert.equal((await listPoolPositions(f.connection, f.owner, f.address, { poolClient, programClient: f.program })).positions[0].eligible, false);
});
