import { PublicKey } from '@solana/web3.js';
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { normalizePoolDescriptor } from './pool-config.mjs';
import { MIN_RESERVE_LAMPORTS } from './strategy.mjs';

const key = value => value instanceof PublicKey ? value : new PublicKey(value);
const fail = message => { throw Object.assign(new Error(`Invalid protected wallet balances: ${message}`), { code: 'POSITION_BALANCE_GUARD_INVALID' }); };
const raw = value => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > (1n << 64n) - 1n) fail('balances must be canonical unsigned 64-bit integer strings.');
  return BigInt(value);
};

/** These floors reserve unrelated wallet capital while own residuals are spent. */
export function assertProtectedWalletBalances({ owner, pool, protectedWalletBalances, minReserveLamports = MIN_RESERVE_LAMPORTS }) {
  key(owner);
  const descriptor = normalizePoolDescriptor(pool), balances = protectedWalletBalances;
  if (!balances || typeof balances !== 'object' || Array.isArray(balances) || Object.keys(balances).length !== 3 ||
      !['xRaw', 'yRaw', 'nativeLamports'].every(name => Object.hasOwn(balances, name))) fail('exact X, Y and native floors are required.');
  const result = { xRaw: raw(balances.xRaw), yRaw: raw(balances.yRaw), nativeLamports: raw(balances.nativeLamports) };
  if (typeof minReserveLamports !== 'bigint' || minReserveLamports < MIN_RESERVE_LAMPORTS || result.nativeLamports < minReserveLamports) fail('the native floor is below the protected SOL reserve.');
  if (descriptor.nativeSolSide && result[descriptor.nativeSolSide === 'X' ? 'xRaw' : 'yRaw'] !== 0n) fail('native SOL is protected in the native wallet, not its temporary wrapped account.');
  return result;
}

/**
 * SPL's checked self-transfer verifies the available amount before returning
 * without changing balances or charging transfer fees. The source and
 * destination must be the exact same canonical owner ATA.
 */
export function buildPositionBalanceGuards({ owner, pool, protectedWalletBalances }) {
  const ownerKey = key(owner), descriptor = normalizePoolDescriptor(pool);
  const floors = assertProtectedWalletBalances({ owner: ownerKey, pool: descriptor, protectedWalletBalances });
  return ['X', 'Y'].flatMap(side => {
    const amount = floors[side === 'X' ? 'xRaw' : 'yRaw'];
    if (side === descriptor.nativeSolSide || amount === 0n) return [];
    const program = key(descriptor[`program${side}`]), mint = key(descriptor[`token${side}`]);
    const account = getAssociatedTokenAddressSync(mint, ownerKey, false, program);
    return [createTransferCheckedInstruction(account, mint, account, ownerKey, amount, descriptor[`decimals${side}`], [], program)];
  });
}

/** Recognize only byte-for-byte canonical guards, including signer flags. */
export function validatePositionBalanceGuard(instruction, options) {
  if (!instruction?.programId || !Buffer.isBuffer(instruction.data) || !Array.isArray(instruction.keys)) return null;
  const descriptor = normalizePoolDescriptor(options.pool);
  const guards = buildPositionBalanceGuards(options);
  const sides = ['X', 'Y'].filter(side => side !== descriptor.nativeSolSide && BigInt(options.protectedWalletBalances[side === 'X' ? 'xRaw' : 'yRaw']) > 0n);
  for (let index = 0; index < guards.length; index++) {
    const guard = guards[index];
    if (instruction.programId.equals(guard.programId) && instruction.data.equals(guard.data) && instruction.keys.length === guard.keys.length &&
        instruction.keys.every((meta, n) => meta.pubkey.equals(guard.keys[n].pubkey) && meta.isSigner === guard.keys[n].isSigner && meta.isWritable === guard.keys[n].isWritable)) return sides[index];
  }
  return null;
}
