import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, AddressLookupTableAccount } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, NATIVE_MINT, getAssociatedTokenAddressSync, createCloseAccountInstruction } from '@solana/spl-token';
import { positionCreditInstructionDigest } from '../../src/position-credit-ledger.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor'), coder = new BorshInstructionCoder(sdk.IDL);
const key = () => Keypair.generate().publicKey, bn = value => new BN(String(value));
const borsh = value => typeof value === 'bigint' ? bn(value) : Array.isArray(value) ? value.map(borsh)
  : value && typeof value === 'object' && !BN.isBN(value) && !(value instanceof PublicKey) && !Buffer.isBuffer(value)
    ? Object.fromEntries(Object.entries(value).map(([key,value])=>[key,borsh(value)])) : value;

export function positionCreditFixture() {
  const wallet = Keypair.generate(), owner = wallet.publicKey, pool = key(), position = key(), mintX = key(), mintY = NATIVE_MINT;
  const program = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
  const ataX = getAssociatedTokenAddressSync(mintX,owner), ataY = getAssociatedTokenAddressSync(mintY,owner);
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')],program);
  const accounts = {position,lb_pair:pool,bin_array_bitmap_extension:program,user_token_x:ataX,user_token_y:ataY,
    reserve_x:sdk.deriveReserve(mintX,pool,program)[0],reserve_y:sdk.deriveReserve(mintY,pool,program)[0],
    token_x_mint:mintX,token_y_mint:mintY,owner,rent_payer:owner,token_x_program:TOKEN_PROGRAM_ID,token_y_program:TOKEN_PROGRAM_ID,
    memo_program:sdk.MEMO_PROGRAM_ID,system_program:SystemProgram.programId,event_authority:eventAuthority,program,user:owner,
    user_token_in:ataX,user_token_out:ataY,oracle:sdk.deriveOracle(pool,program)[0],host_fee_in:program};
  const encode = (name,data,changes={}) => {
    const values={...accounts,...changes},layout=sdk.IDL.instructions.find(ix=>ix.name===name);
    return new TransactionInstruction({programId:program,data:coder.encode(name,borsh(data)),keys:layout.accounts.map(meta=>({
      pubkey:values[meta.name],isSigner:meta.signer===true,isWritable:meta.writable===true&&!(meta.optional&&values[meta.name].equals(program))}))});
  };
  const params = {active_id:10,max_active_bin_slippage:0,should_claim_fee:false,should_claim_reward:false,
    min_withdraw_x_amount:bn(1000),max_deposit_x_amount:bn(0),min_withdraw_y_amount:bn(1000),max_deposit_y_amount:bn(0),
    shrink_mode:3,padding:Array(31).fill(0),removes:[{min_bin_id:7,max_bin_id:11,bps:10000,padding:Array(16).fill(0)}],adds:[]};
  const add = {min_delta_id:-2,max_delta_id:2,x0:bn(200),y0:bn(200),delta_x:bn(0),delta_y:bn(0),bit_flag:0,
    favor_x_in_active_id:true,padding:Array(16).fill(0)};
  const depositParams = {...params,min_withdraw_x_amount:bn(0),min_withdraw_y_amount:bn(0),max_deposit_x_amount:bn(500),
    max_deposit_y_amount:bn(1400),removes:[],adds:[add]};
  const source = [encode('rebalance_liquidity',{params,remaining_accounts_info:{slices:[]}}),
    encode('swap2',{amount_in:bn(500),min_amount_out:bn(400),remaining_accounts_info:{slices:[]}}),
    encode('rebalance_liquidity',{params:depositParams,remaining_accounts_info:{slices:[]}}),
    createCloseAccountInstruction(ataY,owner,owner)];
  const fundedBinIds=[8,9,10,11,12];
  const plan={kind:'rebalance',fundingMode:'wallet',edgeFollow:true,placement:'edge-range',edgeEqual:true,strategyVersion:4,targetPolicy:'post-swap-center',
    edgeModeId:randomUUID(),edgeModeRevision:1,edgeModePortfolioFingerprint:'a'.repeat(64),
    distribution:'equal-value',movement:'recenter',edgeAction:'resize',edgeWidth:5,width:5,conversionPolicy:'full',
    sourceActiveBin:10,expectedActiveBin:10,minBinId:8,maxBinId:12,fundedBinIds,positionAddress:position.toBase58(),
    pool:{address:pool.toBase58(),tokenX:mintX.toBase58(),tokenY:mintY.toBase58(),decimalsX:9,decimalsY:9,
      programX:TOKEN_PROGRAM_ID.toBase58(),programY:TOKEN_PROGRAM_ID.toBase58(),symbolX:'X',symbolY:'SOL'},
    transactions:[new Transaction().add(...source)],signers:[],externalSwaps:false,claimsFees:false,
    authorizedWalletXRaw:0n,authorizedWalletYRaw:0n,actualWalletXRaw:0n,actualWalletYRaw:0n,nativeDebitLamports:0n,
    expectedSimulationPosition:{address:position.toBase58(),owner:owner.toBase58(),poolAddress:pool.toBase58(),fundedBinIds},
    validateSimulationPosition:()=>true,simulationStateAccounts:[pool.toBase58(),ataX.toBase58(),ataY.toBase58()],validateSimulationState:()=>true,
    assertEdgeModeAuthorized:()=>true,
    positionCreditLedger:{version:1,owner:owner.toBase58(),poolAddress:pool.toBase58(),positionAddress:position.toBase58(),sourceMinBinId:7,sourceMaxBinId:11,
      withdrawal:{instructionIndex:0,minXRaw:1000n,minYRaw:1000n},swap:{instructionIndex:1,inputSide:'X',amountInRaw:500n,minOutRaw:400n},
      deposit:{instructionIndex:2,maxXRaw:500n,maxYRaw:1400n,grossDebitXRaw:500n,grossDebitYRaw:1400n,capSemantics:'gross'}}};
  const refreshDigest = () => {plan.positionCreditLedger.instructionDigest=positionCreditInstructionDigest(plan.transactions[0].instructions);};
  refreshDigest();
  const lookupAddresses=[...new Map(source.flatMap(ix=>[ix.programId,...ix.keys.filter(k=>!k.isSigner).map(k=>k.pubkey)])
    .map(address=>[address.toBase58(),address])).values()].filter(address=>!address.equals(owner));
  plan.addressLookupTables=[new AddressLookupTableAccount({key:key(),state:{deactivationSlot:(1n<<64n)-1n,lastExtendedSlot:1,
    lastExtendedSlotStartIndex:0,authority:undefined,addresses:lookupAddresses}})];
  return {plan,wallet,owner,pool,position,mintX,mintY,ataX,ataY,program,accounts,params,depositParams,add,encode,refreshDigest,
    context:{owner:owner.toBase58(),poolAddress:pool.toBase58(),positionAddress:position.toBase58()}};
}
