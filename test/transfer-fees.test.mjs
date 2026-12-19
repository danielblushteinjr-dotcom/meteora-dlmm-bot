import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { ExtensionType, TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE, TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID, calculateEpochFee } from '@solana/spl-token';
import { readTransferFeeConfig, validateTransferFeeConfig, transferFeeSettlement,
  associatedTokenAccountSize } from '../src/transfer-fees.mjs';

function config({ basisPoints = 100, maximumFee = 1000000000000000n, newer = {} } = {}) {
  return { transferFeeConfigAuthority: PublicKey.default, withdrawWithheldAuthority: PublicKey.default,
    withheldAmount: 0n, olderTransferFee: { epoch: 10n, maximumFee, transferFeeBasisPoints: basisPoints },
    newerTransferFee: { epoch: 12n, maximumFee, transferFeeBasisPoints: basisPoints, ...newer } };
}
function mintFor(feeConfig) {
  const tlvData = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE);
  tlvData.writeUInt16LE(ExtensionType.TransferFeeConfig, 0);
  tlvData.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
  TransferFeeConfigLayout.encode(feeConfig, tlvData.subarray(4));
  return { tlvData };
}
const settle = (mint, grossAmountRaw, epoch = 12n) => transferFeeSettlement({ mint, epoch, grossAmountRaw });

test('1% settlement rounds fees upward in raw tokens and leaves internal gross unchanged', () => {
  const mint = mintFor(config());
  assert.deepEqual(settle(mint, 10000n), { grossAmountRaw: 10000n, transferFeeRaw: 100n, netAmountRaw: 9900n,
    epoch: 12n, basisPoints: 100, maximumFeeRaw: 1000000000000000n });
  assert.equal(settle(mint, 1n).netAmountRaw, 0n);
  assert.equal(settle(mint, 101n).transferFeeRaw, 2n);
  assert.equal(settle(mint, 0n).transferFeeRaw, 0n);
  // No Number conversion: precision beyond MAX_SAFE_INTEGER is retained.
  const gross = (1n << 63n) + 1n;
  assert.equal(settle(mint, gross).transferFeeRaw, calculateEpochFee(readTransferFeeConfig(mint), 12n, gross));
});

test('settlement applies caps, zero fees, and a 100% fee with and without a cap', () => {
  assert.equal(settle(mintFor(config({ maximumFee: 3n })), 10000n).netAmountRaw, 9997n);
  assert.equal(settle(mintFor(config({ basisPoints: 0 })), 100n).netAmountRaw, 100n);
  assert.equal(settle(mintFor(config({ basisPoints: 10000 })), 100n).netAmountRaw, 0n);
  assert.equal(settle(mintFor(config({ basisPoints: 10000, maximumFee: 3n })), 100n).netAmountRaw, 97n);
});

test('epoch switch uses the newly effective fee exactly at the scheduled epoch', () => {
  const mint = mintFor(config({ newer: { transferFeeBasisPoints: 200 } }));
  assert.equal(settle(mint, 10000n, 11).transferFeeRaw, 100n);
  assert.equal(settle(mint, 10000n, 12n).transferFeeRaw, 200n);
  assert.equal(settle(mint, 10000n, 13n).transferFeeRaw, 200n);
});

test('plain and metadata-only mints have zero transfer tax and correct ATA sizes', () => {
  const plain = { tlvData: Buffer.alloc(0) };
  assert.equal(readTransferFeeConfig(plain), null);
  assert.equal(settle(plain, 101n).netAmountRaw, 101n);
  assert.equal(associatedTokenAccountSize(plain, TOKEN_PROGRAM_ID), 165);
  assert.equal(associatedTokenAccountSize(plain, TOKEN_2022_PROGRAM_ID), 170);
  const metadata = Buffer.alloc(68); metadata.writeUInt16LE(ExtensionType.MetadataPointer); metadata.writeUInt16LE(64, 2);
  assert.equal(associatedTokenAccountSize({ tlvData: metadata }, TOKEN_2022_PROGRAM_ID), 170);
  assert.equal(associatedTokenAccountSize(mintFor(config()), TOKEN_2022_PROGRAM_ID), 182);
});

test('malformed fee schedules, truncated layouts and duplicate fee configs fail closed', () => {
  assert.throws(() => validateTransferFeeConfig(config({ basisPoints: 10001 })), /basis points/);
  assert.throws(() => validateTransferFeeConfig(config({ basisPoints: -1 })), /basis points/);
  assert.throws(() => validateTransferFeeConfig(config({ maximumFee: -1n })), /unsigned/);
  assert.throws(() => validateTransferFeeConfig(config({ newer: { epoch: 9n } })), /ordering/);
  assert.throws(() => validateTransferFeeConfig({ ...config(), withheldAmount: 1 }), /BigInt/);
  assert.throws(() => validateTransferFeeConfig({ ...config(), withdrawWithheldAuthority: null }), /authority/);
  const mint = mintFor(config());
  assert.throws(() => readTransferFeeConfig({ tlvData: mint.tlvData.subarray(0, -1) }), /configuration length/);
  assert.throws(() => readTransferFeeConfig({ tlvData: Buffer.concat([mint.tlvData, mint.tlvData]) }), /Duplicate/);
  for (const gross of [-1n, 1, 1n << 64n]) assert.throws(() => settle(mint, gross), /unsigned/);
  for (const epoch of [-1n, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => settle(mint, 1n, epoch), /unsigned/);
});
