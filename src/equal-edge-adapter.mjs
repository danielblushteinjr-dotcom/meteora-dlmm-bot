import { createRequire } from 'node:module';
import { MIN_RESERVE_LAMPORTS, DEFAULT_RESERVE_LAMPORTS } from './strategy.mjs';
import { PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import { createSyncNativeInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { compileV1Transaction } from './v1-transaction.mjs';
import { transferFeeSettlement } from './transfer-fees.mjs';
import { validateEdgeRangeAuthorization, isCenteredEdgeRange } from './edge-range.mjs';
import { validateActiveRangeAuthorization } from './active-range.mjs';
import { isBinWidth } from './bin-widths.mjs';
import { equalBinWindowTarget, equalActiveWindowTarget, equalActiveShiftWindowTarget, isCenteredActiveEqualRange, resolveEqualExecutionTarget, assertEqualExecutionTarget, assertEqualBinValues } from './equal-bin-plan.mjs';
import { buildEqualNativeFunding, fitEqualNativeFundingWithRounding } from './equal-native-funding.mjs';
import { chooseEqualSwap } from './equal-edge-quote.mjs';
import { chooseEqualRecycleSwap } from './equal-recycle-quote.mjs';
import { planInactiveBinRecycle, recycleActiveBinAfterWithdrawal } from './inactive-bin-recycle.mjs';
import { nextEqualSwapInput } from './equal-swap-correction.mjs';
import { equalAccount, equalStateAddresses, decodeEqualState } from './equal-edge-state.mjs';
import { equalNativeInstruction, encodeEqualAdds, equalSwapInstruction, equalAtaSetup, equalBinSetup } from './equal-edge-instructions.mjs';
import { positionCreditInstructionDigest, assertPositionCreditLedger, positionCreditBudget } from './position-credit-ledger.mjs';
import { assertPositionAccount } from './pool-inspection.mjs';
import { assertUsdValuation, shouldClaimNativeSolFees, quoteTokenFeesUsdMicro, quoteNativeSolFeesUsdMicro } from './usd-pricing.mjs';
import { previewEqualPrefix } from './equal-prefix-preview.mjs';
import { appendEqualDepositSourceCoverage } from './equal-deposit-coverage.mjs';
import { createEqualProofFreshness } from './equal-proof-freshness.mjs';
import { assertSwapSlippageBps, boundedNetSwapQuote } from './swap-slippage.mjs';
import { retainedActiveProfileWait, withRetainedActiveFallback } from './retained-active-fallback.mjs';
import { buildPositionBalanceGuards } from './position-balance-guards.mjs';
const require=createRequire(import.meta.url),sdk=require('@meteora-ag/dlmm'),DLMM=sdk.default??sdk,BN=require('bn.js');
const bn=value=>new BN(String(value)),key=value=>value instanceof PublicKey?value:new PublicKey(value),text=value=>value?.toBase58?value.toBase58():String(value);
const raw=value=>{const string=String(value);if(!/^\d+$/.test(string))throw new Error('Invalid equal-mode raw amount.');return BigInt(string);};
const wait=message=>Object.assign(new Error(message),{code:'EQUAL_WAIT'}),stale=message=>Object.assign(new Error(message),{code:'STALE_PLAN'});
const staleSource=message=>Object.assign(stale(message),{replanReason:'position_source_changed_before_planning'});
const price=snapshot=>raw(sdk.getQPriceFromId(bn(snapshot.state.activeId),bn(snapshot.state.binStep)));
const fingerprint=account=>`${text(account.owner)}:${account.data.toString('base64')}`;
const rent=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Equal-mode rent quote is unsafe.');return BigInt(value);};
function quotedActiveBin(snapshot,quote){
 for(const entry of snapshot.binArrays){const[lower,upper]=sdk.getBinArrayLowerUpperBinId(entry.account.index);
  for(let id=lower.toNumber();id<=upper.toNumber();id++)if(sdk.getPriceOfBinByBinId(id,snapshot.state.binStep).eq(quote.endPrice))return id;}
 throw wait('The corrective swap end price is outside the verified bin coverage.');
}
/** Corrective probes may round to zero; only positive, owned NET quotes are executable. */
export function boundCorrectiveSwapQuote({quote,requestedRaw,ownInputRaw,actualBinArrays,swapSlippageBps=0}){
 assertSwapSlippageBps(swapSlippageBps);
 const consumed=raw(quote.consumedInAmount),actualArrays=new Set(actualBinArrays.map(entry=>text(entry.publicKey)));
 if(consumed<=0n||consumed>requestedRaw||consumed>ownInputRaw||!Array.isArray(quote.binArraysPubkey)||!quote.binArraysPubkey.length||
  quote.binArraysPubkey.some(address=>!actualArrays.has(text(address))))throw new Error('The corrective swap exceeded its verified own-credit or actual-array bounds.');
 if(typeof quote.outAmount!=='number'&&typeof quote.minOutAmount!=='number'&&String(quote.outAmount)==='0'&&String(quote.minOutAmount)==='0')
  throw wait('The corrective swap rounded to zero net output. Refresh and replan.');
 return {consumed,...boundedNetSwapQuote(quote,swapSlippageBps)};
}
function funding(snapshot,descriptor,target,creditXRaw,creditYRaw,internal=false,recycling=false,retainActive=false){
 const p={...snapshot.state.parameters},v={...snapshot.state.vParameters},active=snapshot.state.activeId;
 DLMM.updateReference(active,v,p,snapshot.clock.unixTimestamp.toNumber());DLMM.updateVolatilityAccumulator(v,p,active);
 const input={activeBin:active,minBinId:target.minBinId,maxBinId:target.maxBinId,binStep:snapshot.state.binStep,
  activePriceQ64:price(snapshot),activeBinState:recycling&&!retainActive?recycleActiveBinAfterWithdrawal({snapshot}):snapshot.activeBin,feeRateRaw:raw(sdk.getTotalFee(snapshot.state.binStep,p,v)),
  xBudgetRaw:internal?creditXRaw:(recycling&&!retainActive?raw(snapshot.positionData.totalXAmount):0n)+transferFeeSettlement({mint:snapshot.tokens.X.mint,epoch:snapshot.clock.epoch.toNumber(),grossAmountRaw:creditXRaw}).netAmountRaw,
  yBudgetRaw:internal?creditYRaw:(recycling&&!retainActive?raw(snapshot.positionData.totalYAmount):0n)+transferFeeSettlement({mint:snapshot.tokens.Y.mint,epoch:snapshot.clock.epoch.toNumber(),grossAmountRaw:creditYRaw}).netAmountRaw,
  ...(retainActive?{retainedActiveBin:{xRaw:raw(snapshot.positionData.totalXAmount),yRaw:raw(snapshot.positionData.totalYAmount)}}:{})};
 const result=buildEqualNativeFunding(input);if(result.canFundWithoutSwap)return result;
 try{return fitEqualNativeFundingWithRounding(input);}catch(error){if(error.code!=='INSUFFICIENT_BIN_FUNDING')throw error;return result;}
}
function ownedEmpty(pool,descriptor,owner,current,account){
 try{const wrapped=assertPositionAccount(pool.program,current.address,equalAccount({[current.address]:account},current.address),descriptor.address,owner);
  return wrapped.liquidityShares().every(share=>share.isZero());}catch{return false;}
}
function guardedBytes(instructions,owner,config){
 const guard=()=>SystemProgram.transfer({fromPubkey:owner,toPubkey:owner,lamports:config.minReserveLamports??DEFAULT_RESERVE_LAMPORTS});
 const units=config.computeUnitLimit??1400000,priority=config.priorityFeeLamports??50000n;
 const all=[ComputeBudgetProgram.setComputeUnitLimit({units}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:priority*1000000n/BigInt(units)}),guard()];
 for(const instruction of instructions)all.push(instruction,guard());
 try{return compileV1Transaction({owner,blockhash:PublicKey.default.toBase58(),instructions:all,config}).serialize().length;}
 catch{throw wait('The equal-value swap and selected bin profile do not fit one atomic transaction.');}
}

/** Exact own-position credits fund an atomic withdrawal, optional swap and equal-value add. */
export async function buildEqualEdgeRange(input){
 return withRetainedActiveFallback({assertAuthorized:input.assertEdgeModeAuthorized,
  buildAttempt:options=>buildEqualEdgeRangeAttempt(input,options),
  onFallback:()=>{if(typeof input.args.onEqualQuote==='function')input.args.onEqualQuote({phase:'retained_active_fallback',reason:'post_swap_equal_profile',nextAttempt:'native_active_recycle'});}});
}
/** Active uses the same actual equality proof, with its own full-range authorization. */
export async function buildEqualActiveRange(input){
 if(typeof input.assertActiveModeAuthorized!=='function'||await input.assertActiveModeAuthorized()!==true)throw Object.assign(new Error('Active-bin authorization changed before equal-value planning.'),{code:'ACTIVE_MODE_CHANGED'});
 return buildEqualEdgeRangeAttempt({...input,equalPolicy:'active'},{allowRetainedActive:false});
}
async function buildEqualEdgeRangeAttempt({connection,pool,descriptor,owner,config,current,args,addressLookupTables,assertEdgeModeAuthorized,assertActiveModeAuthorized,equalPolicy='edge'},{allowRetainedActive}){
 owner=key(owner);const activeEqual=equalPolicy==='active',mode=activeEqual?args.activeModeAuthorization:args.edgeModeAuthorization,activeShift=activeEqual&&mode?.strategyVersion===6,
  width=activeEqual?args.width:mode?.width,swapSlippageBps=assertSwapSlippageBps(config.edgeSwapSlippageBps);
 if(activeEqual){
  if(args.edgeModeAuthorization||!isBinWidth(width)||width!==config.width||![5,6].includes(mode?.strategyVersion)||mode.distribution!=='equal-value'||mode.activeConversionPolicy!=='full')throw new Error('Active equal-value planning requires its selected width and explicit conversion policy.');
  validateActiveRangeAuthorization(mode,{owner:text(owner),poolAddress:descriptor.address,positionAddress:current.address});
 }else validateEdgeRangeAuthorization(mode,{owner:text(owner),poolAddress:descriptor.address,positionAddress:current.address});
 if(config.walletFundingLimit!=='positions_only'||config.manageExistingOnly!==true||config.twoSided!==true||!current.hasLiquidity)throw new Error('Equal-value mode requires existing positions-only management.');
 if(typeof args.compoundFees!=='boolean')throw new Error('Equal-value fee-claim intent must be explicit.');
 const carryFields=['version','receiptId','owner','poolAddress','positionAddress','xRaw','yRaw'];
 const carry=args.positionCarry===undefined?null:args.positionCarry;
 if(carry&&(!carry||typeof carry!=='object'||Array.isArray(carry)||Object.keys(carry).length!==carryFields.length||carryFields.some(field=>!Object.hasOwn(carry,field))||
  carry.version!==1||!/^[0-9a-f]{64}$/.test(carry.receiptId??'')||carry.owner!==text(owner)||carry.poolAddress!==descriptor.address||carry.positionAddress!==current.address||
  ['xRaw','yRaw'].some(field=>typeof carry[field]!=='string'||!/^(0|[1-9]\d*)$/.test(carry[field])||raw(carry[field])>(1n<<64n)-1n)||
  raw(carry.xRaw)+raw(carry.yRaw)===0n))throw new Error('Equal-value carry must identify positive, verified credits of this exact position.');
 if(args.positionCarry!==undefined&&!carry)throw new Error('Equal-value carry must be an explicit verified position-credit record.');
 if(carry&&(typeof args.assertPositionCarryAuthorized!=='function'||await args.assertPositionCarryAuthorized()!==true))throw staleSource('The position carry reservation changed before equal-value planning.');
 const ownCarry=carry?Object.freeze({...carry}):null,carryX=carry?raw(carry.xRaw):0n,carryY=carry?raw(carry.yRaw):0n;
 const sourceTarget={...(activeEqual?(activeShift?equalActiveShiftWindowTarget:equalActiveWindowTarget):equalBinWindowTarget)({activeBin:pool.lbPair.activeId,fundedBinIds:current.fundedBinIds,width,compoundFees:args.compoundFees}),targetPolicy:activeShift?'post-swap-edge':'post-swap-center'};
 let target=sourceTarget;
 if(!target.rebalance||(activeEqual?args.activeAction:args.edgeAction)!==target.action||args.targetRange?.minBinId!==target.minBinId||args.targetRange?.maxBinId!==target.maxBinId||
  JSON.stringify(args.targetRange?.fundedBinIds)!==JSON.stringify(target.fundedBinIds))throw stale('The selected equal-value window action changed.');
 const stateAddresses=equalStateAddresses({pool,descriptor,owner,current,target}),allAddresses=[text(owner),current.address,...stateAddresses];
 const executionTargetFor=expectedActiveBin=>resolveEqualExecutionTarget({sourceTarget,expectedActiveBin,
  sourceFundedMinBinId:current.minBinId,sourceFundedMaxBinId:current.maxBinId});
 const selectTarget=(next,expectedActiveBin)=>{
  assertEqualExecutionTarget({sourceTarget,target:next,expectedActiveBin});
  const available=new Set(stateAddresses);
  const coverage=sdk.getBinArrayAccountMetasCoverage(bn(next.minBinId),bn(next.maxBinId),pool.pubkey,pool.program.programId);
  if(coverage.some(meta=>!available.has(text(meta.pubkey))))throw wait('The post-swap target exceeds its verified source account coverage. Refresh and replan.');
  target=next;
 };
 let fetched,coherentSlot=null;
 if(args.sourceSnapshot){
  const source=args.sourceSnapshot,age=Date.now()-source.fetchedAtMs;
  if(source.owner!==text(owner)||source.poolAddress!==descriptor.address||source.positionAddress!==current.address||
   !Number.isSafeInteger(source.slot)||source.slot<0||!Number.isSafeInteger(source.fetchedAtMs)||age<0||age>10000||
   !source.accounts||typeof source.accounts!=='object'||allAddresses.some(address=>!Object.hasOwn(source.accounts,address)))throw staleSource('The coherent equal-value source is missing, expired, or bound to another position.');
  fetched=allAddresses.map(address=>source.accounts[address]);coherentSlot=source.slot;
 }else{
  if(args.requireCoherentSource===true)throw staleSource('A fresh coherent source snapshot is required for equal-value management.');
  fetched=await connection.getMultipleAccountsInfo(allAddresses.map(key),'confirmed');
 }
 if(!Array.isArray(fetched)||fetched.length!==allAddresses.length||[...fetched].some(account=>account===undefined))throw new Error('The equal-value source snapshot is incomplete.');
 const initialMap=Object.fromEntries(allAddresses.map((address,index)=>[address,fetched[index]]));
 const initial=await decodeEqualState({accounts:initialMap,pool,descriptor,owner,current,expectedActiveBin:pool.lbPair.activeId});
 if(coherentSlot!==null&&initial.clock.slot.toNumber()!==coherentSlot)throw staleSource('The coherent source Clock differs from its verified RPC context.');
 if(initial.wrapped.lowerBinId().toNumber()!==current.allocatedMinBinId||initial.wrapped.upperBinId().toNumber()!==current.allocatedMaxBinId)throw staleSource('The selected position allocation changed before equal-value planning.');
 if(raw(initial.positionData.totalXAmount)!==raw(current.amountXRaw)||raw(initial.positionData.totalYAmount)!==raw(current.amountYRaw))throw staleSource('The selected position amounts changed before equal-value planning.');
 const sourceActiveBin=initial.state.activeId,sourcePrice=price(initial),epoch=initial.clock.epoch.toNumber();
 const proofFreshness=createEqualProofFreshness({epoch});
 const principalX=raw(current.amountXRaw),principalY=raw(current.amountYRaw),feeX=raw(current.feeXRaw),feeY=raw(current.feeYRaw);
 if(args.compoundFees&&(raw(initial.positionData.feeX)!==feeX||raw(initial.positionData.feeY)!==feeY))throw staleSource('The claimable fees changed before equal-value planning.');
 let valuation=null;
 if(args.usdValuation?.available){try{valuation=assertUsdValuation(args.usdValuation,{pool:descriptor,activePriceQ64Raw:String(sourcePrice)});}catch(error){if(args.compoundFees)throw stale('A fresh USD valuation is required before claiming fees. Refresh and replan.');}}
 if(args.compoundFees&&(!valuation||!shouldClaimNativeSolFees({pool:descriptor,feeXRaw:feeX,feeYRaw:feeY,valuation,thresholdUsdMicro:config.compoundThresholdUsdMicro??config.compoundThresholdUsdcMicro??10000000n})))throw wait('Own SOL fees have not strictly exceeded the verified ten-dollar threshold.');
 const sourceX=principalX+(args.compoundFees?feeX:0n),sourceY=principalY+(args.compoundFees?feeY:0n);
 const net=(side,amount)=>transferFeeSettlement({mint:initial.tokens[side].mint,epoch,grossAmountRaw:amount}).netAmountRaw;
 const recycling=activeEqual||carry?null:planInactiveBinRecycle({snapshot:initial,current,action:target.action,targetWidth:width,compoundFees:args.compoundFees});
 const withdrawnX=net('X',recycling?recycling.withdrawXRaw:sourceX),withdrawnY=net('Y',recycling?recycling.withdrawYRaw:sourceY);
 const creditX=withdrawnX+carryX,creditY=withdrawnY+carryY;
 if(creditX>(1n<<64n)-1n||creditY>(1n<<64n)-1n)throw new Error('Combined own-position credits exceed supported raw amounts.');
 const sourceMin=args.compoundFees?current.allocatedMinBinId:current.minBinId,sourceMax=args.compoundFees?current.allocatedMaxBinId:current.maxBinId;
 const fullRemoves=[{min_bin_id:sourceMin,max_bin_id:sourceMax,bps:10000,padding:Array(16).fill(0)}];
 const removes=recycling?recycling.ranges.map(range=>({min_bin_id:range.minBinId,max_bin_id:range.maxBinId,bps:10000,padding:Array(16).fill(0)})):fullRemoves;
 const ata=await equalAtaSetup({connection,pool:initial.pool,descriptor,owner,accountSnapshot:initialMap});
 const a=equalNativeInstruction({pool:initial.pool,descriptor,owner,current,activeBin:sourceActiveBin,minXRaw:withdrawnX,minYRaw:withdrawnY,claimFees:args.compoundFees,removes});
 const sourceSetup=await equalBinSetup({connection,pool:initial.pool,descriptor,owner,coverage:a.coverage,accounts:initialMap});
 const nativeCarry=descriptor.nativeSolSide==='X'?carryX:descriptor.nativeSolSide==='Y'?carryY:0n;
 if(carry&&raw(args.nativeWalletLamports)!==raw(initialMap[text(owner)].lamports))throw staleSource('The native carry source differs from the coherent wallet balance.');
 const walletFloors={X:descriptor.nativeSolSide==='X'?0n:ata.baseline.X-carryX,Y:descriptor.nativeSolSide==='Y'?0n:ata.baseline.Y-carryY};
 if(carry&&(walletFloors.X<0n||walletFloors.Y<0n))throw staleSource('The position carry no longer exists in the selected receiving accounts.');
 const wrap=nativeCarry?[SystemProgram.transfer({fromPubkey:owner,toPubkey:ata.addresses[descriptor.nativeSolSide==='X'?0:1],lamports:nativeCarry}),
  createSyncNativeInstruction(ata.addresses[descriptor.nativeSolSide==='X'?0:1],TOKEN_PROGRAM_ID)]:[];
 const prefix=[...ata.instructions,...sourceSetup.instructions,...wrap,a.instruction],withdrawalIndex=prefix.length-1;
 const reserve=config.minReserveLamports??DEFAULT_RESERVE_LAMPORTS,maxFee=config.maxTxFeeLamports??100000n;
 if(typeof reserve!=='bigint'||reserve<MIN_RESERVE_LAMPORTS||raw(args.nativeWalletLamports)<reserve+nativeCarry+ata.estimatedRentLamports+sourceSetup.estimatedRentLamports+maxFee)throw wait('Equal-value setup would breach the protected native SOL reserve.');
 const authFields=activeEqual?{activeFollow:true,placement:'active-range',activeModeId:mode.id,activeModeRevision:mode.revision,activeModePortfolioFingerprint:mode.portfolioFingerprint,activeWidth:width,activeConversionPolicy:'full',strategyVersion:mode.strategyVersion,distribution:'equal-value',movement:activeShift?'minimal-shift':'recenter',targetPolicy:activeShift?'post-swap-edge':'post-swap-center'}:
  {edgeFollow:true,placement:'edge-range',edgeModeId:mode.id,edgeModeRevision:mode.revision,edgeModePortfolioFingerprint:mode.portfolioFingerprint,edgeWidth:width,conversionPolicy:'full',strategyVersion:4,distribution:'equal-value',movement:'recenter',targetPolicy:'post-swap-center'};
 const authCallback=activeEqual?{assertActiveModeAuthorized}:{assertEdgeModeAuthorized};
 const prefixNativeFloor=raw(args.nativeWalletLamports)-nativeCarry-maxFee-ata.estimatedRentLamports-sourceSetup.estimatedRentLamports;
 const prefixProtectedWalletBalances=carry?{xRaw:String(walletFloors.X),yRaw:String(walletFloors.Y),nativeLamports:String(prefixNativeFloor>reserve?prefixNativeFloor:reserve)}:null;
 let previewSlot=initial.clock.slot.toNumber(),maxPreviewLoadedDataSize=null;
 async function preview(instructions){
  if(carry&&await args.assertPositionCarryAuthorized()!==true)throw staleSource('The position carry reservation changed during equal-value planning.');
  const plan={kind:'rebalance',fundingMode:'wallet',transactions:[new Transaction().add(...instructions)],signers:[],positionAddress:current.address,pool:descriptor,
   ...authFields,...authCallback,transactionVersion:1,estimatedRentLamports:ata.estimatedRentLamports+sourceSetup.estimatedRentLamports,nativeDebitLamports:0n,
   authorizedWalletXRaw:0n,authorizedWalletYRaw:0n,actualWalletXRaw:0n,actualWalletYRaw:0n,claimsFees:args.compoundFees,
   ...(carry?{positionCarry:ownCarry,authorizedPositionCreditsXRaw:carryX,authorizedPositionCreditsYRaw:carryY,
    protectedWalletBalances:prefixProtectedWalletBalances,assertPositionCarryAuthorized:args.assertPositionCarryAuthorized}:{}),
   expectedSimulationPosition:{address:current.address,owner:text(owner),poolAddress:descriptor.address},
   validateSimulationPosition:account=>recycling?recycling.validatePosition({pool,descriptor,owner,account}):ownedEmpty(pool,descriptor,owner,current,account),previewAccountAddresses:stateAddresses};
  const result=await previewEqualPrefix({connection,owner,config,plan,minContextSlot:previewSlot});
  if(result.loadedAccountsDataSize!==undefined){
   if(!Number.isSafeInteger(result.loadedAccountsDataSize)||result.loadedAccountsDataSize<0||result.loadedAccountsDataSize>64*1024*1024)throw new Error('The actual prefix returned an invalid loaded-account data size.');
   maxPreviewLoadedDataSize=Math.max(maxPreviewLoadedDataSize??0,result.loadedAccountsDataSize);
  }
  previewSlot=result.simulationContext.slot;return result.previewAccounts;
 }
 const postAMap=await preview(prefix),postA=await decodeEqualState({accounts:postAMap,pool,descriptor,owner,current,expectedActiveBin:sourceActiveBin,emptyPosition:!recycling});
 for(const side of['X','Y'])if(postA.atas[side].amount<(carry?walletFloors[side]:ata.baseline[side])+(side==='X'?creditX:creditY))throw new Error('The source withdrawal did not guarantee its own net proceeds.');
 // Internal recycling avoids external transfer taxes whenever those same own
 // assets already fund an equal profile. This is a separately checked ledger kind.
 let retainActive=Boolean(allowRetainedActive&&recycling&&current.fundedBinIds.includes(sourceActiveBin)&&target.fundedBinIds.includes(sourceActiveBin)),retainedFunding=null;
 if(retainActive){try{retainedFunding=funding(postA,descriptor,target,creditX,creditY,false,true,true);}catch(error){if(error.code!=='INSUFFICIENT_BIN_FUNDING')throw error;retainActive=false;}}
 let internalFunding=carry?funding(postA,descriptor,target,creditX,creditY,false):retainActive?retainedFunding:funding(postA,descriptor,target,sourceX,sourceY,true,Boolean(recycling));
 let internal=!carry&&!retainActive&&internalFunding.canFundWithoutSwap,selected=null,afterSwap=postA,afterMap=postAMap,allocation=internalFunding,credits={X:creditX,Y:creditY};
 if(!internal){
  selected=(recycling?chooseEqualRecycleSwap:chooseEqualSwap)({snapshot:postA,descriptor,target:sourceTarget,creditXRaw:creditX,creditYRaw:creditY,swapSlippageBps,executionTargetFor,...(recycling?{retainActive}:{})});
  selectTarget(selected.target,selected.expectedActiveBin);
  let previousCorrectionSample=null;
  for(let attempt=0;attempt<3;attempt++){
   credits={X:creditX,Y:creditY};let swapIx=null;
   if(selected.inputSide){credits[selected.inputSide]-=selected.amountInRaw;credits[selected.inputSide==='X'?'Y':'X']+=selected.minOutRaw;
    swapIx=equalSwapInstruction({pool:postA.pool,descriptor,owner,current,...selected});}
   afterMap=swapIx?await preview([...prefix,swapIx]):postAMap;
   afterSwap=await decodeEqualState({accounts:afterMap,pool,descriptor,owner,current,emptyPosition:!recycling});
   if(retainActive&&afterSwap.state.activeId!==sourceActiveBin){
    // A's zero-slippage active-id guard already passed in this same prefix.
    // A successful own swap can therefore require rebuilding the active share.
    if(selected.inputSide)throw retainedActiveProfileWait(Object.assign(new Error('The retained active share cannot follow the simulated balancing swap price.'),{code:'RETAINED_ACTIVE_SWAP_CROSSING'}));
    throw stale('The active price changed during the retained-liquidity quote.');
   }
   selectTarget(executionTargetFor(afterSwap.state.activeId),afterSwap.state.activeId);
   try{allocation=funding(afterSwap,descriptor,target,credits.X,credits.Y,false,Boolean(recycling),retainActive);}
   catch(error){if(retainActive&&error.code==='INSUFFICIENT_BIN_FUNDING')throw retainedActiveProfileWait(error);throw error;}
   const denominator=allocation.requiredYRaw*(1n<<64n)+allocation.requiredXRaw*price(afterSwap),imbalance=allocation.imbalanceNumerator;
   const correctionSample={inputRaw:selected.amountInRaw,residualNumerator:selected.inputSide==='X'?imbalance*(1n<<64n):-imbalance*price(afterSwap),
    residualDenominator:denominator,activeBin:afterSwap.state.activeId,epoch:afterSwap.clock.epoch.toNumber()};
   if(typeof args.onEqualQuote==='function')args.onEqualQuote({attempt,sourceActiveBin,postSwapActiveBin:afterSwap.state.activeId,inputSide:selected.inputSide,
    inputRaw:selected.amountInRaw,quotedOutputNetRaw:selected.quotedOutputNetRaw,minOutRaw:selected.minOutRaw,swapSlippageBps,creditXRaw:credits.X,creditYRaw:credits.Y,requiredXRaw:allocation.requiredXRaw,requiredYRaw:allocation.requiredYRaw,
    shortfallXRaw:allocation.shortfallXRaw,shortfallYRaw:allocation.shortfallYRaw,imbalanceNumerator:allocation.imbalanceNumerator,canFundWithoutSwap:allocation.canFundWithoutSwap,
    correctionResidualNumerator:correctionSample.residualNumerator,correctionResidualDenominator:correctionSample.residualDenominator});
   if(allocation.canFundWithoutSwap)break;
   if(attempt===2||!selected.inputSide)throw wait('The post-swap assets changed before an equal-value allocation could be verified.');
   const correction=nextEqualSwapInput({current:correctionSample,previous:previousCorrectionSample,
    maximumInputRaw:selected.inputSide==='X'?creditX:creditY});
   previousCorrectionSample=correctionSample;
   const next=correction.inputRaw;
   if(typeof args.onEqualQuote==='function')args.onEqualQuote({phase:'correction',attempt,method:correction.method,inputRaw:next});
   const quote=postA.pool.swapQuote(bn(next),selected.inputSide==='X',bn(0),postA.binArrays,false);
   const {consumed,...bounded}=boundCorrectiveSwapQuote({quote,requestedRaw:next,ownInputRaw:selected.inputSide==='X'?creditX:creditY,
    actualBinArrays:postA.binArrays,swapSlippageBps});
   const nextActive=quotedActiveBin(postA,quote);
   if(retainActive&&nextActive!==sourceActiveBin)throw retainedActiveProfileWait(Object.assign(new Error('The retained active share cannot follow the balancing swap price.'),{code:'RETAINED_ACTIVE_SWAP_CROSSING'}));
   selected={...selected,amountInRaw:consumed,...bounded,binArrays:[...quote.binArraysPubkey],quote,expectedActiveBin:nextActive,target:executionTargetFor(nextActive)};
  }
 }
 const finalActive=afterSwap.state.activeId,finalPrice=price(afterSwap),adds=encodeEqualAdds(allocation.adds);
 if(finalActive<target.minBinId||finalActive>target.maxBinId)throw wait('The swap moved the active price outside the selected rebuild window. Refresh and replan.');
 if(activeShift)assertEqualExecutionTarget({sourceTarget,target,expectedActiveBin:finalActive});
 else if(['recenter','resize'].includes(target.action)&&!(activeEqual?isCenteredActiveEqualRange:isCenteredEdgeRange)({activeBin:finalActive,minBinId:target.minBinId,maxBinId:target.maxBinId,width}))throw wait('The swap moved the active price away from the center of the selected rebuild window. Refresh and replan.');
 const gross=side=>raw(sdk.calculateTransferFeeIncludedAmount(bn(allocation[`required${side}Raw`]),afterSwap.tokens[side].mint,epoch).amount);
 const recycledX=recycling&&!internal&&!retainActive?raw(afterSwap.positionData.totalXAmount):0n,recycledY=recycling&&!internal&&!retainActive?raw(afterSwap.positionData.totalYAmount):0n;
 const grossExternal=(side,recycled)=>raw(sdk.calculateTransferFeeIncludedAmount(bn(allocation[`required${side}Raw`]>recycled?allocation[`required${side}Raw`]-recycled:0n),afterSwap.tokens[side].mint,epoch).amount);
 const predictedGrossX=internal?0n:recycling&&!retainActive?grossExternal('X',recycledX):gross('X'),predictedGrossY=internal?0n:recycling&&!retainActive?grossExternal('Y',recycledY):gross('Y');
 if(!internal&&(predictedGrossX>credits.X||predictedGrossY>credits.Y))throw wait('The equal-value deposit would require unrelated wallet funds.');
 // Caps authorize only this packet's guaranteed proceeds; extra one-unit gross
 // rounding is safe without permitting any pre-existing wallet asset to fund LP.
 const grossX=internal?0n:credits.X,grossY=internal?0n:credits.Y;
 const residualX=internal?net('X',sourceX-allocation.requiredXRaw):0n,residualY=internal?net('Y',sourceY-allocation.requiredYRaw):0n;
 const b=equalNativeInstruction({pool:afterSwap.pool,descriptor,owner,current,activeBin:finalActive,
  minXRaw:residualX,minYRaw:residualY,maxXRaw:grossX,maxYRaw:grossY,claimFees:internal&&args.compoundFees,adds,removes:internal||recycling&&!retainActive?fullRemoves:[],shrinkMode:0});
 if(afterSwap.wrapped.lowerBinId().toNumber()!==current.allocatedMinBinId||afterSwap.wrapped.upperBinId().toNumber()!==current.allocatedMaxBinId)throw stale('The source allocation changed during equal-value planning.');
 if(!internal)b.instruction=appendEqualDepositSourceCoverage({instruction:b.instruction,pool:afterSwap.pool,descriptor,current,snapshot:afterSwap,accounts:afterMap,compoundFees:args.compoundFees,recycling:Boolean(recycling&&!retainActive)}).instruction;
 const setup=await equalBinSetup({connection,pool:afterSwap.pool,descriptor,owner,coverage:b.coverage,accounts:afterMap});
 const retained=current.sdkPosition.positionData.positionBinData.filter(bin=>(!args.compoundFees&&(raw(bin.positionFeeXAmount)>0n||raw(bin.positionFeeYAmount)>0n))||
  (bin.positionRewardAmount??[]).some(value=>raw(value)>0n)).map(bin=>bin.binId);
 const oldWidth=current.allocatedMaxBinId-current.allocatedMinBinId+1,newWidth=Math.max(target.maxBinId,...retained)-Math.min(target.minBinId,...retained)+1;
 if(newWidth>512)throw wait('Historical position fees exceed the supported equal-value allocation span.');
 let positionRent=0n;const extra=Math.max(70,newWidth)-Math.max(70,oldWidth);
 if(extra>0){const [zero,more]=await Promise.all([connection.getMinimumBalanceForRentExemption(0),connection.getMinimumBalanceForRentExemption(extra*sdk.POSITION_BIN_DATA_SIZE)]);positionRent=rent(more)-rent(zero);}
 const instructions=internal?[...ata.instructions,...sourceSetup.instructions,...setup.instructions,b.instruction]:[...prefix];
 let swapIndex=null;if(!internal&&selected?.inputSide){swapIndex=instructions.length;instructions.push(equalSwapInstruction({pool:postA.pool,descriptor,owner,current,...selected}));}
 if(!internal)instructions.push(...setup.instructions,b.instruction);
 const depositIndex=instructions.length-1;
 const estimatedRentLamports=ata.estimatedRentLamports+sourceSetup.estimatedRentLamports+setup.estimatedRentLamports+positionRent;
 if(raw(args.nativeWalletLamports)<reserve+nativeCarry+estimatedRentLamports+maxFee)throw wait('Equal-value allocation rent would breach the protected native SOL reserve.');
 const nativeFloor=raw(args.nativeWalletLamports)-nativeCarry-maxFee-estimatedRentLamports;
 const protectedWalletBalances=carry?Object.freeze({xRaw:String(walletFloors.X),yRaw:String(walletFloors.Y),nativeLamports:String(nativeFloor>reserve?nativeFloor:reserve)}):null;
 if(carry)instructions.push(...buildPositionBalanceGuards({owner,pool:descriptor,protectedWalletBalances}));
 if(ata.close)instructions.push(ata.close);
 const v1LoadedAccountsDataSizeLimit=maxPreviewLoadedDataSize===null?8*1024*1024:
  Math.min(64*1024*1024,Math.max(32768,Math.ceil((maxPreviewLoadedDataSize+262144)/32768)*32768));
 if(guardedBytes(instructions,owner,{...config,loadedAccountsDataSizeLimit:v1LoadedAccountsDataSizeLimit})>4096)throw wait('The selected width and pool bin spacing cannot fit an equal-value rebuild in one transaction. Stop the bot and choose fewer bins.');
 const minX=internal?residualX:withdrawnX,minY=internal?residualY:withdrawnY;
 const ledger={version:1,kind:internal?'internal':retainActive?'retain_active':recycling?'recycle':'external',owner:text(owner),poolAddress:descriptor.address,positionAddress:current.address,sourceMinBinId:sourceMin,sourceMaxBinId:sourceMax,
  withdrawal:{instructionIndex:internal?depositIndex:withdrawalIndex,minXRaw:minX,minYRaw:minY,...(!internal&&recycling?{ranges:recycling.ranges}:{})},
  ...(retainActive?{retainActiveBinId:sourceActiveBin}:!internal&&recycling?{recycle:{minBinId:sourceMin,maxBinId:sourceMax}}:{}),
  swap:swapIndex===null?null:{instructionIndex:swapIndex,inputSide:selected.inputSide,amountInRaw:selected.amountInRaw,minOutRaw:selected.minOutRaw},
  deposit:{instructionIndex:depositIndex,maxXRaw:grossX,maxYRaw:grossY,grossDebitXRaw:grossX,grossDebitYRaw:grossY,capSemantics:'gross'},epoch,
  mints:{X:initial.tokens.X.mint,Y:initial.tokens.Y.mint},instructionDigest:positionCreditInstructionDigest(instructions)};
 if(carry){ledger.positionCarry=ownCarry;ledger.protectedWalletBalances=protectedWalletBalances;
  ledger.walletBaseline={xRaw:String(ata.baseline.X),yRaw:String(ata.baseline.Y),nativeLamports:String(args.nativeWalletLamports)};
  if(nativeCarry){ledger.nativeCarryWrap={transferInstructionIndex:withdrawalIndex-2,syncInstructionIndex:withdrawalIndex-1,amountRaw:String(nativeCarry)};}}
 const budget=internal?{residualXRaw:residualX,residualYRaw:residualY}:positionCreditBudget(ledger),mintFingerprints={X:fingerprint(initial.mintAccounts.X),Y:fingerprint(initial.mintAccounts.Y)};
 const plan={kind:'rebalance',fundingMode:'wallet',transactions:[new Transaction().add(...instructions)],signers:[],positionAddress:current.address,pool:descriptor,...authFields,
  ...(activeEqual?{activeEqual:true,activeAction:target.action,sourceFundedBinIds:[...current.fundedBinIds]}:{edgeEqual:true,edgeAction:target.action}),sourceActiveBin,expectedActiveBin:finalActive,minBinId:target.minBinId,maxBinId:target.maxBinId,fundedBinIds:[...target.fundedBinIds],
  sourceAllocatedMinBinId:current.allocatedMinBinId,sourceAllocatedMaxBinId:current.allocatedMaxBinId,
  sourceFundedMinBinId:current.minBinId,sourceFundedMaxBinId:current.maxBinId,
  finalEqualityPriceQ64Raw:String(finalPrice),activePriceQ64Raw:String(sourcePrice),positionCreditLedger:ledger,swapSlippageBps,transactionVersion:1,v1LoadedAccountsDataSizeLimit,...authCallback,
  estimatedRentLamports,transactionFeeBudgetLamports:maxFee,nativeDebitLamports:0n,authorizedWalletXRaw:0n,authorizedWalletYRaw:0n,actualWalletXRaw:0n,actualWalletYRaw:0n,
  ...(carry?{positionCarry:ownCarry,authorizedPositionCreditsXRaw:carryX,authorizedPositionCreditsYRaw:carryY,protectedWalletBalances,
   assertPositionCarryAuthorized:args.assertPositionCarryAuthorized}:{}),
  claimsFees:args.compoundFees,claimedFeeXRaw:args.compoundFees?feeX:0n,claimedFeeYRaw:args.compoundFees?feeY:0n,grossAvailableXRaw:sourceX+carryX,grossAvailableYRaw:sourceY+carryY,
  grossTargetXRaw:allocation.requiredXRaw,grossTargetYRaw:allocation.requiredYRaw,withdrawnToWalletXRaw:budget.residualXRaw,withdrawnToWalletYRaw:budget.residualYRaw,
  returnedToWallet:{xRaw:String(budget.residualXRaw),yRaw:String(budget.residualYRaw)},side:allocation.netDepositedXRaw&&allocation.netDepositedYRaw?'BOTH':allocation.netDepositedXRaw?'X':'Y',
  externalSwaps:false,allowsCompositionFee:true,nativeSolSide:descriptor.nativeSolSide,usdValuation:valuation??{available:false},
  feeQuoteUsdMicro:valuation?quoteTokenFeesUsdMicro({feeXRaw:feeX,feeYRaw:feeY,valuation}):null,
  solFeeQuoteUsdMicro:valuation?quoteNativeSolFeesUsdMicro({pool:descriptor,feeXRaw:feeX,feeYRaw:feeY,valuation}):null,
  swapDetails:selected?.inputSide?{inputSide:selected.inputSide,inputRaw:selected.amountInRaw,quotedOutputNetRaw:selected.quotedOutputNetRaw,minOutputNetRaw:selected.minOutRaw,swapSlippageBps,priceImpactPct:String(selected.quote.priceImpact),tradingFeeRaw:String(selected.quote.fee),
   tradingFeeAssetSide:selected.quote.feeOnInput===false?(selected.inputSide==='X'?'Y':'X'):selected.inputSide}:null,
  predictedDepositGrossXRaw:predictedGrossX,predictedDepositGrossYRaw:predictedGrossY,
  expectedSimulationPosition:{address:current.address,owner:text(owner),poolAddress:descriptor.address,fundedBinIds:[...target.fundedBinIds]},
  validateSimulationPosition(account){try{const wrapped=assertPositionAccount(pool.program,current.address,equalAccount({[current.address]:account},current.address),descriptor.address,owner),lower=wrapped.lowerBinId().toNumber();
   const shares=wrapped.liquidityShares(),ids=shares.flatMap((share,index)=>share.isZero()?[]:[lower+index]);
   if(retainActive&&shares[sourceActiveBin-lower]?.toString()!==recycling.expectedShares[sourceActiveBin-recycling.lower])return false;
   return JSON.stringify(ids)===JSON.stringify(target.fundedBinIds);}catch{return false;}},
  simulationStateAccounts:stateAddresses,
  async validateSimulationState(accounts,simulationContext){
   proofFreshness.invalidate();
   let actual;try{actual=await decodeEqualState({accounts,pool,descriptor,owner,current,expectedActiveBin:finalActive});}
   catch(error){if(typeof args.onEqualQuote==='function')args.onEqualQuote({phase:'final_state',reason:'decode_failed',message:error.message,stack:error.stack?.split('\n').slice(0,5)});throw error;}
   const note=detail=>{if(typeof args.onEqualQuote==='function')args.onEqualQuote({phase:'final_state',...detail});};
   if(actual.clock.epoch.toNumber()!==epoch||price(actual)!==finalPrice||['X','Y'].some(side=>fingerprint(actual.mintAccounts[side])!==mintFingerprints[side])){note({reason:'mint_epoch_price_changed',epoch:actual.clock.epoch.toString(),expectedEpoch:epoch,mintXMatches:fingerprint(actual.mintAccounts.X)===mintFingerprints.X,mintYMatches:fingerprint(actual.mintAccounts.Y)===mintFingerprints.Y});return false;}
   for(const side of['X','Y']){if(side===descriptor.nativeSolSide){if(actual.atas[side].account!==null){note({reason:'native_not_closed'});return false;}}
    else if(actual.atas[side].amount<(carry?walletFloors[side]:ata.baseline[side])+budget[`residual${side}Raw`]){note({reason:'wallet_baseline',side,amount:actual.atas[side].amount,baseline:carry?walletFloors[side]:ata.baseline[side],residual:budget[`residual${side}Raw`]});return false;}}
   const bins=actual.positionData.positionBinData.filter(bin=>raw(bin.positionLiquidity)>0n).map(bin=>({binId:bin.binId,xRaw:raw(bin.positionXAmount),yRaw:raw(bin.positionYAmount)}));
   try{const proof=assertEqualBinValues({bins,expectedBinIds:target.fundedBinIds,activeBin:finalActive,activePriceQ64:finalPrice});
    proofFreshness.markVerified({slot:simulationContext?.slot,clockSlot:actual.clock.slot.toNumber(),epoch:actual.clock.epoch.toNumber()});
    note({passed:true,maximumDeviationBpsCeil:proof.maximumDeviationBpsCeil,bins});return true;}
   catch(error){proofFreshness.invalidate();note({reason:'unequal_bins',code:error.code,proof:error.proof,bins});throw error;}
  },
  async assertTransferFeeQuoteFresh(){
   if(carry&&await args.assertPositionCarryAuthorized()!==true)throw staleSource('The position carry reservation changed before signing.');
   await proofFreshness.assertFresh(connection);
   if(args.compoundFees){
    let replanReason='fee_quote_expired';
    try{const threshold=raw(config.compoundThresholdUsdMicro??config.compoundThresholdUsdcMicro??10000000n);
     if(threshold<10000000n)throw new Error('The own-SOL fee threshold cannot be below ten dollars.');
     assertUsdValuation(plan.usdValuation,{pool:descriptor,activePriceQ64Raw:String(sourcePrice)});
     if(!shouldClaimNativeSolFees({pool:descriptor,feeXRaw:feeX,feeYRaw:feeY,valuation:plan.usdValuation,thresholdUsdMicro:threshold})){replanReason='fee_threshold_changed';throw new Error('Own SOL fees no longer exceed the compound threshold.');}
    }catch{throw Object.assign(stale('A fresh eligible own-SOL USD fee valuation is required before signing. Refresh and replan.'),{replanReason});}
   }
  },
 };
 assertPositionCreditLedger(plan,{owner,poolAddress:descriptor.address,positionAddress:current.address});return plan;
}
