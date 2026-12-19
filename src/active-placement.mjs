const Q64 = 1n << 64n;

function amount(value, name) {
  if (typeof value !== 'bigint' || value < 0n) throw new Error(`${name} must be a nonnegative BigInt.`);
  return value;
}

export function validateActivePlacementRequest(request, { owner, poolAddress, positionAddress, now = Date.now() }) {
  if (!request || typeof request !== 'object' || typeof request.id !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(request.id) || request.placement !== 'active' ||
      request.owner !== owner || request.poolAddress !== poolAddress || request.positionAddress !== positionAddress) {
    throw new Error('The manual active-bin request does not match this wallet, pool and position.');
  }
  if (!Number.isSafeInteger(request.requestedAtMs) || !Number.isSafeInteger(request.expiresAtMs) ||
      request.requestedAtMs > now || request.expiresAtMs <= now || request.expiresAtMs <= request.requestedAtMs ||
      request.expiresAtMs - request.requestedAtMs > 30000) {
    const error = new Error('The manual active-bin request expired or has an invalid lifetime.');
    error.code = 'MANUAL_ACTIVE_EXPIRED';
    throw error;
  }
  return request.id;
}

/** Native rebalance assigns an active bin to one asset; the other remains in the wallet. */
export function planActiveBinFunding({ activeBin, xRaw, yRaw, activePriceQ64, oneBinAssetPolicy = 'larger' }) {
  if (!Number.isSafeInteger(activeBin)) throw new Error('Invalid active bin.');
  amount(xRaw, 'Token X budget'); amount(yRaw, 'Token Y budget'); amount(activePriceQ64, 'Raw pair price');
  if (activePriceQ64 === 0n) throw new Error('Raw pair price must be positive.');
  if (!['larger', 'X', 'Y'].includes(oneBinAssetPolicy)) throw new Error('Invalid manual one-bin asset policy.');
  const side = oneBinAssetPolicy === 'larger' ? (xRaw * activePriceQ64 >= yRaw * Q64 ? 'X' : 'Y') : oneBinAssetPolicy;
  const amountRaw = side === 'X' ? xRaw : yRaw;
  if (amountRaw === 0n) throw new Error('The selected asset has no own principal or eligible fees to deposit.');
  return { side, minBinId: activeBin, maxBinId: activeBin, fundedBinIds: [activeBin], amountRaw,
    favorXInActiveBin: side === 'X', unselectedXRaw: side === 'Y' ? xRaw : 0n, unselectedYRaw: side === 'X' ? yRaw : 0n };
}

/** Protocol-wide ceiling, not a prediction: composition fee <= input*f*(1+f). */
export function compositionFeeProtocolBound({ amountRaw, maximumFeeRate, feePrecision }) {
  amount(amountRaw, 'Deposit amount'); amount(maximumFeeRate, 'Protocol maximum fee rate'); amount(feePrecision, 'Fee precision');
  if (feePrecision === 0n || maximumFeeRate >= feePrecision) throw new Error('Unsupported protocol fee constants.');
  const numerator = maximumFeeRate * (feePrecision + maximumFeeRate);
  const denominator = feePrecision * feePrecision;
  return { maximumFeeRaw: (amountRaw * numerator + denominator - 1n) / denominator,
    maximumBasisPoints: Number((numerator * 10000n + denominator - 1n) / denominator),
    maximumFeeRate, feePrecision, formula: 'ceil(input * maximumFeeRate * (feePrecision + maximumFeeRate) / feePrecision^2)' };
}
