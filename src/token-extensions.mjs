import { PublicKey } from '@solana/web3.js';
import { ExtensionType, getTypeLen } from '@solana/spl-token';

export const CONFIDENTIAL_TRANSFER_FEE_CONFIG = 16;
export const CONFIDENTIAL_TRANSFER_FEE_AMOUNT = 17;
const name = type => ExtensionType[type] ?? ({ 16: 'ConfidentialTransferFeeConfig', 17: 'ConfidentialTransferFeeAmount' }[type]) ?? `Unknown(${type})`;
const zero = bytes => bytes.every(byte => byte === 0);
const key = bytes => new PublicKey(bytes);
const bool = (bytes, offset, label) => {
  if (bytes[offset] !== 0 && bytes[offset] !== 1) throw new Error(`Invalid ${label} boolean.`);
  return bytes[offset] === 1;
};
const length = (bytes, count, type) => {
  if (bytes.length !== count) throw new Error(`Invalid ${name(type)} extension configuration length.`);
};

/** Strict TLV boundaries and uniqueness; a zero-filled unused tail is padding. */
export function readTokenExtensionEntries(tlvData, { label = 'token' } = {}) {
  if (!Buffer.isBuffer(tlvData)) throw new Error(`${label} extension metadata could not be validated.`);
  const entries = new Map();
  let offset = 0;
  while (offset < tlvData.length) {
    const remaining = tlvData.subarray(offset);
    if (zero(remaining)) break;
    if (remaining.length < 4) throw new Error(`Invalid ${label} extension length: truncated TLV header.`);
    const type = tlvData.readUInt16LE(offset), size = tlvData.readUInt16LE(offset + 2);
    if (type === ExtensionType.Uninitialized) throw new Error(`Invalid ${label} extension padding.`);
    if (entries.has(type)) throw new Error(`Duplicate token extension: ${name(type)}.`);
    if (size > tlvData.length - offset - 4) throw new Error(`Invalid ${name(type)} extension configuration length.`);
    entries.set(type, Buffer.from(tlvData.subarray(offset + 4, offset + 4 + size)));
    offset += 4 + size;
  }
  return entries;
}

function validateTokenMetadata(bytes) {
  if (bytes.length < 80) throw new Error('Invalid token TokenMetadata extension configuration length.');
  let offset = 64;
  const string = () => {
    if (offset + 4 > bytes.length) throw new Error('Invalid TokenMetadata string layout.');
    const size = bytes.readUInt32LE(offset); offset += 4;
    if (size > bytes.length - offset) throw new Error('Invalid TokenMetadata string length.');
    offset += size;
  };
  string(); string(); string();
  if (offset + 4 > bytes.length) throw new Error('Invalid TokenMetadata additional fields.');
  const fields = bytes.readUInt32LE(offset); offset += 4;
  if (fields > Math.floor((bytes.length - offset) / 8)) throw new Error('Invalid TokenMetadata field count.');
  for (let index = 0; index < fields; index++) { string(); string(); }
  if (offset !== bytes.length) throw new Error('Invalid TokenMetadata trailing bytes.');
}

/** Validate mint extensions for ordinary raw-token transfers, never encrypted transfers. */
export function validateMintExtensions(mint) {
  const entries = readTokenExtensionEntries(mint?.tlvData, { label: 'Mint' });
  const metadata = { publicTransfersOnly: true, rawTokenAmounts: true, transferHook: null, defaultAccountState: null,
    pausable: null, permanentDelegate: null, mintCloseAuthority: null, scaledUiAmount: null, interestBearing: null,
    confidentialTransfer: null, confidentialTransferFee: null };
  for (const [type, bytes] of entries) {
    switch (type) {
      case ExtensionType.TransferFeeConfig:
        length(bytes, getTypeLen(type), type); break; // Both schedules are checked by transfer-fees.mjs.
      case ExtensionType.MintCloseAuthority:
        length(bytes, 32, type); metadata.mintCloseAuthority = { authority: key(bytes) }; break;
      case ExtensionType.PermanentDelegate:
        length(bytes, 32, type); metadata.permanentDelegate = { authority: key(bytes) }; break;
      case ExtensionType.DefaultAccountState:
        length(bytes, 1, type);
        if (bytes[0] !== 1) throw new Error('Unsupported token default account state: new receiving accounts must initialize unfrozen.');
        metadata.defaultAccountState = 1; break;
      case ExtensionType.PausableConfig:
        length(bytes, 33, type);
        metadata.pausable = { authority: key(bytes.subarray(0, 32)), paused: bool(bytes, 32, 'mint paused') };
        if (metadata.pausable.paused) throw new Error('The selected token is currently paused.');
        break;
      case ExtensionType.TransferHook:
        length(bytes, 64, type);
        metadata.transferHook = { authority: key(bytes.subarray(0, 32)), programId: key(bytes.subarray(32, 64)), disabled: zero(bytes.subarray(32, 64)) };
        if (!metadata.transferHook.disabled) throw new Error('Unsupported token extension: an active TransferHook requires custom transfer accounts.');
        break;
      case ExtensionType.ConfidentialTransferMint:
        length(bytes, 65, type);
        metadata.confidentialTransfer = { authority: key(bytes.subarray(0, 32)), autoApproveNewAccounts: bool(bytes, 32, 'confidential auto-approval'),
          auditorElGamalPubkey: Buffer.from(bytes.subarray(33, 65)) };
        break;
      case CONFIDENTIAL_TRANSFER_FEE_CONFIG:
        length(bytes, 129, type);
        metadata.confidentialTransferFee = { authority: key(bytes.subarray(0, 32)), withdrawWithheldElGamalPubkey: Buffer.from(bytes.subarray(32, 64)),
          harvestToMintEnabled: bool(bytes, 64, 'confidential fee harvest') };
        break;
      case ExtensionType.InterestBearingConfig:
        length(bytes, 52, type);
        metadata.interestBearing = { authority: key(bytes.subarray(0, 32)), initializationTimestamp: bytes.readBigInt64LE(32),
          preUpdateAverageRate: bytes.readInt16LE(40), lastUpdateTimestamp: bytes.readBigInt64LE(42), currentRate: bytes.readInt16LE(50) };
        break;
      case ExtensionType.ScaledUiAmountConfig:
        length(bytes, 56, type);
        metadata.scaledUiAmount = { authority: key(bytes.subarray(0, 32)), multiplier: bytes.readDoubleLE(32),
          newMultiplierEffectiveTimestamp: bytes.readBigInt64LE(40), newMultiplier: bytes.readDoubleLE(48) };
        if (![metadata.scaledUiAmount.multiplier, metadata.scaledUiAmount.newMultiplier].every(value => Number.isFinite(value) && value > 0)) throw new Error('Invalid token UI multiplier.');
        break;
      case ExtensionType.MetadataPointer:
      case ExtensionType.GroupPointer:
      case ExtensionType.GroupMemberPointer:
      case ExtensionType.TokenGroup:
      case ExtensionType.TokenGroupMember:
        length(bytes, getTypeLen(type), type); break;
      case ExtensionType.TokenMetadata:
        validateTokenMetadata(bytes); break;
      default:
        throw new Error(`Unsupported token extensions: ${name(type)}. Ordinary public transfers cannot use this extension.`);
    }
  }
  const hasFee = entries.has(ExtensionType.TransferFeeConfig), hasConfidential = entries.has(ExtensionType.ConfidentialTransferMint);
  if (entries.has(CONFIDENTIAL_TRANSFER_FEE_CONFIG) !== (hasFee && hasConfidential)) throw new Error('Invalid confidential transfer-fee extension combination.');
  return { extensions: [...entries.keys()], ...metadata };
}

/** Input is unpackAccount() output; encrypted balances never count as spendable principal. */
export function assertPublicTokenAccountExtensions(account) {
  if (!account || account.isInitialized !== true || account.isFrozen !== false) throw new Error('The receiving token account must be initialized and unfrozen.');
  const entries = readTokenExtensionEntries(account.tlvData, { label: 'Token account' });
  let confidential = null, cpiGuardEnabled = false;
  for (const [type, bytes] of entries) {
    switch (type) {
      case ExtensionType.ImmutableOwner: length(bytes, 0, type); break;
      case ExtensionType.TransferFeeAmount: length(bytes, 8, type); break;
      case ExtensionType.PausableAccount: length(bytes, 0, type); break;
      case CONFIDENTIAL_TRANSFER_FEE_AMOUNT: length(bytes, 64, type); break;
      case ExtensionType.ConfidentialTransferAccount:
        length(bytes, 295, type);
        confidential = { approved: bool(bytes, 0, 'confidential account approval'), allowConfidentialCredits: bool(bytes, 261, 'confidential credits'),
          allowNonConfidentialCredits: bool(bytes, 262, 'ordinary public credits') };
        if (!confidential.allowNonConfidentialCredits) throw new Error('The receiving token account disables ordinary public token credits.');
        break;
      case ExtensionType.TransferHookAccount:
        length(bytes, 1, type);
        if (bool(bytes, 0, 'token account transferring')) throw new Error('The receiving token account is already inside a transfer hook.');
        break;
      case ExtensionType.MemoTransfer:
        length(bytes, 1, type);
        if (bool(bytes, 0, 'required transfer memos')) throw new Error('The receiving token account requires a transfer memo.');
        break;
      case ExtensionType.CpiGuard:
        length(bytes, 1, type); cpiGuardEnabled = bool(bytes, 0, 'CPI guard'); break;
      default:
        throw new Error(`Unsupported token account extension: ${name(type)}.`);
    }
  }
  return { extensions: [...entries.keys()], publicTransfersOnly: true, confidentialBalancesIgnored: true, confidential, cpiGuardEnabled };
}
