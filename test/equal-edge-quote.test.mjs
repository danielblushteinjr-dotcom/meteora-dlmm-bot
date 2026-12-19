import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey } from '@solana/web3.js';
import { ExtensionType, TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { chooseEqualSwap } from '../src/equal-edge-quote.mjs';
import { minimumNetSwapOutput } from '../src/swap-slippage.mjs';
import { equalBinWindowTarget, equalActiveShiftWindowTarget, resolveEqualExecutionTarget } from '../src/equal-bin-plan.mjs';
import { isCenteredEdgeRange } from '../src/edge-range.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js'), DLMM = sdk.default ?? sdk;
const key = () => Keypair.generate().publicKey, bn = value => new BN(String(value)), Q64 = 1n << 64n;

function fixture({ fee = false, baseFactor = 0 } = {}) {
  const poolKey = key(), mintX = key(), mintY = key(), calls = [];
  const descriptor = { address: poolKey.toBase58(), tokenX: mintX.toBase58(), tokenY: mintY.toBase58(),
    decimalsX: 9, decimalsY: 9, programX: TOKEN_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58() };
  const mint = () => {
    let tlvData = Buffer.alloc(0);
    if (fee) {
      tlvData = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE); tlvData.writeUInt16LE(ExtensionType.TransferFeeConfig, 0);
      tlvData.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
      TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default, withdrawWithheldAuthority: PublicKey.default,
        withheldAmount: 0n, olderTransferFee: { epoch: 0n, maximumFee: 1000000000n, transferFeeBasisPoints: 100 },
        newerTransferFee: { epoch: 1n, maximumFee: 1000000000n, transferFeeBasisPoints: 100 } }, tlvData.subarray(4));
    }
    return { decimals: 9, isInitialized: true, tlvData };
  };
  const clock = { epoch: bn(10), unixTimestamp: bn(Math.floor(Date.now() / 1000)), slot: bn(1000) };
  const bitmap = bn(1).shln(511).or(bn(1).shln(512)).or(bn(1).shln(513));
  const state = { activeId: 0, binStep: 4, tokenXMint: mintX, tokenYMint: mintY,
    binArrayBitmap: Array.from({ length: 16 }, (_, index) => bitmap.shrn(index * 64).maskn(64)),
    parameters: { functionType: 1, collectFeeMode: 0, baseFactor, baseFeePowerFactor: 0, filterPeriod: 30, decayPeriod: 60,
      reductionFactor: 0, maxVolatilityAccumulator: 100000, variableFeeControl: 0 },
    vParameters: { lastUpdateTimestamp: clock.unixTimestamp.clone(), indexReference: 0, volatilityAccumulator: 0, volatilityReference: 0 },
    rewardInfos: [{ mint: PublicKey.default }, { mint: PublicKey.default }] };
  const binArrays = [-1, 0, 1].map(index => ({ publicKey: key(), account: { index: bn(index), lbPair: poolKey,
    bins: Array.from({ length: 70 }, (_, offset) => {
      const binId = index * 70 + offset, x = binId >= 0 ? 1000000000000n : 0n, y = binId <= 0 ? 1000000000000n : 0n;
      return { amountX: bn(x), amountY: bn(y), liquiditySupply: bn((x + y) * Q64),
        price: sdk.getQPriceFromId(bn(binId), bn(4)) };
    }) } }));
  const tokens = { X: { mint: mint() }, Y: { mint: mint() } };
  const pool = Object.assign(Object.create(DLMM.prototype), { pubkey: poolKey, lbPair: state, clock,
    tokenX: tokens.X, tokenY: tokens.Y, binArrayBitmapExtension: null,
    swapQuote(...args) {
      calls.push(args); assert(BN.isBN(args[0])); assert(BN.isBN(args[2])); assert.equal(args[2].toString(), '0');
      assert.equal(args[3], binArrays); assert.equal(args[4], false);
      return DLMM.prototype.swapQuote.apply(this, args);
    } });
  const snapshot = { pool, state, clock, binArrays, tokens, activeBin: binArrays[1].account.bins[0] };
  const target = { minBinId: -9, maxBinId: 10, width: 20, fundedBinIds: Array.from({ length: 20 }, (_, index) => index - 9) };
  return { snapshot, descriptor, target, calls, args: (x, y) => ({ snapshot, descriptor, target, creditXRaw: x, creditYRaw: y }) };
}

test('balanced own credits need no swap and the helper performs no RPC or state mutation', () => {
  const f = fixture(), before = JSON.stringify(f.snapshot.state);
  const result = chooseEqualSwap(f.args(500000000n, 500000000n));
  assert.equal(result.inputSide, null); assert.equal(result.amountInRaw, 0n); assert.equal(result.minOutRaw, 0n);
  assert.equal(result.quote, null); assert.deepEqual(result.binArrays, []); assert.equal(f.calls.length, 0);
  assert.equal(result.funding.canFundWithoutSwap, true); assert.equal(JSON.stringify(f.snapshot.state), before);
});

test('both surplus directions use only bounded position credit with exact zero-slippage net output', () => {
  for (const [x, y, side] of [[900000000n, 100000000n, 'X'], [100000000n, 900000000n, 'Y']]) {
    const f = fixture(), before = JSON.stringify(f.snapshot.state), result = chooseEqualSwap(f.args(x, y));
    assert.equal(result.inputSide, side); assert(result.amountInRaw > 0n); assert(result.amountInRaw <= (side === 'X' ? x : y));
    assert.equal(result.minOutRaw, BigInt(result.quote.outAmount.toString()));
    assert.equal(result.amountInRaw, BigInt(result.quote.consumedInAmount.toString()));
    assert.equal(result.creditsXRaw, side === 'X' ? x - result.amountInRaw : x + result.minOutRaw);
    assert.equal(result.creditsYRaw, side === 'Y' ? y - result.amountInRaw : y + result.minOutRaw);
    assert.equal(result.expectedActiveBin, 0); assert.equal(result.funding.equalityPrediction.valid, true);
    assert(result.funding.shortfallXRaw + result.funding.shortfallYRaw <= 2n);
    assert(result.binArrays.every(address => result.quote.binArraysPubkey.some(key => key.equals(address))));
    assert(f.calls.length <= 68); assert.equal(JSON.stringify(f.snapshot.state), before);
  }
});

test('deposit transfer taxes are excluded again after the SDK swap already applied both swap-leg taxes', () => {
  const f = fixture({ fee: true, baseFactor: 20000 }), result = chooseEqualSwap(f.args(900000000n, 100000000n));
  const xBudget = BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsXRaw), f.snapshot.tokens.X.mint, 10).amount.toString());
  const yBudget = BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsYRaw), f.snapshot.tokens.Y.mint, 10).amount.toString());
  const price = BigInt(sdk.getQPriceFromId(bn(result.expectedActiveBin), bn(4)).toString());
  assert.equal(result.funding.totalOwnedValueScaled, xBudget * price + yBudget * Q64);
  assert(xBudget < result.creditsXRaw); assert(yBudget < result.creditsYRaw);
  assert.equal(result.minOutRaw, BigInt(result.quote.minOutAmount.toString()));
  assert(result.funding.activePrediction.feeYRaw > 0n, 'dynamic composition fees feed the required deposit ratio');
});

test('one-sided owned credits can convert and unavailable actual liquidity waits without a partial fill', () => {
  const f = fixture(), result = chooseEqualSwap(f.args(1000000000n, 0n));
  assert.equal(result.inputSide, 'X'); assert(result.creditsYRaw > 0n); assert(result.funding.equalityPrediction.valid);
  const absent = fixture(); absent.snapshot.pool.swapQuote = () => { throw new Error('Insufficient liquidity in provided actual arrays.'); };
  assert.throws(() => chooseEqualSwap(absent.args(1000000000n, 0n)), { code: 'EQUAL_WAIT' });
});

test('the candidate end active ID comes from actual provided bins, including a swap crossing bins', () => {
  const f = fixture();
  f.snapshot.binArrays[1].account.bins[0].amountX = bn(10000000);
  const result = chooseEqualSwap(f.args(100000000n, 900000000n));
  assert.equal(result.inputSide, 'Y'); assert(result.expectedActiveBin > 0);
  assert(sdk.getPriceOfBinByBinId(result.expectedActiveBin, 4).eq(result.quote.endPrice));
  assert.equal(result.funding.fundedBinIds.length, 20);
});

test('invalid credits, foreign snapshots and forged quote bounds fail without using wallet balances', () => {
  const f = fixture();
  for (const credit of [1, -1n, 1n << 64n]) assert.throws(() => chooseEqualSwap({ ...f.args(900000000n, 100000000n), creditXRaw: credit }));
  assert.throws(() => chooseEqualSwap({ ...f.args(900000000n, 100000000n), descriptor: { ...f.descriptor, address: key().toBase58() } }));
  for (const mutate of [quote => { quote.minOutAmount = quote.outAmount.subn(1); },
    quote => { quote.consumedInAmount = bn(100000000000n); }, quote => { quote.binArraysPubkey = [key()]; },
    quote => { quote.endPrice = sdk.getPriceOfBinByBinId(100000, 4); }]) {
    const g = fixture(), original = g.snapshot.pool.swapQuote;
    g.snapshot.pool.swapQuote = function (...args) { const quote = original.apply(this, args); mutate(quote); return quote; };
    assert.throws(() => chooseEqualSwap(g.args(900000000n, 100000000n)));
  }
});

test('ten-basis-point NET minima drive both-direction search credits and taxed deposit budgets', () => {
  for (const fee of [false, true]) for (const [x, y, side] of [[900000000n, 100000000n, 'X'], [100000000n, 900000000n, 'Y']]) {
    const f = fixture({ fee, baseFactor: 20000 }), result = chooseEqualSwap({ ...f.args(x, y), swapSlippageBps: 10 });
    const exact = BigInt(result.quote.outAmount.toString());
    assert.equal(result.inputSide, side); assert.equal(result.swapSlippageBps, 10);
    assert.equal(result.quotedOutputNetRaw, exact); assert.equal(BigInt(result.quote.minOutAmount.toString()), exact);
    assert.equal(result.minOutRaw, minimumNetSwapOutput(exact, 10)); assert(result.minOutRaw < exact);
    assert.equal(result.creditsXRaw, side === 'X' ? x - result.amountInRaw : x + result.minOutRaw);
    assert.equal(result.creditsYRaw, side === 'Y' ? y - result.amountInRaw : y + result.minOutRaw);
    const netX = BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsXRaw), f.snapshot.tokens.X.mint, 10).amount.toString());
    const netY = BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsYRaw), f.snapshot.tokens.Y.mint, 10).amount.toString());
    const price = BigInt(sdk.getQPriceFromId(bn(result.expectedActiveBin), bn(4)).toString());
    assert.equal(result.funding.totalOwnedValueScaled, netX * price + netY * Q64);
    assert(result.funding.shortfallXRaw + result.funding.shortfallYRaw <= 2n);
  }
});

test('omitted and explicit zero tolerance produce identical native swap amounts and account vectors', () => {
  const f = fixture({ fee: true, baseFactor: 20000 }), implicit = chooseEqualSwap(f.args(900000000n, 100000000n));
  const explicit = chooseEqualSwap({ ...f.args(900000000n, 100000000n), swapSlippageBps: 0 });
  const encodedFields = result => ({ input: result.amountInRaw, minimum: result.minOutRaw,
    arrays: result.binArrays.map(address => address.toBase58()), adds: result.funding.adds });
  assert.deepEqual(encodedFields(implicit), encodedFields(explicit));
  for (const invalid of [-1, 11, 0.1, '10']) assert.throws(() => chooseEqualSwap({ ...f.args(900000000n, 100000000n), swapSlippageBps: invalid }));
});

test('zero-NET search probes move toward larger inputs and never become a full-withdraw swap plan', () => {
  for (const swapSlippageBps of [0, 10]) for (const [x, y, side] of [[900000n, 100000n, 'X'], [100000n, 900000n, 'Y']]) {
    const f = fixture(), original = f.snapshot.pool.swapQuote;
    let zeroProbes = 0;
    f.snapshot.pool.swapQuote = function (...args) {
      const quote = original.apply(this, args);
      if (BigInt(args[0].toString()) <= 350000n) {
        zeroProbes++; quote.outAmount = bn(0); quote.minOutAmount = bn(0);
      }
      return quote;
    };
    const result = chooseEqualSwap({ ...f.args(x, y), swapSlippageBps });
    assert(zeroProbes > 0, 'bisection must actually encounter a rounded-zero probe');
    assert.equal(result.inputSide, side); assert(result.amountInRaw > 350000n);
    assert(result.amountInRaw < 450000n, 'too-small probes must not discard the larger, better funded search region');
    assert(result.minOutRaw > 0n); assert(result.quotedOutputNetRaw > 0n);
    assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, swapSlippageBps));
    assert.equal(result.funding.equalityPrediction.valid, true);
    assert(result.funding.shortfallXRaw + result.funding.shortfallYRaw <= 2n);
    assert(result.amountInRaw <= (side === 'X' ? x : y));
  }
});

test('all zero-NET full-withdraw probes wait without authorizing a zero-minimum swap', () => {
  for (const [x, y] of [[900000n, 100000n], [100000n, 900000n]]) {
    const f = fixture(), original = f.snapshot.pool.swapQuote;
    f.snapshot.pool.swapQuote = function (...args) {
      const quote = original.apply(this, args); quote.outAmount = bn(0); quote.minOutAmount = bn(0); return quote;
    };
    assert.throws(() => chooseEqualSwap({ ...f.args(x, y), swapSlippageBps: 10 }), { code: 'EQUAL_WAIT' });
    assert(f.calls.length > 0 && f.calls.length <= 24, 'zero probes exhaust the bounded search without looping');
  }
});

test('zero-output handling preserves malformed quote, u64, own-credit and source-account failures', () => {
  for (const mutate of [
    quote => { quote.outAmount = 0; quote.minOutAmount = bn(0); },
    quote => { quote.outAmount = bn(0); quote.minOutAmount = bn(1); },
    quote => { quote.outAmount = bn(1); quote.minOutAmount = bn(0); },
    quote => { quote.outAmount = bn(1n << 64n); quote.minOutAmount = quote.outAmount; },
    quote => { quote.outAmount = bn(0); quote.minOutAmount = bn(0); quote.consumedInAmount = bn(1000000); },
    quote => { quote.outAmount = bn(0); quote.minOutAmount = bn(0); quote.binArraysPubkey = [key()]; },
  ]) {
    const f = fixture(), original = f.snapshot.pool.swapQuote;
    f.snapshot.pool.swapQuote = function (...args) { const quote = original.apply(this, args); mutate(quote); return quote; };
    assert.throws(() => chooseEqualSwap({ ...f.args(900000n, 100000n), swapSlippageBps: 10 }), error => error.code !== 'EQUAL_WAIT');
    assert(f.calls.length > 0, 'the malformed quote guard, rather than initial funding, must reject this input');
  }
});

test('real SDK crossing quotes fund an odd five-bin target centered on their post-swap active bin', () => {
  for (const fee of [false, true]) for (const side of ['X', 'Y']) {
    const f = fixture({ fee }), sourceMin = side === 'X' ? 0 : -4, sourceMax = sourceMin + 4;
    const target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: Array.from({ length: 5 }, (_, i) => sourceMin + i), width: 5 });
    const result = chooseEqualSwap({ ...f.args(side === 'X' ? 3000000000000n : 0n, side === 'Y' ? 3000000000000n : 0n),
      target, swapSlippageBps: 10, executionTargetFor: expectedActiveBin => resolveEqualExecutionTarget({ sourceTarget: target,
        expectedActiveBin, sourceFundedMinBinId: sourceMin, sourceFundedMaxBinId: sourceMax }) });
    assert.equal(result.inputSide, side); assert(side === 'X' ? result.expectedActiveBin < 0 : result.expectedActiveBin > 0,
      'the actual SDK quote must cross out of the original active bin');
    assert.equal(result.target.activeBin, result.expectedActiveBin); assert.equal(result.target.width, 5);
    assert.equal(isCenteredEdgeRange(result.target), true); assert.equal(result.expectedActiveBin - result.target.minBinId, 2);
    assert.equal(isCenteredEdgeRange({ ...target, activeBin: result.expectedActiveBin }), false, 'the old frozen source target would be off-center');
    assert.equal(result.funding.canFundWithoutSwap, true, 'the search must fund the newly centered target rather than only move its bounds');
    assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, 10));
    assert(result.amountInRaw <= 3000000000000n); assert.equal(result.funding.adds.length > 0, true);
    assert.deepEqual([result.funding.minBinId, result.funding.maxBinId], [result.target.minBinId, result.target.maxBinId]);
  }
});

test('a quote resolver cannot change width or action before searching position credits', () => {
  const f = fixture(), target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: [0, 1, 2, 3, 4], width: 5 });
  for (const executionTargetFor of [false, () => ({ ...target, width: 10 }), () => ({ ...target, action: 'resize' })]) {
    assert.throws(() => chooseEqualSwap({ ...f.args(900000000n, 100000000n), target, executionTargetFor }));
  }
  assert.equal(f.calls.length, 0, 'invalid placement must fail before asking the SDK to quote or touching credits');
});

test('fixed-window fee searches discard oversized crossing probes rather than moving the fee window', () => {
  const f = fixture(), target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: [-2, -1, 0, 1, 2], width: 5, compoundFees: true });
  const seen = [];
  const result = chooseEqualSwap({ ...f.args(0n, 7000000000000n), target,
    executionTargetFor: expectedActiveBin => { seen.push(expectedActiveBin); return resolveEqualExecutionTarget({ sourceTarget: target, expectedActiveBin }); } });
  assert(f.calls.some(args => BigInt(args[0].toString()) > 3000000000000n), 'the search really quotes beyond the fee window');
  assert(seen.every(active => active >= -2 && active <= 2));
  assert.equal(result.target.minBinId, -2); assert.equal(result.target.maxBinId, 2);
  assert(result.expectedActiveBin >= -2 && result.expectedActiveBin <= 2);
});

test('Active v6 real SDK quotes fund five equal bins with price at the crossed end', () => {
  for (const fee of [false, true]) for (const up of [false, true]) {
    const f = fixture({ fee }), sourceMin = up ? -5 : 1, sourceMax = sourceMin + 4;
    const target = { ...equalActiveShiftWindowTarget({ activeBin: 0, fundedBinIds: Array.from({ length: 5 }, (_, i) => sourceMin + i), width: 5 }), targetPolicy: 'post-swap-edge' };
    const result = chooseEqualSwap({ ...f.args(up ? 900000000n : 100000000n, up ? 100000000n : 900000000n), target,
      swapSlippageBps: 10, executionTargetFor: expectedActiveBin => resolveEqualExecutionTarget({ sourceTarget: target,
        expectedActiveBin, sourceFundedMinBinId: sourceMin, sourceFundedMaxBinId: sourceMax }) });
    assert.equal(result.target.action, up ? 'shift_up' : 'shift_down');
    assert.equal(up ? result.target.maxBinId : result.target.minBinId, result.expectedActiveBin);
    assert.equal(result.target.fundedBinIds.length, 5); assert.equal(result.funding.equalityPrediction.valid, true);
    assert.equal(result.funding.canFundWithoutSwap, true); assert(result.amountInRaw <= 900000000n);
    assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, 10));
  }
});

test('Active v6 crossing SDK quotes follow post-swap end placement while preserving the original exit', () => {
  for (const fee of [false, true]) for (const up of [false, true]) {
    const f = fixture({ fee }), sourceMin = up ? -10 : 6, sourceMax = sourceMin + 4;
    const target = { ...equalActiveShiftWindowTarget({ activeBin: 0, fundedBinIds: Array.from({ length: 5 }, (_, i) => sourceMin + i), width: 5 }), targetPolicy: 'post-swap-edge' };
    const result = chooseEqualSwap({ ...f.args(up ? 3000000000000n : 0n, up ? 0n : 3000000000000n), target,
      swapSlippageBps: 10, executionTargetFor: expectedActiveBin => resolveEqualExecutionTarget({ sourceTarget: target,
        expectedActiveBin, sourceFundedMinBinId: sourceMin, sourceFundedMaxBinId: sourceMax }) });
    assert(up ? result.expectedActiveBin < 0 && result.expectedActiveBin > sourceMax : result.expectedActiveBin > 0 && result.expectedActiveBin < sourceMin);
    assert.equal(up ? result.target.maxBinId : result.target.minBinId, result.expectedActiveBin);
    assert.equal(result.target.fundedBinIds.length, 5); assert.equal(result.funding.canFundWithoutSwap, true);
    assert.equal(result.funding.equalityPrediction.valid, true);
  }
});
