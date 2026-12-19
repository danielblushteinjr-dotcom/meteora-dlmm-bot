import { fixturePublicKey } from './support/public-keys.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { decodeTransferCheckedInstruction, getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { assertProtectedWalletBalances, buildPositionBalanceGuards, validatePositionBalanceGuard } from '../src/position-balance-guards.mjs';

const owner = fixturePublicKey(7);
const token2022 = { ...DEFAULT_POOL, tokenY: new PublicKey(new Uint8Array(32).fill(8)).toBase58(), programY: TOKEN_2022_PROGRAM_ID.toBase58(), decimalsY: 6 };
const options = (pool = DEFAULT_POOL) => ({ owner, pool, protectedWalletBalances: { xRaw: '0', yRaw: '4000', nativeLamports: '50000000' } });

test('unrelated token floors are canonical checked self-transfers under either SPL program', () => {
  for (const pool of [DEFAULT_POOL, token2022]) {
    const input = options(pool), [instruction] = buildPositionBalanceGuards(input);
    const decoded = decodeTransferCheckedInstruction(instruction, new PublicKey(pool.programY));
    const ata = getAssociatedTokenAddressSync(new PublicKey(pool.tokenY), owner, false, new PublicKey(pool.programY));
    assert(decoded.keys.source.pubkey.equals(ata));
    assert(decoded.keys.destination.pubkey.equals(ata));
    assert(decoded.keys.mint.pubkey.equals(new PublicKey(pool.tokenY)));
    assert(decoded.keys.owner.pubkey.equals(owner));
    assert.equal(decoded.data.amount, 4000n);
    assert.equal(decoded.data.decimals, pool.decimalsY);
    assert.equal(decoded.keys.multiSigners.length, 0);
    assert.equal(validatePositionBalanceGuard(instruction, input), 'Y');
  }
});

test('a guard cannot change authority, destination, signer flags, amount, mint or token program', () => {
  const input = options(token2022);
  for (const mutate of [ix => { ix.keys[2].pubkey = owner; }, ix => { ix.keys[3].pubkey = new PublicKey(new Uint8Array(32).fill(9)); },
    ix => { ix.keys[3].isSigner = false; }, ix => { ix.keys[0].isWritable = false; }, ix => { ix.data[1] ^= 1; },
    ix => { ix.keys[1].pubkey = owner; }, ix => { ix.programId = new PublicKey(DEFAULT_POOL.programY); },
    ix => { ix.keys.push({ ...ix.keys[3] }); }]) {
    const [instruction] = buildPositionBalanceGuards(input);
    mutate(instruction);
    assert.equal(validatePositionBalanceGuard(instruction, input), null);
  }
});

test('floor certificates reject malformed integers, wrapped native floors and reserve reductions', () => {
  for (const mutation of [{ yRaw: '04000' }, { yRaw: 4000 }, { yRaw: '-1' }, { yRaw: '18446744073709551616' },
    { nativeLamports: '49999999' }, { xRaw: '1' }, { other: '0' }]) {
    const input = options(); Object.assign(input.protectedWalletBalances, mutation);
    assert.throws(() => assertProtectedWalletBalances(input), { code: 'POSITION_BALANCE_GUARD_INVALID' });
  }
  assert.throws(() => assertProtectedWalletBalances({ ...options(), minReserveLamports: 500_000_000n }), { code: 'POSITION_BALANCE_GUARD_INVALID' });
  assert.deepEqual(buildPositionBalanceGuards({ ...options(), protectedWalletBalances: { xRaw: '0', yRaw: '0', nativeLamports: '50000000' } }), []);
});
