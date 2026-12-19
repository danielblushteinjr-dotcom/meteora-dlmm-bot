import { assertPositionAccount } from './pool-inspection.mjs';
import { equalAccount } from './equal-edge-state.mjs';
import { isEdgeBinWidth } from './edge-range.mjs';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url),BN=require('bn.js');
const raw=value=>{const string=String(value);if(!/^\d+$/.test(string))throw new Error('Invalid inactive-bin principal.');return BigInt(string);};
const stale=message=>Object.assign(new Error(message),{code:'STALE_PLAN'});

/** Remove stable inactive liquidity while retaining the original active LP share. */
export function planInactiveBinRecycle({snapshot,current,action,compoundFees,targetWidth}){
 if(compoundFees||!['recenter','resize'].includes(action))return null;
 const lower=snapshot.wrapped.lowerBinId().toNumber(),upper=snapshot.wrapped.upperBinId().toNumber(),active=snapshot.state.activeId;
 const ids=current.fundedBinIds;
 if(!Array.isArray(ids)||ids.length<1||ids.some((id,index)=>!Number.isSafeInteger(id)||(index>0&&id<=ids[index-1]))||
  ids[0]!==current.minBinId||ids.at(-1)!==current.maxBinId||lower!==current.allocatedMinBinId||upper!==current.allocatedMaxBinId)throw stale('The inactive recycling source layout changed.');
 const dense=ids.every((id,index)=>id===ids[0]+index);
 if(action==='resize'&&(!isEdgeBinWidth(targetWidth)||ids.length===targetWidth||ids.length<2||!dense))return null;
 if(!dense||ids.length<2)throw stale('The inactive recycling source layout changed.');
 const records=new Map(snapshot.positionData.positionBinData.map(bin=>[bin.binId,bin]));
 const shares=snapshot.wrapped.liquidityShares().map(share=>share.toString());
 let withdrawXRaw=0n,withdrawYRaw=0n;
 for(const id of ids){
  const bin=records.get(id);
  if(!bin||!shares[id-lower]||raw(shares[id-lower])===0n)throw stale('The inactive recycling source shares changed.');
  if(id===active)continue;
  const x=raw(bin.positionXAmount),y=raw(bin.positionYAmount);
  if((id<active&&x!==0n)||(id>active&&y!==0n))throw stale('An inactive source bin has an unexpected two-sided composition.');
  withdrawXRaw+=x;withdrawYRaw+=y;
 }
 const ranges=[];
 if(active<ids[0]||active>ids.at(-1))ranges.push({minBinId:ids[0],maxBinId:ids.at(-1)});
 else{
  if(ids[0]<active)ranges.push({minBinId:ids[0],maxBinId:active-1});
  if(active<ids.at(-1))ranges.push({minBinId:active+1,maxBinId:ids.at(-1)});
 }
 const expectedShares=shares.map((share,index)=>index+lower===active?share:'0');
 return{ranges,withdrawXRaw,withdrawYRaw,lower,upper,activeBin:active,expectedShares,
  validatePosition({pool,descriptor,owner,account}){
   try{
    const wrapped=assertPositionAccount(pool.program,current.address,equalAccount({[current.address]:account},current.address),descriptor.address,owner);
    return wrapped.lowerBinId().toNumber()===lower&&wrapped.upperBinId().toNumber()===upper&&
     JSON.stringify(wrapped.liquidityShares().map(share=>share.toString()))===JSON.stringify(expectedShares);
   }catch{return false;}
  }};
}

/** Derived local quote state after B removes the retained share; never mutates SVM state. */
export function recycleActiveBinAfterWithdrawal({snapshot,activeBin=snapshot.state.activeId,binState=snapshot.activeBin}){
 const lower=snapshot.wrapped.lowerBinId().toNumber(),shares=snapshot.wrapped.liquidityShares();
 const share=activeBin>=lower&&activeBin-lower<shares.length?raw(shares[activeBin-lower]):0n;
 if(share===0n)return binState;
 const supply=raw(binState.liquiditySupply),x=raw(binState.amountX),y=raw(binState.amountY);
 if(supply===0n||share>supply)throw new Error('Retained active liquidity exceeds the actual pool supply.');
 return{...binState,liquiditySupply:new BN(String(supply-share)),amountX:new BN(String(x-x*share/supply)),amountY:new BN(String(y-y*share/supply))};
}
