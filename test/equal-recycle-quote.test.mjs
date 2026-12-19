import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey } from '@solana/web3.js';
import { ExtensionType, TransferFeeConfigLayout, TRANSFER_FEE_CONFIG_SIZE, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { chooseEqualRecycleSwap as chooseEqualSwap } from '../src/equal-recycle-quote.mjs';
import { minimumNetSwapOutput } from '../src/swap-slippage.mjs';
import { equalBinWindowTarget, resolveEqualExecutionTarget } from '../src/equal-bin-plan.mjs';
import { isCenteredEdgeRange } from '../src/edge-range.mjs';
import { withRetainedActiveFallback } from '../src/retained-active-fallback.mjs';

const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js'), DLMM = sdk.default ?? sdk;
const key = () => Keypair.generate().publicKey, bn = value => new BN(String(value)), Q64 = 1n << 64n;

function fixture({ fee = false, baseFactor = 0, retainedRaw = 0n } = {}) {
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
  const snapshot = { pool, state, clock, binArrays, tokens, activeBin: binArrays[1].account.bins[0],
    wrapped: { lowerBinId: () => bn(0), liquidityShares: () => [bn(retainedRaw * 2n * Q64)] },
    positionData: { totalXAmount: retainedRaw.toString(), totalYAmount: retainedRaw.toString() } };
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

test('retained active principal stays untaxed while only external inactive-bin credit crosses deposit taxes', () => {
  const retained = 100000000n, f = fixture({ fee: true, baseFactor: 20000, retainedRaw: retained });
  const before = JSON.stringify(f.snapshot.activeBin), result = chooseEqualSwap(f.args(900000000n, 100000000n));
  const x = retained + BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsXRaw), f.snapshot.tokens.X.mint, 10).amount.toString());
  const y = retained + BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsYRaw), f.snapshot.tokens.Y.mint, 10).amount.toString());
  const price = BigInt(sdk.getQPriceFromId(bn(result.expectedActiveBin), bn(4)).toString());
  assert.equal(result.funding.totalOwnedValueScaled, x * price + y * Q64);
  assert.equal(result.amountInRaw <= 900000000n, true);
  assert.equal(JSON.stringify(f.snapshot.activeBin), before, 'local post-removal quotes never mutate actual SVM state');
});

test('retained LP assets never enlarge the external swap input allowance', () => {
  const f = fixture({ baseFactor: 20000, retainedRaw: 100000000n });
  const result = chooseEqualSwap(f.args(0n, 0n));
  assert.equal(result.amountInRaw, 0n); assert.equal(result.inputSide, null);
  assert.equal(result.creditsXRaw, 0n); assert.equal(result.creditsYRaw, 0n);
  assert.equal(f.calls.length, 0);
});

test('retained-active quotes fund only inactive bins while preserving zero-slippage external-credit bounds', () => {
  const retainedRaw=26315789n,f=fixture({retainedRaw});
  const result=chooseEqualSwap({...f.args(500000000n,500000000n),retainActive:true});
  assert.equal(result.expectedActiveBin,0);assert(result.amountInRaw<=500000000n);
  assert.equal(result.funding.depositBinIds.includes(0),false);assert.equal(result.funding.fundedBinIds.length,20);
  assert(result.funding.adds.every(add=>add.maxBinId<0||add.minBinId>0));
  assert.equal(result.funding.totalOwnedValueScaled,result.creditsXRaw*Q64+result.creditsYRaw*Q64);
  assert.equal(result.funding.equalityPrediction.valid,true);
});

test('Token2022 deposit taxes apply only to external retained-active funding, never to its unchanged LP principal', () => {
  const f=fixture({fee:true,retainedRaw:26052631n});
  const result=chooseEqualSwap({...f.args(500000000n,500000000n),retainActive:true});
  const x=BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsXRaw),f.snapshot.tokens.X.mint,10).amount.toString());
  const y=BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsYRaw),f.snapshot.tokens.Y.mint,10).amount.toString());
  assert.equal(result.funding.totalOwnedValueScaled,x*Q64+y*Q64);
  assert.equal(result.funding.retainedActiveBin.xRaw,26052631n);assert.equal(result.funding.retainedActiveBin.yRaw,26052631n);
  assert.equal(result.funding.expectedActiveBin,undefined);assert.equal(result.expectedActiveBin,0);
});

test('recycled and unchanged-active quotes budget only bounded NET proceeds for both swap directions', () => {
  for (const retainActive of [false, true]) for (const fee of [false, true]) {
    const retainedRaw = retainActive ? (fee ? 26052631n : 26315789n) : 100000000n;
    for (const [x, y, side] of [[900000000n, 100000000n, 'X'], [100000000n, 900000000n, 'Y']]) {
      const f = fixture({ fee, baseFactor: 20000, retainedRaw });
      const result = chooseEqualSwap({ ...f.args(x, y), retainActive, swapSlippageBps: 10 });
      const exact = BigInt(result.quote.outAmount.toString());
      assert.equal(result.inputSide, side); assert.equal(result.swapSlippageBps, 10);
      assert.equal(result.quotedOutputNetRaw, exact); assert.equal(BigInt(result.quote.minOutAmount.toString()), exact);
      assert.equal(result.minOutRaw, minimumNetSwapOutput(exact, 10)); assert(result.minOutRaw < exact);
      assert(result.amountInRaw <= (side === 'X' ? x : y), 'retained LP assets never increase the swap allowance');
      assert.equal(result.creditsXRaw, side === 'X' ? x - result.amountInRaw : x + result.minOutRaw);
      assert.equal(result.creditsYRaw, side === 'Y' ? y - result.amountInRaw : y + result.minOutRaw);
      const netX = BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsXRaw), f.snapshot.tokens.X.mint, 10).amount.toString());
      const netY = BigInt(sdk.calculateTransferFeeExcludedAmount(bn(result.creditsYRaw), f.snapshot.tokens.Y.mint, 10).amount.toString());
      const price = BigInt(sdk.getQPriceFromId(bn(result.expectedActiveBin), bn(4)).toString());
      const held = retainActive ? 0n : retainedRaw;
      assert.equal(result.funding.totalOwnedValueScaled, (held + netX) * price + (held + netY) * Q64);
      assert.equal(result.funding.equalityPrediction.valid, true);
      if (retainActive) {
        assert.equal(result.funding.depositBinIds.includes(0), false);
        assert(result.funding.adds.every(add => add.maxBinId < 0 || add.minBinId > 0));
      }
    }
  }
});

test('zero tolerance leaves recycle and retained-active native inputs and strategy adds unchanged', () => {
  for (const retainActive of [false, true]) {
    const f = fixture({ retainedRaw: retainActive ? 26315789n : 100000000n });
    const args = { ...f.args(900000000n, 100000000n), retainActive };
    const implicit = chooseEqualSwap(args), explicit = chooseEqualSwap({ ...args, swapSlippageBps: 0 });
    assert.equal(implicit.amountInRaw, explicit.amountInRaw); assert.equal(implicit.minOutRaw, explicit.minOutRaw);
    assert.deepEqual(implicit.binArrays, explicit.binArrays); assert.deepEqual(implicit.funding.adds, explicit.funding.adds);
  }
});

test('zero-NET probes search upward for positive owned-credit recycle and retained-active swaps', () => {
  for (const retainActive of [false, true]) for (const swapSlippageBps of [0, 10]) {
    for (const [x, y, side] of [[900000n, 100000n, 'X'], [100000n, 900000n, 'Y']]) {
      const f = fixture({ retainedRaw: retainActive ? 26315n : 0n }), original = f.snapshot.pool.swapQuote;
      let zeroProbes = 0;
      f.snapshot.pool.swapQuote = function (...args) {
        const quote = original.apply(this, args);
        if (BigInt(args[0].toString()) <= 350000n) {
          zeroProbes++; quote.outAmount = bn(0); quote.minOutAmount = bn(0);
        }
        return quote;
      };
      const result = chooseEqualSwap({ ...f.args(x, y), retainActive, swapSlippageBps });
      assert(zeroProbes > 0); assert.equal(result.inputSide, side);
      assert(result.amountInRaw > 350000n); assert(result.minOutRaw > 0n); assert(result.quotedOutputNetRaw > 0n);
      assert(result.amountInRaw < 450000n, 'zero probes must search toward the viable larger-input region');
      assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, swapSlippageBps));
      assert.equal(result.funding.equalityPrediction.valid, true);
      assert(result.funding.shortfallXRaw + result.funding.shortfallYRaw <= 2n);
      assert(result.amountInRaw <= (side === 'X' ? x : y));
      if (retainActive) assert.equal(result.funding.depositBinIds.includes(0), false);
    }
  }
});

test('all zero-NET recycle and retained-active probes produce an unsigned funding wait', () => {
  for (const retainActive of [false, true]) for (const [x, y] of [[900000n, 100000n], [100000n, 900000n]]) {
    const f = fixture({ retainedRaw: retainActive ? 26315n : 0n }), original = f.snapshot.pool.swapQuote;
    f.snapshot.pool.swapQuote = function (...args) {
      const quote = original.apply(this, args); quote.outAmount = bn(0); quote.minOutAmount = bn(0); return quote;
    };
    assert.throws(() => chooseEqualSwap({ ...f.args(x, y), retainActive, swapSlippageBps: 10 }), { code: 'EQUAL_WAIT' });
    assert(f.calls.length > 0 && f.calls.length <= 24);
  }
});

test('zero-output recycle handling never masks invalid minima or foreign-credit quote bounds', () => {
  for (const retainActive of [false, true]) for (const mutate of [
    quote => { quote.outAmount = 0; quote.minOutAmount = bn(0); },
    quote => { quote.outAmount = bn(0); quote.minOutAmount = bn(1); },
    quote => { quote.outAmount = bn(1); quote.minOutAmount = bn(0); },
    quote => { quote.outAmount = bn(1n << 64n); quote.minOutAmount = quote.outAmount; },
    quote => { quote.outAmount = bn(0); quote.minOutAmount = bn(0); quote.consumedInAmount = bn(1000000); },
    quote => { quote.outAmount = bn(0); quote.minOutAmount = bn(0); quote.binArraysPubkey = [key()]; },
  ]) {
    const f = fixture({ retainedRaw: retainActive ? 26315n : 0n }), original = f.snapshot.pool.swapQuote;
    f.snapshot.pool.swapQuote = function (...args) { const quote = original.apply(this, args); mutate(quote); return quote; };
    assert.throws(() => chooseEqualSwap({ ...f.args(900000n, 100000n), retainActive, swapSlippageBps: 10 }), error => error.code !== 'EQUAL_WAIT');
    assert(f.calls.length > 0);
  }
});

test('native recycle quote search also centers odd five-bin funding on real post-swap price crossings', () => {
  for (const fee of [false, true]) for (const side of ['X', 'Y']) {
    const f = fixture({ fee }), sourceMin = side === 'X' ? 0 : -4, sourceMax = sourceMin + 4;
    const target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: Array.from({ length: 5 }, (_, i) => sourceMin + i), width: 5 });
    const result = chooseEqualSwap({ ...f.args(side === 'X' ? 3000000000000n : 0n, side === 'Y' ? 3000000000000n : 0n),
      target, swapSlippageBps: 10, executionTargetFor: expectedActiveBin => resolveEqualExecutionTarget({ sourceTarget: target,
        expectedActiveBin, sourceFundedMinBinId: sourceMin, sourceFundedMaxBinId: sourceMax }) });
    assert(side === 'X' ? result.expectedActiveBin < 0 : result.expectedActiveBin > 0);
    assert.equal(result.target.activeBin, result.expectedActiveBin); assert.equal(result.target.width, 5);
    assert.equal(isCenteredEdgeRange(result.target), true); assert.equal(result.expectedActiveBin - result.target.minBinId, 2);
    assert.equal(isCenteredEdgeRange({ ...target, activeBin: result.expectedActiveBin }), false);
    assert.equal(result.funding.canFundWithoutSwap, true);
    assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, 10));
    assert(result.amountInRaw <= 3000000000000n);
    assert.deepEqual([result.funding.minBinId, result.funding.maxBinId], [result.target.minBinId, result.target.maxBinId]);
  }
});

test('a retained-active search with no fundable unchanged-bin quote rebuilds once from original credit at the post-swap center', async () => {
  const f = fixture({ retainedRaw: 375000000000n });
  const target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: [-4, -3, -2, -1, 0], width: 5 }), resolved = [];
  const originalState = JSON.stringify(f.snapshot), attempts = [], fallbacks = [];
  const result = await withRetainedActiveFallback({ assertAuthorized: () => true, onFallback: () => fallbacks.push(true),
    buildAttempt: ({ allowRetainedActive }) => {
      const args = { ...f.args(0n, 3000000000000n), target, retainActive: allowRetainedActive,
        executionTargetFor: expectedActiveBin => { resolved.push({ retained: allowRetainedActive, activeBin: expectedActiveBin });
          return resolveEqualExecutionTarget({ sourceTarget: target,
            expectedActiveBin, sourceFundedMinBinId: -4, sourceFundedMaxBinId: 0 }); } };
      attempts.push(args); return chooseEqualSwap(args);
    } });
  assert(f.calls.some(args => BigInt(args[0].toString()) > 1000000000000n), 'the real SDK search evaluates an input large enough to cross the source bin');
  assert.deepEqual([...new Set(resolved.filter(item => item.retained).map(item => item.activeBin))], [0], 'crossing retained candidates are discarded before resolving a new target');
  assert.deepEqual(attempts.map(args => args.retainActive), [true, false]); assert.equal(fallbacks.length, 1);
  assert.notEqual(attempts[0], attempts[1]);
  for (const args of attempts) { assert.equal(args.creditXRaw, 0n); assert.equal(args.creditYRaw, 3000000000000n); }
  assert(result.expectedActiveBin > 0); assert.equal(result.target.activeBin, result.expectedActiveBin);
  assert.equal(isCenteredEdgeRange(result.target), true); assert.equal(result.target.width, 5);
  assert.equal(result.funding.canFundWithoutSwap, true); assert.equal(result.funding.retainedActiveBin, null);
  assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, 0)); assert(result.minOutRaw > 0n);
  assert(result.amountInRaw > 1000000000000n && result.amountInRaw <= 3000000000000n);
  assert.equal(JSON.stringify(f.snapshot), originalState, 'neither planning attempt changes the shared original source snapshot');
});

test('when every positive real SDK quote crosses the retained active bin the tagged search falls back once', async () => {
  const f = fixture({ retainedRaw: 375000000000n });
  f.snapshot.activeBin.amountX = bn(0); f.snapshot.activeBin.liquiditySupply = bn(1000000000000n * Q64);
  f.snapshot.positionData.totalXAmount = '0'; f.snapshot.positionData.totalYAmount = '750000000000';
  const target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: [-4, -3, -2, -1, 0], width: 5 });
  const attempts = [], retainedResolved = [];
  const result = await withRetainedActiveFallback({ assertAuthorized: () => true,
    buildAttempt: ({ allowRetainedActive }) => {
      attempts.push(allowRetainedActive);
      return chooseEqualSwap({ ...f.args(0n, 3000000000000n), target, retainActive: allowRetainedActive,
        executionTargetFor: expectedActiveBin => {
          if (allowRetainedActive) retainedResolved.push(expectedActiveBin);
          return resolveEqualExecutionTarget({ sourceTarget: target, expectedActiveBin, sourceFundedMinBinId: -4, sourceFundedMaxBinId: 0 });
        } });
    } });
  assert.deepEqual(attempts, [true, false]); assert.deepEqual(retainedResolved, [0]);
  assert(result.expectedActiveBin > 0); assert.equal(result.funding.canFundWithoutSwap, true);
  assert.equal(isCenteredEdgeRange(result.target), true); assert.equal(result.target.width, 5);
  assert(result.amountInRaw > 0n && result.amountInRaw <= 3000000000000n); assert(result.minOutRaw > 0n);
});

test('a valid retained quote completes in one attempt and keeps positive bounded swap output', async () => {
  const f = fixture({ retainedRaw: 26315789n }), attempts = [];
  const result = await withRetainedActiveFallback({ assertAuthorized: () => true,
    onFallback: () => assert.fail('a fundable retained quote must not fall back'),
    buildAttempt: ({ allowRetainedActive }) => {
      attempts.push(allowRetainedActive);
      return chooseEqualSwap({ ...f.args(900000000n, 100000000n), retainActive: allowRetainedActive, swapSlippageBps: 10 });
    } });
  assert.deepEqual(attempts, [true]); assert.equal(result.expectedActiveBin, 0);
  assert.equal(result.funding.canFundWithoutSwap, true); assert(result.funding.retainedActiveBin);
  assert(result.amountInRaw > 0n && result.amountInRaw <= 900000000n);
  assert.equal(result.minOutRaw, minimumNetSwapOutput(result.quotedOutputNetRaw, 10)); assert(result.minOutRaw > 0n);
});

test('retained quote metadata, malformed bounds and program failures cannot authorize a native retry', async () => {
  for (const alter of [
    f => { f.snapshot.tokens.X.mint = null; f.snapshot.pool.tokenX = null; },
    f => { f.descriptor.address = key().toBase58(); },
    f => { f.snapshot.clock.epoch = bn(-1); },
    f => { f.snapshot.pool.swapQuote = () => { throw new Error('Actual program failed its instruction constraint.'); }; },
    ...[
      quote => { quote.consumedInAmount = bn(100000000000n); },
      quote => { quote.binArraysPubkey = [key()]; },
      quote => { quote.endPrice = sdk.getPriceOfBinByBinId(100000, 4); },
      quote => { quote.outAmount = bn(1); quote.minOutAmount = bn(0); },
      quote => { quote.outAmount = bn(1n << 64n); quote.minOutAmount = quote.outAmount; },
    ].map(mutate => f => {
      const original = f.snapshot.pool.swapQuote;
      f.snapshot.pool.swapQuote = function (...args) { const quote = original.apply(this, args); mutate(quote); return quote; };
    }),
  ]) {
    const f = fixture({ retainedRaw: 26315789n }); alter(f); let attempts = 0;
    await assert.rejects(withRetainedActiveFallback({ assertAuthorized: () => true,
      onFallback: () => assert.fail('invalid actual state cannot authorize a retained retry'),
      buildAttempt: ({ allowRetainedActive }) => {
        attempts++; return chooseEqualSwap({ ...f.args(900000000n, 100000000n), retainActive: allowRetainedActive });
      } }));
    assert.equal(attempts, 1);
  }
});

test('recycle fee searches preserve the fixed window and reject crossing candidates before resolving them', () => {
  const f = fixture(), target = equalBinWindowTarget({ activeBin: 0, fundedBinIds: [-2, -1, 0, 1, 2], width: 5, compoundFees: true });
  const seen = [];
  const result = chooseEqualSwap({ ...f.args(0n, 7000000000000n), target,
    executionTargetFor: expectedActiveBin => { seen.push(expectedActiveBin); return resolveEqualExecutionTarget({ sourceTarget: target, expectedActiveBin }); } });
  assert(f.calls.some(args => BigInt(args[0].toString()) > 3000000000000n));
  assert(seen.every(active => active >= -2 && active <= 2));
  assert.equal(result.target.minBinId, -2); assert.equal(result.target.maxBinId, 2);
  assert(result.expectedActiveBin >= -2 && result.expectedActiveBin <= 2);
});
