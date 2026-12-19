import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildEqualNativeFunding, fitEqualNativeFundingWithRounding } from '../src/equal-native-funding.mjs';
import { encodeEqualAdds } from '../src/equal-edge-instructions.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';
const require=createRequire(import.meta.url),sdk=require('@meteora-ag/dlmm'),BN=require('bn.js'),Q=1n<<64n,bn=value=>new BN(String(value));

function source(activeBin,unitY=1000000000n){
 const P=BigInt(sdk.getQPriceFromId(bn(activeBin),bn(20)).toString()),perX=unitY*Q/P,halfX=perX/2n;
 return{activeBin,minBinId:0,maxBinId:29,binStep:20,activePriceQ64:P,activeBinState:null,feeRateRaw:30000000n,
  xBudgetRaw:BigInt(29-activeBin)*perX,yBudgetRaw:BigInt(activeBin)*unitY,
  retainedActiveBin:{xRaw:halfX,yRaw:unitY-halfX*P/Q}};
}

test('30-bin retaining allocates only external capital across the29 inactive bins and never touches the active bin',()=>{
 for(const active of[6,25])for(const unit of[1000000n,1000000000n]){
  const input=source(active,unit),plan=fitEqualNativeFundingWithRounding(input);
  assert.equal(plan.fundedBinIds.length,30);assert.equal(plan.depositBinIds.length,29);
  assert.equal(plan.depositBinIds.includes(active),false);assert.equal(plan.activeInputAsset,null);assert.equal(plan.activeInputRaw,0n);
  assert.equal(plan.adds.some(add=>add.minBinId<=active&&add.maxBinId>=active),false);
  assert.deepEqual(plan.depositBinIds,plan.fundedBinIds.filter(id=>id!==active));
  assert.equal(plan.canFundWithoutSwap,true);assert(plan.requiredXRaw<=input.xBudgetRaw);assert(plan.requiredYRaw<=input.yBudgetRaw);
  assert.equal(plan.totalOwnedValueScaled,input.xBudgetRaw*input.activePriceQ64+input.yBudgetRaw*Q);
  assert.equal(plan.equalityPrediction.valid,true);assert(plan.equalityPrediction.maximumDeviationBpsCeil<=100n);
  assert.deepEqual(plan.predictedBins.find(bin=>bin.binId===active),{binId:active,...input.retainedActiveBin});
 }
});

test('same-price active SOL/token conversion leaves encoded B additions and external caps byte-identical',()=>{
 const fixture=positionCreditFixture();
 for(const active of[6,25])for(const unit of[1000000n,1000000000n]){
  const original=source(active,unit),deltaX=original.retainedActiveBin.xRaw/3n,deltaY=deltaX*original.activePriceQ64/Q;
  const converted={...original,retainedActiveBin:{xRaw:original.retainedActiveBin.xRaw-deltaX,yRaw:original.retainedActiveBin.yRaw+deltaY}};
  const before=fitEqualNativeFundingWithRounding(original),after=fitEqualNativeFundingWithRounding(converted);
  assert.deepEqual(before.adds,after.adds);assert.equal(before.requiredXRaw,after.requiredXRaw);assert.equal(before.requiredYRaw,after.requiredYRaw);
  const encode=plan=>fixture.encode('rebalance_liquidity',{params:{...fixture.depositParams,removes:[],adds:encodeEqualAdds(plan.adds),
   max_deposit_x_amount:bn(plan.requiredXRaw),max_deposit_y_amount:bn(plan.requiredYRaw)},remaining_accounts_info:{slices:[]}}).data;
  assert.deepEqual(encode(before),encode(after));assert.equal(after.equalityPrediction.valid,true);
  assert.equal(original.retainedActiveBin.xRaw,source(active,unit).retainedActiveBin.xRaw,'source ownership inputs are never mutated');
 }
});

test('an outlier retained value cannot bypass all-bin equality or act as external wallet capital',()=>{
 const input=source(6);
 assert.throws(()=>buildEqualNativeFunding({...input,retainedActiveBin:{xRaw:0n,yRaw:100000000000n}}),{code:'INSUFFICIENT_BIN_FUNDING'});
 assert.throws(()=>buildEqualNativeFunding({...input,xBudgetRaw:0n,yBudgetRaw:0n}),{code:'INSUFFICIENT_BIN_FUNDING'});
 assert.throws(()=>buildEqualNativeFunding({...input,retainedActiveBin:{xRaw:-1n,yRaw:1n}}));
 assert.throws(()=>buildEqualNativeFunding({...input,activeBin:30,activePriceQ64:BigInt(sdk.getQPriceFromId(bn(30),bn(20)).toString())}));
});

test('valid retained funding never needs a legacy full-active composition quote',()=>{
 const input=source(6);
 assert.throws(()=>buildEqualNativeFunding({...input,retainedActiveBin:null}),/post.withdraw active.bin state/);
 const retained=fitEqualNativeFundingWithRounding(input);
 assert.equal(retained.equalityPrediction.valid,true);assert.equal(retained.activePrediction,null);assert.equal(retained.canFundWithoutSwap,true);
});
