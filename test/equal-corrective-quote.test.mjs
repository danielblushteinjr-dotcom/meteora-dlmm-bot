import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PublicKey } from '@solana/web3.js';
import { boundCorrectiveSwapQuote } from '../src/equal-edge-adapter.mjs';
import { minimumNetSwapOutput } from '../src/swap-slippage.mjs';
const BN=createRequire(import.meta.url)('bn.js'),bn=value=>new BN(String(value));
const address=new PublicKey(new Uint8Array(32).fill(3)),foreign=new PublicKey(new Uint8Array(32).fill(4));
const fixture=(changes={})=>({quote:{consumedInAmount:bn(500000),outAmount:bn(400000),minOutAmount:bn(400000),binArraysPubkey:[address],...changes},
 requestedRaw:500000n,ownInputRaw:900000n,actualBinArrays:[{publicKey:address}],swapSlippageBps:10});

test('corrective zero NET output is a retryable unsigned wait rather than an executable swap',()=>{
 for(const zero of [0n,bn(0),'0'])assert.throws(()=>boundCorrectiveSwapQuote(fixture({outAmount:zero,minOutAmount:zero})),{code:'EQUAL_WAIT'});
});

test('corrective positive NET minima retain the approved ten-basis-point bound including raw-unit rounding',()=>{
 for(const amount of [1n,999n,1000n,1001n,400000n])for(const swapSlippageBps of [0,10]){
  const result=boundCorrectiveSwapQuote({...fixture({outAmount:bn(amount),minOutAmount:bn(amount)}),swapSlippageBps});
  assert.equal(result.consumed,500000n);assert.equal(result.quotedOutputNetRaw,amount);
  assert.equal(result.minOutRaw,minimumNetSwapOutput(amount,swapSlippageBps));assert(result.minOutRaw>0n);
 }
});

test('corrective zero handling does not mask malformed, unequal, over-u64 or unrelated-credit quotes',()=>{
 for(const changes of [
  {outAmount:0,minOutAmount:bn(0)},
  {outAmount:bn(0),minOutAmount:bn(1)},
  {outAmount:bn(1),minOutAmount:bn(0)},
  {outAmount:bn(1n<<64n),minOutAmount:bn(1n<<64n)},
  {outAmount:bn(0),minOutAmount:bn(0),consumedInAmount:bn(0)},
  {outAmount:bn(0),minOutAmount:bn(0),consumedInAmount:bn(500001)},
  {outAmount:bn(0),minOutAmount:bn(0),binArraysPubkey:[foreign]},
 ])assert.throws(()=>boundCorrectiveSwapQuote(fixture(changes)),error=>error.code!=='EQUAL_WAIT');
 assert.throws(()=>boundCorrectiveSwapQuote({...fixture({outAmount:bn(0),minOutAmount:bn(0)}),ownInputRaw:499999n}),error=>error.code!=='EQUAL_WAIT');
 assert.throws(()=>boundCorrectiveSwapQuote({...fixture({outAmount:bn(0),minOutAmount:bn(0)}),swapSlippageBps:11}),error=>error.code!=='EQUAL_WAIT');
});
