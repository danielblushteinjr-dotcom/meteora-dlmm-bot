import test from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { RpcRateLimitError, RpcUnavailableError } from '../src/rpc.mjs';
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  AddressLookupTableAccount,
} from '@solana/web3.js';
import {
  createTransactionExecutor,
  TransactionFailureError,
  UncertainTransactionError,
} from '../src/transactions.mjs';

function harness(options = {}) {
  const wallet = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const source = new Transaction().add(SystemProgram.transfer({
    fromPubkey: wallet.publicKey, toPubkey: recipient, lamports: options.debit ?? 1n,
  }));
  const events = [];
  const calls = { balances: 0, simulations: [], sends: [], confirmations: [], sdkConfirmations: 0, fees: [] };
  const connection = {
    async getLatestBlockhash() { return { blockhash, lastValidBlockHeight: 1234 }; },
    async getBalance() {
      calls.balances++;
      return calls.balances > 1 && options.freshBalance !== undefined
        ? options.freshBalance : options.balance ?? 2_000_000_000;
    },
    async getFeeForMessage(message) {
      calls.fees.push(message);
      return { value: options.fee === undefined ? 5_000 : options.fee };
    },
    async simulateTransaction(transaction, config) {
      calls.simulations.push({ transaction, config });
      if (options.simulationThrows) throw new Error(options.simulationThrows);
      return { value: options.simulationValue ?? {
        err: options.simulationError ?? null,
        accounts: [{ lamports: options.postBalance ?? 1_999_994_999 }],
        unitsConsumed: 90_000,
      } };
    },
    async sendRawTransaction(raw, config) {
      calls.sends.push({ raw: Buffer.from(raw), config });
      events.push('send');
      if (options.sendThrows) throw new Error(options.sendThrows);
      if (options.reportedSignature) return options.reportedSignature;
      return bs58.encode(Transaction.from(raw).signature);
    },
    async confirmTransaction() {
      calls.sdkConfirmations++;
      throw new Error('The SDK confirmation helper must not be called.');
    },
    async getSignatureStatuses(signatures, config) {
      calls.confirmations.push({ signatures, config });
      events.push('confirm');
      if (options.confirmNever) return new Promise(() => {});
      if (options.confirmThrows) throw new Error(options.confirmThrows);
      return options.confirmValue ?? { context: { slot: 1 }, value: [{ err: options.confirmError ?? null,
        confirmationStatus: 'confirmed', slot: 1, confirmations: 1 }] };
    },
  };
  const plan = {
    kind: 'rebalance',
    positionAddress: Keypair.generate().publicKey.toBase58(),
    transactions: [source],
    estimatedRentLamports: options.rent ?? 0n,
  };
  function executor(overrides = {}) {
    return createTransactionExecutor({
      connection, wallet, owner: wallet.publicKey, live: false,
      config: options.config,
      onPrepared: async () => { events.push('prepared'); },
      onConfirmed: async (result) => { events.push(result.status); },
      ...overrides,
    });
  }
  return { wallet, recipient, source, connection, plan, events, calls, executor };
}

function unsignedInstructions(simulation) {
  return Transaction.populate(simulation.transaction.message).instructions;
}

test('a fee claim that fits before reserve guards waits if the final atomic packet is oversized', async () => {
  const h = harness({ debit: 0n });
  for (let index = 0; index < 35; index++) h.source.add(SystemProgram.transfer({
    fromPubkey: h.wallet.publicKey, toPubkey: h.wallet.publicKey, lamports: 0n,
  }));
  const unguarded = new Transaction({ feePayer: h.wallet.publicKey,
    recentBlockhash: h.recipient.toBase58() }).add(...h.source.instructions);
  assert(unguarded.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= 1232);
  h.plan.compoundOnly = true;
  await assert.rejects(h.executor({ live: true }).execute(h.plan), error => error.code === 'COMPOUND_WAIT');
  assert.equal(h.calls.balances, 0);
  assert.equal(h.calls.simulations.length, 0);
  assert.equal(h.calls.sends.length, 0);
  assert.equal(h.events.includes('prepared'), false);
});

test('a stop during unsigned simulation blocks signing and preparation', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-tx-stop-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-tx-stop-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const stopRequestFile = path.join(directory, 'stop');
  const h = harness({ config: { stopRequestFile } });
  const simulate = h.connection.simulateTransaction;
  h.connection.simulateTransaction = async (...args) => { const result = await simulate(...args); fs.writeFileSync(stopRequestFile, '{}'); return result; };
  let prepared = 0;
  const wallet = { publicKey: h.wallet.publicKey, get secretKey() { throw new Error('Signing must not be reached.'); } };
  await assert.rejects(h.executor({ live: true, wallet, onPrepared: async () => { prepared++; } }).execute(h.plan), error => error.code === 'STOP_REQUESTED');
  assert.equal(prepared, 0); assert.equal(h.calls.sends.length, 0); assert.equal(h.calls.simulations.length, 1);
});

test('a pre-sign RPC throttle keeps its retry classification and never prepares or sends', async () => {
  const h = harness(); const error = new RpcRateLimitError(12000);
  h.connection.getFeeForMessage = async () => { throw error; };
  await assert.rejects(h.executor({ live: true }).execute(h.plan), actual => actual === error);
  assert.equal(h.calls.sends.length, 0); assert.equal(h.events.includes('prepared'), false);
});

test('RPC throttling after preparation remains uncertain and never blindly retries a signature', async () => {
  for (const stage of ['sendThrows', 'confirmThrows']) {
    const h = harness({ [stage]: '429 Too Many Requests' });
    await assert.rejects(h.executor({ live: true }).execute(h.plan), error => error instanceof UncertainTransactionError && Boolean(error.signature));
    assert.equal(h.calls.sends.length, 1); assert.equal(h.events.filter(event => event === 'prepared').length, 1);
  }
});

test('unsigned transport outages preserve retry classification without signing or preparing a transaction', async () => {
  for (const stage of ['getLatestBlockhash', 'getFeeForMessage', 'simulateTransaction']) {
    const h = harness(), unavailable = new RpcUnavailableError(17000);
    h.connection[stage] = async () => { throw unavailable; };
    await assert.rejects(h.executor({ live: true }).execute(h.plan), error => error === unavailable);
    assert.equal(h.calls.sends.length, 0); assert.equal(h.events.includes('prepared'), false);
  }
});

test('transport outages after preparation remain uncertain with exact signature and cooldown metadata', async () => {
  for (const stage of ['sendRawTransaction', 'getSignatureStatuses']) {
    const h = harness();
    let attempts = 0;
    h.connection[stage] = async () => { attempts++; throw new RpcUnavailableError(17000); };
    await assert.rejects(h.executor({ live: true }).execute(h.plan), error => {
      assert(error instanceof UncertainTransactionError); assert(error.signature);
      assert.equal(error.code, 'RPC_UNAVAILABLE'); assert.equal(error.retryAfterMs, 17000);
      return true;
    });
    assert.equal(attempts, 1); assert.equal(h.events.filter(event => event === 'prepared').length, 1);
    assert.equal(h.events.includes('confirmed'), false);
  }
});

test('dry-run simulates the unsigned final message and never touches wallet secrets or sends', async () => {
  const h = harness();
  let secretReads = 0;
  const readOnlyWallet = {
    publicKey: h.wallet.publicKey,
    get secretKey() { secretReads++; throw new Error('Secret must not be read in dry-run.'); },
  };
  const result = await h.executor({ wallet: readOnlyWallet }).execute(h.plan);
  assert.equal(result.status, 'dry-run');
  assert.equal(secretReads, 0);
  assert.equal(h.calls.sends.length, 0);
  assert.equal(h.calls.confirmations.length, 0);
  assert.deepEqual(h.events, []);
  const simulation = h.calls.simulations[0];
  assert.ok(simulation.transaction instanceof VersionedTransaction);
  assert.equal(simulation.config.sigVerify, false);
  assert.deepEqual(simulation.config.accounts, {
    encoding: 'base64', addresses: [h.wallet.publicKey.toBase58()],
  });
  for (const signature of simulation.transaction.signatures) {
    assert.ok(signature.every((byte) => byte === 0));
  }
});

test('places reserve self-transfers before and after every non-budget instruction', async () => {
  const h = harness();
  h.source.add(SystemProgram.transfer({ fromPubkey: h.wallet.publicKey, toPubkey: h.recipient, lamports: 2n }));
  await h.executor().execute(h.plan);
  const instructions = unsignedInstructions(h.calls.simulations[0]);
  assert.equal(instructions.length, 7);
  for (const index of [2, 4, 6]) {
    const guard = SystemInstruction.decodeTransfer(instructions[index]);
    assert.ok(guard.fromPubkey.equals(h.wallet.publicKey));
    assert.ok(guard.toPubkey.equals(h.wallet.publicKey));
    assert.equal(guard.lamports, 500_000_000n);
  }
  assert.equal(SystemInstruction.decodeTransfer(instructions[3]).lamports, 1n);
  assert.equal(SystemInstruction.decodeTransfer(instructions[5]).lamports, 2n);
});

test('explicit 0.05 SOL reserve guards every instruction and permits an exact post-fee floor', async () => {
  const h = harness({ config: { minReserveLamports: 50_000_000n }, balance: 50_005_001,
    debit: 1n, fee: 5_000, postBalance: 50_000_000 });
  const result = await h.executor().execute(h.plan);
  assert.equal(result.status, 'dry-run');
  const instructions = unsignedInstructions(h.calls.simulations[0]);
  for (const index of [2, 4]) {
    const guard = SystemInstruction.decodeTransfer(instructions[index]);
    assert.ok(guard.fromPubkey.equals(h.wallet.publicKey));
    assert.ok(guard.toPubkey.equals(h.wallet.publicKey));
    assert.equal(guard.lamports, 50_000_000n);
  }
  assert.equal(h.calls.sends.length, 0);
});

test('explicit 0.05 SOL reserve blocks fees and simulation or fresh-balance breaches', async () => {
  for (const changes of [
    { balance: 50_000_000, debit: 0n },
    { balance: 50_005_000, debit: 1n },
    { balance: 60_000_000, debit: 0n, postBalance: 49_999_999 },
    { balance: 60_000_000, debit: 0n, postBalance: 50_000_000, freshBalance: 50_004_999 },
  ]) {
    const h = harness({ ...changes, config: { minReserveLamports: 50_000_000n }, fee: 5_000 });
    await assert.rejects(h.executor({ live: true }).execute(h.plan), /reserve/);
    assert.equal(h.calls.sends.length, 0);
  }
});

test('replaces SDK compute settings, keeps budgets first, and bounds priority pricing', async () => {
  const h = harness({ config: { priorityFeeLamports: 50_000n } });
  h.source.instructions.unshift(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 123 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 999_999_999n }),
  );
  await h.executor().execute(h.plan);
  const instructions = unsignedInstructions(h.calls.simulations[0]);
  assert.equal(instructions.filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).length, 2);
  assert.equal(ComputeBudgetInstruction.decodeSetComputeUnitLimit(instructions[0]).units, 1_400_000);
  const micro = ComputeBudgetInstruction.decodeSetComputeUnitPrice(instructions[1]).microLamports;
  assert.ok((micro * 1_400_000n + 999_999n) / 1_000_000n <= 50_000n);
  assert.equal(h.source.instructions.length, 3, 'input plan must remain unmodified');
});

test('rejects fees above cap and unavailable fee estimates before signing or simulation', async () => {
  for (const fee of [100_001, null, -1, 1.5]) {
    const h = harness({ fee });
    await assert.rejects(h.executor({ live: true }).execute(h.plan), TransactionFailureError);
    assert.equal(h.calls.simulations.length, 0);
    assert.equal(h.calls.sends.length, 0);
  }
});

test('rejects fee liability at exactly 0.5 SOL before sending a failing guard transaction', async () => {
  const h = harness({ balance: 500_000_000, debit: 0n });
  await assert.rejects(h.executor({ live: true }).execute(h.plan), /reserve/);
  assert.equal(h.calls.simulations.length, 0);
  assert.equal(h.calls.sends.length, 0);
});

test('counts native transfers and inner-program rent without crediting future refunds', async () => {
  const h = harness({ balance: 520_000_000, debit: 5_000_000n, rent: 15_000_000n });
  await assert.rejects(h.executor({ live: true }).execute(h.plan), /reserve/);
  assert.equal(h.calls.sends.length, 0);
});

test('does not double-count direct account rent that is already in the rent budget', async () => {
  const h = harness({ balance: 520_005_000, debit: 0n, rent: 20_000_000n, postBalance: 500_000_000 });
  const created = Keypair.generate();
  h.source.add(SystemProgram.createAccount({
    fromPubkey: h.wallet.publicKey, newAccountPubkey: created.publicKey,
    lamports: 20_000_000, space: 0, programId: SystemProgram.programId,
  }));
  h.plan.signers = [created];
  const result = await h.executor().execute(h.plan);
  assert.equal(result.transactions[0].maxDebitLamports, 20_000_000n);
});

test('explicit create-account rent remains protected even if caller supplies zero rent budget', async () => {
  const h = harness({ balance: 510_000_000, debit: 0n });
  const created = Keypair.generate();
  h.source.add(SystemProgram.createAccount({
    fromPubkey: h.wallet.publicKey, newAccountPubkey: created.publicKey,
    lamports: 20_000_000, space: 0, programId: SystemProgram.programId,
  }));
  h.plan.signers = [created];
  await assert.rejects(h.executor().execute(h.plan), /reserve/);
});

test('failed simulation blocks live signing and sending', async () => {
  const h = harness({ simulationError: { InstructionError: [3, { Custom: 1 }] } });
  let reads = 0;
  const wallet = {
    publicKey: h.wallet.publicKey,
    get secretKey() { reads++; return h.wallet.secretKey; },
  };
  await assert.rejects(h.executor({ wallet, live: true }).execute(h.plan), /simulation failed/);
  assert.equal(reads, 0);
  assert.equal(h.calls.sends.length, 0);
});

function addDlmmInstruction(h) {
  h.source.add(new TransactionInstruction({
    programId: new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'),
    keys: [], data: Buffer.from([1]),
  }));
}

test('pinned official DLMM IDL defines 6003 and 6004 as amount and bin slippage', () => {
  const { IDL } = createRequire(import.meta.url)('@meteora-ag/dlmm');
  assert.deepEqual(IDL.errors.filter(error => [6003, 6004].includes(error.code)).map(({ code, name }) => ({ code, name })), [
    { code: 6003, name: 'ExceededAmountSlippageTolerance' }, { code: 6004, name: 'ExceededBinSlippageTolerance' },
  ]);
});

test('only unsigned Meteora amount or bin drift at the final guarded instruction index requests a fresh plan', async () => {
  // Source instruction 1 becomes instruction 5 after compute settings and
  // reserve self-transfers. Checking the unguarded source index would be wrong.
  for (const customCode of [6003, 6004]) {
  const h = harness({ simulationError: { InstructionError: [5, { Custom: customCode }] } });
  addDlmmInstruction(h);
  let secretReads = 0;
  const publicOnlyWallet = {
    publicKey: h.wallet.publicKey,
    get secretKey() { secretReads++; throw new Error('No signing is permitted before a valid simulation.'); },
  };
  await assert.rejects(h.executor({ live: true, wallet: publicOnlyWallet }).execute(h.plan), (error) => {
    assert.ok(error instanceof TransactionFailureError);
    assert.equal(error.code, 'STALE_PLAN');
    assert.match(error.message, customCode === 6003 ? /amounts changed before submission/ : /active bin changed before submission/);
    assert.equal(error.replanReason, customCode === 6003 ? 'position_amounts_changed_before_submission' : 'active_bin_changed_before_submission');
    assert.equal(error.cause, undefined);
    return true;
  });
  const instructions = unsignedInstructions(h.calls.simulations[0]);
  assert.equal(instructions[5].programId.toBase58(), 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
  assert.equal(secretReads, 0);
  assert.equal(h.calls.sends.length, 0);
  assert.equal(h.calls.confirmations.length, 0);
  assert.deepEqual(h.events, [], 'neither journal callback should run for an unsigned stale plan');
  }
});

function actualDlmmInstruction(h, name = 'swap2') {
  const require = createRequire(import.meta.url), { IDL } = require('@meteora-ag/dlmm');
  const { BorshInstructionCoder } = require('@coral-xyz/anchor'), BN = require('bn.js');
  const coder = new BorshInstructionCoder(IDL), programId = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
  const args = name === 'swap2' ? { amount_in: new BN(100), min_amount_out: new BN(90), remaining_accounts_info: { slices: [] } }
    : { params: { active_id: 30, max_active_bin_slippage: 0, should_claim_fee: false, should_claim_reward: false,
      min_withdraw_x_amount: new BN(0), max_deposit_x_amount: new BN(0), min_withdraw_y_amount: new BN(0), max_deposit_y_amount: new BN(0),
      shrink_mode: 0, padding: Array(31).fill(0), adds: [], removes: [] }, remaining_accounts_info: { slices: [] } };
  const layout = IDL.instructions.find(instruction => instruction.name === name);
  return new TransactionInstruction({ programId, data: coder.encode(name, args), keys: layout.accounts.map(account => ({
    pubkey: account.signer ? h.wallet.publicKey : account.optional ? programId : Keypair.generate().publicKey,
    isSigner: account.signer === true, isWritable: account.writable === true && !account.optional,
  })) });
}

test('unsigned actual DLMM swap2 insufficient output requests a fresh quote before signing or journal preparation', async () => {
  const { IDL } = createRequire(import.meta.url)('@meteora-ag/dlmm');
  assert.equal(IDL.errors.find(error => error.code === 6039).name, 'InsufficientOutAmount');
  const h = harness({ simulationError: { InstructionError: [5, { Custom: 6039 }] } });
  h.source.add(actualDlmmInstruction(h));
  let secretReads = 0;
  const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('An expired swap quote must not be signed.'); } };
  await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => {
    assert(error instanceof TransactionFailureError); assert.equal(error.code, 'STALE_PLAN');
    assert.equal(error.replanReason, 'swap_quote_changed_before_submission'); assert.match(error.message, /swap quote changed before submission/);
    assert.equal(error.signature, undefined); assert.equal(error.status, undefined);
    assert.equal(error.simulationDiagnostics.customCode, 6039);
    assert.equal(error.simulationDiagnostics.instructionIndex, 5); return true;
  });
  assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.equal(h.calls.confirmations.length, 0);
  assert.equal(h.calls.simulations.length, 1); assert.deepEqual(h.events, []);
});

test('6039 on another instruction/program or malformed swap/error bytes remains a simulation failure', async () => {
  const failure = { InstructionError: [5, { Custom: 6039 }] };
  const cases = [
    { name: 'rebalance_liquidity' }, { program: Keypair.generate().publicKey }, { data: Buffer.from([1]) },
    { transform: data => data.subarray(0, data.length - 1) }, { transform: data => Buffer.concat([data, Buffer.from([0])]) },
    ...[
      { InstructionError: [3, { Custom: 6039 }] }, { InstructionError: [4, { Custom: 6039 }] }, { InstructionError: [1, { Custom: 6039 }] },
      { InstructionError: [5, { Custom: '6039' }] }, { InstructionError: [5, { Custom: 6039, extra: true }] },
      { InstructionError: ['5', { Custom: 6039 }] }, { InstructionError: [-1, { Custom: 6039 }] },
      { InstructionError: [999, { Custom: 6039 }] }, { InstructionError: [5, { Custom: 6039 }], extra: true },
      { InstructionError: [5, { Custom: 6039 }, null] }, { InstructionError: [5, 'Custom6039'] },
      { InstructionError: [5, { Custom: 6040 }] },
    ].map(simulationError => ({ simulationError })),
  ];
  for (const item of cases) {
    const h = harness({ simulationError: item.simulationError ?? failure }), instruction = actualDlmmInstruction(h, item.name ?? 'swap2');
    if (item.program) instruction.programId = item.program;
    if (item.data) instruction.data = item.data;
    if (item.transform) instruction.data = item.transform(instruction.data);
    h.source.add(instruction);
    let secretReads = 0;
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('No signing after a simulation failure.'); } };
    await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => {
      assert(error instanceof TransactionFailureError); assert.equal(error.code, 'SIMULATION_FAILED');
      assert.equal(error.replanReason, undefined); return true;
    });
    assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  }
});

test('confirmed actual DLMM swap2 6039 stays an on-chain failure with its paid signature', async () => {
  const chainError = { InstructionError: [5, { Custom: 6039 }] }, h = harness({ confirmError: chainError });
  h.source.add(actualDlmmInstruction(h));
  await assert.rejects(h.executor({ live: true }).execute(h.plan), error => {
    assert(error instanceof TransactionFailureError); assert.equal(error.code, undefined); assert.equal(error.status, 'failed');
    assert.deepEqual(error.error, chainError); assert(error.signature); assert.equal(error.replanReason, undefined); return true;
  });
  assert.equal(h.calls.sends.length, 1); assert.equal(h.calls.confirmations.length, 1);
  assert.deepEqual(h.events, ['prepared', 'send', 'confirm', 'failed']);
});

test('other simulation codes, programs, and malformed instruction references remain ordinary failures', async () => {
  for (const simulationError of [
    { InstructionError: [3, { Custom: 6004 }] }, // System Program transfer.
    { InstructionError: [4, { Custom: 6004 }] }, // Reserve guard, also System Program.
    { InstructionError: [1, { Custom: 6004 }] }, // Unguarded source index / Compute Budget.
    { InstructionError: [3, { Custom: 6003 }] }, // System Program transfer.
    { InstructionError: [4, { Custom: 6003 }] }, // Reserve guard.
    { InstructionError: [1, { Custom: 6003 }] }, // Compute Budget.
    { InstructionError: [5, { Custom: 3012 }] },
    { InstructionError: [5, { Custom: '6003' }] },
    { InstructionError: [5, { Custom: 6003, extra: true }] },
    { InstructionError: [999, { Custom: 6003 }] },
    { InstructionError: [5, { Custom: 6003 }], extra: true },
    { InstructionError: [5, { Custom: 9999 }] },
    { InstructionError: [5, { Custom: '6004' }] },
    { InstructionError: [5, { Custom: 6004, extra: true }] },
    { InstructionError: [5, 'Custom6004'] },
    { InstructionError: ['5', { Custom: 6004 }] },
    { InstructionError: [-1, { Custom: 6004 }] },
    { InstructionError: [999, { Custom: 6004 }] },
    { InstructionError: [5, { Custom: 6004 }], extra: true },
    'BlockhashNotFound',
  ]) {
    const h = harness({ simulationError });
    addDlmmInstruction(h);
    let secretReads = 0;
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; return h.wallet.secretKey; } };
    await assert.rejects(h.executor({ wallet, live: true }).execute(h.plan), (error) => {
      assert.ok(error instanceof TransactionFailureError);
      assert.equal(error.code, 'SIMULATION_FAILED');
      assert.match(error.message, /^Guarded transaction simulation failed; nothing was submitted\./);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(secretReads, 0);
    assert.equal(h.calls.sends.length, 0);
    assert.deepEqual(h.events, []);
  }
});

test('guarded Anchor failures retain bounded public cause in message and structured logs without retrying or signing', async () => {
  const dlmm = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
  const logs = [
    `Program ${dlmm} invoke [1]`,
    'Program log: Instruction: RebalanceLiquidity',
    'Program log: AnchorError caused by account: bitmap_extension. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be initialized. https://rpc.invalid/?api-key=private-token',
    'Program log: Error: authorization=private-token',
    'Program data: private-encoded-payload',
    `Program ${dlmm} failed: custom program error: 0xbc4`,
  ];
  const h = harness({ simulationValue: { err: { InstructionError: [5, { Custom: 3012 }] }, logs } });
  addDlmmInstruction(h);
  const recorded = []; let reads = 0;
  const wallet = { publicKey: h.wallet.publicKey, get secretKey() { reads++; throw new Error('No signing before successful simulation.'); } };
  await assert.rejects(h.executor({ live: true, wallet, logger: row => recorded.push(row) }).execute(h.plan), error => {
    assert.equal(error.code, 'SIMULATION_FAILED'); assert.notEqual(error.code, 'STALE_PLAN');
    assert.match(error.message, /Instruction 5 \(Meteora DLMM\): Custom 3012, AccountNotInitialized \(bitmap_extension\)/);
    assert.equal(error.simulationDiagnostics.customCode, 3012);
    assert.equal(error.simulationDiagnostics.programId, dlmm);
    assert.equal(error.simulationDiagnostics.logs.length, 4);
    assert.equal(error.cause, undefined);
    assert.equal(JSON.stringify(error).includes('private-'), false);
    return true;
  });
  assert.equal(reads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  assert.equal(recorded[0].event, 'transaction_simulation_failed');
  assert.equal(JSON.stringify(recorded).includes('private-'), false);
});

test('simulation diagnostic excerpts are bounded and arbitrary provider error content is never serialized', async () => {
  const dlmm = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
  const logs = Array.from({ length: 100 }, () => `Program ${dlmm} consumed 100 of 1400000 compute units https://rpc.invalid/private-secret`);
  logs.push('Program log: AnchorError provider body: private-secret ' + 'a'.repeat(10000));
  const h = harness({ simulationValue: { err: { private: 'private-secret', InstructionError: [999, 'private-secret'] }, logs } });
  addDlmmInstruction(h);
  await assert.rejects(h.executor().execute(h.plan), error => {
    assert.equal(error.simulationDiagnostics.logs.length, 8);
    assert(error.simulationDiagnostics.logs.every(line => line.length <= 240));
    assert.equal(JSON.stringify(error).includes('private-secret'), false);
    assert.equal(error.simulationDiagnostics.instructionIndex, undefined);
    return true;
  });
});

test('manual expiry is rechecked after final SVM before any signing or journal preparation', async () => {
  const h = harness(); let reads = 0;
  h.plan.manualActiveRequestId = randomUUID(); h.plan.manualActiveExpiresAtMs = Date.now() + 30_000;
  const simulate = h.connection.simulateTransaction;
  h.connection.simulateTransaction = async (...args) => { const value = await simulate(...args); h.plan.manualActiveExpiresAtMs = Date.now() - 1; return value; };
  const wallet = { publicKey: h.wallet.publicKey, get secretKey() { reads++; return h.wallet.secretKey; } };
  await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => error.code === 'MANUAL_ACTIVE_EXPIRED');
  assert.equal(reads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
});

test('manual final SVM requests the selected position and requires the trusted post-position proof', async () => {
  for (const succeeds of [true, false]) {
    const account = { owner: 'program', data: ['AA==', 'base64'], lamports: 1 };
    const h = harness({ simulationValue: { err: null, accounts: [{ lamports: 1_000_000_000 }, account] } });
    h.plan.expectedSimulationPosition = { address: h.plan.positionAddress, owner: h.wallet.publicKey.toBase58() };
    h.plan.validateSimulationPosition = received => { assert.equal(received, account); return succeeds; };
    if (succeeds) await h.executor().execute(h.plan);
    else await assert.rejects(h.executor({ live: true }).execute(h.plan), error => error.code === 'SIMULATION_POSITION_MISMATCH');
    assert.deepEqual(h.calls.simulations[0].config.accounts.addresses, [h.wallet.publicKey.toBase58(), h.plan.positionAddress]);
    assert.equal(h.calls.sends.length, 0);
  }
});

function selectedTokenProof(h, addresses, validate) {
  h.plan.expectedSimulationPosition = { address: h.plan.positionAddress, owner: h.wallet.publicKey.toBase58() };
  h.plan.validateSimulationPosition = () => true;
  h.plan.expectedSimulationTokenAccounts = addresses;
  h.plan.validateSimulationTokenAccounts = validate;
}

test('selected token proof appends one or two accounts after owner and position and runs only on final SVM', async () => {
  for (const count of [1, 2]) {
    const tokenAccounts = Array.from({ length: count }, (_, index) => ({ owner: 'token-program', data: [`token-${index}`, 'base64'] }));
    const h = harness({ simulationValue: { err: null, accounts: [{ lamports: 1_000_000_000 }, { data: ['position', 'base64'] }, ...tokenAccounts] } });
    const addresses = Array.from({ length: count }, () => Keypair.generate().publicKey.toBase58());
    let calls = 0, secretReads = 0;
    selectedTokenProof(h, addresses, async received => { calls++; assert.deepEqual(received, tokenAccounts); return true; });
    h.plan.transactions.push(h.source);
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('Dry-run must stay unsigned.'); } };
    await h.executor({ wallet }).execute(h.plan);
    assert.deepEqual(h.calls.simulations[0].config.accounts.addresses, [h.wallet.publicKey.toBase58()]);
    assert.deepEqual(h.calls.simulations[1].config.accounts.addresses, [h.wallet.publicKey.toBase58(), h.plan.positionAddress, ...addresses]);
    assert.equal(calls, 1); assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  }
});

test('malformed or incomplete token simulation proof contracts fail before simulation, signing or preparation', async () => {
  const changes = [
    h => { delete h.plan.validateSimulationTokenAccounts; },
    h => { delete h.plan.expectedSimulationTokenAccounts; },
    h => { h.plan.validateSimulationTokenAccounts = null; },
    h => { h.plan.expectedSimulationTokenAccounts = []; },
    h => { h.plan.expectedSimulationTokenAccounts = Array(1); },
    h => { h.plan.expectedSimulationTokenAccounts = Array.from({ length: 3 }, () => Keypair.generate().publicKey.toBase58()); },
    h => { h.plan.expectedSimulationTokenAccounts = [h.plan.expectedSimulationTokenAccounts[0], h.plan.expectedSimulationTokenAccounts[0]]; },
    h => { h.plan.expectedSimulationTokenAccounts = [h.wallet.publicKey.toBase58()]; },
    h => { h.plan.expectedSimulationTokenAccounts = [h.plan.positionAddress]; },
    h => { h.plan.expectedSimulationTokenAccounts = ['not-a-public-key']; },
    h => { h.plan.expectedSimulationTokenAccounts = [Keypair.generate().publicKey]; },
    h => { h.plan.expectedSimulationTokenAccounts = 'not-an-array'; },
    h => { delete h.plan.expectedSimulationPosition; },
    h => { delete h.plan.validateSimulationPosition; },
    h => { h.plan.expectedSimulationPosition.address = Keypair.generate().publicKey.toBase58(); },
    h => { h.plan.expectedSimulationPosition.owner = Keypair.generate().publicKey.toBase58(); },
  ];
  for (const change of changes) {
    const h = harness(); let secretReads = 0;
    selectedTokenProof(h, [Keypair.generate().publicKey.toBase58()], () => true);
    change(h);
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('Invalid proof cannot sign.'); } };
    await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => error.code === 'SIMULATION_TOKEN_PROOF_INVALID');
    assert.equal(secretReads, 0); assert.equal(h.calls.simulations.length, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  }
});

test('failed token-account SVM proof blocks signing and preparation even when position proof succeeds', async () => {
  for (const callback of [() => false, () => undefined, () => 1, () => { throw new Error('Wrong token balance.'); }]) {
    const h = harness({ simulationValue: { err: null, accounts: [{ lamports: 1_000_000_000 }, {}, {}] } });
    let secretReads = 0;
    selectedTokenProof(h, [Keypair.generate().publicKey.toBase58()], callback);
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('Failed proof cannot sign.'); } };
    await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => error.code === 'SIMULATION_TOKEN_ACCOUNT_MISMATCH');
    assert.equal(secretReads, 0); assert.equal(h.calls.simulations.length, 1); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  }
});

test('missing or extra simulated token accounts cannot pass a permissive callback', async () => {
  for (const accounts of [[{ lamports: 1_000_000_000 }, {}], [{ lamports: 1_000_000_000 }, {}, {}, {}]]) {
    const h = harness({ simulationValue: { err: null, accounts } });
    let calls = 0, secretReads = 0;
    selectedTokenProof(h, [Keypair.generate().publicKey.toBase58()], () => { calls++; return true; });
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('Incomplete proof cannot sign.'); } };
    await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => error.code === 'SIMULATION_TOKEN_ACCOUNT_MISMATCH');
    assert.equal(calls, 0); assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  }
});

test('token-account proof cannot override a failed native reserve or selected-position proof', async () => {
  for (const fails of ['native', 'position']) {
    const h = harness({ simulationValue: { err: null, accounts: [{ lamports: fails === 'native' ? 499_999_999 : 1_000_000_000 }, {}, {}] } });
    let calls = 0, secretReads = 0;
    selectedTokenProof(h, [Keypair.generate().publicKey.toBase58()], () => { calls++; return true; });
    h.plan.validateSimulationPosition = () => fails !== 'position';
    const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('Failed proof cannot sign.'); } };
    await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), TransactionFailureError);
    assert.equal(calls, 0); assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
  }
});

test('transfer-fee epoch freshness is checked after final SVM and blocks stale signing or preparation', async () => {
  const h = harness(); let calls = 0, secretReads = 0;
  h.plan.assertTransferFeeQuoteFresh = async () => {
    calls++; assert.equal(h.calls.simulations.length, 1);
    throw Object.assign(new Error('Transfer-fee epoch changed.'), { code: 'STALE_PLAN' });
  };
  const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; throw new Error('A stale epoch cannot sign.'); } };
  await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => error.code === 'STALE_PLAN');
  assert.equal(calls, 1); assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
});

test('active-follow authorization is fresh-checked after SVM before any signing', async () => {
  const h = harness(); let enabled = true, secretReads = 0;
  h.plan.activeFollow = true; h.plan.activeModeId = randomUUID(); h.plan.activeModeRevision = 1;
  h.plan.activeModePortfolioFingerprint = 'a'.repeat(64); h.plan.assertActiveModeAuthorized = () => enabled;
  const simulate = h.connection.simulateTransaction;
  h.connection.simulateTransaction = async (...args) => { const value = await simulate(...args); enabled = false; return value; };
  const wallet = { publicKey: h.wallet.publicKey, get secretKey() { secretReads++; return h.wallet.secretKey; } };
  await assert.rejects(h.executor({ live: true, wallet }).execute(h.plan), error => error.code === 'ACTIVE_MODE_CHANGED');
  assert.equal(secretReads, 0); assert.equal(h.calls.sends.length, 0); assert.deepEqual(h.events, []);
});

test('OFF after prepared but before send clears known-unsent pending; failed cancellation persistence retains uncertainty', async () => {
  for (const persistenceFails of [false, true]) {
    const h = harness(); let enabled = true, pending = null, canceled;
    Object.assign(h.plan, { activeFollow: true, activeModeId: randomUUID(), activeModeRevision: 1,
      activeModePortfolioFingerprint: 'a'.repeat(64), assertActiveModeAuthorized: () => enabled });
    await assert.rejects(h.executor({ live: true, onPrepared: async details => { pending = details; enabled = false; },
      onConfirmed: async result => { canceled = result; if (persistenceFails) throw new Error('disk failed'); pending = null; } }).execute(h.plan),
    error => persistenceFails ? error instanceof UncertainTransactionError && Boolean(error.signature) : error.code === 'ACTIVE_MODE_CHANGED' && !error.signature);
    assert.equal(h.calls.sends.length, 0); assert.equal(canceled.status, 'canceled'); assert.equal(canceled.feeLamports, 0n);
    assert.equal(canceled.activeModeRevision, 1); assert.equal(Boolean(pending), persistenceFails);
  }
});

test('confirmed Meteora 6003/6004 failures remain paid on-chain failures rather than stale unsigned plans', async () => {
  for (const code of [6003, 6004]) {
  const chainError = { InstructionError: [5, { Custom: code }] };
  const h = harness({ confirmError: chainError });
  addDlmmInstruction(h);
  await assert.rejects(h.executor({ live: true }).execute(h.plan), (error) => {
    assert.ok(error instanceof TransactionFailureError);
    assert.equal(error.code, undefined);
    assert.equal(error.status, 'failed');
    assert.deepEqual(error.error, chainError);
    return true;
  });
  assert.equal(h.calls.sends.length, 1);
  assert.equal(h.calls.confirmations.length, 1);
  assert.deepEqual(h.events, ['prepared', 'send', 'confirm', 'failed']);
  }
});

test('paid DLMM failures retain exact signatures and expose bounded final-instruction diagnostics without another RPC', async () => {
  const chainError = { InstructionError: [5, { Custom: 6003 }] }, h = harness({ confirmError: chainError });
  addDlmmInstruction(h);
  const logs = [], persisted = [];
  let failure;
  await assert.rejects(h.executor({ live: true, logger: entry => logs.push(entry), onConfirmed: async result => persisted.push(result) }).execute(h.plan), error => {
    failure = error;
    assert.equal(error.status, 'failed'); assert.equal(error.code, undefined); assert.deepEqual(error.error, chainError);
    assert.match(error.message, /Instruction 5 \(Meteora DLMM\): Custom 6003/);
    assert.equal(error.transactionDiagnostics.instructionIndex, 5);
    assert.equal(error.transactionDiagnostics.programId, 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
    assert.equal(error.transactionDiagnostics.customCode, 6003); return true;
  });
  const log = logs.find(entry => entry.event === 'transaction_failed');
  assert.equal(log.signature, failure.signature); assert.equal(log.signature, persisted[0].signature);
  assert.equal(log.signature, bs58.encode(Transaction.from(h.calls.sends[0].raw).signature));
  assert.equal(log.transactionDiagnostics.customCode, 6003); assert.deepEqual(persisted[0].transactionDiagnostics, log.transactionDiagnostics);
  assert.equal(h.calls.simulations.length, 1); assert.equal(h.calls.sends.length, 1); assert.equal(h.calls.confirmations.length, 1);
  assert.equal(h.calls.sdkConfirmations, 0); assert.equal(h.calls.balances, 2);
});

test('paid-failure diagnostics neither copy arbitrary confirmation text nor let log errors mask a definite failure', async () => {
  const unsafe = 'https://rpc.example/secret?api-key=DO_NOT_LOG';
  const h = harness({ confirmError: { Unrecognized: unsafe } });
  let persisted;
  await assert.rejects(h.executor({ live: true, onConfirmed: async result => { persisted = result; }, logger: entry => {
    if (entry.event === 'transaction_failed') {
      assert.equal(JSON.stringify(entry).includes('DO_NOT_LOG'), false); throw new Error('diagnostic sink unavailable');
    }
  } }).execute(h.plan), error => {
    assert(error instanceof TransactionFailureError); assert.equal(error.status, 'failed');
    assert.equal(error.signature, persisted.signature); assert.equal(error.message.includes('DO_NOT_LOG'), false);
    assert.deepEqual(error.transactionDiagnostics, { logs: [] }); return true;
  });
  assert.equal(h.calls.sends.length, 1); assert.equal(h.calls.confirmations.length, 1);
});

test('missing or below-floor simulated wallet balances are rejected', async () => {
  for (const simulationValue of [
    { accounts: [{ lamports: 900_000_000 }] },
    { err: null, accounts: [] },
    { err: null, accounts: [null] },
    { err: null, accounts: [{ lamports: 499_999_999 }] },
  ]) {
    const h = harness({ simulationValue });
    await assert.rejects(h.executor({ live: true }).execute(h.plan), TransactionFailureError);
    assert.equal(h.calls.sends.length, 0);
  }
});

test('rechecks reserve after simulation and blocks a changed wallet before signing', async () => {
  const h = harness({ freshBalance: 500_000_000 });
  await assert.rejects(h.executor({ live: true }).execute(h.plan), /reserve/);
  assert.equal(h.calls.simulations.length, 1);
  assert.equal(h.calls.sends.length, 0);
});

test('persists the locally calculated signature before submission and confirms it exactly', async () => {
  const h = harness();
  const prepared = [];
  const confirmed = [];
  const result = await h.executor({
    live: true,
    onPrepared: async (details) => { prepared.push(details); h.events.push('prepared'); },
    onConfirmed: async (details) => { confirmed.push(details); h.events.push(details.status); },
  }).execute(h.plan);
  assert.deepEqual(h.events, ['prepared', 'send', 'confirm', 'confirmed']);
  assert.equal(prepared[0].stepIndex, 0);
  assert.equal(prepared[0].totalSteps, 1);
  assert.equal(prepared[0].kind, 'rebalance');
  assert.equal(prepared[0].positionAddress, h.plan.positionAddress);
  assert.equal(prepared[0].lastValidBlockHeight, 1234);
  const signed = Transaction.from(h.calls.sends[0].raw);
  assert.ok(signed.verifySignatures());
  assert.equal(prepared[0].signature, bs58.encode(signed.signature));
  assert.equal(confirmed[0].signature, prepared[0].signature);
  assert.deepEqual(h.calls.confirmations[0].signatures, [prepared[0].signature]);
  assert.deepEqual(h.calls.confirmations[0].config, { searchTransactionHistory: true });
  assert.equal(h.calls.sdkConfirmations, 0);
  assert.equal(h.calls.sends[0].config.maxRetries, 0);
  assert.equal(h.calls.sends[0].config.skipPreflight, true);
  assert.equal(result.status, 'confirmed');
});

test('preserves SDK signer slots and re-signs known additional signers for the guarded message', async () => {
  const h = harness();
  const positionSigner = Keypair.generate();
  h.source.add(SystemProgram.createAccount({
    fromPubkey: h.wallet.publicKey, newAccountPubkey: positionSigner.publicKey,
    lamports: 1, space: 0, programId: SystemProgram.programId,
  }));
  h.source.feePayer = h.wallet.publicKey;
  h.source.recentBlockhash = Keypair.generate().publicKey.toBase58();
  h.source.partialSign(positionSigner);
  const sourceSignature = Buffer.from(h.source.signatures.find((slot) => slot.publicKey.equals(positionSigner.publicKey)).signature);
  h.plan.signers = [positionSigner];
  await h.executor({ live: true }).execute(h.plan);
  const final = Transaction.from(h.calls.sends[0].raw);
  assert.ok(final.verifySignatures());
  assert.ok(final.signatures.find((slot) => slot.publicKey.equals(positionSigner.publicKey)).signature);
  assert.deepEqual(h.source.signatures.find((slot) => slot.publicKey.equals(positionSigner.publicKey)).signature, sourceSignature);
});

test('journal failure before send prevents submission', async () => {
  const h = harness();
  await assert.rejects(h.executor({ live: true, onPrepared: async () => { throw new Error('disk failed'); } }).execute(h.plan), /persist the prepared/);
  assert.equal(h.calls.sends.length, 0);
});

test('submission exceptions are uncertain, preserve exact signature, and never retry automatically', async () => {
  const h = harness({ sendThrows: 'https://rpc.example/?api-key=private-provider-key' });
  await assert.rejects(h.executor({ live: true }).execute(h.plan), (error) => {
    assert.ok(error instanceof UncertainTransactionError);
    assert.equal(error.signature, bs58.encode(Transaction.from(h.calls.sends[0].raw).signature));
    assert.ok(!error.message.includes('private-provider-key'));
    return true;
  });
  assert.equal(h.calls.sends.length, 1);
  assert.equal(h.calls.confirmations.length, 0);
  assert.deepEqual(h.events, ['prepared', 'send']);
});

test('a mismatched RPC signature halts as uncertain', async () => {
  const h = harness({ reportedSignature: 'wrong-signature' });
  await assert.rejects(h.executor({ live: true }).execute(h.plan), UncertainTransactionError);
  assert.equal(h.calls.sends.length, 1);
  assert.equal(h.calls.confirmations.length, 0);
});

test('confirmation exceptions and timeouts halt as uncertain without another send', async () => {
  for (const options of [
    { confirmThrows: 'provider unavailable' },
    { confirmNever: true, config: { confirmationTimeoutMs: 5 } },
    { confirmValue: { value: {} } },
  ]) {
    const h = harness(options);
    await assert.rejects(h.executor({ live: true }).execute(h.plan), UncertainTransactionError);
    assert.equal(h.calls.sends.length, 1);
    assert.equal(h.calls.confirmations.length, 1);
  }
});

test('definite on-chain failure is persisted before an ordinary transaction-failure error', async () => {
  const chainError = { InstructionError: [3, { Custom: 9 }] };
  const h = harness({ confirmError: chainError });
  const statuses = [];
  await assert.rejects(h.executor({
    live: true,
    onConfirmed: async (details) => { statuses.push(details); h.events.push(details.status); },
  }).execute(h.plan), (error) => {
    assert.ok(error instanceof TransactionFailureError);
    assert.equal(error.status, 'failed');
    assert.deepEqual(error.error, chainError);
    return true;
  });
  assert.deepEqual(h.events, ['prepared', 'send', 'confirm', 'failed']);
  assert.equal(statuses[0].status, 'failed');
  assert.equal(h.calls.sends.length, 1);
});

test('journal or logger failure after submission remains uncertain', async () => {
  const h = harness();
  await assert.rejects(h.executor({
    live: true,
    onConfirmed: async () => { throw new Error('disk failed'); },
  }).execute(h.plan), UncertainTransactionError);
  const h2 = harness();
  await assert.rejects(h2.executor({
    live: true,
    logger: () => { throw new Error('logging failed'); },
  }).execute(h2.plan), UncertainTransactionError);
  assert.equal(h.calls.sends.length, 1);
  assert.equal(h2.calls.sends.length, 1);
});

test('serializes execute calls so two actions cannot spend the same headroom', async () => {
  const h = harness();
  let release;
  h.connection.simulateTransaction = async () => new Promise((resolve) => {
    release = () => resolve({ value: { err: null, accounts: [{ lamports: 1_999_994_999 }] } });
  });
  const executor = h.executor();
  const first = executor.execute(h.plan);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(executor.execute(h.plan), /already in flight/);
  release();
  await first;
});

test('processes multiple steps sequentially with per-step budget checks and journal metadata', async () => {
  const h = harness();
  h.plan.transactions.push(new Transaction().add(SystemProgram.transfer({
    fromPubkey: h.wallet.publicKey, toPubkey: h.recipient, lamports: 3n,
  })));
  const prepared = [];
  const result = await h.executor({ live: true, onPrepared: async (details) => prepared.push(details) }).execute(h.plan);
  assert.equal(result.transactions.length, 2);
  assert.deepEqual(prepared.map((entry) => entry.stepIndex), [0, 1]);
  assert.ok(prepared.every((entry) => entry.totalSteps === 2));
  assert.equal(h.calls.simulations.length, 2);
  assert.equal(h.calls.sends.length, 2);
});

test('rejects lowered reserves, mismatched live wallet, unsupported plans and unsafe numeric config', async () => {
  const h = harness();
  assert.throws(() => h.executor({ config: { minReserveLamports: 49_999_999n } }), /below 0.05/);
  assert.throws(() => h.executor({ config: { minReserveLamports: 500_000_000 } }), /BigInt/);
  assert.throws(() => h.executor({ config: { computeUnitLimit: 1_400_001 } }), /computeUnitLimit/);
  assert.throws(() => h.executor({ live: true, wallet: Keypair.generate() }), /matching/);
  assert.throws(() => h.executor({ live: 'false' }), /explicit boolean/);
  await assert.rejects(h.executor().execute({ transactions: [], estimatedRentLamports: 0n }), /at least one/);
  await assert.rejects(h.executor().execute({ ...h.plan, transactions: [{}] }), /legacy Transaction/);
});

test('sanitizes simulation RPC failures rather than exposing credential-bearing provider URLs', async () => {
  const h = harness({ simulationThrows: 'https://rpc.example/?key=private-api-key Custom 6004' });
  await assert.rejects(h.executor({ live: true }).execute(h.plan), (error) => {
    assert.ok(!error.message.includes('private-api-key'));
    assert.equal(error.cause, undefined);
    assert.equal(error.code, undefined, 'provider text must never be interpreted as structured bin drift');
    return true;
  });
  assert.equal(h.calls.sends.length, 0);
});

function versioned(h, addresses = [h.recipient]) {
  const table = new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: {
    deactivationSlot: (1n << 64n) - 1n, lastExtendedSlot: 1, lastExtendedSlotStartIndex: 0,
    authority: h.wallet.publicKey, addresses,
  } });
  h.plan.addressLookupTables = [table];
  h.connection.sendRawTransaction = async (raw, config) => {
    h.calls.sends.push({ raw: Buffer.from(raw), config }); h.events.push('send');
    return bs58.encode(VersionedTransaction.deserialize(raw).signatures[0]);
  };
  return table;
}

test('versioned ALT packets compress wide plans and sign exactly the guarded message simulated and priced', async () => {
  const h = harness({ debit: 0n }), program = Keypair.generate().publicKey, addresses = [];
  for (let index = 0; index < 28; index++) {
    const address = Keypair.generate().publicKey; addresses.push(address);
    h.source.add(new TransactionInstruction({ programId: program, keys: [{ pubkey: address, isSigner: false, isWritable: true }], data: Buffer.from([index]) }));
  }
  assert.throws(() => new Transaction({ feePayer: h.wallet.publicKey, recentBlockhash: h.recipient.toBase58() })
    .add(...h.source.instructions).serialize({ requireAllSignatures: false, verifySignatures: false }));
  versioned(h, [h.recipient, ...addresses]);
  const prepared = [];
  await h.executor({ live: true, onPrepared: async value => prepared.push(value) }).execute(h.plan);
  const simulated = h.calls.simulations[0].transaction, signed = VersionedTransaction.deserialize(h.calls.sends[0].raw);
  assert.equal(signed.version, 0); assert.equal(signed.message.addressTableLookups.length, 1);
  assert(h.calls.sends[0].raw.length <= 1232);
  assert.deepEqual(signed.message.serialize(), simulated.message.serialize());
  assert.deepEqual(signed.message.serialize(), h.calls.fees[0].serialize());
  assert.equal(prepared[0].signature, bs58.encode(signed.signatures[0]));
  const { ed25519 } = createRequire(import.meta.url)('@noble/curves/ed25519');
  assert(ed25519.verify(signed.signatures[0], signed.message.serialize(), h.wallet.publicKey.toBytes()));
  const decompiled = (await import('@solana/web3.js')).TransactionMessage.decompile(signed.message, { addressLookupTableAccounts: h.plan.addressLookupTables });
  assert.equal(decompiled.instructions.length, 2 + 1 + h.source.instructions.length * 2);
  for (let index = 2; index < decompiled.instructions.length; index += 2) {
    const transfer = SystemInstruction.decodeTransfer(decompiled.instructions[index]);
    assert(transfer.fromPubkey.equals(h.wallet.publicKey)); assert(transfer.toPubkey.equals(h.wallet.publicKey)); assert.equal(transfer.lamports, 500000000n);
  }
});

test('versioned signing requires and verifies every actual signer after final safety checks', async () => {
  const { ed25519 } = createRequire(import.meta.url)('@noble/curves/ed25519');
  const h = harness(), extra = Keypair.generate(); versioned(h);
  h.source.add(SystemProgram.createAccount({ fromPubkey: h.wallet.publicKey, newAccountPubkey: extra.publicKey,
    lamports: 1, space: 0, programId: SystemProgram.programId })); h.plan.signers = [extra];
  await h.executor({ live: true }).execute(h.plan);
  const signed = VersionedTransaction.deserialize(h.calls.sends[0].raw);
  assert.equal(signed.signatures.length, 2);
  signed.signatures.forEach((signature, index) => assert(ed25519.verify(signature, signed.message.serialize(), signed.message.staticAccountKeys[index].toBytes())));
  const missing = harness(); versioned(missing);
  missing.source.add(SystemProgram.createAccount({ fromPubkey: missing.wallet.publicKey, newAccountPubkey: Keypair.generate().publicKey,
    lamports: 1, space: 0, programId: SystemProgram.programId }));
  await assert.rejects(missing.executor({ live: true }).execute(missing.plan), /sign or serialize/);
  assert.equal(missing.calls.simulations.length, 1); assert.equal(missing.calls.sends.length, 0); assert.equal(missing.events.includes('prepared'), false);
  const wrong = harness(); versioned(wrong);
  const wrongWallet = { publicKey: wrong.wallet.publicKey, secretKey: Keypair.generate().secretKey };
  await assert.rejects(wrong.executor({ live: true, wallet: wrongWallet }).execute(wrong.plan), /sign or serialize/);
  assert.equal(wrong.calls.sends.length, 0); assert.equal(wrong.events.includes('prepared'), false);
});

test('invalid, inactive, duplicate or oversized lookup tables fail before simulation and preparation', async () => {
  for (const change of [() => [], () => [null], table => [table, table], table => [{ ...table }],
    table => { table.state.deactivationSlot = 123n; return [table]; },
    table => { table.state.addresses = [undefined]; return [table]; },
    table => { table.state.lastExtendedSlotStartIndex = 256; return [table]; }]) {
    const h = harness(), table = versioned(h); h.plan.addressLookupTables = change(table);
    await assert.rejects(h.executor({ live: true }).execute(h.plan), { code: 'LOOKUP_TABLE_INVALID' });
    assert.equal(h.calls.balances, 0); assert.equal(h.calls.simulations.length, 0); assert.equal(h.calls.sends.length, 0);
  }
  const h = harness(); versioned(h);
  h.source.add(new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.alloc(2000) }));
  await assert.rejects(h.executor({ live: true }).execute(h.plan), { code: 'TRANSACTION_PACKET_TOO_LARGE' });
  assert.equal(h.calls.simulations.length, 0); assert.equal(h.calls.sends.length, 0); assert.equal(h.events.includes('prepared'), false);
});

test('versioned packets still enforce failed simulation, reserve floors and pre-sign message immutability', async () => {
  for (const settings of [{ simulationError: 'InvalidArgument' }, { postBalance: 499999999 }, { freshBalance: 500000000 }]) {
    const h = harness(settings); versioned(h);
    await assert.rejects(h.executor({ live: true }).execute(h.plan));
    assert.equal(h.calls.sends.length, 0); assert.equal(h.events.includes('prepared'), false);
  }
  const h = harness(); versioned(h); const simulate = h.connection.simulateTransaction;
  h.connection.simulateTransaction = async (...args) => { const result = await simulate(...args);
    args[0].message.compiledInstructions[3].data[0] ^= 1; return result; };
  await assert.rejects(h.executor({ live: true }).execute(h.plan), /sign or serialize/);
  assert.equal(h.calls.sends.length, 0); assert.equal(h.events.includes('prepared'), false);
});

test('edge OFF after preparation cancels the exact unsent versioned signature', async () => {
  const h = harness(); versioned(h); let checks = 0; const confirmed = [], prepared = [];
  Object.assign(h.plan, { edgeFollow: true, edgeModeId: randomUUID(), edgeModeRevision: 3,
    edgeModePortfolioFingerprint: 'a'.repeat(64), edgeWidth: 20, conversionPolicy: 'full', assertEdgeModeAuthorized: () => ++checks < 3 });
  await assert.rejects(h.executor({ live: true, onPrepared: async value => prepared.push(value),
    onConfirmed: async value => confirmed.push(value) }).execute(h.plan), { code: 'EDGE_MODE_CHANGED' });
  assert.equal(h.calls.sends.length, 0); assert.equal(prepared.length, 1); assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].signature, prepared[0].signature); assert.equal(confirmed[0].status, 'canceled');
  assert.equal(confirmed[0].error, 'EDGE_MODE_CHANGED'); assert.equal(confirmed[0].feeLamports, 0n);
  assert.equal(prepared[0].edgeModeId, h.plan.edgeModeId);
  assert.equal(prepared[0].edgeWidth, 20); assert.equal(confirmed[0].edgeWidth, 20); assert.equal(confirmed[0].conversionPolicy, 'full');
});

test('edge width and conversion policy survive dry-run, prepared and confirmed receipts', async () => {
  for (const live of [false, true]) {
    const h = harness(); versioned(h); const prepared = [], confirmed = [];
    Object.assign(h.plan, { edgeFollow: true, edgeModeId: randomUUID(), edgeModeRevision: 7,
      edgeModePortfolioFingerprint: 'b'.repeat(64), edgeWidth: 100, conversionPolicy: 'full', assertEdgeModeAuthorized: () => true });
    const result = await h.executor({ live, onPrepared: async receipt => prepared.push(receipt), onConfirmed: async receipt => confirmed.push(receipt) }).execute(h.plan);
    const receipts = [...result.transactions, ...prepared, ...confirmed];
    assert.equal(receipts.length, live ? 3 : 1);
    for (const receipt of receipts) {
      assert.equal(receipt.edgeModeId, h.plan.edgeModeId); assert.equal(receipt.edgeModeRevision, 7);
      assert.equal(receipt.edgeModePortfolioFingerprint, h.plan.edgeModePortfolioFingerprint);
      assert.equal(receipt.edgeWidth, 100); assert.equal(receipt.conversionPolicy, 'full');
    }
  }
});

test('unsigned preview returns owner, LP, token and extra account snapshots without logging raw data', async () => {
  const h = harness(), token = Keypair.generate().publicKey.toBase58(), extra = Keypair.generate().publicKey.toBase58(); versioned(h);
  const ownerAccount = { lamports: 1000000000 }, lpAccount = { marker: 'lp' }, tokenAccount = { marker: 'token' }, extraAccount = { marker: 'pool' };
  h.plan.expectedSimulationPosition = { address: h.plan.positionAddress, owner: h.wallet.publicKey.toBase58() };
  h.plan.validateSimulationPosition = account => account === lpAccount;
  h.plan.expectedSimulationTokenAccounts = [token]; h.plan.validateSimulationTokenAccounts = accounts => accounts.length === 1 && accounts[0] === tokenAccount;
  h.plan.previewAccountAddresses = [extra];
  const logs = []; h.connection.simulateTransaction = async (transaction, config) => {
    h.calls.simulations.push({ transaction, config });
    return { context: { slot: 200 }, value: { err: null, accounts: [ownerAccount, lpAccount, tokenAccount, extraAccount] } };
  };
  const readOnlyWallet = { publicKey: h.wallet.publicKey, get secretKey() { throw new Error('No signing during a preview.'); } };
  const result = await h.executor({ wallet: readOnlyWallet, logger: value => logs.push(value) }).execute(h.plan);
  assert.deepEqual(result.transactions[0].previewAccounts, { [h.wallet.publicKey.toBase58()]: ownerAccount,
    [h.plan.positionAddress]: lpAccount, [token]: tokenAccount, [extra]: extraAccount });
  assert.deepEqual(result.transactions[0].simulationContext, { slot: 200 });
  assert.equal(h.calls.sends.length, 0); assert.equal(h.events.length, 0);
  assert(logs.every(value => !Object.hasOwn(value, 'previewAccounts')));
  assert.equal(logs.at(-1).previewAccountCount, 4);
});

test('previews reject live use, duplicate keys, more than20 accounts and incomplete or malformed results', async () => {
  for (const addresses of [[], ['bad'], new Array(1), [null], [Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()]]) {
    const h = harness(); h.plan.previewAccountAddresses = addresses;
    const live = addresses.length === 2;
    await assert.rejects(h.executor({ live }).execute(h.plan), { code: 'PREVIEW_INVALID' });
    assert.equal(h.calls.simulations.length, 0); assert.equal(h.calls.sends.length, 0);
  }
  for (const mode of ['duplicate', 'owner', 'too-many', 'multiple-transactions']) {
    const h = harness(), extra = Keypair.generate().publicKey.toBase58(); h.plan.previewAccountAddresses = [extra];
    if (mode === 'duplicate') h.plan.previewAccountAddresses.push(extra);
    if (mode === 'owner') h.plan.previewAccountAddresses = [h.wallet.publicKey.toBase58()];
    if (mode === 'too-many') h.plan.previewAccountAddresses = Array.from({ length: 17 }, () => Keypair.generate().publicKey.toBase58());
    if (mode === 'multiple-transactions') h.plan.transactions.push(h.source);
    await assert.rejects(h.executor().execute(h.plan), { code: 'PREVIEW_INVALID' }); assert.equal(h.calls.simulations.length, 0);
  }
  for (const mode of ['no-context', 'negative-slot', 'missing', 'sparse']) {
    const h = harness(); h.plan.previewAccountAddresses = [Keypair.generate().publicKey.toBase58()];
    h.connection.simulateTransaction = async () => { const accounts = [{ lamports: 1000000000 }, null];
      if (mode === 'missing') accounts.pop(); if (mode === 'sparse') delete accounts[1];
      return { context: mode === 'no-context' ? undefined : { slot: mode === 'negative-slot' ? -1 : 100 }, value: { err: null, accounts } }; };
    await assert.rejects(h.executor().execute(h.plan), { code: 'PREVIEW_INCOMPLETE' });
    assert.equal(h.calls.sends.length, 0); assert.equal(h.events.length, 0);
  }
});
