import { isBinWidth } from './bin-widths.mjs';

export function compoundWait(message) {
  const error = new Error(message);
  error.code = 'COMPOUND_WAIT';
  return error;
}

/** Add only fees to existing compatible bins; never move or withdraw principal. */
export function planFeeOnlyDeposits({ activeBin, fundedBinIds, feeXRaw, feeYRaw, allowActive = false, oneBinAssetPolicy = 'larger', maxFundedBins = 100 }) {
  if (!isBinWidth(maxFundedBins)) throw new Error('Invalid fee-compounding bin limit.');
  if (!Number.isSafeInteger(activeBin) || !Array.isArray(fundedBinIds) || fundedBinIds.length < 1 || fundedBinIds.length > maxFundedBins ||
      fundedBinIds.some(id => !Number.isSafeInteger(id)) || new Set(fundedBinIds).size !== fundedBinIds.length) {
    throw compoundWait(`Fee compounding waits for a supported existing range of at most ${maxFundedBins} funded bins.`);
  }
  for (const value of [feeXRaw, feeYRaw]) if (typeof value !== 'bigint' || value < 0n) throw new Error('Fee amounts must be nonnegative BigInts.');
  if (typeof allowActive !== 'boolean' || !['larger', 'X', 'Y'].includes(oneBinAssetPolicy)) throw new Error('Invalid fee-compounding policy.');
  if (feeXRaw === 0n && feeYRaw === 0n) throw compoundWait('There are no own LP fees to compound.');
  const ids = [...fundedBinIds].sort((a, b) => a - b);
  const deposits = [];
  for (const [side, amountRaw] of [['Y', feeYRaw], ['X', feeXRaw]]) {
    if (amountRaw === 0n) continue;
    if (ids.length === 1 && oneBinAssetPolicy !== 'larger' && oneBinAssetPolicy !== side) {
      throw compoundWait('The existing one-bin asset policy cannot reinvest all pending fees without a swap.');
    }
    const inactive = ids.filter(id => side === 'X' ? id > activeBin : id < activeBin);
    const binId = side === 'X' ? inactive[0] : inactive.at(-1);
    const target = binId ?? (allowActive && ids.includes(activeBin) ? activeBin : undefined);
    if (target === undefined) throw compoundWait(`Token ${side} fees have no compatible existing bin; fees remain unclaimed.`);
    deposits.push({ side, minBinId: target, maxBinId: target, amountRaw, favorXInActiveBin: side === 'X' && target === activeBin });
  }
  if (deposits.length === 2 && deposits[0].minBinId === deposits[1].minBinId) {
    throw compoundWait('Both fee assets cannot be reinvested into the single existing active bin with native zero-wallet-funding limits.');
  }
  return { deposits: deposits.sort((a, b) => a.minBinId - b.minBinId), fundedBinIds: ids, minBinId: ids[0], maxBinId: ids.at(-1) };
}
