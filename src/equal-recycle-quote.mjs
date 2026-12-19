import { createRequire } from 'node:module';
import { buildEqualNativeFunding } from './equal-native-funding.mjs';
import { recycleActiveBinAfterWithdrawal } from './inactive-bin-recycle.mjs';
import { assertSwapSlippageBps, boundedNetSwapQuote } from './swap-slippage.mjs';
import { assertEqualExecutionTarget } from './equal-bin-plan.mjs';
import { retainedActiveProfileWait } from './retained-active-fallback.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const DLMM = sdk.default ?? sdk, U64_MAX = (1n << 64n) - 1n;
const ZERO_OUTPUT = Symbol('unusable zero-output search quote');
const bn = value => new BN(String(value));
const text = value => value?.toBase58 ? value.toBase58() : String(value);
const abs = value => value < 0n ? -value : value;
const wait = message => Object.assign(new Error(message), { code: 'EQUAL_WAIT' });
const amount = (value, label) => {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) throw new TypeError(`${label} must be a u64 BigInt.`);
  return value;
};
const copyRecord = record => Object.fromEntries(Object.entries(record ?? {}).map(([name, value]) =>
  [name, BN.isBN(value) ? value.clone() : value]));

function actualBins(snapshot) {
  const result = new Map();
  if (!Array.isArray(snapshot.binArrays) || !snapshot.binArrays.length) throw wait('Actual post-withdraw bin arrays are unavailable.');
  for (const entry of snapshot.binArrays) {
    const account = entry?.account;
    if (!account || !BN.isBN(account.index) || !Array.isArray(account.bins)) throw new Error('Invalid actual equal-swap bin array.');
    const [lower, upper] = sdk.getBinArrayLowerUpperBinId(account.index);
    const start = lower.toNumber(), end = upper.toNumber();
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new Error('Invalid actual equal-swap bin coverage.');
    for (let id = start; id <= end; id++) {
      const state = account.bins[id - start];
      if (state) result.set(id, state);
    }
  }
  return result;
}

function feeRate(snapshot, activeBin) {
  const parameters = copyRecord(snapshot.state.parameters), variable = copyRecord(snapshot.state.vParameters);
  const timestamp = snapshot.clock.unixTimestamp.toNumber();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('Invalid actual equal-swap timestamp.');
  DLMM.updateReference(activeBin, variable, parameters, timestamp);
  DLMM.updateVolatilityAccumulator(variable, parameters, activeBin);
  return BigInt(sdk.getTotalFee(snapshot.state.binStep, parameters, variable).toString());
}

/** Pure quote search over actual post-withdraw state; no RPC, signing or wallet capital. */
export function chooseEqualRecycleSwap({ snapshot, descriptor, target, creditXRaw, creditYRaw, retainActive = false, swapSlippageBps = 0, executionTargetFor }) {
  swapSlippageBps = assertSwapSlippageBps(swapSlippageBps);
  if (executionTargetFor !== undefined && typeof executionTargetFor !== 'function') throw new TypeError('Post-swap target resolver must be a function.');
  if (typeof retainActive !== 'boolean') throw new TypeError('Retained-active quote intent must be explicit.');
  amount(creditXRaw, 'Owned X credit'); amount(creditYRaw, 'Owned Y credit');
  if (!snapshot?.pool || !snapshot.state || !snapshot.clock ||
      text(snapshot.pool.pubkey) !== descriptor?.address || text(snapshot.state.tokenXMint) !== descriptor.tokenX ||
      text(snapshot.state.tokenYMint) !== descriptor.tokenY || !Number.isSafeInteger(snapshot.state.activeId) ||
      !Number.isSafeInteger(snapshot.state.binStep) || snapshot.state.binStep <= 0 || typeof snapshot.pool.swapQuote !== 'function') {
    throw new Error('Equal-swap quote must use the actual selected post-withdraw pool snapshot.');
  }
  const epoch = snapshot.clock.epoch.toNumber();
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('Invalid actual equal-swap epoch.');
  const bins = actualBins(snapshot), sourceBin = snapshot.state.activeId;
  const prices = new Map([...bins.keys()].map(id => [id, sdk.getPriceOfBinByBinId(id, snapshot.state.binStep)]));
  const mint = side => snapshot.tokens?.[side]?.mint ?? snapshot.pool[`token${side}`]?.mint;
  if (!mint('X') || !mint('Y')) throw new Error('Actual post-withdraw mint metadata is required.');
  const afterDepositTax = (value, side) => BigInt(sdk.calculateTransferFeeExcludedAmount(bn(value), mint(side), epoch).amount.toString());
  const remainingXRaw = amount(BigInt(String(snapshot.positionData?.totalXAmount)), 'Retained LP X principal');
  const remainingYRaw = amount(BigInt(String(snapshot.positionData?.totalYAmount)), 'Retained LP Y principal');
  const targetFor = activeBin => executionTargetFor === undefined ? target
    : assertEqualExecutionTarget({ sourceTarget: target, target: executionTargetFor(activeBin), expectedActiveBin: activeBin });
  const fundingFor = (x, y, activeBin, candidateTarget) => buildEqualNativeFunding({ activeBin, minBinId: candidateTarget.minBinId,
    maxBinId: candidateTarget.maxBinId, binStep: snapshot.state.binStep,
    activePriceQ64: BigInt(sdk.getQPriceFromId(bn(activeBin), bn(snapshot.state.binStep)).toString()),
    activeBinState: retainActive ? bins.get(activeBin) : recycleActiveBinAfterWithdrawal({snapshot,activeBin,binState:bins.get(activeBin)}), feeRateRaw: feeRate(snapshot, activeBin),
    // The active-bin principal stays inside the same native rebalance and is
    // untaxed. Only actual external A/swap credits cross the deposit boundary.
    xBudgetRaw: (retainActive ? 0n : remainingXRaw) + afterDepositTax(x, 'X'), yBudgetRaw: (retainActive ? 0n : remainingYRaw) + afterDepositTax(y, 'Y'),
    ...(retainActive ? { retainedActiveBin: { xRaw: remainingXRaw, yRaw: remainingYRaw } } : {}) });
  const zeroTarget = targetFor(sourceBin), zeroFunding = fundingFor(creditXRaw, creditYRaw, sourceBin, zeroTarget);
  const zero = { inputSide: null, amountInRaw: 0n, minOutRaw: 0n, quotedOutputNetRaw: 0n, swapSlippageBps, binArrays: [], quote: null,
    creditsXRaw: creditXRaw, creditsYRaw: creditYRaw, expectedActiveBin: sourceBin, funding: zeroFunding, target: zeroTarget };
  if (zeroFunding.canFundWithoutSwap || zeroFunding.imbalanceNumerator === 0n && !retainActive) return zero;
  if (zeroFunding.imbalanceNumerator === 0n) throw retainedActiveProfileWait(wait('The unchanged active bin cannot fund the equal-value profile.'));
  const inputSide = zeroFunding.imbalanceNumerator > 0n ? 'X' : 'Y', limit = inputSide === 'X' ? creditXRaw : creditYRaw;
  if (limit === 0n) {
    const error = wait('No owned surplus asset can fund the required equal-value swap.');
    throw retainActive ? retainedActiveProfileWait(error) : error;
  }
  const sourceArrays = new Map(snapshot.binArrays.map(entry => [text(entry.publicKey), entry]));
  const quotePool = () => Object.assign(Object.create(Object.getPrototypeOf(snapshot.pool)), snapshot.pool,
    { lbPair: { ...snapshot.state, parameters: copyRecord(snapshot.state.parameters), vParameters: copyRecord(snapshot.state.vParameters) },
      clock: copyRecord(snapshot.clock) });
  const cache = new Map();
  const evaluate = requested => {
    if (requested === 0n) return zero;
    if (requested < 0n || requested > limit) return null;
    const key = requested.toString(); if (cache.has(key)) return cache.get(key);
    let quote;
    try { quote = quotePool().swapQuote(bn(requested), inputSide === 'X', bn(0), snapshot.binArrays, false); }
    catch (error) {
      if (error?.name === 'DlmmSdkError' || /insufficient liquidity/i.test(error?.message ?? '')) { cache.set(key, null); return null; }
      throw error;
    }
    const consumed = BigInt(quote.consumedInAmount.toString());
    if (consumed <= 0n || consumed > requested || consumed > limit ||
        !Array.isArray(quote.binArraysPubkey) || !quote.binArraysPubkey.length ||
        quote.binArraysPubkey.some(address => !sourceArrays.has(text(address)))) throw new Error('The exact-input quote exceeded its verified own-credit or zero-slippage bounds.');
    const expectedActiveBin = [...prices].find(([, price]) => price.eq(quote.endPrice))?.[0];
    if (expectedActiveBin === undefined) throw wait('The swap end price is outside the actual provided bin snapshot.');
    if (retainActive && expectedActiveBin !== sourceBin) { cache.set(key, null); return null; }
    if (executionTargetFor !== undefined && target.action === 'compound_equal' &&
        (expectedActiveBin < target.minBinId || expectedActiveBin > target.maxBinId)) { cache.set(key, null); return null; }
    // SDK integer rounding can consume a tiny input while returning exactly zero
    // NET output. It is a too-small search probe, never an executable swap.
    if (typeof quote.outAmount !== 'number' && typeof quote.minOutAmount !== 'number' &&
        String(quote.outAmount) === '0' && String(quote.minOutAmount) === '0') {
      cache.set(key, ZERO_OUTPUT); return ZERO_OUTPUT;
    }
    const bounded = boundedNetSwapQuote(quote, swapSlippageBps), output = bounded.minOutRaw;
    const creditsXRaw = inputSide === 'X' ? creditXRaw - consumed : creditXRaw + output;
    const creditsYRaw = inputSide === 'Y' ? creditYRaw - consumed : creditYRaw + output;
    if (creditsXRaw > U64_MAX || creditsYRaw > U64_MAX) throw new Error('The equal-swap output exceeds u64 account capacity.');
    let funding;
    const candidateTarget = targetFor(expectedActiveBin);
    try { funding = fundingFor(creditsXRaw, creditsYRaw, expectedActiveBin, candidateTarget); }
    catch (error) { if (retainActive && error.code === 'INSUFFICIENT_BIN_FUNDING') { cache.set(key, null); return null; } throw error; }
    const candidate = { inputSide, amountInRaw: consumed, ...bounded, binArrays: [...quote.binArraysPubkey], quote,
      creditsXRaw, creditsYRaw, expectedActiveBin, funding, target: candidateTarget };
    cache.set(key, candidate); return candidate;
  };
  let best = zero;
  const score = candidate => {
    const f = candidate.funding;
    const x = (retainActive ? 0n : remainingXRaw) + afterDepositTax(candidate.creditsXRaw, 'X'), y = (retainActive ? 0n : remainingYRaw) + afterDepositTax(candidate.creditsYRaw, 'Y');
    return { difference: abs(f.imbalanceNumerator), denominator: x * f.requiredYRaw + y * f.requiredXRaw || 1n };
  };
  const consider = candidate => {
    if (!candidate || candidate === ZERO_OUTPUT) return;
    const left = score(candidate), right = score(best);
    if (candidate.funding.canFundWithoutSwap && !best.funding.canFundWithoutSwap ||
        candidate.funding.canFundWithoutSwap === best.funding.canFundWithoutSwap &&
          (left.difference * right.denominator < right.difference * left.denominator ||
           left.difference * right.denominator === right.difference * left.denominator && candidate.amountInRaw < best.amountInRaw)) best = candidate;
  };
  let low = 1n, high = limit;
  while (low <= high) {
    const middle = (low + high) >> 1n, candidate = evaluate(middle); consider(candidate);
    if (candidate === ZERO_OUTPUT) { low = middle + 1n; continue; }
    if (!candidate) { high = middle - 1n; continue; }
    const imbalance = inputSide === 'X' ? candidate.funding.imbalanceNumerator : -candidate.funding.imbalanceNumerator;
    if (imbalance > 0n) low = middle + 1n;
    else if (imbalance < 0n) high = middle - 1n;
    else break;
  }
  for (const value of [low, high, low - 1n, high + 1n]) consider(evaluate(value));
  if (best.inputSide === null) {
    const error = wait('The actual provided pool liquidity cannot quote a bounded equal-value conversion.');
    throw retainActive ? retainedActiveProfileWait(error) : error;
  }
  if (retainActive && !best.funding.canFundWithoutSwap) throw retainedActiveProfileWait(wait('No bounded quote can fund the unchanged active-bin profile.'));
  return best;
}
