import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { Keypair, SystemProgram } from '@solana/web3.js';
import { assertPositionCreditLedger,positionCreditBudget } from '../src/position-credit-ledger.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';
import { centeredEdgeRangeForSource } from '../src/edge-range.mjs';
import { centeredActiveEqualRangeForSource } from '../src/equal-bin-plan.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';
const require = createRequire(import.meta.url), sdk = require('@meteora-ag/dlmm'), BN = require('bn.js');

function activeFixture({ width = 5, action = width === 5 ? 'recenter' : 'resize', sourceActiveBin = 10, expectedActiveBin = 10,
  sourceMin = 4, sourceMax = 8, claim = false } = {}) {
  const f = positionCreditFixture(), modeId = f.plan.edgeModeId;
  for (const name of ['edgeEqual', 'edgeFollow', 'edgeModeId', 'edgeModeRevision', 'edgeModePortfolioFingerprint', 'edgeWidth', 'edgeAction', 'conversionPolicy', 'assertEdgeModeAuthorized']) delete f.plan[name];
  const target = action === 'compound_equal' ? { minBinId: sourceMin, maxBinId: sourceMax,
    fundedBinIds: Array.from({ length: width }, (_, index) => sourceMin + index) }
    : centeredActiveEqualRangeForSource({ activeBin: expectedActiveBin, width, sourceMinBinId: sourceMin, sourceMaxBinId: sourceMax });
  Object.assign(f.plan, { activeEqual: true, activeFollow: true, placement: 'active-range', activeModeId: modeId,
    activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64), activeWidth: width, activeAction: action,
    activeConversionPolicy: 'full', strategyVersion: 5, sourceActiveBin, expectedActiveBin,
    sourceFundedMinBinId: sourceMin, sourceFundedMaxBinId: sourceMax,
    sourceFundedBinIds: Array.from({ length: sourceMax - sourceMin + 1 }, (_, index) => sourceMin + index),
    minBinId: target.minBinId, maxBinId: target.maxBinId, fundedBinIds: target.fundedBinIds,
    claimsFees: claim, assertActiveModeAuthorized: () => true });
  f.plan.expectedSimulationPosition.fundedBinIds = [...target.fundedBinIds];
  f.plan.positionCreditLedger.sourceMinBinId = sourceMin; f.plan.positionCreditLedger.sourceMaxBinId = sourceMax;
  f.plan.transactions[0].instructions[0] = f.encode('rebalance_liquidity', { params: { ...f.params, active_id: sourceActiveBin, should_claim_fee: claim,
    removes: [{ ...f.params.removes[0], min_bin_id: sourceMin, max_bin_id: sourceMax }] }, remaining_accounts_info: { slices: [] } });
  f.plan.transactions[0].instructions[2] = f.encode('rebalance_liquidity', { params: { ...f.depositParams, active_id: expectedActiveBin,
    adds: [{ ...f.add, min_delta_id: target.minBinId - expectedActiveBin, max_delta_id: target.maxBinId - expectedActiveBin }] }, remaining_accounts_info: { slices: [] } });
  f.refreshDigest(); return f;
}

test('Active equal-value credits bind a distinct mode and every supported exact width', () => {
  for (const width of NORMAL_BIN_WIDTHS) {
    const f = activeFixture({ width });
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), { creditXRaw: 500n, creditYRaw: 1400n, residualXRaw: 0n, residualYRaw: 0n });
    assert.equal(f.plan.activeWidth, width); assert.equal(f.plan.edgeWidth, undefined);
  }
});

test('Active equality cannot borrow Edge outer20 triggers or mixed authorizations', () => {
  for (const change of [f => { f.plan.sourceActiveBin = 8; }, f => { f.plan.activeModeId = 'invalid'; },
    f => { f.plan.activeModeRevision = 0; }, f => { f.plan.activeModePortfolioFingerprint = 'a'; },
    f => { f.plan.activeConversionPolicy = 'none'; }, f => { f.plan.strategyVersion = 4; },
    f => { f.plan.edgeEqual = true; }, f => { f.plan.edgeFollow = true; }, f => { f.plan.edgeWidth = 5; },
    f => { f.plan.conversionPolicy = 'full'; }, f => { f.plan.activeWidth = 6; },
    f => { f.plan.manualActive = true; }, f => { f.plan.manualActive = false; },
    f => { f.plan.manualActiveRequestId = f.plan.activeModeId; }, f => { f.plan.manualActiveExpiresAtMs = Date.now() + 60_000; },
    f => { f.plan.sourceFundedBinIds = [4, 5, 6, 8, 7]; }, f => { f.plan.sourceFundedBinIds = undefined; },
    f => { f.plan.activeFollow = false; }, f => { f.plan.placement = 'edge-range'; },
    f => { f.plan.positionCreditLedger.kind = 'recycle'; }, f => { f.plan.authorizedWalletXRaw = 1n; }]) {
    const f = activeFixture(); change(f);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  const inside = activeFixture({ sourceActiveBin: 8 });
  assert.throws(() => assertPositionCreditLedger(inside.plan, inside.context), /outside the full source range/);
});

test('Active fee compounding accepts either edge bin inside the full unchanged source window', () => {
  for (const sourceActiveBin of [8, 12]) {
    const f = activeFixture({ action: 'compound_equal', sourceMin: 8, sourceMax: 12, sourceActiveBin, expectedActiveBin: 10, claim: true });
    assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context));
    for (const change of [plan => { plan.claimsFees = false; }, plan => { plan.expectedActiveBin = 13; }, plan => { plan.sourceActiveBin = 13; }]) {
      const invalid = activeFixture({ action: 'compound_equal', sourceMin: 8, sourceMax: 12, sourceActiveBin, expectedActiveBin: 10, claim: true });
      change(invalid.plan); assert.throws(() => assertPositionCreditLedger(invalid.plan, invalid.context));
    }
  }
});

test('actual IDL source, same-pool swap and gross-capped add spend only guaranteed position proceeds',()=>{
  const f=positionCreditFixture();
  assert.deepEqual(assertPositionCreditLedger(f.plan,f.context),{creditXRaw:500n,creditYRaw:1400n,residualXRaw:0n,residualYRaw:0n});
  f.plan.positionCreditLedger.deposit.maxYRaw=1399n;
  assert.throws(()=>assertPositionCreditLedger(f.plan,f.context),/deposit cap/);
});

function postSwapCenteredFixture(expectedActiveBin = 11) {
  const f = positionCreditFixture(), sourceActiveBin = 10;
  const upper = expectedActiveBin > sourceActiveBin;
  const target = Array.from({ length: 5 }, (_, index) => expectedActiveBin - 2 + index);
  const sourceParams = { ...f.params, active_id: sourceActiveBin,
    removes: [{ ...f.params.removes[0], min_bin_id: 6, max_bin_id: 10 }] };
  const capX = upper ? 1400n : 500n, capY = upper ? 500n : 1400n;
  const depositParams = { ...f.depositParams, active_id: expectedActiveBin,
    max_deposit_x_amount: capX, max_deposit_y_amount: capY };
  f.plan.transactions[0].instructions[0] = f.encode('rebalance_liquidity', { params: sourceParams, remaining_accounts_info: { slices: [] } });
  f.plan.transactions[0].instructions[1] = f.encode('swap2', { amount_in: 500n, min_amount_out: 400n, remaining_accounts_info: { slices: [] } },
    upper ? { user_token_in: f.ataY, user_token_out: f.ataX } : {});
  f.plan.transactions[0].instructions[2] = f.encode('rebalance_liquidity', { params: depositParams, remaining_accounts_info: { slices: [] } });
  Object.assign(f.plan, { edgeAction: 'recenter', sourceActiveBin, expectedActiveBin,
    sourceFundedMinBinId: 6, sourceFundedMaxBinId: 10,
    minBinId: target[0], maxBinId: target.at(-1), fundedBinIds: target });
  f.plan.expectedSimulationPosition.fundedBinIds = target;
  Object.assign(f.plan.positionCreditLedger, { sourceMinBinId: 6, sourceMaxBinId: 10,
    swap: { instructionIndex: 1, inputSide: upper ? 'Y' : 'X', amountInRaw: 500n, minOutRaw: 400n },
    deposit: { ...f.plan.positionCreditLedger.deposit, maxXRaw: capX, maxYRaw: capY, grossDebitXRaw: capX, grossDebitYRaw: capY } });
  f.refreshDigest();
  return f;
}

test('post-swap policy centers odd five-bin adds on the actual final active bin, not the source price', () => {
  for (const expectedActiveBin of [9, 11, 13]) {
    const f = postSwapCenteredFixture(expectedActiveBin);
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), {
      creditXRaw: expectedActiveBin > 10 ? 1400n : 500n, creditYRaw: expectedActiveBin > 10 ? 500n : 1400n,
      residualXRaw: 0n, residualYRaw: 0n });
    assert.equal(f.plan.sourceActiveBin, 10);
    assert.equal(f.plan.fundedBinIds[2], expectedActiveBin);
    assert.notEqual(f.plan.fundedBinIds[2], f.plan.sourceActiveBin);
  }
});

test('post-swap target policy cannot weaken final centering, trigger, credits or protocol binding', () => {
  for (const change of [
    f => { delete f.plan.targetPolicy; }, f => { f.plan.targetPolicy = 'source-center'; },
    f => { f.plan.strategyVersion = 3; }, f => { f.plan.expectedActiveBin = 12; },
    f => { f.plan.sourceActiveBin = 8; }, f => { f.plan.minBinId--; f.plan.maxBinId--; f.plan.fundedBinIds = f.plan.fundedBinIds.map(id => id - 1); },
    f => { f.plan.positionCreditLedger.swap.amountInRaw = 1001n; },
    f => { f.plan.positionCreditLedger.deposit.grossDebitXRaw++; }, f => { f.plan.actualWalletYRaw = 1n; },
  ]) {
    const f = postSwapCenteredFixture(); change(f);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('credit budget never counts spare wallet holdings or optimistic swap output',()=>{
  for(const field of ['grossDebitXRaw','grossDebitYRaw']){
    const f=positionCreditFixture();f.plan.positionCreditLedger.deposit[field]++;
    assert.throws(()=>positionCreditBudget(f.plan.positionCreditLedger),/spare wallet capital/);
  }
  for(const amount of [1001n,9007199254740993,1.5,'-1',new Number(1)]){
    const f=positionCreditFixture();f.plan.positionCreditLedger.swap.amountInRaw=amount;
    assert.throws(()=>positionCreditBudget(f.plan.positionCreditLedger));
  }
});

test('instruction digest, pool, recipient, reserve and exact swap amounts are independently bound',()=>{
  for(const change of [
    f=>{f.plan.transactions[0].instructions[1]=f.encode('swap2',{amount_in:501n,min_amount_out:400n,remaining_accounts_info:{slices:[]}});},
    f=>{f.plan.transactions[0].instructions[1]=f.encode('swap2',{amount_in:500n,min_amount_out:400n,remaining_accounts_info:{slices:[]}},{reserve_y:Keypair.generate().publicKey});},
    f=>{f.plan.transactions[0].instructions[1]=f.encode('swap2',{amount_in:500n,min_amount_out:400n,remaining_accounts_info:{slices:[]}},{user_token_out:Keypair.generate().publicKey});},
    f=>{f.plan.transactions[0].instructions[0]=f.encode('rebalance_liquidity',{params:{...f.params,max_deposit_x_amount:1n},remaining_accounts_info:{slices:[]}});},
    f=>{f.plan.transactions[0].instructions[2]=f.encode('rebalance_liquidity',{params:{...f.depositParams,removes:f.params.removes},remaining_accounts_info:{slices:[]}});},
  ]){
    const f=positionCreditFixture();change(f);
    assert.throws(()=>assertPositionCreditLedger(f.plan,f.context),/instructions changed/);
    f.refreshDigest();assert.throws(()=>assertPositionCreditLedger(f.plan,f.context));
  }
});

test('unrelated programs, wallet wrapping, extra signers and changed target bins are refused',()=>{
  for(const change of [
    f=>f.plan.transactions[0].instructions.splice(0,0,SystemProgram.transfer({fromPubkey:f.owner,toPubkey:f.ataY,lamports:1n})),
    f=>{f.plan.signers=[Keypair.generate()];},
    f=>{f.plan.fundedBinIds=[8,9,10,11];},
    f=>{f.plan.actualWalletXRaw=1n;},
    f=>{f.plan.positionCreditLedger.deposit.capSemantics='net';},
    f=>{f.plan.transactions[0].instructions.pop();},
  ]){const f=positionCreditFixture();change(f);f.refreshDigest();assert.throws(()=>assertPositionCreditLedger(f.plan,f.context));}
});

test('a no-swap native internal rebuild cannot introduce positive wallet deposit caps',()=>{
  const f=positionCreditFixture(),ledger=f.plan.positionCreditLedger;
  const internal=f.encode('rebalance_liquidity',{params:{...f.params,min_withdraw_x_amount:2n,min_withdraw_y_amount:3n,
    adds:[f.add]},remaining_accounts_info:{slices:[]}});
  f.plan.transactions[0].instructions=[internal,f.plan.transactions[0].instructions.at(-1)];
  Object.assign(ledger,{kind:'internal',withdrawal:{instructionIndex:0,minXRaw:2n,minYRaw:3n},swap:null,
    deposit:{instructionIndex:0,maxXRaw:0n,maxYRaw:0n,grossDebitXRaw:0n,grossDebitYRaw:0n,capSemantics:'gross'}});
  f.refreshDigest();
  assert.deepEqual(assertPositionCreditLedger(f.plan,f.context),{creditXRaw:2n,creditYRaw:3n,residualXRaw:2n,residualYRaw:3n});
  ledger.deposit.maxXRaw=1n;ledger.deposit.grossDebitXRaw=1n;
  assert.throws(()=>assertPositionCreditLedger(f.plan,f.context),/deposit cap|gross-debit/);
});

test('historical fee arrays outside funded and active coverage require bounded selected-position allocation metadata',()=>{
  const f=positionCreditFixture();
  const historical=sdk.deriveBinArray(f.pool,new BN(3),f.program)[0];
  f.plan.transactions[0].instructions[2].keys.push({pubkey:historical,isSigner:false,isWritable:true});
  f.refreshDigest();
  assert.throws(()=>assertPositionCreditLedger(f.plan,f.context),/remaining accounts/);
  Object.assign(f.plan,{sourceAllocatedMinBinId:7,sourceAllocatedMaxBinId:279});
  assert.deepEqual(assertPositionCreditLedger(f.plan,f.context),{creditXRaw:500n,creditYRaw:1400n,residualXRaw:0n,residualYRaw:0n});
  const beyond=sdk.deriveBinArray(f.pool,new BN(4),f.program)[0];
  f.plan.transactions[0].instructions[2].keys.push({pubkey:beyond,isSigner:false,isWritable:true});f.refreshDigest();
  assert.throws(()=>assertPositionCreditLedger(f.plan,f.context),/remaining accounts/);
});

test('partial, unsafe or excessive allocated source declarations cannot widen the bin-account whitelist',()=>{
  for(const bounds of [{sourceAllocatedMinBinId:7},{sourceAllocatedMaxBinId:279},
    {sourceAllocatedMinBinId:8,sourceAllocatedMaxBinId:279},{sourceAllocatedMinBinId:7,sourceAllocatedMaxBinId:10},
    {sourceAllocatedMinBinId:7,sourceAllocatedMaxBinId:519},{sourceAllocatedMinBinId:7.5,sourceAllocatedMaxBinId:279},
    {sourceAllocatedMinBinId:-2147483649,sourceAllocatedMaxBinId:11}]){
    const f=positionCreditFixture();Object.assign(f.plan,bounds);
    assert.throws(()=>assertPositionCreditLedger(f.plan,f.context),/allocated source coverage/);
  }
});

function recycleFixture({ action = 'slide_up', withoutSwap = false, activeBin, oldCount = 30, targetWidth = 30, edgeAction = 'recenter' } = {}) {
  const f = positionCreditFixture(), upward = action === 'slide_up', oldMin = 100, oldMax = oldMin + oldCount - 1;
  const active = activeBin ?? (upward ? oldMax - Math.ceil(oldCount / 5) + 1 : oldMin + Math.ceil(oldCount / 5) - 1);
  const centered = centeredEdgeRangeForSource({ activeBin: active, width: targetWidth, sourceMinBinId: oldMin, sourceMaxBinId: oldMax });
  const minimum = centered.minBinId, maximum = centered.maxBinId;
  const far = upward ? oldMin : oldMax, ranges = [];
  if (oldMin < active) ranges.push({ minBinId: oldMin, maxBinId: Math.min(oldMax, active - 1) });
  if (oldMax > active) ranges.push({ minBinId: Math.max(oldMin, active + 1), maxBinId: oldMax });
  const sourceX = BigInt(Math.max(0, oldMax - Math.max(oldMin, active + 1) + 1)) * 1000n,
    sourceY = BigInt(Math.max(0, Math.min(oldMax, active - 1) - oldMin + 1)) * 1000n;
  const capX = withoutSwap ? sourceX : upward ? sourceX + 400n : sourceX - 500n,
    capY = withoutSwap ? sourceY : upward ? sourceY - 500n : sourceY + 400n;
  const removes = [{ min_bin_id: oldMin, max_bin_id: oldMax, bps: 10000, padding: Array(16).fill(0) }];
  const sourceParams = { ...f.params, active_id: active, min_withdraw_x_amount: sourceX, min_withdraw_y_amount: sourceY,
    removes: ranges.map(range => ({ ...removes[0], min_bin_id: range.minBinId, max_bin_id: range.maxBinId })) };
  const add = { ...f.add, min_delta_id: minimum - active, max_delta_id: maximum - active };
  const depositParams = { ...f.depositParams, active_id: active, max_deposit_x_amount: capX, max_deposit_y_amount: capY, removes, adds: [add] };
  const native = params => f.encode('rebalance_liquidity', { params, remaining_accounts_info: { slices: [] } });
  const source = [native(sourceParams)];
  if (!withoutSwap) source.push(f.encode('swap2', { amount_in: 500n, min_amount_out: 400n, remaining_accounts_info: { slices: [] } },
    upward ? { user_token_in: f.ataY, user_token_out: f.ataX } : {}));
  const depositIndex = source.length; source.push(native(depositParams), f.plan.transactions[0].instructions.at(-1));
  const ids = Array.from({ length: targetWidth }, (_, index) => minimum + index);
  Object.assign(f.plan, { edgeAction, edgeWidth: targetWidth, width: targetWidth, sourceActiveBin: active, expectedActiveBin: active,
    minBinId: minimum, maxBinId: maximum, fundedBinIds: ids });
  f.plan.expectedSimulationPosition.fundedBinIds = ids;
  f.plan.transactions[0].instructions = source;
  Object.assign(f.plan.positionCreditLedger, { kind: 'recycle', sourceMinBinId: oldMin, sourceMaxBinId: oldMax,
    withdrawal: { instructionIndex: 0, ranges, minXRaw: sourceX, minYRaw: sourceY },
    recycle: { minBinId: oldMin, maxBinId: oldMax },
    swap: withoutSwap ? null : { instructionIndex: 1, inputSide: upward ? 'Y' : 'X', amountInRaw: 500n, minOutRaw: 400n },
    deposit: { instructionIndex: depositIndex, maxXRaw: capX, maxYRaw: capY, grossDebitXRaw: capX, grossDebitYRaw: capY, capSemantics: 'gross' } });
  f.refreshDigest();
  return { ...f, sourceParams, depositParams, depositIndex, oldMin, oldMax, far, native,
    rewriteSource(params) { f.plan.transactions[0].instructions[0] = native(params); f.refreshDigest(); },
    rewriteDeposit(params) { f.plan.transactions[0].instructions[depositIndex] = native(params); f.refreshDigest(); } };
}

test('recycle recenters either 30-bin edge and funds external debits only from all inactive source bins', () => {
  for (const action of ['slide_up', 'slide_down']) for (const withoutSwap of [false, true]) {
    const f = recycleFixture({ action, withoutSwap }), ledger = f.plan.positionCreditLedger;
    const expected = [ledger.deposit.grossDebitXRaw, ledger.deposit.grossDebitYRaw];
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), { creditXRaw: expected[0], creditYRaw: expected[1], residualXRaw: 0n, residualYRaw: 0n });
    assert.deepEqual(f.depositParams.removes.map(remove => [remove.min_bin_id, remove.max_bin_id, remove.bps]), [[100, 129, 10000]]);
    const withdrawn = ledger.withdrawal.ranges.flatMap(range => Array.from({ length: range.maxBinId - range.minBinId + 1 }, (_, index) => range.minBinId + index));
    assert.equal(withdrawn.length, 29); assert(!withdrawn.includes(f.plan.sourceActiveBin)); assert(withdrawn.includes(f.far));
    assert.equal(f.plan.fundedBinIds.length, 30);
  }
});

test('recycle uses one exact inactive range when active is at an endpoint or outside the old window', () => {
  for (const [action, activeBin, bounds] of [['slide_up', 129, [100, 128]], ['slide_up', 130, [100, 129]],
    ['slide_down', 100, [101, 129]], ['slide_down', 99, [100, 129]]]) {
    const f = recycleFixture({ action, activeBin, withoutSwap: true });
    assert.deepEqual(f.plan.positionCreditLedger.withdrawal.ranges, [{ minBinId: bounds[0], maxBinId: bounds[1] }]);
    assert.doesNotThrow(() => assertPositionCreditLedger(f.plan, f.context));
  }
});

test('native recycling resizes a real nineteen-bin source to ten bins using only stable inactive credits', () => {
  for (const activeBin of [99, 100, 105, 114, 118, 119]) for (const withoutSwap of [false, true]) {
    const action = activeBin < 109 ? 'slide_down' : 'slide_up';
    const f = recycleFixture({ action, activeBin, withoutSwap, oldCount: 19, targetWidth: 10, edgeAction: 'resize' });
    const ledger = f.plan.positionCreditLedger;
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), {
      creditXRaw: ledger.deposit.grossDebitXRaw, creditYRaw: ledger.deposit.grossDebitYRaw, residualXRaw: 0n, residualYRaw: 0n });
    assert.equal(f.plan.fundedBinIds.length, 10);
    assert.equal(ledger.sourceMaxBinId - ledger.sourceMinBinId + 1, 19);
    assert.deepEqual(f.depositParams.removes.map(remove => [remove.min_bin_id, remove.max_bin_id, remove.bps]), [[100, 118, 10000]]);
    const withdrawn = ledger.withdrawal.ranges.flatMap(range => Array.from({ length: range.maxBinId - range.minBinId + 1 }, (_, index) => range.minBinId + index));
    assert.equal(withdrawn.includes(activeBin), false);
    assert.deepEqual(withdrawn, Array.from({ length: 19 }, (_, index) => 100 + index).filter(id => id !== activeBin));
    assert.equal(f.plan.authorizedWalletXRaw + f.plan.authorizedWalletYRaw + f.plan.nativeDebitLamports, 0n);
  }
});

test('resize recycling cannot add fee claims, invent source coverage or masquerade a same-width rebuild as resize', () => {
  for (const change of [
    f => { f.plan.claimsFees = true; },
    f => { f.plan.positionCreditLedger.sourceMaxBinId++; },
    f => { f.plan.positionCreditLedger.recycle.maxBinId--; },
    f => { f.plan.edgeAction = 'recenter'; },
    f => { f.plan.sourceFundedMinBinId = 99; f.plan.sourceFundedMaxBinId = 118; },
    f => { f.plan.actualWalletXRaw = 1n; },
    f => f.rewriteDeposit({ ...f.depositParams, should_claim_fee: true }),
    f => f.rewriteDeposit({ ...f.depositParams, should_claim_reward: true }),
    f => f.rewriteSource({ ...f.sourceParams, removes: f.depositParams.removes }),
  ]) {
    const f = recycleFixture({ oldCount: 19, targetWidth: 10, edgeAction: 'resize' }); change(f); f.refreshDigest();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  const same = recycleFixture({ oldCount: 10, targetWidth: 10, edgeAction: 'resize' });
  assert.throws(() => assertPositionCreditLedger(same.plan, same.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
});

test('inactive ranges cannot omit, overlap, reorder, duplicate or include the retained active bin', () => {
  for (const transform of [ranges => [], ranges => [ranges[0]], ranges => [...ranges, ranges[0]], ranges => [...ranges].reverse(),
    ranges => [{ ...ranges[0], maxBinId: ranges[0].maxBinId + 1 }, ranges[1]],
    ranges => [ranges[0], { ...ranges[1], minBinId: ranges[1].minBinId + 1 }], ranges => Array(2)]) {
    const f = recycleFixture(), ledger = f.plan.positionCreditLedger;
    ledger.withdrawal.ranges = transform(ledger.withdrawal.ranges);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  for (const transform of [removes => [removes[0]], removes => [...removes].reverse(),
    removes => [{ ...removes[0], bps: 9999 }, removes[1]],
    removes => [{ ...removes[0], max_bin_id: removes[0].max_bin_id + 1 }, removes[1]]]) {
    const f = recycleFixture(); f.rewriteSource({ ...f.sourceParams, removes: transform(f.sourceParams.removes) });
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('recycle rejects active-bin withdrawal, omitted inactive endpoints and mismatched target windows', () => {
  for (const change of [
    f => { f.plan.positionCreditLedger.withdrawal.ranges = [{ minBinId: f.oldMin, maxBinId: f.oldMax }];
      f.rewriteSource({ ...f.sourceParams, removes: f.depositParams.removes }); },
    f => { f.plan.positionCreditLedger.withdrawal.ranges[0].minBinId++;
      f.rewriteSource({ ...f.sourceParams, removes: f.sourceParams.removes.map((remove, index) => index === 0 ? { ...remove, min_bin_id: remove.min_bin_id + 1 } : remove) }); },
    f => { f.plan.sourceActiveBin = f.far; },
    f => { f.plan.edgeAction = 'resize'; },
    f => { f.plan.edgeAction = 'compound_equal'; },
    f => { f.plan.minBinId++; f.plan.maxBinId++; f.plan.fundedBinIds = f.plan.fundedBinIds.map(id => id + 1); },
    f => { f.plan.positionCreditLedger.sourceMinBinId--; },
    f => { f.plan.positionCreditLedger.recycle.minBinId++; },
    f => { delete f.plan.positionCreditLedger.recycle; },
    f => { f.plan.positionCreditLedger.withdrawal.minBinId = f.far; },
    f => { f.plan.claimsFees = true; f.rewriteSource({ ...f.sourceParams, should_claim_fee: true }); },
  ]) {
    const f = recycleFixture(); change(f); f.refreshDigest();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('recycle B must remove every remaining old bin fully and cannot claim fees or rewards', () => {
  for (const changes of [
    { removes: [] },
    { removes: [{ min_bin_id: 100, max_bin_id: 100, bps: 10000, padding: Array(16).fill(0) }] },
    { removes: [{ min_bin_id: 100, max_bin_id: 129, bps: 9999, padding: Array(16).fill(0) }] },
    { should_claim_fee: true }, { should_claim_reward: true },
    { min_withdraw_x_amount: 1n }, { min_withdraw_y_amount: 1n },
  ]) {
    const f = recycleFixture(); f.rewriteDeposit({ ...f.depositParams, ...changes });
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  const f = recycleFixture(); f.rewriteSource({ ...f.sourceParams, should_claim_reward: true });
  assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /reward/);
});

test('recycled internal principal never increases external wallet caps or same-packet swap credit', () => {
  for (const side of ['X', 'Y']) {
    const f = recycleFixture(), ledger = f.plan.positionCreditLedger;
    ledger.deposit[`max${side}Raw`]++; ledger.deposit[`grossDebit${side}Raw`]++;
    const field = side === 'X' ? 'max_deposit_x_amount' : 'max_deposit_y_amount';
    f.rewriteDeposit({ ...f.depositParams, [field]: ledger.deposit[`max${side}Raw`] });
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /spare wallet capital/);
  }
  const f = recycleFixture(), ledger = f.plan.positionCreditLedger;
  ledger.swap.amountInRaw = ledger.withdrawal.minYRaw + 1n;
  f.plan.transactions[0].instructions[1] = f.encode('swap2', { amount_in: ledger.swap.amountInRaw, min_amount_out: 400n, remaining_accounts_info: { slices: [] } },
    { user_token_in: f.ataY, user_token_out: f.ataX }); f.refreshDigest();
  assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /swap exceeds guaranteed position proceeds/);
  const funded = recycleFixture(); funded.plan.authorizedWalletYRaw = 1n;
  assert.throws(() => assertPositionCreditLedger(funded.plan, funded.context), /unrelated wallet funding/);
});

test('recycle preserves every account, digest, exact target and no-shrink source binding', () => {
  for (const change of [
    f => f.rewriteSource({ ...f.sourceParams, shrink_mode: 0 }),
    f => f.rewriteSource({ ...f.sourceParams, max_deposit_y_amount: 1n }),
    f => { f.plan.transactions[0].instructions[0].keys[0].pubkey = Keypair.generate().publicKey; },
    f => { f.plan.transactions[0].instructions[f.depositIndex].keys[0].pubkey = Keypair.generate().publicKey; },
    f => { f.plan.fundedBinIds[5]++; },
    f => { f.plan.positionCreditLedger.kind = 'external'; },
  ]) {
    const f = recycleFixture(); change(f); f.refreshDigest();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  const f = recycleFixture(); f.plan.transactions[0].instructions[0].data[0] ^= 1;
  assert.throws(() => assertPositionCreditLedger(f.plan, f.context), /instructions changed/);
});

function retainActiveFixture(options = {}) {
  const f = recycleFixture(options), ledger = f.plan.positionCreditLedger, active = f.plan.sourceActiveBin;
  ledger.kind = 'retain_active'; ledger.retainActiveBinId = active; delete ledger.recycle;
  const ranges = [];
  if (f.plan.minBinId < active) ranges.push([f.plan.minBinId, Math.min(active - 1, f.plan.maxBinId)]);
  if (f.plan.maxBinId > active) ranges.push([Math.max(active + 1, f.plan.minBinId), f.plan.maxBinId]);
  const depositParams = { ...f.depositParams, removes: [], adds: ranges.map(([lower, upper]) =>
    ({ ...f.add, min_delta_id: lower - active, max_delta_id: upper - active })) };
  f.rewriteDeposit(depositParams);
  return { ...f, depositParams };
}

test('retain_active rebuilds the other 29 target bins without removing or adding active liquidity', () => {
  for (const action of ['slide_up', 'slide_down']) for (const withoutSwap of [false, true]) {
    const f = retainActiveFixture({ action, withoutSwap }), ledger = f.plan.positionCreditLedger;
    assert.deepEqual(assertPositionCreditLedger(f.plan, f.context), {
      creditXRaw: ledger.deposit.grossDebitXRaw, creditYRaw: ledger.deposit.grossDebitYRaw, residualXRaw: 0n, residualYRaw: 0n });
    assert.equal(f.depositParams.removes.length, 0);
    const funded = f.depositParams.adds.flatMap(add => Array.from({ length: add.max_delta_id - add.min_delta_id + 1 },
      (_, index) => f.plan.expectedActiveBin + add.min_delta_id + index));
    assert.equal(funded.length, 29); assert(!funded.includes(ledger.retainActiveBinId));
    assert.deepEqual(funded, f.plan.fundedBinIds.filter(bin => bin !== ledger.retainActiveBinId));
  }
});

test('retain_active cannot include the active bin in B, omit another target bin or duplicate an add', () => {
  for (const change of [
    f => f.rewriteDeposit({ ...f.depositParams, adds: [{ ...f.add,
      min_delta_id: f.plan.minBinId - f.plan.expectedActiveBin, max_delta_id: f.plan.maxBinId - f.plan.expectedActiveBin }] }),
    f => f.rewriteDeposit({ ...f.depositParams, adds: f.depositParams.adds.slice(1) }),
    f => f.rewriteDeposit({ ...f.depositParams, adds: [...f.depositParams.adds, f.depositParams.adds[0]] }),
    f => f.rewriteDeposit({ ...f.depositParams, adds: f.depositParams.adds.map((add, index) => index === 0 ? { ...add, min_delta_id: add.min_delta_id + 1 } : add) }),
  ]) {
    const f = retainActiveFixture(); change(f);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('retain_active requires the same retained active ID inside both old and target windows', () => {
  for (const change of [
    f => { f.plan.positionCreditLedger.retainActiveBinId++; },
    f => { delete f.plan.positionCreditLedger.retainActiveBinId; },
    f => { f.plan.expectedActiveBin++; },
    f => { f.plan.positionCreditLedger.recycle = { minBinId: f.oldMin, maxBinId: f.oldMax }; },
    f => { f.plan.claimsFees = true; },
  ]) {
    const f = retainActiveFixture(); change(f);
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  for (const options of [{ action: 'slide_up', activeBin: 130 }, { action: 'slide_down', activeBin: 99 },
    { action: 'slide_up', activeBin: 115 }, { action: 'slide_down', activeBin: 114 }]) {
    const f = retainActiveFixture({ ...options, withoutSwap: true });
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});

test('retain_active forbids B withdrawals, fee/reward claims and unrelated external funding', () => {
  for (const change of [
    f => f.rewriteDeposit({ ...f.depositParams, removes: [{ min_bin_id: f.oldMin, max_bin_id: f.oldMax, bps: 10000, padding: Array(16).fill(0) }] }),
    f => f.rewriteDeposit({ ...f.depositParams, removes: f.sourceParams.removes }),
    f => f.rewriteDeposit({ ...f.depositParams, should_claim_fee: true }),
    f => f.rewriteDeposit({ ...f.depositParams, should_claim_reward: true }),
    f => f.rewriteDeposit({ ...f.depositParams, min_withdraw_x_amount: 1n }),
    f => { f.plan.actualWalletYRaw = 1n; },
    f => { const ledger = f.plan.positionCreditLedger; ledger.deposit.maxXRaw++; ledger.deposit.grossDebitXRaw++;
      f.rewriteDeposit({ ...f.depositParams, max_deposit_x_amount: ledger.deposit.maxXRaw }); },
  ]) {
    const f = retainActiveFixture(); change(f); f.refreshDigest();
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
  for (const kind of ['recycle', 'external', 'internal']) {
    const f = retainActiveFixture(); f.plan.positionCreditLedger.kind = kind;
    assert.throws(() => assertPositionCreditLedger(f.plan, f.context), { code: 'POSITION_CREDIT_LEDGER_INVALID' });
  }
});
