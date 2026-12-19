import bs58 from 'bs58';
import fs from 'node:fs';
import { createPublicKey, createPrivateKey, createHash, sign as signBytes, verify as verifySignature } from 'node:crypto';
import { createRequire } from 'node:module';
import { isRpcRateLimitError, isRpcUnavailableError } from './rpc.mjs';
import { waitForSignatureStatus } from './confirmation.mjs';
import { compileV1Transaction, attachV1Signature } from './v1-transaction.mjs';
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  AddressLookupTableAccount,
} from '@solana/web3.js';
import { MIN_RESERVE_LAMPORTS, DEFAULT_RESERVE_LAMPORTS, assertReserve } from './strategy.mjs';
import { assertPositionCreditLedger, positionCreditInstructionDigest } from './position-credit-ledger.mjs';
import { activeRecyclePolicy } from './active-recycle-credit-ledger.mjs';
import { activeCompatiblePolicy } from './active-compatible-credit-ledger.mjs';
import { assertProtectedWalletBalances } from './position-balance-guards.mjs';
import { normalizePoolDescriptor } from './pool-config.mjs';

// The pinned official Meteora DLMM IDL assigns 6003/6004 to amount/bin slippage.
// Those codes are meaningful only for this program and unsigned simulation.
const METEORA_DLMM_PROGRAM = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
const require = createRequire(import.meta.url);
const { BorshInstructionCoder } = require('@coral-xyz/anchor');
const dlmmIdl = require('@meteora-ag/dlmm').IDL;
const dlmmInstructionCoder = new BorshInstructionCoder(dlmmIdl);
const definitePreflightRejections = new WeakMap();

function canonicalDlmmInstruction(instruction) {
  if (!instruction?.programId?.equals(METEORA_DLMM_PROGRAM) || !Buffer.isBuffer(instruction.data)) return null;
  try {
    const decoded = dlmmInstructionCoder.decode(instruction.data);
    return decoded && dlmmInstructionCoder.encode(decoded.name, decoded.data).equals(instruction.data) ? decoded : null;
  } catch { return null; }
}

/** Enforce the no-claim policy on the actual SDK instruction bytes, not labels. */
function assertFeeManagementPolicy(plan, config, instructionGroups = null) {
  if (config.manageFees !== false) return;
  const reject = () => { throw new TransactionFailureError('Automatic fee claiming and reinvestment are disabled. Earned fees must remain unclaimed.',
    { code: 'FEE_MANAGEMENT_DISABLED' }); };
  const zero = value => value === undefined || value === 0n || value === '0';
  if (plan.claimsFees === true || plan.compoundOnly === true ||
      ['compound_equal', 'compound_spot', 'reinvest_spot'].includes(plan.activeAction) || plan.edgeAction === 'compound_equal' ||
      plan.positionCarry != null || ['claimedFeeXRaw', 'claimedFeeYRaw', 'authorizedPositionCreditsXRaw', 'authorizedPositionCreditsYRaw']
        .some(key => !zero(plan[key])) || ['usedXRaw', 'usedYRaw'].some(key => !zero(plan.positionResidualIntent?.[key]))) reject();
  const groups = instructionGroups ?? plan.transactions.map(transaction => transaction?.instructions);
  for (const group of groups) {
    if (!Array.isArray(group)) reject();
    for (const instruction of group) {
      if (!instruction?.programId?.equals(METEORA_DLMM_PROGRAM)) continue;
      const decoded = canonicalDlmmInstruction(instruction);
      // An unrecognized DLMM packet cannot establish that it leaves fees alone.
      if (!decoded) reject();
      const name = decoded.name.replaceAll('_', '').toLowerCase();
      if (['claimfee', 'claimfee2', 'claimreward', 'claimreward2'].includes(name)) reject();
      if (name === 'rebalanceliquidity') {
        const params = decoded.data?.params;
        const flags = Object.entries(params ?? {}).filter(([key]) => ['shouldclaimfee', 'shouldclaimreward'].includes(key.replaceAll('_', '').toLowerCase()));
        if (flags.length !== 2 || flags.some(([, value]) => value !== false)) reject();
      }
    }
  }
}

function isUnsignedDlmmSlippage(error, finalInstructions) {
  if (!error || typeof error !== 'object' || Object.keys(error).length !== 1 || !Object.hasOwn(error, 'InstructionError')) return false;
  const failure = error.InstructionError;
  if (!Array.isArray(failure) || failure.length !== 2) return false;
  const [index, detail] = failure;
  if (!Number.isSafeInteger(index) || index < 0 || index >= finalInstructions.length ||
      !detail || typeof detail !== 'object' || Array.isArray(detail) ||
      Object.keys(detail).length !== 1 || !Object.hasOwn(detail, 'Custom') || ![6003, 6004].includes(detail.Custom)) return false;
  return finalInstructions[index].programId.equals(METEORA_DLMM_PROGRAM);
}

function isUnsignedDlmmSwapQuoteChanged(error, finalInstructions) {
  if (!error || typeof error !== 'object' || Object.keys(error).length !== 1 || !Object.hasOwn(error, 'InstructionError')) return false;
  const failure = error.InstructionError;
  if (!Array.isArray(failure) || failure.length !== 2) return false;
  const [index, detail] = failure;
  if (!Number.isSafeInteger(index) || index < 0 || index >= finalInstructions.length ||
      !detail || typeof detail !== 'object' || Array.isArray(detail) || Object.keys(detail).length !== 1 ||
      !Object.hasOwn(detail, 'Custom') || detail.Custom !== 6039) return false;
  const instruction = finalInstructions[index];
  return canonicalDlmmInstruction(instruction)?.name === 'swap2';
}

function definiteDlmmPreflightRejection(response, finalInstructions) {
  if (!response || typeof response !== 'object' || Array.isArray(response) || response.jsonrpc !== '2.0' ||
      !Object.hasOwn(response, 'id') || !(typeof response.id === 'string' || Number.isSafeInteger(response.id)) ||
      Object.keys(response).length !== 3 || !Object.hasOwn(response, 'error') || Object.hasOwn(response, 'result')) return null;
  const error = response.error;
  if (!error || typeof error !== 'object' || Array.isArray(error) || error.code !== -32002 ||
      !Object.hasOwn(error, 'code') || !Object.hasOwn(error, 'data') ||
      !error.data || typeof error.data !== 'object' || Array.isArray(error.data) || !Object.hasOwn(error.data, 'err')) return null;
  const failure = error.data.err;
  if (!failure || typeof failure !== 'object' || Array.isArray(failure) || Object.keys(failure).length !== 1 ||
      !Object.hasOwn(failure, 'InstructionError') || !Array.isArray(failure.InstructionError) || failure.InstructionError.length !== 2) return null;
  const [index, detail] = failure.InstructionError;
  if (!Number.isSafeInteger(index) || index < 0 || index >= finalInstructions.length || !detail ||
      typeof detail !== 'object' || Array.isArray(detail) || Object.keys(detail).length !== 1 || !Object.hasOwn(detail, 'Custom')) return null;
  const decoded = canonicalDlmmInstruction(finalInstructions[index]), code = detail.Custom;
  const expectedName = { 6003: 'ExceededAmountSlippageTolerance', 6004: 'ExceededBinSlippageTolerance', 6039: 'InsufficientOutAmount' }[code];
  if (!Number.isSafeInteger(code) || !expectedName || dlmmIdl.errors.find(error => error.code === code)?.name !== expectedName ||
      (code === 6039 ? decoded?.name !== 'swap2' : decoded?.name !== 'rebalance_liquidity')) return null;
  return { replanReason: code === 6039 ? 'swap_quote_changed_before_submission' : code === 6003
    ? 'position_amounts_changed_before_submission' : 'active_bin_changed_before_submission',
    transactionDiagnostics: simulationDiagnostics({ err: failure, logs: error.data.logs }, finalInstructions) };
}

async function sendEqualWithPreflight(connection, bytes, options, finalInstructions) {
  // The pinned public SDK discards JSON-RPC error codes. Its configured request
  // transport retains the exact -32002 preflight result without inspecting text.
  if (typeof connection._rpcRequest !== 'function') return connection.sendRawTransaction(bytes, options);
  const response = await connection._rpcRequest('sendTransaction', [Buffer.from(bytes).toString('base64'), { encoding: 'base64', ...options }]);
  const rejection = definiteDlmmPreflightRejection(response, finalInstructions);
  if (rejection) {
    const error = new Error('The RPC rejected the transaction during preflight; nothing was submitted.');
    definitePreflightRejections.set(error, rejection);
    throw error;
  }
  if (!response || typeof response !== 'object' || Array.isArray(response) || response.jsonrpc !== '2.0' ||
      !Object.hasOwn(response, 'id') || !(typeof response.id === 'string' || Number.isSafeInteger(response.id)) ||
      Object.keys(response).length !== 3 || !Object.hasOwn(response, 'result') || Object.hasOwn(response, 'error') || typeof response.result !== 'string') {
    throw new Error('The RPC did not return a verifiable equal-value submission result.');
  }
  return response.result;
}

const PUBLIC_INSTRUCTION_ERRORS = new Set(['GenericError', 'InvalidArgument', 'InvalidInstructionData', 'InvalidAccountData',
  'AccountDataTooSmall', 'InsufficientFunds', 'IncorrectProgramId', 'MissingRequiredSignature', 'AccountAlreadyInitialized',
  'UninitializedAccount', 'AccountNotExecutable', 'AccountNotRentExempt', 'InvalidSeeds', 'InvalidRealloc',
  'ComputationalBudgetExceeded', 'ProgramFailedToComplete', 'ProgramFailedToCompile', 'PrivilegeEscalation',
  'ReadonlyLamportChange', 'ReadonlyDataModified', 'ExternalAccountLamportSpend', 'ExternalAccountDataModified',
  'InvalidAccountOwner', 'IllegalOwner', 'NotEnoughAccountKeys', 'AccountBorrowFailed', 'UnsupportedProgramId']);
const PUBLIC_TRANSACTION_ERRORS = new Set(['AccountInUse', 'AccountLoadedTwice', 'AccountNotFound', 'ProgramAccountNotFound',
  'InsufficientFundsForFee', 'InvalidAccountForFee', 'AlreadyProcessed', 'BlockhashNotFound', 'SanitizeFailure',
  'InvalidAccountIndex', 'SignatureFailure', 'InvalidProgramForExecution', 'CallChainTooDeep', 'InsufficientFundsForRent',
  'InvalidLoadedAccountsDataSizeLimit', 'MaxLoadedAccountsDataSizeExceeded']);

function publicSimulationLog(line) {
  if (typeof line !== 'string') return null;
  const program = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (invoke \[\d{1,2}\]|success|consumed \d{1,12} of \d{1,12} compute units)(?:$|\s)/.exec(line);
  if (program) return `Program ${program[1]} ${program[2]}`;
  const failed = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed:/.exec(line);
  if (failed) {
    const code = /\bcustom program error: (0x[0-9a-f]{1,8})(?:$|\s)/i.exec(line);
    return `Program ${failed[1]} failed${code ? `: custom program error: ${code[1]}` : ''}`;
  }
  const instruction = /^Program log: Instruction: ([A-Za-z][A-Za-z0-9_]{0,79})(?:$|\s)/.exec(line);
  if (instruction) return `Program log: Instruction: ${instruction[1]}`;
  if (!line.startsWith('Program log: AnchorError')) return null;
  const code = /\bError Code: ([A-Za-z][A-Za-z0-9_]{0,79})\./.exec(line);
  const number = /\bError Number: (\d{1,10})\./.exec(line);
  const account = /\bcaused by account: ([A-Za-z][A-Za-z0-9_]{0,63})\./.exec(line);
  return `Program log: AnchorError${account ? ` caused by account: ${account[1]}.` : ''}${code ? ` Error Code: ${code[1]}.` : ''}${number ? ` Error Number: ${number[1]}.` : ''}`;
}

/** Extract public SVM diagnostics only; never serialize provider bodies or arbitrary error objects. */
function simulationDiagnostics(value, instructions) {
  const diagnostics = {};
  const failure = value?.err?.InstructionError;
  if (Array.isArray(failure) && failure.length === 2 && Number.isSafeInteger(failure[0]) &&
      failure[0] >= 0 && failure[0] < instructions.length) {
    diagnostics.instructionIndex = failure[0];
    diagnostics.programId = instructions[failure[0]].programId.toBase58();
    const detail = failure[1];
    if (Number.isSafeInteger(detail?.Custom) && detail.Custom >= 0 && detail.Custom <= 0xffffffff) diagnostics.customCode = detail.Custom;
    else if (PUBLIC_INSTRUCTION_ERRORS.has(detail)) diagnostics.instructionError = detail;
  } else if (PUBLIC_TRANSACTION_ERRORS.has(value?.err)) diagnostics.transactionError = value.err;
  const logs = Array.isArray(value?.logs) ? value.logs : [];
  diagnostics.logs = logs.map(publicSimulationLog).filter(Boolean).slice(-8);
  for (const line of diagnostics.logs) {
    const anchor = /\bError Code: ([A-Za-z][A-Za-z0-9_]{0,79})\./.exec(line);
    const account = /\bcaused by account: ([A-Za-z][A-Za-z0-9_]{0,63})\./.exec(line);
    if (anchor) diagnostics.anchorError = anchor[1];
    if (account) diagnostics.accountName = account[1];
  }
  return diagnostics;
}

function diagnosticMessage(diagnostics) {
  const location = diagnostics.instructionIndex === undefined ? '' : `Instruction ${diagnostics.instructionIndex} (${diagnostics.programId === METEORA_DLMM_PROGRAM.toBase58() ? 'Meteora DLMM' : diagnostics.programId})`;
  const reason = [diagnostics.customCode === undefined ? null : `Custom ${diagnostics.customCode}`,
    diagnostics.instructionError, diagnostics.transactionError,
    diagnostics.anchorError ? `${diagnostics.anchorError}${diagnostics.accountName ? ` (${diagnostics.accountName})` : ''}` : null].filter(Boolean).join(', ');
  return [location, reason].filter(Boolean).join(': ');
}

export { settings as rpcPreviewSettings, copyInstructions as copyPreviewInstructions,
  lookupTables as validatePreviewLookupTables, guardedTransaction as guardedPreviewTransaction,
  isUnsignedDlmmSlippage, isUnsignedDlmmSwapQuoteChanged, simulationDiagnostics };

export class TransactionFailureError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'TransactionFailureError';
    Object.assign(this, details);
  }
}

export { TransactionFailureError as TxFailureError };

/** A transaction may have landed. Reconcile its exact signature before any retry. */
export class UncertainTransactionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'UncertainTransactionError';
    Object.assign(this, details);
  }
}

function amount(value, name) {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new TypeError(`${name} must be a nonnegative BigInt lamport amount.`);
  }
  return value;
}

function rpcAmount(value, name) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TransactionFailureError(`RPC returned an invalid ${name}.`);
  }
  return BigInt(value);
}

function decodedAmount(value) {
  if (typeof value === 'bigint') return amount(value, 'instruction lamports');
  return rpcAmount(value, 'instruction lamport amount');
}

function settings(input = {}) {
  const config = {
    minReserveLamports: input.minReserveLamports ?? DEFAULT_RESERVE_LAMPORTS,
    priorityFeeLamports: input.priorityFeeLamports ?? 50_000n,
    maxTxFeeLamports: input.maxTxFeeLamports ?? 100_000n,
    computeUnitLimit: input.computeUnitLimit ?? 1_400_000,
    confirmationTimeoutMs: input.confirmationTimeoutMs ?? 60_000,
    stopRequestFile: input.stopRequestFile,
    manageFees: input.manageFees,
  };
  amount(config.minReserveLamports, 'minReserveLamports');
  amount(config.priorityFeeLamports, 'priorityFeeLamports');
  amount(config.maxTxFeeLamports, 'maxTxFeeLamports');
  if (config.minReserveLamports < MIN_RESERVE_LAMPORTS) {
    throw new RangeError('The native SOL reserve cannot be below 0.05 SOL.');
  }
  if (!Number.isSafeInteger(config.computeUnitLimit) || config.computeUnitLimit < 1 || config.computeUnitLimit > 1_400_000) {
    throw new RangeError('computeUnitLimit must be an integer from 1 to 1400000.');
  }
  if (!Number.isSafeInteger(config.confirmationTimeoutMs) || config.confirmationTimeoutMs < 1) {
    throw new RangeError('confirmationTimeoutMs must be a positive integer.');
  }
  if (config.manageFees !== undefined && typeof config.manageFees !== 'boolean') throw new TypeError('manageFees must be a boolean.');
  return config;
}

function copyInstructions(source, owner) {
  if (!(source instanceof Transaction)) {
    throw new TypeError('Each execution-plan transaction must be a legacy Transaction.');
  }
  if (source.nonceInfo) {
    throw new TransactionFailureError('Durable-nonce transactions are not supported by this executor.');
  }
  if (source.feePayer && !source.feePayer.equals(owner)) {
    throw new TransactionFailureError('Transaction fee payer does not match the bot wallet.');
  }
  const instructions = source.instructions.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));
  if (instructions.length === 0) {
    throw new TransactionFailureError('Execution plan contains no position instructions.');
  }
  return instructions;
}

function lookupTables(plan) {
  if (!Object.hasOwn(plan, 'addressLookupTables')) return null;
  const tables = plan.addressLookupTables, seen = new Set(), u64Max = (1n << 64n) - 1n;
  if (!Array.isArray(tables) || tables.length < 1 || tables.length > 3) throw new TransactionFailureError('Invalid versioned address lookup tables.', { code: 'LOOKUP_TABLE_INVALID' });
  return [...tables].map(table => {
    const state = table?.state;
    if (!(table instanceof AddressLookupTableAccount) || !(table.key instanceof PublicKey) || seen.has(table.key.toBase58()) ||
        state?.deactivationSlot !== u64Max || !Number.isSafeInteger(state?.lastExtendedSlot) || state.lastExtendedSlot < 0 ||
        !Number.isSafeInteger(state?.lastExtendedSlotStartIndex) || state.lastExtendedSlotStartIndex < 0 || state.lastExtendedSlotStartIndex > 255 ||
        !Array.isArray(state?.addresses) || state.addresses.length < 1 || state.addresses.length > 256 ||
        state.lastExtendedSlotStartIndex > state.addresses.length || [...state.addresses].some(address => !(address instanceof PublicKey)) ||
        (state.authority != null && !(state.authority instanceof PublicKey))) {
      throw new TransactionFailureError('Invalid, duplicate or deactivated versioned address lookup table.', { code: 'LOOKUP_TABLE_INVALID' });
    }
    seen.add(table.key.toBase58());
    return new AddressLookupTableAccount({ key: new PublicKey(table.key.toBytes()), state: { ...state,
      addresses: state.addresses.map(address => new PublicKey(address.toBytes())) } });
  });
}

function signVersioned(transaction, signers, owner) {
  const message = transaction.message, required = message.staticAccountKeys.slice(0, message.header.numRequiredSignatures);
  if (!required[0]?.equals(owner) || required.some(key => !signers.some(signer => signer.publicKey.equals(key)))) {
    throw new Error('Every versioned transaction signer must be supplied explicitly.');
  }
  transaction.sign(signers);
  const bytes = message.serialize(), prefix = Buffer.from('302a300506032b6570032100', 'hex');
  if (transaction.signatures.length !== required.length || required.some((key, index) => {
    const signature = transaction.signatures[index];
    if (!signature || signature.length !== 64 || !signature.some(byte => byte !== 0)) return true;
    const publicKey = createPublicKey({ key: Buffer.concat([prefix, key.toBuffer()]), type: 'spki', format: 'der' });
    return !verifySignature(null, bytes, publicKey, signature);
  })) throw new Error('Invalid or incomplete versioned transaction signatures.');
  return transaction.serialize();
}

function signV1(transaction, signers, owner) {
  if (signers.length !== 1 || !signers[0]?.publicKey?.equals(owner) ||
      !(signers[0].secretKey instanceof Uint8Array) || signers[0].secretKey.length !== 64 ||
      transaction.message.header.numRequiredSignatures !== 1 || !transaction.message.staticAccountKeys[0]?.equals(owner)) {
    throw new Error('V1 requires the matching single wallet signer.');
  }
  const bytes = transaction.message.serialize();
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(signers[0].secretKey.subarray(0, 32))]), type: 'pkcs8', format: 'der' });
  const signature = signBytes(null, bytes, privateKey);
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), owner.toBuffer()]), type: 'spki', format: 'der' });
  if (!verifySignature(null, bytes, publicKey, signature)) throw new Error('The V1 wallet signature does not match the owner.');
  return attachV1Signature(transaction, signature);
}

function maximumNativeDebit(instructions, owner, estimatedRentLamports) {
  let transfers = 0n;
  let explicitRent = 0n;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(SystemProgram.programId)) continue;
    let kind;
    try {
      kind = SystemInstruction.decodeInstructionType(instruction);
      if (kind === 'Transfer') {
        const transfer = SystemInstruction.decodeTransfer(instruction);
        if (transfer.fromPubkey.equals(owner) && !transfer.toPubkey.equals(owner)) {
          transfers += decodedAmount(transfer.lamports);
        }
      } else if (kind === 'TransferWithSeed') {
        const transfer = SystemInstruction.decodeTransferWithSeed(instruction);
        if (transfer.fromPubkey.equals(owner) && !transfer.toPubkey.equals(owner)) {
          transfers += decodedAmount(transfer.lamports);
        }
      } else if (kind === 'Create' || kind === 'CreateWithSeed') {
        const create = kind === 'Create'
          ? SystemInstruction.decodeCreateAccount(instruction)
          : SystemInstruction.decodeCreateWithSeed(instruction);
        if (create.fromPubkey.equals(owner)) explicitRent += decodedAmount(create.lamports);
      }
    } catch {
      throw new TransactionFailureError('Could not conservatively decode a System Program instruction.');
    }
  }
  // The rent budget covers both direct account funding and inner-program rent.
  // Wrapping transfers and tips are counted separately and never offset by refunds.
  return transfers + (explicitRent > estimatedRentLamports ? explicitRent : estimatedRentLamports);
}

function guardedTransaction(source, instructions, owner, config, latest) {
  const transaction = new Transaction({ feePayer: owner, recentBlockhash: latest.blockhash });
  transaction.lastValidBlockHeight = latest.lastValidBlockHeight;
  const microLamports = config.priorityFeeLamports * 1_000_000n / BigInt(config.computeUnitLimit);
  transaction.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: config.computeUnitLimit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
  );
  const checkReserve = () => SystemProgram.transfer({
    fromPubkey: owner,
    toPubkey: owner,
    lamports: config.minReserveLamports,
  });
  transaction.add(checkReserve());
  for (const instruction of instructions) transaction.add(instruction, checkReserve());
  // Keep SDK partial-signature slots. Known signers are signed again against the
  // final guarded message; a missing/invalid SDK signature fails serialization.
  transaction.signatures = source.signatures.map(({ publicKey, signature }) => ({
    publicKey,
    signature: signature === null ? null : Buffer.from(signature),
  }));
  return transaction;
}

async function confirmWithin(connection, transactionDetails, timeoutMs) {
  try {
    return await waitForSignatureStatus(connection, transactionDetails, timeoutMs);
  } catch (error) {
    // Provider error strings may contain credential-bearing RPC URLs.
    const limited = isRpcRateLimitError(error), unavailable = isRpcUnavailableError(error);
    throw new UncertainTransactionError(
      error?.code === 'CONFIRMATION_TIMEOUT'
        ? 'Confirmation timed out; reconcile the prepared signature before retrying.'
        : 'Confirmation outcome is unknown; reconcile the prepared signature before retrying.',
      { ...transactionDetails, ...(limited || unavailable ? { code: limited ? 'RPC_RATE_LIMITED' : 'RPC_UNAVAILABLE',
        retryAfterMs: Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : 10000 } : {}) },
    );
  }
}

function positionResidualSettings(plan, owner, config) {
  const fields = ['positionResidualTracking', 'positionResidualIntent', 'positionCarry',
    'authorizedPositionCreditsXRaw', 'authorizedPositionCreditsYRaw', 'protectedWalletBalances'];
  if (!fields.some(field => Object.hasOwn(plan, field))) return null;
  const invalid = () => { throw new TransactionFailureError('Position residual tracking or its protected wallet certificate is invalid.', { code: 'POSITION_RESIDUAL_INVALID' }); };
  if (plan.positionResidualTracking !== true || !(plan.activeEqual === true && [5, 6].includes(plan.strategyVersion) || activeRecyclePolicy(plan) || activeCompatiblePolicy(plan) || plan.edgeEqual === true && plan.strategyVersion === 4) ||
      plan.transactions.length !== 1) invalid();
  const intent = plan.positionResidualIntent, required = ['version', 'owner', 'pool', 'positionAddress', 'stateRevision', 'creditXRaw', 'creditYRaw', 'usedXRaw', 'usedYRaw'];
  if (!intent || typeof intent !== 'object' || Array.isArray(intent) || Object.keys(intent).length !== required.length ||
      !required.every(field => Object.hasOwn(intent, field)) || intent.version !== 1 || intent.owner !== owner.toBase58() || intent.positionAddress !== plan.positionAddress ||
      !Number.isSafeInteger(intent.stateRevision) || intent.stateRevision < 0) invalid();
  const raw = value => {
    if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > (1n << 64n) - 1n) invalid();
    return BigInt(value);
  };
  let pool, selected;
  try { pool = normalizePoolDescriptor(intent.pool); selected = normalizePoolDescriptor(plan.pool); } catch { invalid(); }
  if (['address', 'tokenX', 'tokenY', 'programX', 'programY', 'decimalsX', 'decimalsY', 'nativeSolSide'].some(field => pool[field] !== selected[field])) invalid();
  const stock = { X: raw(intent.creditXRaw), Y: raw(intent.creditYRaw) }, used = { X: raw(intent.usedXRaw), Y: raw(intent.usedYRaw) };
  if (used.X > stock.X || used.Y > stock.Y) invalid();
  if (activeCompatiblePolicy(plan) && ['recycle_up', 'recycle_down'].includes(plan.activeAction) && (used.X !== 0n || used.Y !== 0n)) invalid();
  const positive = used.X > 0n || used.Y > 0n;
  for (const side of ['X', 'Y']) {
    const authorized = plan[`authorizedPositionCredits${side}Raw`];
    if (authorized !== undefined && (typeof authorized !== 'bigint' || authorized !== used[side]) || positive && authorized === undefined) invalid();
  }
  let protectedBalances = null;
  if (positive) {
    const carry = plan.positionCarry;
    if (!carry || carry.version !== 1 || !/^[0-9a-f]{64}$/.test(carry.receiptId ?? '') || carry.owner !== intent.owner ||
        carry.poolAddress !== pool.address || carry.positionAddress !== intent.positionAddress || raw(carry.xRaw) !== used.X || raw(carry.yRaw) !== used.Y ||
        typeof plan.assertPositionCarryAuthorized !== 'function') invalid();
    protectedBalances = assertProtectedWalletBalances({ owner, pool, protectedWalletBalances: plan.protectedWalletBalances, minReserveLamports: config.minReserveLamports });
  } else if (plan.positionCarry !== undefined || plan.protectedWalletBalances !== undefined) invalid();
  const canonicalIntent = { ...intent, pool };
  const certificate = JSON.stringify({ intent: canonicalIntent, carry: positive ? plan.positionCarry : null,
    protectedWalletBalances: positive ? plan.protectedWalletBalances : null });
  return { intent: canonicalIntent, certificate, protectedBalances, positive };
}

/**
 * Execute only caller-built, fixed-pool plans. Each transaction is guarded,
 * budgeted and simulated before signing. Unknown outcomes halt rather than
 * automatically re-submitting. This module never logs provider error bodies.
 */
export function createTransactionExecutor({
  connection,
  wallet,
  owner,
  config: inputConfig,
  live = false,
  onPrepared = async () => {},
  onConfirmed = async () => {},
  logger = () => {},
}) {
  const config = settings(inputConfig);
  const ownerKey = owner instanceof PublicKey ? owner : new PublicKey(owner);
  if (typeof live !== 'boolean') throw new TypeError('live must be an explicit boolean.');
  if (live && (!wallet?.publicKey || !wallet.publicKey.equals(ownerKey))) {
    throw new TransactionFailureError('Live execution requires the matching bot wallet signer.');
  }
  if (typeof onPrepared !== 'function' || typeof onConfirmed !== 'function' || typeof logger !== 'function') {
    throw new TypeError('Executor callbacks and logger must be functions.');
  }
  let executing = false;

  async function execute(plan) {
    if (executing) throw new TransactionFailureError('Another execution is already in flight.');
    if (!plan || !Array.isArray(plan.transactions) || plan.transactions.length === 0) {
      throw new TypeError('Execution plan must include at least one transaction.');
    }
    assertFeeManagementPolicy(plan, config);
    // Retained-bin Spot plans need the same atomic whole-state proof and
    // submission guarantees as historical equal-value plans, not equal values.
    const equalMode = plan.edgeEqual === true || plan.activeEqual === true || plan.activeRecycle === true;
    const positionResidual = positionResidualSettings(plan, ownerKey, config);
    if (live && activeCompatiblePolicy(plan) && !positionResidual) throw new TransactionFailureError('Active fee proceeds require durable same-position residual tracking.', { code: 'POSITION_RESIDUAL_INVALID' });
    const assertPositionCarry = async () => {
      const current = positionResidualSettings(plan, ownerKey, config);
      if (Boolean(current) !== Boolean(positionResidual) || current?.certificate !== positionResidual?.certificate) {
        throw new TransactionFailureError('The position residual authorization changed before submission.', { code: 'STALE_PLAN', replanReason: 'position_carry_changed' });
      }
      if (positionResidual?.positive) {
        let allowed = false;
        try { allowed = await plan.assertPositionCarryAuthorized(); }
        catch (error) {
          if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
        }
        if (allowed !== true) throw new TransactionFailureError('The position residual credit is no longer authorized. Refresh before spending.', { code: 'STALE_PLAN', replanReason: 'position_carry_changed' });
      }
    };
    const useV1 = plan.transactionVersion === 1;
    if ((plan.transactionVersion !== undefined && plan.transactionVersion !== 1) || (useV1 && !equalMode) ||
        (useV1 && plan.addressLookupTables !== undefined && (!Array.isArray(plan.addressLookupTables) || plan.addressLookupTables.length !== 0))) {
      throw new TransactionFailureError('V1 is restricted to bound equal-value plans without lookup tables.', { code: 'SIMULATION_STATE_PROOF_INVALID' });
    }
    const equalLedgerCheck = () => {
      if (equalMode) assertPositionCreditLedger(plan, { owner: ownerKey, poolAddress: plan.pool?.address, positionAddress: plan.positionAddress });
    };
    equalLedgerCheck();
    let stateSimulationProof = null;
    if (Object.hasOwn(plan, 'simulationStateAccounts') || Object.hasOwn(plan, 'validateSimulationState') || equalMode) {
      const addresses = plan.simulationStateAccounts;
      let valid = equalMode && (activeRecyclePolicy(plan) || activeCompatiblePolicy(plan) ||
        (plan.edgeEqual === true ? plan.strategyVersion === 4 : plan.activeEqual === true && [5, 6].includes(plan.strategyVersion)) &&
        plan.targetPolicy === (plan.activeEqual === true && plan.strategyVersion === 6 ? 'post-swap-edge' : 'post-swap-center')) && plan.transactions.length === 1 &&
        typeof plan.validateSimulationState === 'function' && Array.isArray(addresses) && addresses.length >= 1 && addresses.length <= 16 &&
        new Set(addresses).size === addresses.length && plan.expectedSimulationPosition?.owner === ownerKey.toBase58() &&
        plan.expectedSimulationPosition?.address === plan.positionAddress && typeof plan.validateSimulationPosition === 'function';
      if (valid) {
        try { valid = addresses.every(address => typeof address === 'string' && new PublicKey(address).toBase58() === address &&
          address !== ownerKey.toBase58() && address !== plan.positionAddress); } catch { valid = false; }
      }
      if (!valid) throw new TransactionFailureError('Equal-value execution requires a bound whole-state simulation proof.', { code: 'SIMULATION_STATE_PROOF_INVALID' });
      stateSimulationProof = { addresses: [...addresses], validate: plan.validateSimulationState };
    }
    let tokenSimulationProof = null;
    if (Object.hasOwn(plan, 'expectedSimulationTokenAccounts') || Object.hasOwn(plan, 'validateSimulationTokenAccounts')) {
      const addresses = plan.expectedSimulationTokenAccounts;
      const position = plan.expectedSimulationPosition;
      let valid = Array.isArray(addresses) && addresses.length >= 1 && addresses.length <= 2 &&
        typeof plan.validateSimulationTokenAccounts === 'function' && position &&
        position.address === plan.positionAddress && position.owner === ownerKey.toBase58() &&
        typeof plan.validateSimulationPosition === 'function';
      if (valid) {
        try {
          valid = new PublicKey(position.address).toBase58() === position.address &&
            new Set(addresses).size === addresses.length && [...addresses].every(address =>
            typeof address === 'string' && new PublicKey(address).toBase58() === address &&
            address !== ownerKey.toBase58() && address !== position.address);
        } catch { valid = false; }
      }
      if (!valid) throw new TransactionFailureError('Invalid selected-token-account simulation proof.', { code: 'SIMULATION_TOKEN_PROOF_INVALID' });
      tokenSimulationProof = { addresses: [...addresses], validate: plan.validateSimulationTokenAccounts };
    }
    const tables = useV1 ? null : lookupTables(plan);
    let previewAddresses = null;
    if (Object.hasOwn(plan, 'previewAccountAddresses')) {
      const addresses = plan.previewAccountAddresses;
      const required = new Set([ownerKey.toBase58(), plan.expectedSimulationPosition?.address, ...(tokenSimulationProof?.addresses ?? [])].filter(Boolean));
      let valid = !live && plan.transactions.length === 1 && Array.isArray(addresses) && addresses.length >= 1 && addresses.length <= 16 &&
        required.size + addresses.length <= 20 && new Set(addresses).size === addresses.length;
      if (valid) {
        try { valid = [...addresses].every(address => typeof address === 'string' && new PublicKey(address).toBase58() === address && !required.has(address)); }
        catch { valid = false; }
      }
      if (!valid) throw new TransactionFailureError('Account previews require one unsigned transaction and unique additional public accounts.', { code: 'PREVIEW_INVALID' });
      previewAddresses = [...addresses];
    }
    const estimatedRentLamports = amount(plan.estimatedRentLamports ?? 0n, 'estimatedRentLamports');
    const sourceInstructions = plan.transactions.map((transaction) => copyInstructions(transaction, ownerKey));
    assertFeeManagementPolicy(plan, config, sourceInstructions);
    const equalInstructionDigest = equalMode ? positionCreditInstructionDigest(sourceInstructions[0]) : null;
    const assertEqualLedgerUnchanged = () => {
      equalLedgerCheck();
      if (equalMode && (plan.positionCreditLedger.instructionDigest !== equalInstructionDigest ||
          positionCreditInstructionDigest(sourceInstructions[0]) !== equalInstructionDigest)) {
        throw new TransactionFailureError('The position-credit instructions changed before submission.', { code: 'POSITION_CREDIT_LEDGER_INVALID' });
      }
    };
    assertEqualLedgerUnchanged();
    const signers = [];
    const signerKeys = new Set();
    for (const signer of [wallet, ...(plan.signers ?? [])].filter(Boolean)) {
      if (!signer?.publicKey) throw new TypeError('Execution plan signers must provide public keys.');
      const address = signer.publicKey.toBase58();
      if (!signerKeys.has(address)) {
        signers.push(signer);
        signerKeys.add(address);
      }
    }
    executing = true;
    const results = [];
    try {
      for (let stepIndex = 0; stepIndex < plan.transactions.length; stepIndex++) {
        assertNotStopped();
        assertManualNotExpired(plan);
        await assertActiveModeAuthorized(plan);
        await assertEdgeModeAuthorized(plan);
        await assertPositionCarry();
        assertEqualLedgerUnchanged();
        assertFeeManagementPolicy(plan, config, sourceInstructions);
        let latest;
        try { latest = await connection.getLatestBlockhash('confirmed'); } catch (error) {
          if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
          throw new TransactionFailureError('Could not obtain a fresh blockhash.');
        }
        if (!latest?.blockhash || !Number.isSafeInteger(latest.lastValidBlockHeight) || latest.lastValidBlockHeight < 0) {
          throw new TransactionFailureError('RPC returned invalid transaction expiry information.');
        }
        const transaction = guardedTransaction(
          plan.transactions[stepIndex], sourceInstructions[stepIndex], ownerKey,
          positionResidual?.protectedBalances ? { ...config, minReserveLamports: positionResidual.protectedBalances.nativeLamports } : config, latest,
        );
        let message, unsignedTransaction;
        try {
          if (useV1) {
            unsignedTransaction = compileV1Transaction({ owner: ownerKey, blockhash: latest.blockhash, instructions: transaction.instructions,
              config: { ...config, ...(plan.v1LoadedAccountsDataSizeLimit !== undefined ? { loadedAccountsDataSizeLimit: plan.v1LoadedAccountsDataSizeLimit } : {}) } });
            message = unsignedTransaction.message;
          } else {
            message = tables ? new TransactionMessage({ payerKey: ownerKey, recentBlockhash: latest.blockhash,
              instructions: transaction.instructions }).compileToV0Message(tables) : transaction.compileMessage();
            unsignedTransaction = new VersionedTransaction(message);
            if ((tables || plan.compoundOnly === true) && unsignedTransaction.serialize().length > 1232) throw new Error('Transaction packet exceeds 1232 bytes.');
          }
        } catch (error) {
          if (plan.compoundOnly === true) throw new TransactionFailureError('The guarded fee claim and deposit cannot fit in one atomic transaction. Fees remain unclaimed.', { code: 'COMPOUND_WAIT' });
          if (tables || useV1) throw new TransactionFailureError('The guarded versioned transaction cannot fit in one atomic packet.', { code: equalMode ? 'EDGE_WAIT' : 'TRANSACTION_PACKET_TOO_LARGE' });
          throw error;
        }
        const simulatedMessageBytes = Buffer.from(message.serialize());
        const finalInstructions = useV1 ? unsignedTransaction.instructions : transaction.instructions;
        let balanceResult;
        let feeResult;
        try {
          [balanceResult, feeResult] = await Promise.all([
            connection.getBalance(ownerKey, 'confirmed'),
            connection.getFeeForMessage(message, 'confirmed'),
          ]);
        } catch (error) {
          if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
          throw new TransactionFailureError('Could not verify the transaction fee and wallet balance.');
        }
        const balanceLamports = rpcAmount(balanceResult, 'native SOL balance');
        const feeLamports = rpcAmount(feeResult?.value, 'transaction fee');
        if (feeLamports > config.maxTxFeeLamports) {
          throw new TransactionFailureError('Transaction fee exceeds the configured maximum.');
        }
        const maxDebitLamports = maximumNativeDebit(sourceInstructions[stepIndex], ownerKey, estimatedRentLamports);
        assertReserve({ balanceLamports, maxDebitLamports, feeLamports, reserveLamports: config.minReserveLamports });
        let simulation;
        const expectedPosition = stepIndex === plan.transactions.length - 1 ? plan.expectedSimulationPosition : null;
        const expectedTokens = stepIndex === plan.transactions.length - 1 ? tokenSimulationProof : null;
        if (expectedPosition && (expectedPosition.address !== plan.positionAddress || expectedPosition.owner !== ownerKey.toBase58() ||
            typeof plan.validateSimulationPosition !== 'function')) throw new TransactionFailureError('Invalid selected-position simulation proof.');
        if (expectedTokens && !expectedPosition) throw new TransactionFailureError('Selected-token-account proof requires the selected position.', { code: 'SIMULATION_TOKEN_PROOF_INVALID' });
        const simulationAddresses = [...new Set([ownerKey.toBase58(), ...(expectedPosition ? [expectedPosition.address] : []),
          ...(expectedTokens ? expectedTokens.addresses : []), ...(stateSimulationProof?.addresses ?? []), ...(previewAddresses ?? [])])];
        if (simulationAddresses.length > 20) throw new TransactionFailureError('The whole-state simulation has too many accounts.', { code: 'SIMULATION_STATE_PROOF_INVALID' });
        try {
          simulation = await connection.simulateTransaction(unsignedTransaction, {
            commitment: 'confirmed',
            sigVerify: false,
            accounts: { encoding: 'base64', addresses: simulationAddresses },
          });
        } catch (error) {
          if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
          throw new TransactionFailureError('Could not simulate the guarded transaction; nothing was submitted.');
        }
        if (!simulation?.value || !Object.hasOwn(simulation.value, 'err') || simulation.value.err !== null) {
          const diagnostics = simulationDiagnostics(simulation?.value, finalInstructions);
          logger({ event: 'transaction_simulation_failed', kind: plan.kind, position: plan.positionAddress,
            stepIndex, totalSteps: plan.transactions.length, simulationDiagnostics: diagnostics });
          if (isUnsignedDlmmSwapQuoteChanged(simulation?.value?.err, finalInstructions)) {
            throw new TransactionFailureError('The pool swap quote changed before submission. Refresh and replan.',
              { code: 'STALE_PLAN', replanReason: 'swap_quote_changed_before_submission', simulationDiagnostics: diagnostics });
          }
          if (isUnsignedDlmmSlippage(simulation?.value?.err, finalInstructions)) {
            const amountChanged = diagnostics.customCode === 6003;
            throw new TransactionFailureError(amountChanged
              ? 'The position amounts changed before submission. Refresh and replan.'
              : 'The pool active bin changed before submission. Refresh and replan.',
            { code: 'STALE_PLAN', replanReason: amountChanged ? 'position_amounts_changed_before_submission' : 'active_bin_changed_before_submission', simulationDiagnostics: diagnostics });
          }
          const cause = diagnosticMessage(diagnostics);
          throw new TransactionFailureError(`Guarded transaction simulation failed; nothing was submitted.${cause ? ` ${cause}.` : ''}`,
            { code: 'SIMULATION_FAILED', simulationDiagnostics: diagnostics });
        }
        const simulatedBalanceLamports = rpcAmount(simulation.value.accounts?.[0]?.lamports, 'simulated native SOL balance');
        if (simulatedBalanceLamports < config.minReserveLamports) {
          throw new TransactionFailureError('Simulated transaction would breach the native SOL reserve.');
        }
        if (positionResidual?.protectedBalances && simulatedBalanceLamports < positionResidual.protectedBalances.nativeLamports) {
          throw new TransactionFailureError('Final simulation would consume protected wallet SOL outside this position credit.', { code: 'POSITION_BALANCE_GUARD_INVALID' });
        }
        if (expectedPosition) {
          let verified = false;
          try { verified = await plan.validateSimulationPosition(simulation.value.accounts?.[1]); } catch {}
          if (verified !== true) throw new TransactionFailureError('Final simulation did not prove the authorized position contains exactly the requested active bin.', { code: 'SIMULATION_POSITION_MISMATCH' });
        }
        if (expectedTokens) {
          let verified = false;
          try {
            if (Array.isArray(simulation.value.accounts) && simulation.value.accounts.length === simulationAddresses.length) {
              verified = await expectedTokens.validate(simulation.value.accounts.slice(2, 2 + expectedTokens.addresses.length));
            }
          } catch {}
          if (verified !== true) throw new TransactionFailureError('Final simulation did not prove the authorized selected-token-account balances.',
            { code: 'SIMULATION_TOKEN_ACCOUNT_MISMATCH' });
        }
        if (stateSimulationProof) {
          let verified = false;
          try {
            if (Array.isArray(simulation.value.accounts) && simulation.value.accounts.length === simulationAddresses.length &&
                ![...simulation.value.accounts].some(account => account === undefined) && Number.isSafeInteger(simulation.context?.slot) && simulation.context.slot >= 0) {
              verified = await stateSimulationProof.validate(Object.fromEntries(simulationAddresses.map((address, index) => [address, simulation.value.accounts[index]])), simulation.context);
            }
          } catch {}
          if (verified !== true) throw new TransactionFailureError('Final simulation did not prove equal bin values and isolated position credits.', { code: 'SIMULATION_STATE_MISMATCH' });
        }
        const details = {
          blockhash: latest.blockhash,
          lastValidBlockHeight: latest.lastValidBlockHeight,
          kind: plan.kind,
          positionAddress: plan.positionAddress,
          stepIndex,
          totalSteps: plan.transactions.length,
          ...(useV1 ? { transactionVersion: 1 } : {}),
          ...(plan.manualActiveRequestId ? { manualActiveRequestId: plan.manualActiveRequestId, manualActiveExpiresAtMs: plan.manualActiveExpiresAtMs } : {}),
          ...(plan.activeFollow ? { activeModeId: plan.activeModeId, activeModeRevision: plan.activeModeRevision,
            activeModePortfolioFingerprint: plan.activeModePortfolioFingerprint } : {}),
          ...(plan.edgeFollow ? { edgeModeId: plan.edgeModeId, edgeModeRevision: plan.edgeModeRevision,
            edgeModePortfolioFingerprint: plan.edgeModePortfolioFingerprint, edgeWidth: plan.edgeWidth,
            conversionPolicy: plan.conversionPolicy } : {}),
          ...(equalMode ? { strategyVersion: plan.strategyVersion, distribution: plan.distribution, movement: plan.movement, targetPolicy: plan.targetPolicy,
            sourceActiveBin: plan.sourceActiveBin, expectedActiveBin: plan.expectedActiveBin,
            ...(plan.activeRecycle === true ? { activeRecycle: true, activeWidth: plan.activeWidth, activeAction: plan.activeAction,
              activeConversionPolicy: plan.activeConversionPolicy, feeDistribution: plan.feeDistribution,
              outgoingBinId: plan.outgoingBinId, newBinId: plan.newBinId,
              ...(plan.strategyVersion === 8 ? { feeReinvestmentPolicy: plan.feeReinvestmentPolicy,
                combinedFeeThresholdUsdMicro: plan.combinedFeeThresholdUsdMicro,
                ...(plan.feeDepositBinIds ? { feeDepositBinIds: [...plan.feeDepositBinIds], feeDepositedXRaw: String(plan.feeDepositedXRaw),
                  feeDepositedYRaw: String(plan.feeDepositedYRaw), feeClaimOnly: plan.feeClaimOnly } : {}) } : {}) }
              : plan.activeEqual === true ? { activeEqual: true, activeWidth: plan.activeWidth, activeAction: plan.activeAction,
              activeConversionPolicy: plan.activeConversionPolicy }
              : { edgeEqual: true, edgeAction: plan.edgeAction }) } : {}),
        };
        if (!live) {
          const result = { ...details, status: 'dry-run', feeLamports, maxDebitLamports, simulatedBalanceLamports };
          if (previewAddresses) {
            if (!Array.isArray(simulation.value.accounts) || simulation.value.accounts.length !== simulationAddresses.length ||
                [...simulation.value.accounts].some(account => account === undefined) ||
                !Number.isSafeInteger(simulation.context?.slot) || simulation.context.slot < 0) {
              throw new TransactionFailureError('The unsigned account preview was incomplete.', { code: 'PREVIEW_INCOMPLETE' });
            }
            result.previewAccounts = Object.fromEntries(simulationAddresses.map((address, index) => [address, simulation.value.accounts[index]]));
            result.simulationContext = { slot: simulation.context.slot };
          }
          results.push(result);
          const { previewAccounts, ...logResult } = result;
          logger({ event: 'transaction_dry_run', ...logResult, ...(previewAccounts ? { previewAccountCount: simulationAddresses.length } : {}) });
          continue;
        }

        let freshBalance;
        try { freshBalance = rpcAmount(await connection.getBalance(ownerKey, 'confirmed'), 'native SOL balance'); } catch (error) {
          if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
          throw new TransactionFailureError('Could not recheck the native SOL reserve before signing.');
        }
        assertReserve({ balanceLamports: freshBalance, maxDebitLamports, feeLamports, reserveLamports: config.minReserveLamports });
        assertNotStopped();
        assertManualNotExpired(plan);
        await assertActiveModeAuthorized(plan);
        await assertEdgeModeAuthorized(plan);
        await assertPositionCarry();
        assertEqualLedgerUnchanged();
        assertFeeManagementPolicy(plan, config, [finalInstructions]);
        let rawTransaction;
        if (typeof plan.assertTransferFeeQuoteFresh === 'function') await plan.assertTransferFeeQuoteFresh();
        try {
          // One signing call after all fee/reserve/simulation checks. partialSign
          // preserves other signer slots rather than replacing SDK signatures.
          if (!Buffer.from(message.serialize()).equals(simulatedMessageBytes) ||
              (!tables && !useV1 && !Buffer.from(transaction.compileMessage().serialize()).equals(simulatedMessageBytes))) throw new Error('The simulated message changed before signing.');
          if (useV1) {
            unsignedTransaction = signV1(unsignedTransaction, signers, ownerKey);
            rawTransaction = unsignedTransaction.serialize();
          }
          else if (tables) rawTransaction = signVersioned(unsignedTransaction, signers, ownerKey);
          else {
            transaction.partialSign(...signers);
            rawTransaction = transaction.serialize({ requireAllSignatures: true, verifySignatures: true });
          }
        } catch {
          throw new TransactionFailureError('Could not fully sign or serialize the guarded transaction; nothing was submitted.');
        }
        const signature = tables || useV1 ? unsignedTransaction.signatures[0] : transaction.signature;
        if (!signature) throw new TransactionFailureError('The bot wallet signature is missing.');
        const prepared = { ...details, signature: bs58.encode(signature),
          ...(positionResidual ? { positionResidualCapture: { ...positionResidual.intent,
            messageHash: createHash('sha256').update(simulatedMessageBytes).digest('hex') } } : {}) };
        try { await onPrepared(prepared); } catch {
          throw new TransactionFailureError('Could not persist the prepared transaction; nothing was submitted.');
        }
        try { await assertActiveModeAuthorized(plan); await assertEdgeModeAuthorized(plan); await assertPositionCarry(); assertEqualLedgerUnchanged();
          assertFeeManagementPolicy(plan, config, [finalInstructions]); }
        catch (error) {
          const carryChanged = error?.replanReason === 'position_carry_changed';
          const carryRpcUnavailable = isRpcRateLimitError(error) || isRpcUnavailableError(error);
          const feesDisabled = error?.code === 'FEE_MANAGEMENT_DISABLED';
          const code = feesDisabled ? 'FEE_MANAGEMENT_DISABLED' : carryRpcUnavailable ? 'POSITION_CARRY_CHECK_UNAVAILABLE' : carryChanged ? 'POSITION_CARRY_CHANGED' : error?.code === 'EDGE_MODE_CHANGED' ? 'EDGE_MODE_CHANGED' : 'ACTIVE_MODE_CHANGED';
          try { await onConfirmed({ ...prepared, status: 'canceled', error: code, feeLamports: 0n }); }
          catch { throw new UncertainTransactionError('The unsent active-mode cancellation could not be persisted. Reconcile the recorded signature before proceeding.', prepared); }
          if (carryRpcUnavailable || feesDisabled) throw error;
          throw new TransactionFailureError(carryChanged ? 'Position residual credit changed before send. The signed packet was not submitted.' : code === 'EDGE_MODE_CHANGED'
            ? 'Edge-range mode changed before send. The signed packet was not submitted.'
            : 'Active-follow mode changed before send. The signed packet was not submitted.', carryChanged ? { code: 'STALE_PLAN', replanReason: 'position_carry_changed' } : { code });
        }
        let reportedSignature;
        try {
          const sendOptions = {
            skipPreflight: !equalMode, // Equal mode repeats its fixed packet at the server before forwarding.
            maxRetries: 0,
            preflightCommitment: 'confirmed',
            ...(equalMode ? { minContextSlot: simulation.context.slot } : {}),
          };
          reportedSignature = equalMode
            ? await sendEqualWithPreflight(connection, rawTransaction, sendOptions, finalInstructions)
            : await connection.sendRawTransaction(rawTransaction, sendOptions);
        } catch (error) {
          const rejected = equalMode && definitePreflightRejections.get(error);
          if (rejected) {
            const canceled = { ...prepared, status: 'canceled', error: 'PREFLIGHT_REJECTED', feeLamports: 0n,
              submitted: false, preflightRejected: true, ...rejected };
            try { await onConfirmed(canceled); }
            catch { throw new UncertainTransactionError('The preflight rejection could not be persisted. Reconcile the prepared signature before proceeding.', prepared); }
            try { logger({ event: 'transaction_preflight_rejected', ...canceled }); } catch {}
            throw new TransactionFailureError('The server rejected a changed pool quote before submission. Refresh and replan.',
              { code: 'STALE_PLAN', submitted: false, preflightRejected: true, ...rejected });
          }
          const limited = isRpcRateLimitError(error), unavailable = isRpcUnavailableError(error);
          throw new UncertainTransactionError(
            'Submission outcome is unknown; reconcile the prepared signature before retrying.',
            { ...prepared, ...(limited || unavailable ? { code: limited ? 'RPC_RATE_LIMITED' : 'RPC_UNAVAILABLE',
              retryAfterMs: Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : 10000 } : {}) },
          );
        }
        if (reportedSignature !== prepared.signature) {
          throw new UncertainTransactionError('RPC returned an unexpected signature; reconcile the prepared signature.', prepared);
        }
        // Logging must never turn a successfully submitted transaction into an
        // ordinary retryable failure. Callback/logging errors remain uncertain.
        try { logger({ event: 'transaction_submitted', ...prepared }); } catch {
          throw new UncertainTransactionError('Transaction was submitted but status logging failed; reconcile its signature.', prepared);
        }
        const confirmation = await confirmWithin(connection, prepared, config.confirmationTimeoutMs);
        if (!confirmation?.value || !Object.hasOwn(confirmation.value, 'err') || confirmation.value.err === undefined) {
          throw new UncertainTransactionError('RPC returned an invalid confirmation; reconcile the prepared signature.', prepared);
        }
        const result = {
          ...prepared,
          status: confirmation.value.err !== null ? 'failed' : 'confirmed',
          error: confirmation.value.err ?? null,
          feeLamports,
          ...(confirmation.value.err !== null ? { transactionDiagnostics: simulationDiagnostics({ err: confirmation.value.err }, finalInstructions) } : {}),
        };
        try { await onConfirmed(result); } catch {
          throw new UncertainTransactionError('Confirmed transaction status could not be persisted; reconcile its signature.', prepared);
        }
        if (confirmation.value.err !== null) {
          // Failure is already confirmed and persisted. A diagnostic log cannot make it uncertain.
          try { logger({ event: 'transaction_failed', ...prepared, feeLamports, transactionDiagnostics: result.transactionDiagnostics }); } catch {}
          const cause = diagnosticMessage(result.transactionDiagnostics);
          throw new TransactionFailureError(`Transaction failed on chain; wallet balance must be refreshed before another attempt.${cause ? ` ${cause}.` : ''}`, result);
        }
        results.push(result);
      }
      return { status: live ? 'confirmed' : 'dry-run', transactions: results };
    } finally {
      executing = false;
    }
  }

  function assertNotStopped() {
    if (config.stopRequestFile && fs.existsSync(config.stopRequestFile)) {
      throw new TransactionFailureError('Stop requested; the next transaction was not signed or sent.', { code: 'STOP_REQUESTED' });
    }
  }

  function assertManualNotExpired(plan) {
    if (plan.manualActiveRequestId === undefined && plan.manualActiveExpiresAtMs === undefined) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(plan.manualActiveRequestId) ||
        !Number.isSafeInteger(plan.manualActiveExpiresAtMs) || plan.manualActiveExpiresAtMs <= Date.now()) {
      throw new TransactionFailureError('The manual active-bin request expired or has invalid authorization; nothing was signed or submitted.', { code: 'MANUAL_ACTIVE_EXPIRED' });
    }
  }

  async function assertActiveModeAuthorized(plan) {
    if (!plan.activeFollow && plan.activeModeId === undefined) return;
    let authorized = false;
    try { authorized = await plan.assertActiveModeAuthorized?.(); } catch {}
    if (authorized !== true) throw new TransactionFailureError('Active-follow authorization changed; this plan will not be submitted.', { code: 'ACTIVE_MODE_CHANGED' });
  }

  async function assertEdgeModeAuthorized(plan) {
    if (!plan.edgeFollow && plan.edgeModeId === undefined) return;
    let authorized = false;
    try { authorized = await plan.assertEdgeModeAuthorized?.(); } catch {}
    if (authorized !== true) throw new TransactionFailureError('Edge-range authorization changed; this plan will not be submitted.', { code: 'EDGE_MODE_CHANGED' });
  }

  return { execute };
}
