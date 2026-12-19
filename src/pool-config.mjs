import { PublicKey } from '@solana/web3.js';
import { POOL } from './config.mjs';

export const NATIVE_SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const CLASSIC_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

function address(value, label) {
  try { return new PublicKey(value).toBase58(); } catch { throw new Error(`Invalid ${label} address.`); }
}
function decimals(value, label) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0 || number > 18) throw new Error(`${label} decimals must be between 0 and 18.`);
  return number;
}
function symbol(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > 32 || /[\x00-\x1f\x7f]/.test(text)) throw new Error('Invalid token display symbol.');
  return text || fallback;
}

export function normalizePoolDescriptor(input) {
  if (!input || typeof input !== 'object') throw new Error('A verified pool descriptor is required.');
  const tokenX = address(input.tokenX, 'token X mint');
  const tokenY = address(input.tokenY, 'token Y mint');
  if (tokenX === tokenY) throw new Error('A pool must contain two different token mints.');
  const programX = address(input.programX, 'token X program');
  const programY = address(input.programY, 'token Y program');
  if ([programX, programY].some(program => ![CLASSIC_TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(program))) {
    throw new Error('Unsupported token program.');
  }
  const result = { address: address(input.address, 'pool'), tokenX, tokenY,
    decimalsX: decimals(input.decimalsX, 'Token X'), decimalsY: decimals(input.decimalsY, 'Token Y'),
    programX, programY, symbolX: symbol(input.symbolX, tokenX.slice(0, 6)), symbolY: symbol(input.symbolY, tokenY.slice(0, 6)) };
  if ((tokenX === NATIVE_SOL_MINT && (result.decimalsX !== 9 || programX !== CLASSIC_TOKEN_PROGRAM)) ||
      (tokenY === NATIVE_SOL_MINT && (result.decimalsY !== 9 || programY !== CLASSIC_TOKEN_PROGRAM))) {
    throw new Error('Native SOL mint metadata does not match the standard wrapped-SOL mint.');
  }
  if ((tokenX === USDC_MINT && (result.decimalsX !== 6 || programX !== CLASSIC_TOKEN_PROGRAM)) ||
      (tokenY === USDC_MINT && (result.decimalsY !== 6 || programY !== CLASSIC_TOKEN_PROGRAM))) {
    throw new Error('USDC mint metadata must use six decimals and the classic token program.');
  }
  return Object.freeze({ ...result, nativeSolSide: tokenX === NATIVE_SOL_MINT ? 'X' : tokenY === NATIVE_SOL_MINT ? 'Y' : null,
    label: `${result.symbolX} / ${result.symbolY}` });
}

export const DEFAULT_POOL = normalizePoolDescriptor({ ...POOL, decimalsX: 9, decimalsY: 6,
  programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM, symbolX: 'SOL', symbolY: 'USDC' });

export function poolFromEnvironment(env) {
  const poolAddress = env.BOT_POOL_ADDRESS || DEFAULT_POOL.address;
  const legacy = poolAddress === DEFAULT_POOL.address;
  const field = (name, fallback) => env[name] !== undefined && env[name] !== '' ? env[name] : legacy ? fallback : undefined;
  return normalizePoolDescriptor({ address: poolAddress,
    tokenX: field('BOT_TOKEN_X_MINT', DEFAULT_POOL.tokenX), tokenY: field('BOT_TOKEN_Y_MINT', DEFAULT_POOL.tokenY),
    decimalsX: field('BOT_TOKEN_X_DECIMALS', 9), decimalsY: field('BOT_TOKEN_Y_DECIMALS', 6),
    programX: field('BOT_TOKEN_X_PROGRAM', CLASSIC_TOKEN_PROGRAM), programY: field('BOT_TOKEN_Y_PROGRAM', CLASSIC_TOKEN_PROGRAM),
    symbolX: field('BOT_TOKEN_X_SYMBOL', 'SOL'), symbolY: field('BOT_TOKEN_Y_SYMBOL', 'USDC') });
}

export function sideForAsset(asset, pool = DEFAULT_POOL) {
  if (asset === 'X' || asset === 'Y') return asset;
  const mint = asset === 'SOL' ? NATIVE_SOL_MINT : asset === 'USDC' ? USDC_MINT : null;
  if (mint && pool.tokenX === mint) return 'X';
  if (mint && pool.tokenY === mint) return 'Y';
  throw new Error(`The asset setting ${asset} does not identify a token in this pool.`);
}

export const isNativeMint = mint => mint === NATIVE_SOL_MINT;
