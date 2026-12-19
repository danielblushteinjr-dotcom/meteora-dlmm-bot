import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { ExtensionType, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getTypeLen, unpackMint, TransferFeeConfigLayout,
  TRANSFER_FEE_CONFIG_SIZE, AccountLayout, unpackAccount, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { readTokenExtensionEntries, validateMintExtensions, assertPublicTokenAccountExtensions } from '../src/token-extensions.mjs';
import { assertSupportedMint } from '../src/pool-inspection.mjs';
import { associatedTokenAccountSize, readTransferFeeConfig, transferFeeSettlement } from '../src/transfer-fees.mjs';

const entry = (type, bytes = Buffer.alloc(getTypeLen(type))) => {
  const header = Buffer.alloc(4); header.writeUInt16LE(type); header.writeUInt16LE(bytes.length, 2); return Buffer.concat([header, bytes]);
};
const mint = (...entries) => ({ decimals: 9, isInitialized: true, tlvData: Buffer.concat(entries) });
const feeConfig = () => {
  const bytes = Buffer.alloc(TRANSFER_FEE_CONFIG_SIZE), fee = { epoch: 10n, maximumFee: 1000000000n, transferFeeBasisPoints: 100 };
  TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default, withdrawWithheldAuthority: PublicKey.default,
    withheldAmount: 0n, olderTransferFee: fee, newerTransferFee: fee }, bytes); return entry(1, bytes);
};
const scale = (multiplier = 1, future = 1) => {
  const bytes = Buffer.alloc(56); bytes.writeDoubleLE(multiplier, 32); bytes.writeDoubleLE(future, 48); return bytes;
};
const account = (...entries) => ({ isInitialized: true, isFrozen: false, tlvData: Buffer.concat(entries) });
const publicConfidential = () => { const bytes = Buffer.alloc(295); bytes[261] = 1; bytes[262] = 1; return bytes; };
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/modern-token2022-mint.json', import.meta.url), 'utf8'));
const fixtureAccount = { ...fixture.account, owner: new PublicKey(fixture.account.owner), data: Buffer.from(fixture.account.data[0], 'base64') };
const realMint = () => unpackMint(new PublicKey(fixture.mint), fixtureAccount, TOKEN_2022_PROGRAM_ID);

test('actual public pool mint supports ordinary transfers, disabled hooks, 1% fees and a 191-byte ATA', () => {
  const value = realMint(), before = Buffer.from(value.tlvData), inspected = assertSupportedMint(value, TOKEN_2022_PROGRAM_ID);
  assert.deepEqual(inspected.extensions, [12, 6, 1, 4, 16, 14, 25, 18, 26, 19]);
  assert.equal(inspected.accountSize, 191); assert.equal(inspected.compatibility.publicTransfersOnly, true);
  assert.equal(inspected.compatibility.transferHook.disabled, true); assert.ok(!inspected.compatibility.transferHook.authority.equals(PublicKey.default));
  assert.equal(inspected.compatibility.defaultAccountState, 1); assert.equal(inspected.compatibility.pausable.paused, false);
  assert.equal(inspected.compatibility.scaledUiAmount.multiplier, 1); assert.equal(inspected.compatibility.scaledUiAmount.newMultiplier, 1);
  assert.equal(readTransferFeeConfig(value).olderTransferFee.transferFeeBasisPoints, 300);
  assert.equal(readTransferFeeConfig(value).newerTransferFee.transferFeeBasisPoints, 100);
  assert.equal(transferFeeSettlement({ mint: value, epoch: 2000n, grossAmountRaw: 10000n }).netAmountRaw, 9900n);
  assert.deepEqual(value.tlvData, before); assert.equal(inspected.decimals, 9);
});

test('close authority, delegate, interest and UI multipliers preserve raw transfer accounting', () => {
  const delegate = Keypair.generate().publicKey, close = Keypair.generate().publicKey;
  const interest = Buffer.alloc(52); interest.writeInt16LE(-250, 40); interest.writeInt16LE(500, 50);
  const scaled = scale(2.5, 4); scaled.writeBigInt64LE(2000000000n, 40);
  const value = mint(entry(3, close.toBuffer()), entry(12, delegate.toBuffer()), entry(10, interest), entry(25, scaled));
  const info = assertSupportedMint(value, TOKEN_2022_PROGRAM_ID);
  assert.equal(info.accountSize, 170); assert.equal(info.compatibility.rawTokenAmounts, true);
  assert.ok(info.compatibility.permanentDelegate.authority.equals(delegate)); assert.ok(info.compatibility.mintCloseAuthority.authority.equals(close));
  assert.equal(info.compatibility.interestBearing.currentRate, 500); assert.equal(info.compatibility.interestBearing.preUpdateAverageRate, -250);
  assert.equal(info.compatibility.scaledUiAmount.newMultiplierEffectiveTimestamp, 2000000000n);
  assert.equal(transferFeeSettlement({ mint: value, epoch: 1n, grossAmountRaw: 123456789n }).netAmountRaw, 123456789n);
  for (const multiplier of [0, -1, Infinity, NaN]) assert.throws(() => validateMintExtensions(mint(entry(25, scale(multiplier)))), /multiplier/);
});

test('frozen defaults, paused mints and active hooks stay blocked while disabled hook authority is allowed', () => {
  for (const state of [0, 2, 255]) assert.throws(() => validateMintExtensions(mint(entry(6, Buffer.from([state])))), /default account state/);
  const pause = Buffer.alloc(33); pause[32] = 1; assert.throws(() => validateMintExtensions(mint(entry(26, pause))), /currently paused/);
  pause[32] = 2; assert.throws(() => validateMintExtensions(mint(entry(26, pause))), /boolean/);
  const hook = Buffer.concat([Keypair.generate().publicKey.toBuffer(), Buffer.alloc(32)]);
  assert.equal(validateMintExtensions(mint(entry(14, hook))).transferHook.disabled, true);
  assert.equal(associatedTokenAccountSize(mint(entry(14, hook)), TOKEN_2022_PROGRAM_ID), 175);
  hook[32] = 1; assert.throws(() => validateMintExtensions(mint(entry(14, hook))), /active TransferHook/);
});

test('confidential mint configuration allows only ordinary transfers with valid combinations and layouts', () => {
  const confidential = Buffer.alloc(65); confidential[32] = 1;
  assert.equal(associatedTokenAccountSize(mint(entry(4, confidential)), TOKEN_2022_PROGRAM_ID), 170, 'confidential account setup is opt-in');
  const confidentialFee = Buffer.alloc(129); confidentialFee[64] = 1;
  const combined = mint(feeConfig(), entry(4, confidential), entry(16, confidentialFee));
  assert.equal(associatedTokenAccountSize(combined, TOKEN_2022_PROGRAM_ID), 182, 'only the ordinary transfer fee requires an account extension');
  assert.equal(validateMintExtensions(combined).confidentialTransfer.autoApproveNewAccounts, true);
  for (const value of [mint(entry(16, confidentialFee)), mint(feeConfig(), entry(16, confidentialFee)), mint(entry(4, confidential), entry(16, confidentialFee)), mint(feeConfig(), entry(4, confidential))]) {
    assert.throws(() => validateMintExtensions(value), /combination/);
  }
  confidential[32] = 2; assert.throws(() => validateMintExtensions(mint(entry(4, confidential))), /boolean/);
  confidentialFee[64] = 2; assert.throws(() => validateMintExtensions(mint(feeConfig(), entry(4), entry(16, confidentialFee))), /boolean/);
  assert.throws(() => validateMintExtensions(mint(entry(16, Buffer.alloc(128)))), /configuration length/);
});

test('TLV parser rejects duplicates, truncation, malformed layouts, account types and unknown extensions', () => {
  assert.equal(readTokenExtensionEntries(Buffer.alloc(15)).size, 0);
  assert.deepEqual([...readTokenExtensionEntries(Buffer.concat([entry(3), Buffer.alloc(5)])).keys()], [3]);
  assert.throws(() => readTokenExtensionEntries(Buffer.concat([entry(3), entry(3)])), /Duplicate/);
  assert.throws(() => readTokenExtensionEntries(Buffer.from([1, 0, 1])), /truncated/);
  assert.throws(() => readTokenExtensionEntries(Buffer.from([0, 0, 0, 0, 1])), /padding/);
  assert.throws(() => readTokenExtensionEntries(entry(3).subarray(0, -1)), /configuration length/);
  for (const type of [1, 3, 4, 6, 10, 12, 14, 16, 18, 20, 21, 22, 23, 25, 26]) {
    const size = type === 16 ? 129 : getTypeLen(type);
    assert.throws(() => validateMintExtensions(mint(entry(type, Buffer.alloc(size - 1)))), /configuration length/);
  }
  for (const type of [5, 9, 13, 15, 17, 28, 65535]) assert.throws(() => validateMintExtensions(mint(entry(type, Buffer.alloc(0)))), /Unsupported token extensions/);
  assert.throws(() => validateMintExtensions(mint(entry(19, Buffer.alloc(79)))), /configuration length/);
  assert.throws(() => assertSupportedMint(mint(entry(3)), TOKEN_PROGRAM_ID), /Classic token mints/);
});

test('existing confidential receiving accounts must explicitly accept public credits; ciphertext stays ignored', () => {
  const ct = publicConfidential(); ct.fill(255, 33, 261);
  const value = account(entry(7), entry(5, ct), entry(17, Buffer.alloc(64, 255)), entry(2), entry(15), entry(27));
  const result = assertPublicTokenAccountExtensions(value);
  assert.equal(result.publicTransfersOnly, true); assert.equal(result.confidentialBalancesIgnored, true);
  assert.equal(result.confidential.approved, false, 'public transfers do not require confidential approval');
  assert.equal(result.confidential.allowNonConfidentialCredits, true);
  assert.deepEqual(Object.keys(result).sort(), ['confidential', 'confidentialBalancesIgnored', 'cpiGuardEnabled', 'extensions', 'publicTransfersOnly'].sort());
  ct[262] = 0; assert.throws(() => assertPublicTokenAccountExtensions(account(entry(5, ct))), /disables ordinary public/);
  for (const offset of [0, 261, 262]) { const invalid = publicConfidential(); invalid[offset] = 2;
    assert.throws(() => assertPublicTokenAccountExtensions(account(entry(5, invalid))), /boolean/); }
  assert.throws(() => assertPublicTokenAccountExtensions(account(entry(5, Buffer.alloc(294)))), /configuration length/);
});

test('receiver state, memo requirements and transient hook states fail before token credit proofs', () => {
  assert.equal(assertPublicTokenAccountExtensions(account()).extensions.length, 0);
  for (const state of [{ isInitialized: false }, { isFrozen: true }]) assert.throws(() => assertPublicTokenAccountExtensions({ ...account(), ...state }), /initialized and unfrozen/);
  assert.equal(assertPublicTokenAccountExtensions(account(entry(8), entry(11, Buffer.from([1])))).cpiGuardEnabled, true);
  for (const type of [8, 15]) {
    assert.throws(() => assertPublicTokenAccountExtensions(account(entry(type, Buffer.from([1])))), /memo|transfer hook/);
    assert.throws(() => assertPublicTokenAccountExtensions(account(entry(type, Buffer.from([2])))), /boolean/);
  }
  for (const type of [3, 13, 65535]) assert.throws(() => assertPublicTokenAccountExtensions(account(entry(type, Buffer.alloc(0)))), /Unsupported token account/);
  assert.throws(() => assertPublicTokenAccountExtensions(account(entry(7), entry(7))), /Duplicate/);
});

test('191-byte receiving account is decoded with immutable owner, fee, disabled hook and pause extensions', () => {
  const owner = Keypair.generate().publicKey, mintKey = new PublicKey(fixture.mint), ata = getAssociatedTokenAddressSync(mintKey, owner, false, TOKEN_2022_PROGRAM_ID);
  const base = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint: mintKey, owner, amount: 42n, delegateOption: 0, delegate: PublicKey.default, state: 1,
    isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, base);
  const bytes = Buffer.concat([base, Buffer.from([2]), entry(7), entry(2), entry(15), entry(27)]);
  assert.equal(bytes.length, 191);
  const parsed = unpackAccount(ata, { owner: TOKEN_2022_PROGRAM_ID, data: bytes }, TOKEN_2022_PROGRAM_ID);
  assert.equal(parsed.amount, 42n); assert.equal(assertPublicTokenAccountExtensions(parsed).confidential, null);
});
