import { createRequire } from 'node:module';
import { PublicKey } from '@solana/web3.js';
import { DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';

const sdk = createRequire(import.meta.url)('@meteora-ag/dlmm');
const text = value => value?.toBase58 ? value.toBase58() : String(value);

/**
 * The V2 wrapper includes a legacy second array even when the allocation ends in
 * its first array. SDK position totals use the actual inclusive bounds instead.
 * Require every actual allocated array; never treat a missing allocated array
 * as an empty bin or fabricate liquidity, fee or reward state.
 */
export function requiredPositionBinArrayKeys(wrapped, programId) {
  if (text(programId) !== DLMM_PROGRAM_ADDRESS) throw new Error('Position bin coverage requires the Meteora DLMM program.');
  const lower = wrapped.lowerBinId(), upper = wrapped.upperBinId();
  const min = lower.toNumber(), max = upper.toNumber();
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min ||
      max - min + 1 > sdk.POSITION_MAX_LENGTH.toNumber()) {
    throw new Error('Position allocation exceeds supported SDK coverage.');
  }
  return sdk.getBinArrayKeysCoverage(lower, upper, new PublicKey(text(wrapped.lbPair())), new PublicKey(text(programId)));
}
