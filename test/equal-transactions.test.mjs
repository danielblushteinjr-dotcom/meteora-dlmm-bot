import assert from 'node:assert/strict';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey,VersionedTransaction, SendTransactionError, SystemInstruction, SystemProgram } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { createTransactionExecutor, UncertainTransactionError } from '../src/transactions.mjs';
import { RpcRateLimitError, RpcUnavailableError } from '../src/rpc.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';
import { positionCarryFixture } from './support/position-carry-fixture.mjs';
import { decodeV1Transaction } from '../src/v1-transaction.mjs';
import { activeShiftCreditFixture } from './support/active-shift-credit-fixture.mjs';
import { activeRecycleCreditFixture, activeRecycleCarryFixture } from './support/active-recycle-credit-fixture.mjs';
import { activeCompatibleCreditFixture } from './support/active-compatible-credit-fixture.mjs';

function harness(options={}) {
  const f=options.activeCompatible ? activeCompatibleCreditFixture(options.activeCompatible)
    : options.activeRecycleCarry ? activeRecycleCarryFixture({ compound: options.compound ?? false })
    : options.activeRecycle ? activeRecycleCreditFixture({ direction: options.direction ?? 'up', compound: options.compound ?? false })
    : options.activeShift ? activeShiftCreditFixture({ direction: options.direction ?? 'up', compound: options.compound ?? false })
    : options.carry ? positionCarryFixture() : positionCreditFixture(),calls={simulations:0,prepared:[],confirmed:[],sends:[],sendOptions:[],proofs:0,balances:0,confirmations:0};
  if (options.active) {
    const modeId = f.plan.edgeModeId;
    for (const field of ['edgeEqual','edgeFollow','edgeModeId','edgeModeRevision','edgeModePortfolioFingerprint','edgeWidth','edgeAction','conversionPolicy','assertEdgeModeAuthorized']) delete f.plan[field];
    Object.assign(f.plan, { activeEqual: true, activeFollow: true, placement: 'active-range', activeModeId: modeId,
      activeModeRevision: 2, activeModePortfolioFingerprint: 'a'.repeat(64), activeWidth: 5, activeAction: 'resize',
      activeConversionPolicy: 'full', strategyVersion: 5, sourceFundedMinBinId: 7, sourceFundedMaxBinId: 12,
      sourceFundedBinIds: [7,8,9,10,11,12], assertActiveModeAuthorized: () => true });
    f.plan.positionCreditLedger.sourceMaxBinId = 12;
    f.plan.transactions[0].instructions[0] = f.encode('rebalance_liquidity', { params: { ...f.params,
      removes: [{ ...f.params.removes[0], max_bin_id: 12 }] }, remaining_accounts_info: { slices: [] } });
    f.refreshDigest();
  }
  const connection={
    async getLatestBlockhash(){return{blockhash:PublicKey.default.toBase58(),lastValidBlockHeight:100};},
    async getBalance(){calls.balances++;options.beforeBalance?.(f,calls);return typeof options.balance === 'function' ? options.balance(calls.balances) : options.balance ?? 2000000000;},
    async getFeeForMessage(){return{value:55000};},
    async simulateTransaction(transaction,config){
      calls.simulations++;
      const accounts=config.accounts.addresses.map(address=>address===f.owner.toBase58()?{lamports:options.nativePostBalance ?? 1999945000}:null);
      if(options.sparse)delete accounts[accounts.length-1];
      return{context:options.context??{slot:100},value:{err:null,accounts}};
    },
    async sendRawTransaction(bytes,config){calls.sends.push(bytes);calls.sendOptions.push(config);return bs58.encode(f.plan.transactionVersion === 1 ? decodeV1Transaction(bytes).signatures[0] : VersionedTransaction.deserialize(bytes).signatures[0]);},
    async getSignatureStatuses(){calls.confirmations++;return{value:[{err:null,confirmationStatus:'confirmed',slot:100}]};},
  };
  f.plan.validateSimulationState=(map,context)=>{
    calls.proofs++;assert.equal(context.slot,100);
    assert.deepEqual(Object.keys(map),[f.owner.toBase58(),f.position.toBase58(),...f.plan.simulationStateAccounts]);
    return options.proofResult??true;
  };
  const executor=createTransactionExecutor({connection,owner:f.owner,wallet:f.wallet,live:options.live??false, config: options.config,
    onPrepared:async receipt=>{calls.prepared.push(receipt);options.onPrepared?.(f);},
    onConfirmed:async receipt=>{calls.confirmed.push(receipt);await options.onConfirmed?.(f,receipt);}});
  return{...f,calls,connection,executor};
}

function rawPreflightSender(h, outcome) {
  h.calls.rpcSends=[];
  h.connection._rpcRequest=async(method,args)=>{
    h.calls.rpcSends.push({method,args});
    return typeof outcome==='function'?await outcome(method,args):outcome;
  };
}

function v1Harness(options = {}) {
  const h = harness({ live: true, ...options });
  h.plan.transactionVersion = 1;
  h.plan.v1LoadedAccountsDataSizeLimit = 2097152;
  delete h.plan.addressLookupTables;
  return h;
}

function tracked(h) {
  const usedXRaw = String(h.plan.authorizedPositionCreditsXRaw ?? 0n), usedYRaw = String(h.plan.authorizedPositionCreditsYRaw ?? 0n);
  h.plan.positionResidualTracking = true;
  h.plan.positionResidualIntent = { version: 1, owner: h.owner.toBase58(), pool: h.plan.pool,
    positionAddress: h.position.toBase58(), stateRevision: 4, creditXRaw: usedXRaw, creditYRaw: usedYRaw, usedXRaw, usedYRaw };
  return h;
}

test('Active v7 Spot/recycle execution binds its exact non-equality policy, retained operation and residual message hash', async () => {
  for (const compound of [false, true]) {
    const h = tracked(v1Harness({ activeRecycle: true, compound, config: { minReserveLamports: 50_000_000n } }));
    await h.executor.execute(h.plan);
    assert.equal(h.calls.sends.length, 1); assert.equal(h.calls.proofs, 1);
    const receipt = h.calls.prepared[0], wire = decodeV1Transaction(h.calls.sends[0]);
    assert.equal(receipt.activeRecycle, true); assert.equal(receipt.activeEqual, undefined); assert.equal(receipt.edgeEqual, undefined);
    assert.equal(receipt.strategyVersion, 7); assert.equal(receipt.distribution, 'spot'); assert.equal(receipt.feeDistribution, 'spot');
    assert.equal(receipt.activeAction, compound ? 'compound_spot' : 'recycle_up');
    assert.equal(receipt.outgoingBinId, compound ? null : 7); assert.equal(receipt.newBinId, compound ? null : 12);
    assert.equal(receipt.positionResidualCapture.messageHash, createHash('sha256').update(wire.message.serialize()).digest('hex'));
  }
});

test('Active v8 executor binds no-swap fee policy and captures claim-only or partially deferred proceeds in the exact signed message', async () => {
  for (const options of [{}, { claimOnly: true }, { onlyY: true }, { action: 'reinvest_spot', carry: true }]) {
    const h = tracked(v1Harness({ activeCompatible: options, config: { minReserveLamports: 50_000_000n } }));
    await h.executor.execute(h.plan);
    assert.equal(h.calls.sends.length, 1); assert.equal(h.calls.proofs, 1);
    const receipt = h.calls.prepared[0], wire = decodeV1Transaction(h.calls.sends[0]);
    assert.equal(receipt.strategyVersion, 8); assert.equal(receipt.feeReinvestmentPolicy, 'no-swap-compatible');
    assert.equal(receipt.combinedFeeThresholdUsdMicro, '20000000'); assert.equal(receipt.feeClaimOnly, options.claimOnly ?? false);
    assert.deepEqual(receipt.feeDepositBinIds, h.plan.feeDepositBinIds);
    assert.equal(receipt.positionResidualCapture.messageHash, createHash('sha256').update(wire.message.serialize()).digest('hex'));
  }
});

test('Active v8 executor never sends a fee swap or a rotation that consumes deferred credit', async () => {
  const untracked = v1Harness({ activeCompatible: {} });
  await assert.rejects(untracked.executor.execute(untracked.plan), { code: 'POSITION_RESIDUAL_INVALID' }); assert.equal(untracked.calls.sends.length, 0);
  const swap = tracked(v1Harness({ activeCompatible: {} })); swap.plan.positionCreditLedger.swap = { instructionIndex: 1 };
  await assert.rejects(swap.executor.execute(swap.plan), { code: 'POSITION_CREDIT_LEDGER_INVALID' }); assert.equal(swap.calls.sends.length, 0);
  const rotation = tracked(v1Harness({ activeCompatible: { action: 'recycle_up' } }));
  rotation.plan.positionResidualIntent.creditXRaw = '100'; rotation.plan.positionResidualIntent.usedXRaw = '100';
  await assert.rejects(rotation.executor.execute(rotation.plan), { code: 'POSITION_RESIDUAL_INVALID' }); assert.equal(rotation.calls.sends.length, 0);
});

test('unsigned v8 previews require no durable capture when no carry is requested, while present carry still requires its certificate', async () => {
  const preview = v1Harness({ live: false, activeCompatible: {} });
  const results = await preview.executor.execute(preview.plan);
  assert.equal(results.status, 'dry-run'); assert.equal(preview.calls.sends.length, 0); assert.equal(preview.calls.prepared.length, 0);
  assert.equal(results.transactions[0].positionResidualCapture, undefined);
  const uncertifiedCarry = v1Harness({ live: false, activeCompatible: { action: 'reinvest_spot', carry: true } });
  await assert.rejects(uncertifiedCarry.executor.execute(uncertifiedCarry.plan), { code: 'POSITION_RESIDUAL_INVALID' });
  assert.equal(uncertifiedCarry.calls.sends.length, 0);
});

test('Active v7 never submits a failed retained-state proof, changed mode or altered signed withdrawal', async () => {
  const failed = v1Harness({ activeRecycle: true, proofResult: false });
  await assert.rejects(failed.executor.execute(failed.plan), { code: 'SIMULATION_STATE_MISMATCH' });
  assert.equal(failed.calls.sends.length, 0); assert.equal(failed.calls.prepared.length, 0);
  const off = v1Harness({ activeRecycle: true }); off.plan.assertActiveModeAuthorized = () => false;
  await assert.rejects(off.executor.execute(off.plan), { code: 'ACTIVE_MODE_CHANGED' }); assert.equal(off.calls.sends.length, 0);
  const changed = v1Harness({ activeRecycle: true }); changed.withdrawal.removes[0].max_bin_id = 8; changed.rebuild();
  await assert.rejects(changed.executor.execute(changed.plan), { code: 'POSITION_CREDIT_LEDGER_INVALID' }); assert.equal(changed.calls.sends.length, 0);
});

test('Active v7 carry execution revalidates own credit and records only the exact consumed amounts', async () => {
  const h = tracked(v1Harness({ activeRecycleCarry: true, config: { minReserveLamports: 50_000_000n } }));
  let authorized = 0; h.plan.assertPositionCarryAuthorized = async () => { authorized++; return true; };
  await h.executor.execute(h.plan);
  assert.equal(authorized, 3); assert.equal(h.calls.sends.length, 1);
  assert.equal(h.calls.prepared[0].positionResidualCapture.usedXRaw, '100');
  assert.equal(h.calls.prepared[0].positionResidualCapture.usedYRaw, '200');
  const revoked = tracked(v1Harness({ activeRecycleCarry: true }));
  revoked.plan.assertPositionCarryAuthorized = async () => false;
  await assert.rejects(revoked.executor.execute(revoked.plan), { code: 'STALE_PLAN' });
  assert.equal(revoked.calls.sends.length, 0);
});

test('new zero-carry equal transactions bind residual capture to the exact signed message; historical packets stay unchanged', async () => {
  for (const enabled of [false, true]) {
    const h = v1Harness(); if (enabled) tracked(h);
    await h.executor.execute(h.plan);
    const wire = decodeV1Transaction(h.calls.sends[0]);
    const capture = h.calls.prepared[0].positionResidualCapture;
    if (!enabled) { assert.equal(capture, undefined); continue; }
    assert.equal(capture.messageHash, createHash('sha256').update(wire.message.serialize()).digest('hex'));
    assert.equal(capture.owner, h.owner.toBase58()); assert.equal(capture.positionAddress, h.position.toBase58());
    assert.equal(capture.usedXRaw, '0'); assert.equal(capture.usedYRaw, '0');
    assert.deepEqual(h.calls.confirmed[0].positionResidualCapture, capture);
  }
});

test('own carry requires fresh authorization and raises every native guard to its unrelated-wallet floor', async () => {
  const h = tracked(v1Harness({ carry: true, config: { minReserveLamports: 50_000_000n } }));
  let calls = 0; h.plan.assertPositionCarryAuthorized = async () => { calls++; return true; };
  await h.executor.execute(h.plan);
  assert.equal(calls, 3);
  const transaction = decodeV1Transaction(h.calls.sends[0]), floor = BigInt(h.plan.protectedWalletBalances.nativeLamports);
  const guards = transaction.instructions.filter(ix => ix.programId.equals(SystemProgram.programId)).flatMap(ix => {
    const transfer = SystemInstruction.decodeTransfer(ix);
    return transfer.fromPubkey.equals(h.owner) && transfer.toPubkey.equals(h.owner) ? [BigInt(transfer.lamports)] : [];
  });
  assert.equal(guards.length, h.plan.transactions[0].instructions.length + 1);
  assert(guards.every(amount => amount === floor && amount >= 50_000_000n));
  assert.equal(h.calls.prepared[0].positionResidualCapture.usedXRaw, '100');
  assert.equal(h.calls.prepared[0].positionResidualCapture.usedYRaw, '50');
});

test('revoked own carry cancels a prepared packet rather than sending or treating it as confirmed', async () => {
  const h = tracked(v1Harness({ carry: true, onPrepared: f => { f.plan.assertPositionCarryAuthorized = async () => false; } }));
  await assert.rejects(h.executor.execute(h.plan), error => error.code === 'STALE_PLAN' && error.replanReason === 'position_carry_changed');
  assert.equal(h.calls.sends.length, 0);
  assert.equal(h.calls.confirmed[0].status, 'canceled');
  assert.equal(h.calls.confirmed[0].error, 'POSITION_CARRY_CHANGED');
  assert.equal(h.calls.confirmed[0].signature, h.calls.prepared[0].signature);
  assert.equal(h.calls.confirmed[0].feeLamports, 0n);
});

test('carry proof failure and malformed source, stock, floor or tracking cannot authorize spending', async () => {
  for (const change of [h => { h.plan.assertPositionCarryAuthorized = async () => false; },
    h => { h.plan.positionResidualTracking = false; }, h => { h.plan.positionResidualIntent.positionAddress = h.pool.toBase58(); },
    h => { h.plan.positionResidualIntent.creditXRaw = '99'; }, h => { h.plan.positionResidualIntent.usedYRaw = '51'; },
    h => { h.plan.positionResidualIntent.stateRevision = -1; }, h => { h.plan.positionResidualIntent.extra = '0'; },
    h => { h.plan.positionResidualIntent.pool = { ...h.plan.pool, tokenX: h.position.toBase58() }; },
    h => { h.plan.protectedWalletBalances.nativeLamports = '49999999'; }]) {
    const h = tracked(v1Harness({ carry: true })); change(h);
    await assert.rejects(h.executor.execute(h.plan));
    assert.equal(h.calls.sends.length, 0); assert.equal(h.calls.prepared.length, 0);
  }
  const below = tracked(v1Harness({ carry: true, nativePostBalance: 50000000, config: { minReserveLamports: 50_000_000n } }));
  await assert.rejects(below.executor.execute(below.plan), { code: 'POSITION_BALANCE_GUARD_INVALID' });
  assert.equal(below.calls.sends.length, 0);
});

test('RPC failure while rechecking prepared carry retains shared cooldown semantics without submitting', async () => {
  const h = tracked(v1Harness({ carry: true, onPrepared: f => {
    f.plan.assertPositionCarryAuthorized = async () => { throw new RpcRateLimitError(5000); };
  } }));
  await assert.rejects(h.executor.execute(h.plan), RpcRateLimitError);
  assert.equal(h.calls.sends.length, 0); assert.equal(h.calls.confirmed[0].status, 'canceled');
  assert.equal(h.calls.confirmed[0].error, 'POSITION_CARRY_CHECK_UNAVAILABLE');
});

test('Active equal plans keep distinct policy metadata through unsigned, prepared and confirmed receipts', async () => {
  for (const live of [false, true]) for (const v1 of [false, true]) {
    const h = v1 ? v1Harness({ active: true, live }) : harness({ active: true, live });
    const result = await h.executor.execute(h.plan);
    for (const receipt of [...result.transactions, ...h.calls.prepared, ...h.calls.confirmed]) {
      assert.equal(receipt.activeEqual, true); assert.equal(receipt.strategyVersion, 5);
      assert.equal(receipt.activeModeId, h.plan.activeModeId); assert.equal(receipt.activeWidth, 5);
      assert.equal(receipt.activeAction, 'resize'); assert.equal(receipt.activeConversionPolicy, 'full');
      for (const field of ['edgeEqual','edgeModeId','edgeWidth','edgeAction','conversionPolicy']) assert.equal(Object.hasOwn(receipt, field), false);
    }
    assert.equal(h.calls.proofs, 1); assert.equal(h.calls.sends.length, live ? 1 : 0);
  }
});

test('Active v6 preserves shifted-edge metadata and whole-state proofs through every execution receipt', async () => {
  for (const direction of ['up', 'down']) for (const live of [false, true]) {
    const h = v1Harness({ activeShift: true, direction, live });
    const result = await h.executor.execute(h.plan);
    for (const receipt of [...result.transactions, ...h.calls.prepared, ...h.calls.confirmed]) {
      assert.equal(receipt.activeEqual, true); assert.equal(receipt.strategyVersion, 6);
      assert.equal(receipt.movement, 'minimal-shift'); assert.equal(receipt.targetPolicy, 'post-swap-edge');
      assert.equal(receipt.activeAction, direction === 'up' ? 'shift_up' : 'shift_down');
      assert.equal(receipt.activeModeId, h.plan.activeModeId); assert.equal(receipt.activeWidth, 5);
      assert.equal(Object.hasOwn(receipt, 'edgeEqual'), false); assert.equal(Object.hasOwn(receipt, 'edgeModeId'), false);
    }
    assert.equal(h.calls.proofs, 1); assert.equal(h.calls.sends.length, live ? 1 : 0);
  }
});

test('Active v6 shifted updates still require message-bound residual capture and cancellable fresh authorization', async () => {
  const h = tracked(v1Harness({ activeShift: true }));
  await h.executor.execute(h.plan);
  const decoded = decodeV1Transaction(h.calls.sends[0]);
  assert.equal(h.calls.prepared[0].positionResidualCapture.messageHash, createHash('sha256').update(decoded.message.serialize()).digest('hex'));
  const revoked = v1Harness({ activeShift: true, onPrepared: fixture => { fixture.plan.assertActiveModeAuthorized = () => false; } });
  await assert.rejects(revoked.executor.execute(revoked.plan), { code: 'ACTIVE_MODE_CHANGED' });
  assert.equal(revoked.calls.sends.length, 0); assert.equal(revoked.calls.confirmed[0].status, 'canceled');
  const noEquality = v1Harness({ activeShift: true, proofResult: false });
  await assert.rejects(noEquality.executor.execute(noEquality.plan), { code: 'SIMULATION_STATE_MISMATCH' });
  assert.equal(noEquality.calls.sends.length, 0);
});

test('Active mode revocation cancels its exact prepared equal packet without spending', async () => {
  const h = v1Harness({ active: true, onPrepared: fixture => { fixture.plan.assertActiveModeAuthorized = () => false; } });
  await assert.rejects(h.executor.execute(h.plan), { code: 'ACTIVE_MODE_CHANGED' });
  assert.equal(h.calls.sends.length, 0); assert.equal(h.calls.prepared.length, 1); assert.equal(h.calls.confirmed.length, 1);
  assert.equal(h.calls.confirmed[0].status, 'canceled'); assert.equal(h.calls.confirmed[0].feeLamports, 0n);
  assert.equal(h.calls.confirmed[0].signature, h.calls.prepared[0].signature); assert.equal(h.calls.confirmed[0].activeEqual, true);
});

test('Active equality proof and the owner-selected 0.05 SOL reserve cannot be bypassed', async () => {
  const config = { minReserveLamports: 50_000_000n };
  const exact = v1Harness({ active: true, config, balance: 50_055_000, nativePostBalance: 50_000_000 });
  await exact.executor.execute(exact.plan); assert.equal(exact.calls.sends.length, 1);
  for (const options of [{ proofResult: false }, { nativePostBalance: 49_999_999 },
    { balance: count => count === 1 ? 2_000_000_000 : 50_000_000 }]) {
    const h = v1Harness({ active: true, config, ...options });
    await assert.rejects(h.executor.execute(h.plan)); assert.equal(h.calls.sends.length, 0);
  }
  const changed = v1Harness({ active: true, beforeBalance: (f, calls) => { if (calls.balances === 1) f.plan.activeWidth = 10; } });
  await assert.rejects(changed.executor.execute(changed.plan)); assert.equal(changed.calls.sends.length, 0);
});

test('V1 execution signs the exact simulated message and submits its canonical owner-signature tail', async () => {
  const h = v1Harness();
  let simulated;
  const original = h.connection.simulateTransaction;
  h.connection.simulateTransaction = async (transaction, options) => {
    simulated = decodeV1Transaction(transaction.serialize());
    assert.equal(simulated.signatures[0].some(byte => byte !== 0), false);
    assert.equal(simulated.message.config.priorityFeeLamports, 50000n);
    assert.equal(simulated.message.config.computeUnitLimit, 1400000);
    assert.equal(simulated.message.config.loadedAccountsDataSizeLimit, 2097152);
    return original(transaction, options);
  };
  rawPreflightSender(h, (method, args) => {
    assert.equal(method, 'sendTransaction');
    const signed = decodeV1Transaction(Buffer.from(args[0], 'base64'));
    assert.equal(signed.signatures[0].some(byte => byte !== 0), true);
    assert.deepEqual(signed.message.serialize(), simulated.message.serialize());
    assert.equal(args[1].encoding, 'base64'); assert.equal(args[1].skipPreflight, false);
    assert.equal(args[1].maxRetries, 0); assert.equal(args[1].minContextSlot, 100);
    return { jsonrpc: '2.0', id: 'v1-send', result: bs58.encode(signed.signatures[0]) };
  });
  const result = await h.executor.execute(h.plan), receipt = result.transactions[0];
  assert.equal(receipt.transactionVersion, 1);
  assert.equal(receipt.signature, h.calls.prepared[0].signature);
  assert.equal(receipt.signature, h.calls.confirmed[0].signature);
  assert.equal(h.calls.rpcSends.length, 1); assert.equal(h.calls.confirmations, 1);
  assert.equal(h.calls.sends.length, 0);
});

test('V1 slippage indices follow actual instructions without ComputeBudget entries', async () => {
  for (const [index, code, reason] of [[1, 6003, 'position_amounts_changed_before_submission'], [3, 6039, 'swap_quote_changed_before_submission']]) {
    const h = v1Harness();
    h.connection.simulateTransaction = async () => ({ context: { slot: 100 }, value: { err: { InstructionError: [index, { Custom: code }] } } });
    await assert.rejects(h.executor.execute(h.plan), error => error.code === 'STALE_PLAN' && error.replanReason === reason && error.simulationDiagnostics.instructionIndex === index);
    assert.equal(h.calls.prepared.length, 0); assert.equal(h.calls.sends.length, 0);
  }
});

test('V1 definite server rejection cancels the signed unsent receipt with the correct shifted index', async () => {
  const h = v1Harness();
  rawPreflightSender(h, preflightError(6003, 1));
  await assert.rejects(h.executor.execute(h.plan), error => error.code === 'STALE_PLAN' && error.preflightRejected === true && !error.signature);
  assert.equal(h.calls.confirmed[0].status, 'canceled');
  assert.equal(h.calls.confirmed[0].feeLamports, 0n); assert.equal(h.calls.confirmations, 0);
  assert.equal(h.calls.confirmed[0].signature, h.calls.prepared[0].signature);
});
const preflightError=(code,index)=>({jsonrpc:'2.0',id:'preflight-test',error:{code:-32002,
  message:'Provider text is not used as preflight evidence.',data:{err:{InstructionError:[index,{Custom:code}]},logs:[]}}});

test('equal-mode execution validates one whole-state map and preserves recenter policy in receipts',async()=>{
  for(const live of[false,true]){
    const h=harness({live}),result=await h.executor.execute(h.plan),receipt=result.transactions[0];
    assert.equal(h.calls.proofs,1);assert.equal(receipt.strategyVersion,4);assert.equal(receipt.targetPolicy,'post-swap-center');assert.equal(receipt.edgeEqual,true);
    assert.equal(receipt.edgeAction,'resize');assert.equal(receipt.sourceActiveBin,h.plan.sourceActiveBin);assert.equal(receipt.expectedActiveBin,h.plan.expectedActiveBin);
    assert.equal(h.calls.sends.length,Number(live));
    if(live){assert.equal(h.calls.prepared[0].distribution,'equal-value');assert.equal(h.calls.confirmed[0].movement,'recenter');}
  }
});

test('unequal, incomplete and sparse actual SVM state cannot reach signing or submission',async()=>{
  for(const change of[{proofResult:false},{sparse:true},{context:{}}]){
    const h=harness({...change,live:true});
    await assert.rejects(h.executor.execute(h.plan),error=>error.code==='SIMULATION_STATE_MISMATCH');
    assert.equal(h.calls.prepared.length+h.calls.sends.length,0);
    if(change.sparse||change.context)assert.equal(h.calls.proofs,0);
  }
});

test('the whole-state hook cannot be attached to unrelated or unbound plans',async()=>{
  for(const change of[{edgeEqual:false},{validateSimulationState:undefined},{simulationStateAccounts:[]},
    {simulationStateAccounts:[PublicKey.default.toBase58(),PublicKey.default.toBase58()]}]){
    const h=harness({live:true});Object.assign(h.plan,change);
    await assert.rejects(h.executor.execute(h.plan),error=>error.code==='SIMULATION_STATE_PROOF_INVALID');
    assert.equal(h.calls.simulations+h.calls.sends.length,0);
  }
});

test('a changed credit certificate is rejected before signing even after a successful SVM proof',async()=>{
  const h=harness({live:true,beforeBalance(f,calls){if(calls.balances===2)f.plan.positionCreditLedger.deposit.grossDebitYRaw=1401n;}});
  await assert.rejects(h.executor.execute(h.plan),error=>error.code==='POSITION_CREDIT_LEDGER_INVALID');
  assert.equal(h.calls.proofs,1);assert.equal(h.calls.prepared.length+h.calls.sends.length,0);
});

test('equal-only sending preflights the exact final packet at its verified SVM slot with no server retries',async()=>{
  const h=harness({live:true});
  rawPreflightSender(h,(_method,args)=>({jsonrpc:'2.0',id:'success',result:bs58.encode(VersionedTransaction.deserialize(Buffer.from(args[0],'base64')).signatures[0])}));
  const result=await h.executor.execute(h.plan);
  assert.equal(result.status,'confirmed');assert.equal(h.calls.rpcSends.length,1);assert.equal(h.calls.sends.length,0);
  const request=h.calls.rpcSends[0],signed=VersionedTransaction.deserialize(Buffer.from(request.args[0],'base64'));
  assert.equal(request.method,'sendTransaction');
  assert.deepEqual(request.args[1],{encoding:'base64',skipPreflight:false,maxRetries:0,preflightCommitment:'confirmed',minContextSlot:100});
  assert.equal(bs58.encode(signed.signatures[0]),h.calls.prepared[0].signature);
  assert.equal(h.calls.simulations,1);assert.equal(h.calls.proofs,1);assert.equal(h.calls.confirmations,1);
});

test('only exact structured DLMM preflight quote failures cancel the prepared receipt without fees or forwarding',async()=>{
  for(const[code,index,reason]of[[6003,3,'position_amounts_changed_before_submission'],[6004,3,'active_bin_changed_before_submission'],
    [6003,7,'position_amounts_changed_before_submission'],[6004,7,'active_bin_changed_before_submission'],[6039,5,'swap_quote_changed_before_submission']]){
    const h=harness({live:true});rawPreflightSender(h,preflightError(code,index));
    await assert.rejects(h.executor.execute(h.plan),error=>{
      assert.equal(error.code,'STALE_PLAN');assert.equal(error.replanReason,reason);
      assert.equal(error.signature,undefined);assert.equal(error.status,undefined);
      assert.equal(error.submitted,false);assert.equal(error.preflightRejected,true);
      assert.equal(error.transactionDiagnostics.customCode,code);assert.equal(error.transactionDiagnostics.instructionIndex,index);return true;
    });
    const receipt=h.calls.confirmed[0];
    assert.equal(receipt.signature,h.calls.prepared[0].signature);assert.equal(receipt.status,'canceled');
    assert.equal(receipt.error,'PREFLIGHT_REJECTED');assert.equal(receipt.feeLamports,0n);
    assert.equal(receipt.submitted,false);assert.equal(receipt.preflightRejected,true);
    assert.equal(h.calls.rpcSends.length,1);assert.equal(h.calls.sends.length,0);assert.equal(h.calls.confirmations,0);
  }
});

test('unknown, other-program and malformed preflight responses retain the prepared-signature uncertainty barrier',async()=>{
  const good=()=>preflightError(6003,3);
  const responses=[null,[],{},'not-json',
    {...good(),jsonrpc:'1.0'}, {...good(),id:{}}, {...good(),result:'also-present'},
    {...good(),error:{...good().error,code:'-32002'}}, {...good(),error:{...good().error,code:-32005}},
    {...good(),error:{code:-32002,message:'Transaction simulation failed: Error processing Instruction 3: custom program error: 0x1773'}},
    preflightError(6027,7),preflightError(6039,3),preflightError(6003,5),preflightError(6004,4),
    {...good(),error:{...good().error,data:{err:{InstructionError:['3',{Custom:6003}]}}}},
    {...good(),error:{...good().error,data:{err:{InstructionError:[3,{Custom:'6003'}]}}}},
    {...good(),error:{...good().error,data:{err:{InstructionError:[3,{Custom:6003,extra:true}]}}}},
    {...good(),error:{...good().error,data:{err:{InstructionError:[3,{Custom:6003}],extra:true}}}},
  ];
  const missingId=good();delete missingId.id;responses.push(missingId);
  for(const response of responses){
    const h=harness({live:true});rawPreflightSender(h,response);
    await assert.rejects(h.executor.execute(h.plan),error=>{
      assert(error instanceof UncertainTransactionError);assert.equal(error.signature,h.calls.prepared[0].signature);
      assert.equal(error.preflightRejected,undefined);return true;
    });
    assert.equal(h.calls.confirmed.length,0);assert.equal(h.calls.rpcSends.length,1);assert.equal(h.calls.confirmations,0);
  }
});

test('post-preparation transport failures and SDK message lookalikes never settle a preflight cancellation',async()=>{
  for(const cause of[new RpcRateLimitError(12000),new RpcUnavailableError(15000),new Error('connection closed after request'),
    new SendTransactionError({action:'simulate',signature:'',transactionMessage:'Transaction simulation failed: Error processing Instruction 5: custom program error: 0x1797',
      logs:['Program LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo failed: custom program error: 0x1797']})]){
    const h=harness({live:true});rawPreflightSender(h,()=>{throw cause;});
    await assert.rejects(h.executor.execute(h.plan),error=>{
      assert(error instanceof UncertainTransactionError);assert.equal(error.signature,h.calls.prepared[0].signature);return true;
    });
    assert.equal(h.calls.confirmed.length,0);assert.equal(h.calls.rpcSends.length,1);assert.equal(h.calls.confirmations,0);
  }
});

test('a preflight cancellation persistence failure remains uncertain and never resends',async()=>{
  let recorded;
  const h=harness({live:true,onConfirmed:(_f,receipt)=>{recorded=receipt;throw new Error('journal persistence unavailable');}});
  rawPreflightSender(h,preflightError(6003,3));
  await assert.rejects(h.executor.execute(h.plan),error=>{
    assert(error instanceof UncertainTransactionError);assert.equal(error.signature,h.calls.prepared[0].signature);return true;
  });
  assert.equal(recorded.status,'canceled');assert.equal(recorded.feeLamports,0n);assert.equal(h.calls.rpcSends.length,1);assert.equal(h.calls.confirmations,0);
});

test('minimal injected SDK connections still preflight equal packets and preserve all unproven send errors as unknown',async()=>{
  const success=harness({live:true});await success.executor.execute(success.plan);
  assert.deepEqual(success.calls.sendOptions[0],{skipPreflight:false,maxRetries:0,preflightCommitment:'confirmed',minContextSlot:100});
  const h=harness({live:true});h.connection.sendRawTransaction=async()=>{
    throw new SendTransactionError({action:'simulate',signature:'',transactionMessage:'Transaction simulation failed: Error processing Instruction 3: custom program error: 0x1773',logs:[]});
  };
  await assert.rejects(h.executor.execute(h.plan),error=>error instanceof UncertainTransactionError&&error.signature===h.calls.prepared[0].signature);
  assert.equal(h.calls.confirmed.length,0);assert.equal(h.calls.confirmations,0);
});
