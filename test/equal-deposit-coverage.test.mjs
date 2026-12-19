import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey } from '@solana/web3.js';
import { appendEqualDepositSourceCoverage } from '../src/equal-deposit-coverage.mjs';
import { equalNativeInstruction } from '../src/equal-edge-instructions.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';
const require=createRequire(import.meta.url),sdk=require('@meteora-ag/dlmm'),BN=require('bn.js');
const bn=value=>new BN(String(value)),text=value=>value.toBase58();

function fixture({lower=140,upper=279}={}){
 const f=positionCreditFixture(),program=sdk.createProgram({});
 const zero=type=>typeof type==='string'?type==='pubkey'?PublicKey.default:type==='bool'?false:/^(u|i)(64|128|256)$/.test(type)?bn(0):0
  :type.array?Array.from({length:type.array[1]},()=>zero(type.array[0])):object(type.defined.name);
 const object=name=>Object.fromEntries(program.idl.types.find(type=>type.name===name).type.fields.map(field=>[field.name,zero(field.type)]));
 const encode=(name,value)=>{const layout=program.coder.accounts.accountLayouts.get(name),data=Buffer.alloc(65536),size=layout.layout.encode(value,data);
  return Buffer.concat([Buffer.from(layout.discriminator),data.subarray(0,size)]);};
 const rawPosition=object('positionV2');Object.assign(rawPosition,{lbPair:f.pool,owner:f.owner,lowerBinId:lower,upperBinId:upper});
 const extended=Array.from({length:Math.max(0,upper-lower+1-70)},()=>program.coder.types.encode('positionBinData',object('positionBinData')));
 const wrapped=sdk.wrapPosition(program,f.position,{owner:program.programId,data:Buffer.concat([encode('positionV2',rawPosition),...extended])});
 const records=Array.from({length:upper-lower+1},(_,index)=>({binId:lower+index,positionLiquidity:index<6?'100':'0',
  positionFeeXAmount:'0',positionFeeYAmount:'0',positionRewardAmount:['0','0']}));
 const current={address:text(f.position),allocatedMinBinId:lower,allocatedMaxBinId:upper,minBinId:lower,maxBinId:lower+5,
  sdkPosition:{positionData:{owner:f.owner,positionBinData:records}}};
 const pool={pubkey:f.pool,program,lbPair:{reserveX:f.accounts.reserve_x,reserveY:f.accounts.reserve_y,oracle:f.accounts.oracle}};
 const descriptor={...f.plan.pool,nativeSolSide:'Y'},accounts={},arrays=new Map();
 for(let index=sdk.binIdToBinArrayIndex(bn(lower)).toNumber();index<=sdk.binIdToBinArrayIndex(bn(upper)).toNumber();index++){
  const array=object('binArray');Object.assign(array,{index:bn(index),lbPair:f.pool,version:sdk.BIN_ARRAY_DEFAULT_VERSION});
  const key=sdk.deriveBinArray(f.pool,bn(index),program.programId)[0];arrays.set(index,{key,array});
  accounts[text(key)]={owner:program.programId,data:encode('binArray',array)};
 }
 const bitmap=sdk.deriveBinArrayBitmapExtension(f.pool,program.programId)[0],bitmapData=object('binArrayBitmapExtension');bitmapData.lbPair=f.pool;
 accounts[text(bitmap)]={owner:program.programId,data:encode('binArrayBitmapExtension',bitmapData)};
 const add={min_delta_id:-10,max_delta_id:19,x0:bn(100),y0:bn(100),delta_x:bn(0),delta_y:bn(0),bit_flag:0,favor_x_in_active_id:false,padding:Array(16).fill(0)};
 const built=equalNativeInstruction({pool,descriptor,owner:f.owner,current,activeBin:30,maxXRaw:123n,maxYRaw:456n,adds:[add],shrinkMode:0});
 const args=changes=>({instruction:built.instruction,pool,descriptor,current,snapshot:{wrapped},accounts,compoundFees:false,...changes});
 const layout=sdk.IDL.instructions.find(ix=>ix.name==='rebalance_liquidity');
 return{...f,program,pool,descriptor,current,wrapped,records,accounts,arrays,bitmap,built,args,encode,layout};
}

test('adds-only ShrinkBoth receives full actual allocated source arrays across boundaries without changing bytes, caps or target',()=>{
 const f=fixture();f.records.find(bin=>bin.binId===250).positionFeeXAmount='7';
 const before=Buffer.from(f.built.instruction.data),originalKeys=f.built.instruction.keys.map(meta=>({...meta}));
 const result=appendEqualDepositSourceCoverage(f.args());
 assert.deepEqual(result.instruction.data,before);assert.deepEqual(result.instruction.keys.slice(0,originalKeys.length),originalKeys);
 assert.deepEqual(result.instruction.keys.slice(originalKeys.length).map(meta=>text(meta.pubkey)),[text(f.arrays.get(2).key),text(f.arrays.get(3).key)]);
 assert(result.instruction.keys.slice(f.layout.accounts.length).every(meta=>meta.isWritable&&!meta.isSigner));
 assert.equal(result.sourceAllocatedMinBinId,140);assert.equal(result.sourceAllocatedMaxBinId,279);
 const params=f.program.coder.instruction.decode(result.instruction.data).data.params;
 assert.equal(params.removes.length,0);assert.equal(params.adds.length,1);assert.equal(params.shrinkMode,0);
 assert.equal(params.maxDepositXAmount.toString(),'123');assert.equal(params.maxDepositYAmount.toString(),'456');
 assert.equal(params.minWithdrawXAmount.toString(),'0');assert.equal(params.minWithdrawYAmount.toString(),'0');
 assert.equal(params.shouldClaimFee,false);assert.equal(params.maxActiveBinSlippage,0);
 assert.deepEqual(f.built.instruction.keys,originalKeys,'the input instruction remains untouched');
 assert.equal(Object.hasOwn(result,'estimatedRentLamports'),false,'already initialized coverage adds no rent estimate');
});

test('overlapping arrays are not duplicated and existing remaining-account order and mutability stay exact',()=>{
 const overlap=fixture({lower:20,upper:69}),result=appendEqualDepositSourceCoverage(overlap.args());
 assert.deepEqual(result.instruction.keys,overlap.built.instruction.keys);
 const f=fixture();f.built.instruction.keys.push({pubkey:f.arrays.get(2).key,isWritable:true,isSigner:false});
 const extended=appendEqualDepositSourceCoverage(f.args()).instruction;
 assert.deepEqual(extended.keys.slice(f.layout.accounts.length).map(meta=>text(meta.pubkey)),[
  ...f.built.instruction.keys.slice(f.layout.accounts.length).map(meta=>text(meta.pubkey)),text(f.arrays.get(3).key)]);
 for(const mutation of[meta=>{meta.isWritable=false;},meta=>{meta.isSigner=true;}]){
  const bad=fixture();mutation(bad.built.instruction.keys.at(-1));assert.throws(()=>appendEqualDepositSourceCoverage(bad.args()),/writable|unsigned/);
 }
 const duplicate=fixture();duplicate.built.instruction.keys.push({...duplicate.built.instruction.keys.at(-1)});
 assert.throws(()=>appendEqualDepositSourceCoverage(duplicate.args()),/unique/);
});

test('only explicitly blank missing allocated arrays can be skipped; principal, retained fees, rewards or absent records require them',()=>{
 const blank=fixture();blank.accounts[text(blank.arrays.get(3).key)]=null;
 assert.equal(appendEqualDepositSourceCoverage(blank.args()).instruction.keys.length,blank.built.instruction.keys.length+1);
 for(const mutation of[f=>{f.records.find(bin=>bin.binId===250).positionFeeXAmount='1';},
  f=>{f.records.find(bin=>bin.binId===250).positionFeeYAmount='1';},f=>{f.records.find(bin=>bin.binId===250).positionRewardAmount[0]='1';},
  f=>{f.records.find(bin=>bin.binId===250).positionLiquidity='1';},f=>{delete f.records.find(bin=>bin.binId===250).positionRewardAmount;},
  f=>{f.records.splice(f.records.findIndex(bin=>bin.binId===250),1);}]){
  const f=fixture();f.accounts[text(f.arrays.get(3).key)]=null;mutation(f);
  assert.throws(()=>appendEqualDepositSourceCoverage(f.args()),error=>error.code==='EQUAL_WAIT');
 }
 const claimed=fixture();claimed.accounts[text(claimed.arrays.get(3).key)]=null;claimed.records.find(bin=>bin.binId===250).positionFeeXAmount='1';
 assert.doesNotThrow(()=>appendEqualDepositSourceCoverage(claimed.args({compoundFees:true})));
});

test('foreign owners, pools, indexes, source bounds and deposit bindings fail before any account-meta extension',()=>{
 for(const mutation of[f=>{f.accounts[text(f.arrays.get(2).key)].owner=Keypair.generate().publicKey;},
  f=>{f.arrays.get(2).array.lbPair=Keypair.generate().publicKey;f.accounts[text(f.arrays.get(2).key)].data=f.encode('binArray',f.arrays.get(2).array);},
  f=>{f.arrays.get(2).array.index=bn(3);f.accounts[text(f.arrays.get(2).key)].data=f.encode('binArray',f.arrays.get(2).array);},
  f=>{delete f.accounts[text(f.arrays.get(2).key)];},f=>{f.current.allocatedMinBinId=141;},
  f=>{f.built.instruction.keys[f.layout.accounts.findIndex(meta=>meta.name==='lb_pair')].pubkey=Keypair.generate().publicKey;}]){
  const f=fixture();mutation(f);assert.throws(()=>appendEqualDepositSourceCoverage(f.args()));
 }
 const over=fixture();over.current.allocatedMaxBinId=652;
 assert.throws(()=>appendEqualDepositSourceCoverage(over.args({snapshot:{wrapped:{...over.wrapped,lowerBinId:()=>bn(140),upperBinId:()=>bn(652)}}})),/coverage/);
});

test('verified overflow source arrays also supply the selected bitmap without changing the encoded deposit',()=>{
 const f=fixture({lower:36400,upper:36469}),before=Buffer.from(f.built.instruction.data);
 const result=appendEqualDepositSourceCoverage(f.args());
 assert.deepEqual(result.instruction.data,before);
 const meta=result.instruction.keys[f.layout.accounts.findIndex(item=>item.name==='bin_array_bitmap_extension')];
 assert(meta.pubkey.equals(f.bitmap));assert.equal(meta.isWritable,true);assert.equal(meta.isSigner,false);
 f.accounts[text(f.bitmap)].owner=Keypair.generate().publicKey;
 assert.throws(()=>appendEqualDepositSourceCoverage(f.args()),/bitmap/);
});

test('recycle coverage accepts only the full selected remaining-range removal without changing its encoded limits',()=>{
 const f=fixture(),decoded=f.program.coder.instruction.decode(f.built.instruction.data);
 decoded.data.params.removes=[{minBinId:f.current.minBinId,maxBinId:f.current.maxBinId,bps:10000,padding:Array(16).fill(0)}];
 f.built.instruction.data=f.program.coder.instruction.encode(decoded.name,decoded.data);
 const before=Buffer.from(f.built.instruction.data);
 assert.throws(()=>appendEqualDepositSourceCoverage(f.args()),/selected adds.only deposit/);
 const result=appendEqualDepositSourceCoverage(f.args({recycling:true}));assert.deepEqual(result.instruction.data,before);
 decoded.data.params.removes[0].maxBinId++;
 f.built.instruction.data=f.program.coder.instruction.encode(decoded.name,decoded.data);
 assert.throws(()=>appendEqualDepositSourceCoverage(f.args({recycling:true})),/selected adds.only deposit/);
});
