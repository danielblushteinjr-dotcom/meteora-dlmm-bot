import { createRequire } from 'node:module';
import { PublicKey, TransactionInstruction, SystemProgram } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync,
  unpackAccount, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { associatedTokenAccountSize } from './transfer-fees.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';
import { layoutSize } from './edge-native-stage.mjs';
import { equalAccount } from './equal-edge-state.mjs';
import { equalRentExemption } from './equal-rent-cache.mjs';
const require=createRequire(import.meta.url),sdk=require('@meteora-ag/dlmm'),BN=require('bn.js');
const {BorshInstructionCoder}=require('@coral-xyz/anchor'),coder=new BorshInstructionCoder(sdk.IDL);
const bn=value=>new BN(String(value)),key=value=>value instanceof PublicKey?value:new PublicKey(value),text=value=>value?.toBase58?value.toBase58():String(value);
const rentAmount=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Equal-mode rent quote is unsafe.');return BigInt(value);};
const accountLayouts=new WeakMap();
export const encodeEqualInstruction=(programId,name,data,accounts,remaining=[])=>{
 const layout=sdk.IDL.instructions.find(item=>item.name===name);
 if(!layout)throw new Error('The pinned equal-mode instruction is unavailable.');
 return new TransactionInstruction({programId,data:coder.encode(name,data),keys:[...layout.accounts.map(meta=>{
  const pubkey=accounts[meta.name];if(!pubkey)throw new Error(`Equal-mode instruction is missing ${meta.name}.`);
  return {pubkey:key(pubkey),isSigner:!!meta.signer,isWritable:!!meta.writable&&!(meta.optional&&key(pubkey).equals(programId))};}),
  ...remaining.map(pubkey=>({pubkey:key(pubkey),isSigner:false,isWritable:true}))]});
};
export function equalInstructionAccounts({pool,descriptor,owner,current}){
 const program=pool.program.programId,binding=JSON.stringify([text(owner),current.address,descriptor.address,text(program),
  descriptor.tokenX,descriptor.tokenY,descriptor.programX,descriptor.programY,text(pool.pubkey),
  text(pool.lbPair.reserveX),text(pool.lbPair.reserveY),text(pool.lbPair.oracle),text(pool.binArrayBitmapExtension?.publicKey??program)]);
 let layouts=accountLayouts.get(pool.program);
 if(!layouts){layouts=new Map();accountLayouts.set(pool.program,layouts);}
 const cached=layouts.get(binding);if(cached)return {...cached};
 const atas=Object.fromEntries(['X','Y'].map(side=>[side,getAssociatedTokenAddressSync(key(descriptor[`token${side}`]),key(owner),false,key(descriptor[`program${side}`]))]));
 const accounts={position:key(current.address),lb_pair:pool.pubkey,bin_array_bitmap_extension:pool.binArrayBitmapExtension?.publicKey??program,
  user_token_x:atas.X,user_token_y:atas.Y,reserve_x:pool.lbPair.reserveX,reserve_y:pool.lbPair.reserveY,
  token_x_mint:key(descriptor.tokenX),token_y_mint:key(descriptor.tokenY),owner:key(owner),rent_payer:key(owner),sender:key(owner),user:key(owner),funder:key(owner),
  token_x_program:key(descriptor.programX),token_y_program:key(descriptor.programY),memo_program:sdk.MEMO_PROGRAM_ID,system_program:SystemProgram.programId,
  event_authority:PublicKey.findProgramAddressSync([Buffer.from('__event_authority')],program)[0],program,oracle:pool.lbPair.oracle,host_fee_in:program};
 if(layouts.size>=64)layouts.delete(layouts.keys().next().value);
 layouts.set(binding,Object.freeze(accounts));return {...accounts};
}
export function equalNativeInstruction({pool,descriptor,owner,current,activeBin,minXRaw=0n,minYRaw=0n,maxXRaw=0n,maxYRaw=0n,claimFees=false,adds=[],removes=[],shrinkMode=3}){
 const coverage=sdk.getRebalanceBinArrayIndexesAndBitmapCoverage(adds.map(add=>({minDeltaId:add.min_delta_id,maxDeltaId:add.max_delta_id})),
  removes.map(remove=>({minBinId:remove.min_bin_id,maxBinId:remove.max_bin_id})),activeBin,pool.pubkey,pool.program.programId);
 const arrays=coverage.binArrayIndexes.map(index=>sdk.deriveBinArray(pool.pubkey,index,pool.program.programId)[0]);
 const accounts={...equalInstructionAccounts({pool,descriptor,owner,current}),bin_array_bitmap_extension:coverage.binArrayBitmap};
 const params={active_id:activeBin,max_active_bin_slippage:0,should_claim_fee:claimFees,should_claim_reward:false,
  min_withdraw_x_amount:bn(minXRaw),max_deposit_x_amount:bn(maxXRaw),min_withdraw_y_amount:bn(minYRaw),max_deposit_y_amount:bn(maxYRaw),
  shrink_mode:shrinkMode,padding:Array(31).fill(0),adds,removes};
 return {instruction:encodeEqualInstruction(pool.program.programId,'rebalance_liquidity',{params,remaining_accounts_info:{slices:[]}},accounts,arrays),coverage,arrays};
}
export function encodeEqualAdds(adds){return adds.map(add=>{
 const encoded=sdk.buildBitFlagAndNegateStrategyParameters(bn(add.x0),bn(add.y0),bn(add.deltaX),bn(add.deltaY));
 return {min_delta_id:add.minDeltaId,max_delta_id:add.maxDeltaId,x0:encoded.x0,y0:encoded.y0,delta_x:encoded.deltaX,delta_y:encoded.deltaY,
  bit_flag:encoded.bitFlag,favor_x_in_active_id:add.favorXInActiveBin,padding:Array(16).fill(0)};
});}
export function equalSwapInstruction({pool,descriptor,owner,current,inputSide,amountInRaw,minOutRaw,binArrays}){
 if(!['X','Y'].includes(inputSide))throw new Error('Equal-mode swap input must be X or Y.');
 const accounts=equalInstructionAccounts({pool,descriptor,owner,current});
 accounts.user_token_in=accounts[inputSide==='X'?'user_token_x':'user_token_y'];accounts.user_token_out=accounts[inputSide==='X'?'user_token_y':'user_token_x'];
 return encodeEqualInstruction(pool.program.programId,'swap2',{amount_in:bn(amountInRaw),min_amount_out:bn(minOutRaw),remaining_accounts_info:{slices:[]}},accounts,binArrays);
}
export async function equalAtaSetup({connection,pool,descriptor,owner,accountSnapshot}){
 const addresses=['X','Y'].map(side=>getAssociatedTokenAddressSync(key(descriptor[`token${side}`]),key(owner),false,key(descriptor[`program${side}`])));
 const accounts=accountSnapshot?addresses.map(address=>equalAccount(accountSnapshot,address,true)):await connection.getMultipleAccountsInfo(addresses,'confirmed');
 if(!Array.isArray(accounts)||accounts.length!==2||[...accounts].some(account=>account===undefined))throw new Error('Equal-mode receiving accounts are incomplete.');
 const instructions=[],baseline={},rents=new Map();let estimatedRentLamports=0n;
 for(const [index,side]of['X','Y'].entries()){
  const program=key(descriptor[`program${side}`]),mint=key(descriptor[`token${side}`]);
  if(accounts[index]===null){baseline[side]=0n;instructions.push(createAssociatedTokenAccountIdempotentInstruction(key(owner),addresses[index],key(owner),mint,program));
   const size=associatedTokenAccountSize(pool[`token${side}`].mint,program);if(!rents.has(size))rents.set(size,rentAmount(await equalRentExemption(connection,size)));estimatedRentLamports+=rents.get(size);
  }else{const parsed=unpackAccount(addresses[index],accounts[index],program);if(!parsed.owner.equals(key(owner))||!parsed.mint.equals(mint))throw new Error('Equal-mode receiving account belongs to another wallet or mint.');assertPublicTokenAccountExtensions(parsed);baseline[side]=parsed.amount;}
 }
 if(descriptor.nativeSolSide&&baseline[descriptor.nativeSolSide]!==0n)throw new Error('Unwrap existing wrapped SOL before equal-value management.');
 return {instructions,baseline,addresses,estimatedRentLamports,close:descriptor.nativeSolSide?createCloseAccountInstruction(addresses[descriptor.nativeSolSide==='X'?0:1],key(owner),key(owner),[],TOKEN_PROGRAM_ID):null};
}
export async function equalBinSetup({connection,pool,descriptor,owner,coverage,accounts}){
 const instructions=[];let estimatedRentLamports=0n;
 for(const index of coverage.binArrayIndexes){const address=sdk.deriveBinArray(pool.pubkey,index,pool.program.programId)[0];
  if(equalAccount(accounts,address,true)!==null)continue;
  estimatedRentLamports+=rentAmount(await equalRentExemption(connection,layoutSize('BinArray')));
  instructions.push(encodeEqualInstruction(pool.program.programId,'initialize_bin_array',{index},
   {lb_pair:pool.pubkey,bin_array:address,funder:key(owner),system_program:SystemProgram.programId}));
 }
 if(!coverage.binArrayBitmap.equals(pool.program.programId)&&equalAccount(accounts,coverage.binArrayBitmap,true)===null){
  estimatedRentLamports+=rentAmount(await equalRentExemption(connection,layoutSize('BinArrayBitmapExtension')));
  instructions.unshift(encodeEqualInstruction(pool.program.programId,'initialize_bin_array_bitmap_extension',{},
   {lb_pair:pool.pubkey,bin_array_bitmap_extension:coverage.binArrayBitmap,funder:key(owner),system_program:SystemProgram.programId,rent:new PublicKey('SysvarRent111111111111111111111111111111111')}));
 }
 return {instructions,estimatedRentLamports};
}
