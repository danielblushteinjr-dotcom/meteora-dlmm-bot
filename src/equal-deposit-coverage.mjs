import { createRequire } from 'node:module';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { equalAccount } from './equal-edge-state.mjs';
import { DLMM_PROGRAM_ADDRESS } from './pool-inspection.mjs';
const require=createRequire(import.meta.url),sdk=require('@meteora-ag/dlmm'),BN=require('bn.js');
const bn=value=>new BN(String(value)),text=value=>value?.toBase58?value.toBase58():String(value);
const wait=message=>Object.assign(new Error(message),{code:'EQUAL_WAIT'});
const stale=message=>Object.assign(new Error(message),{code:'STALE_PLAN'});
const raw=value=>{const string=String(value);if(!/^\d+$/.test(string))throw new Error('Invalid historical position amount.');return BigInt(string);};
const field=(object,name)=>Object.entries(object??{}).find(([key])=>key.replaceAll('_','').toLowerCase()===name)?.[1];

/** ShrinkBoth needs old allocated bin data even when the final native call only adds. */
export function appendEqualDepositSourceCoverage({instruction,pool,descriptor,current,snapshot,accounts,compoundFees,recycling=false}){
 const program=pool.program,lower=snapshot.wrapped.lowerBinId().toNumber(),upper=snapshot.wrapped.upperBinId().toNumber();
 if(lower!==current.allocatedMinBinId||upper!==current.allocatedMaxBinId)throw stale('The source allocation changed during equal-value planning.');
 if(!Number.isSafeInteger(lower)||!Number.isSafeInteger(upper)||upper<lower||upper-lower+1>512||typeof compoundFees!=='boolean'||
  text(program.programId)!==DLMM_PROGRAM_ADDRESS||text(pool.pubkey)!==descriptor.address||text(snapshot.wrapped.lbPair())!==descriptor.address||
  text(snapshot.wrapped.owner())!==text(current.sdkPosition.positionData.owner))throw new Error('Historical deposit coverage differs from the verified source position.');
 const decoded=program.coder.instruction.decode(instruction.data),layout=sdk.IDL.instructions.find(ix=>ix.name==='rebalance_liquidity');
 const removes=field(decoded?.data?.params,'removes');
 const validRemoves=Array.isArray(removes)&&(recycling?removes.length===1&&Number(field(removes[0],'minbinid'))===current.minBinId&&
  Number(field(removes[0],'maxbinid'))===current.maxBinId&&Number(field(removes[0],'bps'))===10000:removes.length===0);
 if(!instruction.programId.equals(program.programId)||decoded?.name.replaceAll('_','').toLowerCase()!=='rebalanceliquidity'||!validRemoves||
  text(instruction.keys[layout.accounts.findIndex(meta=>meta.name==='lb_pair')]?.pubkey)!==descriptor.address||
  text(instruction.keys[layout.accounts.findIndex(meta=>meta.name==='position')]?.pubkey)!==current.address)throw new Error('Historical coverage requires the selected adds-only deposit.');
 const records=new Map();
 for(const bin of current.sdkPosition.positionData.positionBinData??[]){
  if(!Number.isSafeInteger(bin.binId)||bin.binId<lower||bin.binId>upper||records.has(bin.binId))throw new Error('Historical position bin coverage is invalid.');
  records.set(bin.binId,bin);
 }
 const verified=[];
 const firstIndex=sdk.binIdToBinArrayIndex(bn(lower)).toNumber(),lastIndex=sdk.binIdToBinArrayIndex(bn(upper)).toNumber();
 for(let arrayIndex=firstIndex;arrayIndex<=lastIndex;arrayIndex++){
  const index=bn(arrayIndex),address=sdk.deriveBinArray(pool.pubkey,index,program.programId)[0],account=equalAccount(accounts,address,true);
  if(account===null){
   const [minimum,maximum]=sdk.getBinArrayLowerUpperBinId(index);
   for(let id=Math.max(lower,minimum.toNumber());id<=Math.min(upper,maximum.toNumber());id++){
    const bin=records.get(id);
    if(!bin||!Array.isArray(bin.positionRewardAmount)||raw(bin.positionLiquidity)>0n||(!compoundFees&&(raw(bin.positionFeeXAmount)>0n||raw(bin.positionFeeYAmount)>0n))||
     [...bin.positionRewardAmount].some(amount=>raw(amount)>0n))throw wait('A required historical liquidity, fee, or reward bin array is unavailable.');
   }
   continue;
  }
  if(text(account.owner)!==DLMM_PROGRAM_ADDRESS)throw new Error('A historical bin array has another program owner.');
  const data=sdk.decodeAccount(program,'binArray',account.data);
  if(text(data.lbPair)!==descriptor.address||!data.index.eq(index)||!sdk.deriveBinArray(pool.pubkey,data.index,program.programId)[0].equals(address)){
   throw new Error('A historical bin array differs from its selected pool and derived index.');
  }
  verified.push({pubkey:address,isSigner:false,isWritable:true,index});
 }
 const keys=instruction.keys.map(meta=>({...meta})),seen=new Set();
 for(const meta of keys.slice(layout.accounts.length)){
  const address=text(meta.pubkey);
  if(seen.has(address)||meta.isSigner||meta.isWritable!==true)throw new Error('Deposit bin-array accounts must be unique, writable, and unsigned.');
  seen.add(address);
 }
 for(const meta of verified)if(!seen.has(text(meta.pubkey))){keys.push({pubkey:meta.pubkey,isSigner:false,isWritable:true});seen.add(text(meta.pubkey));}
 if(verified.some(meta=>sdk.isOverflowDefaultBinArrayBitmap(meta.index))){
  const bitmap=sdk.deriveBinArrayBitmapExtension(pool.pubkey,program.programId)[0],account=equalAccount(accounts,bitmap);
  if(text(account.owner)!==DLMM_PROGRAM_ADDRESS||text(sdk.decodeAccount(program,'binArrayBitmapExtension',account.data).lbPair)!==descriptor.address){
   throw new Error('Historical overflow coverage requires the verified selected-pool bitmap.');
  }
  const offset=layout.accounts.findIndex(meta=>meta.name==='bin_array_bitmap_extension');
  keys[offset]={pubkey:bitmap,isSigner:false,isWritable:true};
 }
 return {instruction:new TransactionInstruction({programId:instruction.programId,data:Buffer.from(instruction.data),keys}),
  sourceAllocatedMinBinId:lower,sourceAllocatedMaxBinId:upper};
}
