import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import bs58 from 'bs58';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { createTransactionExecutor } from '../src/transactions.mjs';
import { activeCompatibleCreditFixture } from './support/active-compatible-credit-fixture.mjs';
import { decodeV1Transaction } from '../src/v1-transaction.mjs';

const require = createRequire(import.meta.url), { IDL } = require('@meteora-ag/dlmm'), BN = require('bn.js');
const { BorshInstructionCoder } = require('@coral-xyz/anchor'), coder = new BorshInstructionCoder(IDL);
const programId = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');

function instruction(name, flags = {}) {
  const args = name === 'claim_fee' ? {} : name === 'claim_fee2'
    ? { min_bin_id: 1, max_bin_id: 4, remaining_accounts_info: { slices: [] } }
    : name === 'claim_reward' ? { reward_index: new BN(0) } : name === 'claim_reward2'
    ? { reward_index: new BN(0), min_bin_id: 1, max_bin_id: 4, remaining_accounts_info: { slices: [] } }
    : { params: { active_id: 1, max_active_bin_slippage: 0, should_claim_fee: false, should_claim_reward: false,
      min_withdraw_x_amount: new BN(0), max_deposit_x_amount: new BN(0), min_withdraw_y_amount: new BN(0), max_deposit_y_amount: new BN(0),
      shrink_mode: 3, padding: Array(31).fill(0), adds: [], removes: [], ...flags }, remaining_accounts_info: { slices: [] } };
  return new TransactionInstruction({ programId, keys: [], data: coder.encode(name, args) });
}

function harness(options = {}) {
  const wallet = Keypair.generate(), calls = { rpc: 0, simulations: 0, sends: 0, prepared: [], confirmed: [] };
  const plan = { kind: 'rebalance', positionAddress: Keypair.generate().publicKey.toBase58(), claimsFees: false,
    transactions: [new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: wallet.publicKey, lamports: 0n }))] };
  const connection = {
    async getLatestBlockhash() { calls.rpc++; return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100 }; },
    async getBalance() { calls.rpc++; return 2000000000; },
    async getFeeForMessage() { calls.rpc++; options.onFee?.(plan); return { value: 55000 }; },
    async simulateTransaction(_transaction, config) { calls.rpc++; calls.simulations++; options.onSimulate?.(plan);
      return { context: { slot: 100 }, value: { err: null, accounts: config.accounts.addresses.map(address =>
        address === wallet.publicKey.toBase58() ? { lamports: 1999945000 } : null) } }; },
    async sendRawTransaction(raw) { calls.sends++; return bs58.encode(Transaction.from(raw).signature); },
    async getSignatureStatuses() { calls.rpc++; return { value: [{ err: null, confirmationStatus: 'confirmed', slot: 100 }] }; },
  };
  const executor = createTransactionExecutor({ connection, wallet, owner: wallet.publicKey, live: options.live ?? true,
    config: { minReserveLamports: 50000000n, manageFees: false, ...options.config },
    onPrepared: async value => { calls.prepared.push(value); options.onPrepared?.(plan); },
    onConfirmed: async value => { calls.confirmed.push(value); } });
  return { plan, calls, executor };
}
const disabled = error => error.code === 'FEE_MANAGEMENT_DISABLED';

test('disabled fees reject fee metadata, reinvestment actions and mixed own-position carry before any RPC', async () => {
  for (const patch of [{ claimsFees: true }, { compoundOnly: true }, { activeAction: 'compound_spot' },
    { activeAction: 'reinvest_spot' }, { activeAction: 'compound_equal' }, { edgeAction: 'compound_equal' },
    { claimedFeeXRaw: 1n }, { claimedFeeYRaw: '1' }, { positionCarry: { xRaw: '1', yRaw: '0' } },
    { authorizedPositionCreditsXRaw: 1n }, { positionResidualIntent: { usedXRaw: '0', usedYRaw: '1' } }]) {
    const h = harness(); Object.assign(h.plan, patch);
    await assert.rejects(h.executor.execute(h.plan), disabled);
    assert.equal(h.calls.rpc, 0); assert.equal(h.calls.sends, 0); assert.equal(h.calls.prepared.length, 0);
  }
});

test('encoded fee or reward claims cannot hide behind claimsFees:false', async () => {
  for (const name of ['claim_fee', 'claim_fee2', 'claim_reward', 'claim_reward2']) {
    const h = harness(); h.plan.transactions = [new Transaction().add(instruction(name))];
    await assert.rejects(h.executor.execute(h.plan), disabled);
    assert.equal(h.calls.rpc, 0); assert.equal(h.calls.sends, 0); assert.equal(h.calls.prepared.length, 0);
  }
  for (const flag of ['should_claim_fee', 'should_claim_reward']) {
    const h = harness(); h.plan.transactions = [new Transaction().add(instruction('rebalance_liquidity', { [flag]: true }))];
    await assert.rejects(h.executor.execute(h.plan), disabled); assert.equal(h.calls.rpc, 0);
  }
});

test('unrecognized or noncanonical DLMM bytes fail closed when fees must stay unclaimed', async () => {
  for (const bytes of [Buffer.alloc(8), Buffer.concat([instruction('claim_fee').data, Buffer.from([0])])]) {
    const h = harness(); h.plan.transactions = [new Transaction().add(new TransactionInstruction({ programId, keys: [], data: bytes }))];
    await assert.rejects(h.executor.execute(h.plan), disabled); assert.equal(h.calls.rpc, 0);
  }
});

test('fee policy is rechecked after simulation and before journal preparation', async () => {
  for (const change of ['metadata', 'instruction']) {
    const h = harness({ onSimulate(plan) {
      if (change === 'metadata') plan.claimsFees = true;
      else plan.transactions[0].instructions[0].data = instruction('rebalance_liquidity', { should_claim_fee: true }).data;
    } });
    if (change === 'instruction') h.plan.transactions = [new Transaction().add(instruction('rebalance_liquidity'))];
    await assert.rejects(h.executor.execute(h.plan), disabled);
    assert.equal(h.calls.simulations, 1); assert.equal(h.calls.prepared.length, 0); assert.equal(h.calls.sends, 0);
  }
});

test('an unsent prepared packet is durably canceled if its fee metadata changes', async () => {
  const h = harness({ onPrepared(plan) { plan.claimsFees = true; } });
  await assert.rejects(h.executor.execute(h.plan), disabled);
  assert.equal(h.calls.prepared.length, 1); assert.equal(h.calls.sends, 0);
  assert.equal(h.calls.confirmed.length, 1); assert.equal(h.calls.confirmed[0].status, 'canceled');
  assert.equal(h.calls.confirmed[0].error, 'FEE_MANAGEMENT_DISABLED'); assert.equal(h.calls.confirmed[0].feeLamports, 0n);
});

test('legacy callers may explicitly retain fee management, while invalid policy values are rejected', async () => {
  const h = harness({ live: false, config: { manageFees: true } }); h.plan.claimsFees = true;
  assert.equal((await h.executor.execute(h.plan)).status, 'dry-run');
  assert.throws(() => harness({ config: { manageFees: 'false' } }), /manageFees must be a boolean/);
});

test('disabled fees still allow bound v8 endpoint rotations, reserve proofs and exact confirmation', async () => {
  for (const action of ['recycle_up', 'recycle_down']) {
    const f = activeCompatibleCreditFixture({ action }), p = f.plan, receipts = [];
    p.transactionVersion = 1; p.v1LoadedAccountsDataSizeLimit = 2097152; delete p.addressLookupTables;
    p.positionResidualTracking = true;
    p.positionResidualIntent = { version: 1, owner: f.owner.toBase58(), pool: p.pool, positionAddress: p.positionAddress,
      stateRevision: 0, creditXRaw: '100', creditYRaw: '200', usedXRaw: '0', usedYRaw: '0' };
    p.validateSimulationPosition = () => true; p.validateSimulationState = () => true;
    const connection = {
      async getLatestBlockhash() { return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100 }; },
      async getBalance() { return 2000000000; }, async getFeeForMessage() { return { value: 55000 }; },
      async simulateTransaction(_tx, config) { return { context: { slot: 100 }, value: { err: null,
        accounts: config.accounts.addresses.map(address => address === f.owner.toBase58() ? { lamports: 1999945000 } : null) } }; },
      async sendRawTransaction(raw) { return bs58.encode(decodeV1Transaction(raw).signatures[0]); },
      async getSignatureStatuses() { return { value: [{ err: null, confirmationStatus: 'confirmed', slot: 100 }] }; },
    };
    const executor = createTransactionExecutor({ connection, wallet: f.wallet, owner: f.owner, live: true,
      config: { minReserveLamports: 50000000n, manageFees: false }, onConfirmed: async receipt => receipts.push(receipt) });
    assert.equal((await executor.execute(p)).status, 'confirmed'); assert.equal(receipts.length, 1);
    assert.equal(receipts[0].activeAction, action); assert.equal(receipts[0].status, 'confirmed');
  }
});
