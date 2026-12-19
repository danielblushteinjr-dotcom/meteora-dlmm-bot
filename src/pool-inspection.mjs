import { createRequire } from 'node:module';
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { readTransferFeeConfig, associatedTokenAccountSize } from './transfer-fees.mjs';
import { validateMintExtensions } from './token-extensions.mjs';

const require = createRequire(import.meta.url);
const sdk = require('@meteora-ag/dlmm');
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, unpackMint } = require('@solana/spl-token');
export const DLMM_PROGRAM_ADDRESS = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const text = value => value?.toBase58 ? value.toBase58() : String(value);

/** Ordinary public transfers use raw amounts; fees and stateful mint extensions are validated. */
export function assertSupportedMint(mint, programAddress) {
  const program = text(programAddress);
  if (![TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()].includes(program)) {
    throw new Error('This mint does not use the classic SPL Token or Token-2022 program.');
  }
  if (!mint || mint.isInitialized !== true || !Number.isInteger(mint.decimals) || mint.decimals < 0 || mint.decimals > 18) {
    throw new Error('The token mint must be initialized with supported precision from 0 to 18 decimals.');
  }
  if (!Buffer.isBuffer(mint.tlvData)) throw new Error('Mint extension metadata could not be validated.');
  const compatibility = validateMintExtensions(mint), { extensions } = compatibility;
  if (program === TOKEN_PROGRAM_ID.toBase58() && extensions.length) {
    throw new Error('Classic token mints cannot contain Token-2022 extensions.');
  }
  const transferFeeConfig = readTransferFeeConfig(mint);
  return { program, decimals: mint.decimals, extensions, transferFeeConfig, compatibility,
    accountSize: associatedTokenAccountSize(mint, program) };
}

export function inspectMintAccount(address, account) {
  if (!account) throw new Error('A selected pool mint account is missing.');
  const key = address instanceof PublicKey ? address : new PublicKey(address);
  const mint = unpackMint(key, account, account.owner);
  return { mint, ...assertSupportedMint(mint, account.owner) };
}

function symbol(mint) {
  if (mint === NATIVE_MINT.toBase58()) return 'SOL';
  if (mint === USDC) return 'USDC';
  return `${mint.slice(0, 5)}…${mint.slice(-4)}`;
}

/** Two read-only RPC requests; descriptors contain on-chain identities, not user guesses. */
export async function inspectPool(connection, address, { programClient } = {}) {
  const key = address instanceof PublicKey ? address : new PublicKey(address);
  const account = await connection.getAccountInfo(key, 'confirmed');
  if (!account || text(account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('The selected address is not an existing Meteora DLMM pool.');
  const program = programClient ?? sdk.createProgram(connection);
  if (text(program.programId) !== DLMM_PROGRAM_ADDRESS) throw new Error('Unexpected Meteora DLMM program.');
  const pool = sdk.decodeAccount(program, 'lbPair', account.data);
  if (pool.status === sdk.PairStatus.Disabled) throw new Error('The selected Meteora DLMM pool is disabled.');
  if (pool.tokenXMint.equals(pool.tokenYMint)) throw new Error('A DLMM pool must have two different token mints.');
  const accounts = await connection.getMultipleAccountsInfo([pool.tokenXMint, pool.tokenYMint], 'confirmed');
  if (!Array.isArray(accounts) || accounts.length !== 2) throw new Error('Pool mint metadata could not be read.');
  const x = inspectMintAccount(pool.tokenXMint, accounts[0]);
  const y = inspectMintAccount(pool.tokenYMint, accounts[1]);
  const tokenX = pool.tokenXMint.toBase58();
  const tokenY = pool.tokenYMint.toBase58();
  return { address: key.toBase58(), tokenX, tokenY, decimalsX: x.decimals, decimalsY: y.decimals,
    programX: x.program, programY: y.program, symbolX: symbol(tokenX), symbolY: symbol(tokenY) };
}

export function assertPositionAccount(program, address, account, poolAddress, owner) {
  if (!account || text(account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Selected position is missing or has another program owner.');
  const wrapped = sdk.wrapPosition(program, address instanceof PublicKey ? address : new PublicKey(address), account);
  if (text(wrapped.lbPair()) !== text(poolAddress) || text(wrapped.owner()) !== text(owner)) {
    throw new Error('The selected position belongs to another pool or wallet.');
  }
  const feeOwner = text(wrapped.feeOwner());
  if (feeOwner !== PublicKey.default.toBase58() && feeOwner !== text(owner)) throw new Error('The selected position has another fee owner.');
  return wrapped;
}

export async function listPoolPositions(connection, owner, addressOrDescriptor, { poolClient, programClient } = {}) {
  owner = owner instanceof PublicKey ? owner : new PublicKey(owner);
  const address = typeof addressOrDescriptor === 'object' && addressOrDescriptor.address ? addressOrDescriptor.address : addressOrDescriptor;
  const descriptor = await inspectPool(connection, address, { programClient });
  const DLMM = sdk.default ?? sdk;
  const pool = poolClient ?? await DLMM.create(connection, new PublicKey(descriptor.address), { cluster: 'mainnet-beta' });
  if (text(pool.pubkey) !== descriptor.address || text(pool.program.programId) !== DLMM_PROGRAM_ADDRESS) throw new Error('Position discovery used another pool.');
  const rawPositions = new Map();
  const response = await pool.getPositionsByUserAndLbPair(owner, { onChunkFetched(accounts) {
    for (const { pubkey, account } of accounts) {
      if (text(account.owner) !== DLMM_PROGRAM_ADDRESS) throw new Error('Position discovery returned another program owner.');
      rawPositions.set(text(pubkey), sdk.wrapPosition(pool.program, pubkey, account));
    }
  } });
  let currentLockPoint = null;
  if ([...rawPositions.values()].some(position => position.lockReleasePoint().gtn(0))) {
    const clockAccount = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'confirmed');
    if (!clockAccount) throw new Error('The position withdrawal timelock could not be verified.');
    const clock = sdk.ClockLayout.decode(clockAccount.data);
    currentLockPoint = pool.lbPair.activationType === sdk.ActivationType.Slot ? clock.slot
      : pool.lbPair.activationType === sdk.ActivationType.Timestamp ? clock.unixTimestamp : null;
  }
  const { normalizePosition } = await import('./meteora.mjs');
  const positions = response.userPositions.map(position => {
    const normalized = normalizePosition(position, owner);
    const feeOwner = text(position.positionData.feeOwner);
    const ownedFees = feeOwner === PublicKey.default.toBase58() || feeOwner === owner.toBase58();
    const raw = rawPositions.get(normalized.address);
    const identityVerified = Boolean(raw && text(raw.lbPair()) === descriptor.address && text(raw.owner()) === owner.toBase58());
    const lockPoint = raw?.lockReleasePoint();
    const lockVerified = Boolean(lockPoint && (lockPoint.isZero() || currentLockPoint !== null));
    const locked = Boolean(lockPoint && lockPoint.gtn(0) && (!currentLockPoint || lockPoint.gt(currentLockPoint)));
    const span = normalized.maxBinId - normalized.minBinId + 1;
    const eligible = identityVerified && lockVerified && !locked && ownedFees && normalized.hasLiquidity && span <= 512;
    const { sdkPosition, ...publicPosition } = normalized;
    return { ...publicPosition, owner: owner.toBase58(), poolAddress: descriptor.address, feeOwner, eligible,
      lockReleasePoint: lockPoint?.toString() ?? null, locked,
      ...(eligible ? {} : { reason: !identityVerified ? 'Raw position ownership could not be verified.'
        : !lockVerified ? 'The position withdrawal timelock could not be verified.'
        : locked ? 'Position liquidity is timelocked and cannot be withdrawn for rebalancing yet.'
        : !ownedFees ? 'Fees belong to another wallet.' : !normalized.hasLiquidity
        ? 'The position has no funded liquidity.' : 'The funded range exceeds supported native rebalance coverage.' }) };
  });
  return { pool: descriptor, positions };
}
