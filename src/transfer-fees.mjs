import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ACCOUNT_SIZE, ExtensionType,
  getTransferFeeConfig, TRANSFER_FEE_CONFIG_SIZE,
  getAccountLen, calculateEpochFee, getEpochFee } from '@solana/spl-token';
import { readTokenExtensionEntries, validateMintExtensions } from './token-extensions.mjs';

const U64_MAX = (1n << 64n) - 1n;
const u64 = (value, name) => {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) throw new Error(`Invalid ${name}: expected an unsigned 64-bit BigInt.`);
  return value;
};

/** Validate both epoch schedules, including the not-yet-active fee. */
export function validateTransferFeeConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('Invalid token transfer-fee configuration.');
  u64(config.withheldAmount, 'withheld transfer fees');
  for (const key of ['transferFeeConfigAuthority', 'withdrawWithheldAuthority']) {
    if (!(config[key] instanceof PublicKey)) throw new Error('Invalid transfer-fee authority.');
  }
  for (const name of ['olderTransferFee', 'newerTransferFee']) {
    const fee = config[name];
    if (!fee || !Number.isInteger(fee.transferFeeBasisPoints) || fee.transferFeeBasisPoints < 0 || fee.transferFeeBasisPoints > 10000) {
      throw new Error('Invalid token transfer-fee basis points.');
    }
    u64(fee.epoch, 'transfer-fee epoch');
    u64(fee.maximumFee, 'maximum token transfer fee');
  }
  if (config.newerTransferFee.epoch < config.olderTransferFee.epoch) throw new Error('Invalid token transfer-fee epoch ordering.');
  return config;
}

/** A TransferFeeConfig tag must contain exactly one complete supported SPL layout. */
export function readTransferFeeConfig(mint) {
  if (!Buffer.isBuffer(mint?.tlvData)) throw new Error('Mint extension metadata could not be validated.');
  const entries = readTokenExtensionEntries(mint.tlvData, { label: 'Mint' });
  const data = entries.get(ExtensionType.TransferFeeConfig);
  if (!data) return null;
  if (!data || data.length !== TRANSFER_FEE_CONFIG_SIZE) throw new Error('Invalid token transfer-fee configuration length.');
  return validateTransferFeeConfig(getTransferFeeConfig(mint));
}

/** Only external settlement is taxed; native DLMM internal credits stay gross. */
export function transferFeeSettlement({ mint, epoch, grossAmountRaw }) {
  const gross = u64(grossAmountRaw, 'gross token settlement');
  const currentEpoch = typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 ? BigInt(epoch) : epoch;
  u64(currentEpoch, 'current chain epoch');
  const config = readTransferFeeConfig(mint);
  const schedule = config ? getEpochFee(config, currentEpoch) : null;
  const fee = config ? calculateEpochFee(config, currentEpoch, gross) : 0n;
  if (fee > gross) throw new Error('Token transfer fee exceeds its gross settlement.');
  return { grossAmountRaw: gross, transferFeeRaw: fee, netAmountRaw: gross - fee, epoch: currentEpoch,
    basisPoints: schedule?.transferFeeBasisPoints ?? 0, maximumFeeRaw: schedule?.maximumFee ?? 0n };
}

/** ATAs include ImmutableOwner plus account extensions required by the mint. */
export function associatedTokenAccountSize(mint, programAddress) {
  const program = programAddress?.toBase58 ? programAddress.toBase58() : String(programAddress);
  if (program === TOKEN_PROGRAM_ID.toBase58()) return ACCOUNT_SIZE;
  if (program !== TOKEN_2022_PROGRAM_ID.toBase58()) throw new Error('Unsupported token account program.');
  if (!Buffer.isBuffer(mint?.tlvData)) throw new Error('Mint extension metadata could not be validated.');
  // Rust ExtensionType::get_required_init_account_extensions is authoritative.
  // Confidential mint4 and fee config16 do not opt ordinary ATAs into encrypted
  // account5/17. The installed SPL JS mapper differs and does not know type16.
  const { extensions } = validateMintExtensions(mint);
  const requiredTypes = new Map([[ExtensionType.TransferFeeConfig, ExtensionType.TransferFeeAmount],
    [ExtensionType.TransferHook, ExtensionType.TransferHookAccount], [ExtensionType.PausableConfig, ExtensionType.PausableAccount]]);
  const required = extensions.flatMap(type => requiredTypes.has(type) ? [requiredTypes.get(type)] : []);
  return getAccountLen([ExtensionType.ImmutableOwner, ...required]);
}
