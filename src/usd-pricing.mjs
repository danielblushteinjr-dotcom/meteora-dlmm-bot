import { createRequire } from 'node:module';
import { PublicKey } from '@solana/web3.js';
import { DEFAULT_POOL, NATIVE_SOL_MINT, USDC_MINT, normalizePoolDescriptor } from './pool-config.mjs';
const require = createRequire(import.meta.url);
const { createProgram, decodeAccount, getQPriceFromId } = require('@meteora-ag/dlmm');
const BN = require('bn.js');
const Q64 = 1n << 64n;
const referenceCache = new WeakMap();

function raw(value, label, positive = false) {
  if (typeof value !== 'bigint' || value < 0n || (positive && value === 0n)) throw new Error(`Invalid ${label}.`);
  return value;
}
function price(value) {
  if (typeof value === 'bigint') return raw(value, 'raw pool price', true);
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Invalid raw pool price.');
  return raw(BigInt(value), 'raw pool price', true);
}
function bind(pool, active, x, y, source, now) {
  if (x <= 0n || y <= 0n) return { available: false, reason: 'USD price is below supported fixed-point precision.' };
  return { available: true, poolAddress: pool.address, tokenX: pool.tokenX, tokenY: pool.tokenY,
    activePriceQ64Raw: active.toString(), xUsdMicroPerRawQ64: x, yUsdMicroPerRawQ64: y, source, asOfMs: now };
}

/** Price only from a verified USDC/SOL anchor; never infer USD from an arbitrary token ticker. */
export async function getUsdValuation({ connection, pool = DEFAULT_POOL, activePriceQ64Raw, now = Date.now(), referencePriceReader } = {}) {
  const active = price(activePriceQ64Raw);
  if (pool.tokenY === USDC_MINT) return bind(pool, active, active, Q64, 'USDC assumed $1; selected pool price', now);
  if (pool.tokenX === USDC_MINT) return bind(pool, active, Q64, Q64 * Q64 / active, 'USDC assumed $1; selected pool price', now);
  if (pool.tokenX !== NATIVE_SOL_MINT && pool.tokenY !== NATIVE_SOL_MINT) {
    return { available: false, reason: 'Neither token has a supported USD anchor; fees remain unclaimed.' };
  }
  try {
    let reference;
    if (referencePriceReader) reference = price(await referencePriceReader());
    else {
      const cached = referenceCache.get(connection);
      if (cached && now - cached.at >= 0 && now - cached.at <= 5000) reference = cached.price;
      else {
        const account = await connection.getAccountInfo(new PublicKey(DEFAULT_POOL.address), 'confirmed');
        if (!account || account.owner.toBase58() !== 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo') throw new Error('Reference pool unavailable.');
        const data = decodeAccount(createProgram(connection), 'lbPair', account.data);
        if (data.tokenXMint.toBase58() !== NATIVE_SOL_MINT || data.tokenYMint.toBase58() !== USDC_MINT || data.binStep !== 4) throw new Error('Reference pool identity mismatch.');
        reference = BigInt(getQPriceFromId(new BN(data.activeId), new BN(data.binStep)).toString());
        raw(reference, 'SOL USD reference', true);
        referenceCache.set(connection, { at: now, price: reference });
      }
    }
    return pool.tokenX === NATIVE_SOL_MINT
      ? bind(pool, active, reference, reference * Q64 / active, 'Confirmed SOL/USDC reference; USDC assumed $1', now)
      : bind(pool, active, active * reference / Q64, reference, 'Confirmed SOL/USDC reference; USDC assumed $1', now);
  } catch {
    return { available: false, reason: 'A fresh SOL/USD reference could not be verified; fees remain unclaimed.' };
  }
}

export function assertUsdValuation(valuation, { pool, activePriceQ64Raw, now = Date.now(), maxAgeMs = 30000 } = {}) {
  if (!valuation?.available || !Number.isFinite(valuation.asOfMs) || now < valuation.asOfMs || now - valuation.asOfMs > maxAgeMs) throw new Error('A fresh verified USD valuation is required to claim fees.');
  raw(valuation.xUsdMicroPerRawQ64, 'token X USD valuation', true);
  raw(valuation.yUsdMicroPerRawQ64, 'token Y USD valuation', true);
  if (pool && (valuation.poolAddress !== pool.address || valuation.tokenX !== pool.tokenX || valuation.tokenY !== pool.tokenY)) throw new Error('USD valuation belongs to another pool or token pair.');
  if (activePriceQ64Raw !== undefined && valuation.activePriceQ64Raw !== price(activePriceQ64Raw).toString()) throw new Error('USD valuation does not match the active pool price.');
  return valuation;
}
function scaled({ feeXRaw, feeYRaw, valuation }) {
  raw(feeXRaw, 'token X fees'); raw(feeYRaw, 'token Y fees');
  assertUsdValuation(valuation);
  return feeXRaw * valuation.xUsdMicroPerRawQ64 + feeYRaw * valuation.yUsdMicroPerRawQ64;
}
export const quoteTokenFeesUsdMicro = input => scaled(input) / Q64;
export function shouldClaimTokenFees({ thresholdUsdMicro = 10000000n, ...input }) {
  raw(thresholdUsdMicro, 'USD fee threshold');
  return scaled(input) > thresholdUsdMicro * Q64;
}

/** Active v8 collects both earned assets once their combined value reaches $20. */
export function shouldClaimCombinedFees({ thresholdUsdMicro = 20000000n, ...input }) {
  raw(thresholdUsdMicro, 'combined USD fee threshold', true);
  return scaled(input) >= thresholdUsdMicro * Q64;
}

function nativeSolScaled({ pool = DEFAULT_POOL, feeXRaw, feeYRaw, valuation }) {
  raw(feeXRaw, 'token X fees'); raw(feeYRaw, 'token Y fees');
  const verifiedPool = normalizePoolDescriptor(pool);
  const side = verifiedPool.tokenX === NATIVE_SOL_MINT ? 'X' : verifiedPool.tokenY === NATIVE_SOL_MINT ? 'Y' : null;
  if (side === null) return 0n;
  assertUsdValuation(valuation, { pool: verifiedPool });
  return side === 'X' ? feeXRaw * valuation.xUsdMicroPerRawQ64 : feeYRaw * valuation.yUsdMicroPerRawQ64;
}

/** Only verified native-SOL LP fees count toward the compounding trigger. */
export const quoteNativeSolFeesUsdMicro = input => nativeSolScaled(input) / Q64;
export function shouldClaimNativeSolFees({ thresholdUsdMicro = 10000000n, ...input }) {
  raw(thresholdUsdMicro, 'USD fee threshold');
  return nativeSolScaled(input) > thresholdUsdMicro * Q64;
}
