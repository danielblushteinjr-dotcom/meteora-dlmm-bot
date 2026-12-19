const BPS_DENOMINATOR = 10000n;
const U64_MAX = (1n << 64n) - 1n;
export const MAX_EDGE_SWAP_SLIPPAGE_BPS = 10;

/** Ten basis points is the hard maximum authorized swap-output tolerance. */
export function assertSwapSlippageBps(value = 0) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_EDGE_SWAP_SLIPPAGE_BPS) {
    throw new RangeError('Edge swap slippage must be an integer from 0 through 10 basis points.');
  }
  return value;
}

/** Round upward so low-precision tokens never exceed the authorized percentage. */
export function minimumNetSwapOutput(quotedNetRaw, slippageBps = 0) {
  const bps = assertSwapSlippageBps(slippageBps);
  if (typeof quotedNetRaw !== 'bigint' || quotedNetRaw <= 0n || quotedNetRaw > U64_MAX) {
    throw new RangeError('Quoted net swap output must be a positive u64 BigInt.');
  }
  return (quotedNetRaw * (BPS_DENOMINATOR - BigInt(bps)) + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
}

function quoteAmount(value) {
  if (typeof value === 'number') throw new TypeError('SDK swap output must use exact integer units.');
  const string = String(value);
  if (!/^\d+$/.test(string)) throw new TypeError('SDK swap output must use exact positive integer units.');
  const amount = BigInt(string);
  if (amount <= 0n || amount > U64_MAX) throw new RangeError('SDK swap output must be a positive u64.');
  return amount;
}

/** The SDK reference remains zero-slippage and already includes output transfer taxes. */
export function boundedNetSwapQuote(quote, slippageBps = 0) {
  const swapSlippageBps = assertSwapSlippageBps(slippageBps);
  const quotedOutputNetRaw = quoteAmount(quote?.outAmount);
  if (quoteAmount(quote?.minOutAmount) !== quotedOutputNetRaw) {
    throw new Error('The SDK swap reference must retain its exact zero-slippage net output.');
  }
  return { quotedOutputNetRaw, minOutRaw: minimumNetSwapOutput(quotedOutputNetRaw, swapSlippageBps), swapSlippageBps };
}
