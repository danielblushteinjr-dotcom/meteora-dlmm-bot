import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keypair, PublicKey } from '@solana/web3.js';
import { planInactiveBinRecycle, recycleActiveBinAfterWithdrawal } from '../src/inactive-bin-recycle.mjs';
const require=createRequire(import.meta.url),sdk=require('@meteora-ag/dlmm'),BN=require('bn.js'),Q=1n<<64n,bn=value=>new BN(String(value));

function fixture(active=10,{minimum=7,count=5}={}){
 const program=sdk.createProgram({}),owner=Keypair.generate().publicKey,poolKey=Keypair.generate().publicKey,position=Keypair.generate().publicKey;
 const zero=type=>typeof type==='string'?type==='pubkey'?PublicKey.default:type==='bool'?false:/^(u|i)(64|128|256)$/.test(type)?bn(0):0
  :type.array?Array.from({length:type.array[1]},()=>zero(type.array[0])):object(type.defined.name);
 const object=name=>Object.fromEntries(program.idl.types.find(type=>type.name===name).type.fields.map(field=>[field.name,zero(field.type)]));
 const maximum=minimum+count-1,raw=object('positionV2');Object.assign(raw,{lbPair:poolKey,owner,lowerBinId:minimum,upperBinId:maximum});
 for(let index=0;index<count;index++)raw.liquidityShares[index]=bn(100n*Q);
 const encode=value=>{const layout=program.coder.accounts.accountLayouts.get('positionV2'),data=Buffer.alloc(65536),size=layout.layout.encode(value,data);
  return Buffer.concat([Buffer.from(layout.discriminator),data.subarray(0,size)]);};
 const account=value=>({owner:program.programId.toBase58(),executable:false,lamports:2000000,data:[encode(value).toString('base64'),'base64']});
 const wrapped=sdk.wrapPosition(program,position,{owner:program.programId,data:encode(raw)});
 const data={owner,positionBinData:Array.from({length:count},(_,index)=>{const id=index+minimum;return{binId:id,positionXAmount:id>active?'100':id===active?'50':'0',
  positionYAmount:id<active?'100':id===active?'50':'0'};})};
 const current={address:position.toBase58(),allocatedMinBinId:minimum,allocatedMaxBinId:maximum,minBinId:minimum,maxBinId:maximum,
  fundedBinIds:Array.from({length:count},(_,index)=>minimum+index),sdkPosition:{positionData:data}};
 const snapshot={wrapped,state:{activeId:active},positionData:data,activeBin:{amountX:bn(1000),amountY:bn(1000),liquiditySupply:bn(2000n*Q)}};
 const pool={pubkey:poolKey,program},descriptor={address:poolKey.toBase58()};
 return{raw,current,snapshot,owner,pool,descriptor,account,args:{snapshot,current,action:'recenter',compoundFees:false}};
}

test('inactive recycling removes exactly one or two stable ranges and excludes active principal from guaranteed credits',()=>{
 const f=fixture(),plan=planInactiveBinRecycle(f.args);
 assert.deepEqual(plan.ranges,[{minBinId:7,maxBinId:9},{minBinId:11,maxBinId:11}]);
 assert.equal(plan.withdrawXRaw,100n);assert.equal(plan.withdrawYRaw,300n);
 assert.deepEqual(plan.expectedShares.slice(0,5),['0','0','0',String(100n*Q),'0']);
 assert(plan.expectedShares.slice(5).every(share=>share==='0'));
 for(const [active,ranges]of[[7,[{minBinId:8,maxBinId:11}]],[11,[{minBinId:7,maxBinId:10}]],[6,[{minBinId:7,maxBinId:11}]],[12,[{minBinId:7,maxBinId:11}]]]){
  const g=fixture(active),result=planInactiveBinRecycle(g.args);assert.deepEqual(result.ranges,ranges);
  if(active<7||active>11)assert(result.expectedShares.every(share=>share==='0'));
 }
 assert.equal(planInactiveBinRecycle({...f.args,compoundFees:true}),null);
 assert.equal(planInactiveBinRecycle({...f.args,action:'resize'}),null);
 assert.equal(planInactiveBinRecycle({...f.args,action:'slide_down'}),null);
});

test('actual IDL remainder proof requires the original active share and zero inactive shares with owner, pool and allocation unchanged',()=>{
 const f=fixture(),plan=planInactiveBinRecycle(f.args);
 for(let index=0;index<5;index++)if(index!==3)f.raw.liquidityShares[index]=bn(0);
 const check=()=>plan.validatePosition({pool:f.pool,descriptor:f.descriptor,owner:f.owner,account:f.account(f.raw)});
 assert.equal(check(),true);
 f.raw.liquidityShares[3]=bn(99n*Q);assert.equal(check(),false);f.raw.liquidityShares[3]=bn(100n*Q);
 f.raw.liquidityShares[0]=bn(1);assert.equal(check(),false);f.raw.liquidityShares[0]=bn(0);
 f.raw.owner=Keypair.generate().publicKey;assert.equal(check(),false);
});

test('dense nineteen-bin positions resize through stable inactive credits while retaining the exact original active share',()=>{
 const minimum=100,count=19,maximum=118;
 for(const active of[105,114,minimum,maximum,minimum-1,maximum+1]){
  const f=fixture(active,{minimum,count}),plan=planInactiveBinRecycle({...f.args,action:'resize',targetWidth:10});
  const expected=[];
  if(minimum<active)expected.push({minBinId:minimum,maxBinId:Math.min(maximum,active-1)});
  if(maximum>active)expected.push({minBinId:Math.max(minimum,active+1),maxBinId:maximum});
  assert.deepEqual(plan.ranges,expected);
  const below=Math.max(0,Math.min(maximum,active-1)-minimum+1);
  const above=Math.max(0,maximum-Math.max(minimum,active+1)+1);
  assert.equal(plan.withdrawXRaw,BigInt(above)*100n);
  assert.equal(plan.withdrawYRaw,BigInt(below)*100n);
  for(let index=0;index<count;index++)if(index+minimum!==active)f.raw.liquidityShares[index]=bn(0);
  assert.equal(plan.validatePosition({pool:f.pool,descriptor:f.descriptor,owner:f.owner,account:f.account(f.raw)}),true);
  if(active>=minimum&&active<=maximum){
   f.raw.liquidityShares[active-minimum]=bn(99n*Q);
   assert.equal(plan.validatePosition({pool:f.pool,descriptor:f.descriptor,owner:f.owner,account:f.account(f.raw)}),false);
  }else assert(plan.expectedShares.every(share=>share==='0'));
 }
});

test('resize optimization stays unavailable for sparse, same-width, single-bin or fee-claim rebuilds',()=>{
 const f=fixture(105,{minimum:100,count:19});
 assert.equal(planInactiveBinRecycle({...f.args,action:'resize',targetWidth:10,compoundFees:true}),null);
 assert.equal(planInactiveBinRecycle({...f.args,action:'resize',targetWidth:19}),null,'unsupported target width is not optimized');
 const same=fixture(105,{minimum:100,count:10});
 assert.equal(planInactiveBinRecycle({...same.args,action:'resize',targetWidth:10}),null);
 const one=fixture(100,{minimum:100,count:1});
 assert.equal(planInactiveBinRecycle({...one.args,action:'resize',targetWidth:10}),null);
 const sparse=fixture(105,{minimum:100,count:19});
 sparse.current.fundedBinIds=sparse.current.fundedBinIds.filter(id=>id!==101);
 sparse.raw.liquidityShares[1]=bn(0);
 const sparseAccount=sparse.account(sparse.raw);
 sparse.snapshot.wrapped=sdk.wrapPosition(sparse.pool.program,new PublicKey(sparse.current.address),{
  owner:sparse.pool.program.programId,data:Buffer.from(sparseAccount.data[0],'base64')});
 assert.equal(planInactiveBinRecycle({...sparse.args,action:'resize',targetWidth:10}),null,'valid sparse source uses the ordinary full-source path');
 const malformed=fixture(105,{minimum:100,count:19});malformed.current.fundedBinIds[1]=100;
 assert.throws(()=>planInactiveBinRecycle({...malformed.args,action:'resize',targetWidth:10}),{code:'STALE_PLAN'});
 const changed=fixture(105,{minimum:100,count:19});changed.current.allocatedMaxBinId++;
 assert.throws(()=>planInactiveBinRecycle({...changed.args,action:'resize',targetWidth:10}),{code:'STALE_PLAN'});
});

test('unexpected two-sided inactive funds and changed source bounds fail before constructing credit',()=>{
 const f=fixture();f.snapshot.positionData.positionBinData[0].positionXAmount='1';
 assert.throws(()=>planInactiveBinRecycle(f.args),{code:'STALE_PLAN'});
 const changed=fixture();changed.current.allocatedMinBinId=6;
 assert.throws(()=>planInactiveBinRecycle(changed.args),{code:'STALE_PLAN'});
});

test('B composition quote subtracts only the retained active share with exact multiply-before-divide math',()=>{
 const f=fixture(),before=f.snapshot.activeBin.amountX.toString(),result=recycleActiveBinAfterWithdrawal({snapshot:f.snapshot});
 assert.equal(result.amountX.toString(),'950');assert.equal(result.amountY.toString(),'950');
 assert.equal(result.liquiditySupply.toString(),String(1900n*Q));assert.equal(f.snapshot.activeBin.amountX.toString(),before);
 const outside=recycleActiveBinAfterWithdrawal({snapshot:f.snapshot,activeBin:12});assert.equal(outside,f.snapshot.activeBin);
 f.snapshot.activeBin.liquiditySupply=bn(1);
 assert.throws(()=>recycleActiveBinAfterWithdrawal({snapshot:f.snapshot}),/exceeds/);
});
