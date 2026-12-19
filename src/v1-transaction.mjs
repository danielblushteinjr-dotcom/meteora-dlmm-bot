import { createPublicKey, verify } from 'node:crypto';
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from '@solana/web3.js';
import {
  AccountRole, address, appendTransactionMessageInstructions, blockhash as kitBlockhash, compileTransaction,
  createTransactionMessage, decompileTransactionMessage, getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder,
  setTransactionMessageComputeUnitLimit, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, setTransactionMessageLoadedAccountsDataSizeLimit,
  setTransactionMessagePriorityFeeLamports,
} from '@solana/kit';

export const V1_MAX_TRANSACTION_BYTES = 4096;
export const V1_MAX_ACCOUNTS = 64;
export const V1_MAX_INSTRUCTIONS = 64;
export const V1_MAX_LOADED_ACCOUNTS_DATA_SIZE = 64 * 1024 * 1024;
const U64_MAX = (1n << 64n) - 1n;
const wrappers = new WeakMap();
const key = value => value instanceof PublicKey ? value : new PublicKey(value);
const failure = message => Object.assign(new Error(message), { code: 'TRANSACTION_PACKET_TOO_LARGE' });
const copyInstruction = instruction => new TransactionInstruction({ programId: key(instruction.programId),
  keys: instruction.keys.map(meta => ({ pubkey: key(meta.pubkey), isSigner: meta.isSigner, isWritable: meta.isWritable })),
  data: Buffer.from(instruction.data) });

function resources(config = {}) {
  const computeUnitLimit = config.computeUnitLimit ?? 1400000;
  const loadedAccountsDataSizeLimit = config.loadedAccountsDataSizeLimit ?? V1_MAX_LOADED_ACCOUNTS_DATA_SIZE;
  const priorityFeeLamports = config.priorityFeeLamports ?? 50000n;
  if (!Number.isSafeInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > 1400000) throw new RangeError('V1 compute unit limit must be from1 through1400000.');
  if (!Number.isSafeInteger(loadedAccountsDataSizeLimit) || loadedAccountsDataSizeLimit < 1 || loadedAccountsDataSizeLimit > V1_MAX_LOADED_ACCOUNTS_DATA_SIZE) {
    throw new RangeError('V1 loaded account data limit must be positive and at most64 MiB.');
  }
  if (typeof priorityFeeLamports !== 'bigint' || priorityFeeLamports < 0n || priorityFeeLamports > U64_MAX) throw new RangeError('V1 priority fee must be an exact u64 total in lamports.');
  return Object.freeze({ computeUnitLimit, loadedAccountsDataSizeLimit, priorityFeeLamports });
}

function verifyOwnerSignature(messageBytes, owner, signature) {
  const publicKey = createPublicKey({ format: 'der', type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key(owner).toBuffer()]) });
  return verify(null, messageBytes, publicKey, signature);
}

function inspectMessage(messageBytes) {
  const bytes = Buffer.from(messageBytes);
  if (bytes[0] !== 0x81) throw new Error('Expected an official V1 message with a0x81 discriminator.');
  const compiled = getCompiledTransactionMessageDecoder().decode(bytes);
  if (compiled.version !== 1 || compiled.header.numSignerAccounts !== 1 || compiled.header.numReadonlySignerAccounts !== 0 ||
      compiled.numStaticAccounts !== compiled.staticAccounts.length || compiled.staticAccounts.length < 1 ||
      compiled.staticAccounts.length > V1_MAX_ACCOUNTS || new Set(compiled.staticAccounts).size !== compiled.staticAccounts.length ||
      !Number.isSafeInteger(compiled.header.numReadonlyNonSignerAccounts) || compiled.header.numReadonlyNonSignerAccounts < 0 ||
      compiled.header.numReadonlyNonSignerAccounts > compiled.staticAccounts.length - 1 ||
      compiled.numInstructions !== compiled.instructionHeaders.length || compiled.numInstructions > V1_MAX_INSTRUCTIONS) {
    throw failure('V1 requires one writable owner signer, at most64 unique inline accounts and64 instructions.');
  }
  if (!Buffer.from(getCompiledTransactionMessageEncoder().encode(compiled)).equals(bytes)) throw new Error('V1 message encoding is not canonical.');
  const decompiled = decompileTransactionMessage(compiled, { lastValidBlockHeight: 0n });
  const config = resources(decompiled.config);
  if (decompiled.config?.computeUnitLimit === undefined || decompiled.config?.loadedAccountsDataSizeLimit === undefined ||
      decompiled.config?.priorityFeeLamports === undefined || decompiled.instructions.length !== compiled.numInstructions ||
      decompiled.instructions.some(instruction => instruction.programAddress === ComputeBudgetProgram.programId.toBase58())) {
    throw new Error('V1 resource limits must be explicit and ComputeBudget instructions must be absent.');
  }
  return { compiled, decompiled, config };
}

function makeWrapper({ messageBytes, signature, instructions }) {
  const bytes = Buffer.from(messageBytes), sig = Buffer.from(signature ?? Buffer.alloc(64));
  const { compiled, decompiled, config } = inspectMessage(bytes), owner = new PublicKey(compiled.staticAccounts[0]);
  const retained = instructions.map(copyInstruction);
  const message = Object.freeze({ version: 1,
    header: Object.freeze({ numRequiredSignatures: 1, numReadonlySignedAccounts: 0,
      numReadonlyUnsignedAccounts: compiled.header.numReadonlyNonSignerAccounts }),
    staticAccountKeys: Object.freeze(compiled.staticAccounts.map(account => new PublicKey(account))),
    recentBlockhash: decompiled.lifetimeConstraint.blockhash, config,
    serialize: () => Buffer.from(bytes) });
  const serialize = () => {
    const wire = Buffer.from(getTransactionEncoder().encode({ messageBytes: bytes, signatures: { [owner.toBase58()]: sig } }));
    if (wire.length > V1_MAX_TRANSACTION_BYTES) throw failure('V1 transaction exceeds4096 bytes.');
    return wire;
  };
  const wrapper = Object.freeze({ version: 1, message,
    get signatures() { return [Uint8Array.from(sig)]; },
    get instructions() { return retained.map(copyInstruction); },
    serialize });
  wrappers.set(wrapper, { messageBytes: bytes, signature: sig, instructions: retained, owner });
  serialize();
  return wrapper;
}

/** Compile already-guarded legacy instructions using official Kit V1 codecs. */
export function compileV1Transaction({ instructions, owner, blockhash, config = {} }) {
  if (!Array.isArray(instructions) || instructions.length === 0 || [...instructions].some(instruction => !instruction ||
      !Array.isArray(instruction.keys) || !Buffer.isBuffer(instruction.data) || !instruction.programId)) throw new TypeError('V1 requires a complete instruction vector.');
  owner = key(owner);
  const limits = resources(config), payer = address(owner.toBase58());
  const retained = instructions.filter(instruction => !key(instruction.programId).equals(ComputeBudgetProgram.programId)).map(copyInstruction);
  if (retained.length === 0 || retained.length > V1_MAX_INSTRUCTIONS) throw failure('V1 requires1 through64 financial and reserve-guard instructions.');
  const accounts = new Set([owner.toBase58()]);
  for (const instruction of retained) {
    accounts.add(instruction.programId.toBase58());
    if (instruction.data.length > 65535 || instruction.keys.length > 255) throw failure('V1 instruction data or account count exceeds its wire field.');
    for (const meta of instruction.keys) {
      if (typeof meta.isSigner !== 'boolean' || typeof meta.isWritable !== 'boolean') throw new TypeError('V1 account roles must be explicit booleans.');
      if (meta.isSigner && !meta.pubkey.equals(owner)) throw new Error('V1 management permits only the selected owner signer.');
      accounts.add(meta.pubkey.toBase58());
    }
  }
  if (accounts.size > V1_MAX_ACCOUNTS) throw failure('V1 transaction exceeds64 unique inline accounts.');
  let built = setTransactionMessageFeePayer(payer, createTransactionMessage({ version: 1 }));
  built = setTransactionMessageLifetimeUsingBlockhash({ blockhash: kitBlockhash(key(blockhash).toBase58()), lastValidBlockHeight: 0n }, built);
  built = setTransactionMessageComputeUnitLimit(limits.computeUnitLimit, built);
  built = setTransactionMessageLoadedAccountsDataSizeLimit(limits.loadedAccountsDataSizeLimit, built);
  built = setTransactionMessagePriorityFeeLamports(limits.priorityFeeLamports, built);
  built = appendTransactionMessageInstructions(retained.map(instruction => ({ programAddress: address(instruction.programId.toBase58()),
    data: Uint8Array.from(instruction.data), accounts: instruction.keys.map(meta => ({ address: address(meta.pubkey.toBase58()),
      role: meta.isSigner ? meta.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER : meta.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY })) })), built);
  const compiled = compileTransaction(built);
  return makeWrapper({ messageBytes: compiled.messageBytes, instructions: retained });
}

/** Attach one caller-created Ed25519 signature; this helper never reads a wallet key. */
export function attachV1Signature(transaction, signature) {
  const state = wrappers.get(transaction);
  if (!state || !(signature instanceof Uint8Array) || signature.length !== 64 || !verifyOwnerSignature(state.messageBytes, state.owner, signature)) {
    throw new Error('V1 requires the selected owner\'s valid64-byte signature over the exact message.');
  }
  return makeWrapper({ ...state, signature });
}

/** Decode and re-encode canonical official Kit V1 wire, including its signature tail. */
export function decodeV1Transaction(wire) {
  if (!(wire instanceof Uint8Array) || wire.length > V1_MAX_TRANSACTION_BYTES || wire[0] !== 0x81) throw new Error('Expected canonical V1 wire of at most4096 bytes.');
  const bytes = Buffer.from(wire), decoded = getTransactionDecoder().decode(bytes);
  const { compiled, decompiled } = inspectMessage(decoded.messageBytes), owner = compiled.staticAccounts[0];
  const entries = Object.entries(decoded.signatures);
  if (entries.length !== 1 || entries[0][0] !== owner || (entries[0][1] !== null && (!(entries[0][1] instanceof Uint8Array) || entries[0][1].length !== 64)) ||
      !Buffer.from(getTransactionEncoder().encode(decoded)).equals(bytes)) throw new Error('V1 signature-tail encoding is not canonical.');
  const signature = entries[0][1] ?? Buffer.alloc(64);
  if (signature.some(byte => byte !== 0) && !verifyOwnerSignature(decoded.messageBytes, owner, signature)) throw new Error('V1 owner signature is invalid.');
  const instructions = decompiled.instructions.map(instruction => new TransactionInstruction({ programId: new PublicKey(instruction.programAddress),
    data: Buffer.from(instruction.data ?? []), keys: (instruction.accounts ?? []).map(meta => ({ pubkey: new PublicKey(meta.address),
      isSigner: meta.role === AccountRole.READONLY_SIGNER || meta.role === AccountRole.WRITABLE_SIGNER,
      isWritable: meta.role === AccountRole.WRITABLE || meta.role === AccountRole.WRITABLE_SIGNER })) }));
  return makeWrapper({ messageBytes: decoded.messageBytes, signature, instructions });
}
