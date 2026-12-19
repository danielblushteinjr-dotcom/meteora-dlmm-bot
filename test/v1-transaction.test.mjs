import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemInstruction, SystemProgram, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import { getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder } from '@solana/kit';
import { compileV1Transaction, attachV1Signature, decodeV1Transaction, V1_MAX_LOADED_ACCOUNTS_DATA_SIZE } from '../src/v1-transaction.mjs';
import { positionCreditFixture } from './support/position-credit-fixture.mjs';

const key = () => Keypair.generate().publicKey;
const shape = ix => ({ program: ix.programId.toBase58(), data: ix.data.toString('hex'),
  keys: ix.keys.map(meta => [meta.pubkey.toBase58(), meta.isSigner, meta.isWritable]) });
const dummy = ({ owner, keys = [], data = Buffer.alloc(0), programId = key() }) => new TransactionInstruction({ programId, keys, data });
const args = (instructions, owner = key(), config = {}) => ({ instructions, owner, blockhash: key(), config });
const privateKey = wallet => createPrivateKey({ format: 'der', type: 'pkcs8',
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(wallet.secretKey.subarray(0, 32))]) });

test('official Kit V1 config replaces compute instructions and preserves every financial/reserve instruction byte and local role', () => {
  const f = positionCreditFixture(), guard = () => SystemProgram.transfer({ fromPubkey: f.owner, toPubkey: f.owner, lamports: 500000000n });
  const retained = [guard(), ...f.plan.transactions[0].instructions.flatMap(ix => [ix, guard()])];
  const original = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 999999999n }), ...retained];
  const transaction = compileV1Transaction(args(original, f.owner));
  assert.equal(transaction.version, 1); assert.equal(transaction.message.version, 1); assert.equal(transaction.message.header.numRequiredSignatures, 1);
  assert(transaction.message.staticAccountKeys[0].equals(f.owner));
  assert.deepEqual(transaction.instructions.map(shape), retained.map(shape));
  assert.equal(transaction.instructions.filter(ix => ix.programId.equals(SystemProgram.programId)).length, 5);
  for (const ix of transaction.instructions.filter(ix => ix.programId.equals(SystemProgram.programId))) {
    const decoded = SystemInstruction.decodeTransfer(ix);
    assert(decoded.fromPubkey.equals(f.owner)); assert(decoded.toPubkey.equals(f.owner)); assert.equal(decoded.lamports, 500000000n);
  }
  const wire = transaction.serialize(), official = getTransactionDecoder().decode(wire), compiled = getCompiledTransactionMessageDecoder().decode(official.messageBytes);
  assert.equal(wire[0], 0x81); assert.equal(compiled.version, 1); assert.equal(compiled.configMask, 15);
  assert.deepEqual(compiled.configValues, [{ kind: 'u64', value: 50000n }, { kind: 'u32', value: 1400000 }, { kind: 'u32', value: 67108864 }]);
  assert.equal(compiled.numInstructions, retained.length); assert.equal(Object.hasOwn(compiled, 'addressTableLookups'), false);
  assert.deepEqual(transaction.message.config, { computeUnitLimit: 1400000, loadedAccountsDataSizeLimit: V1_MAX_LOADED_ACCOUNTS_DATA_SIZE, priorityFeeLamports: 50000n });
  assert.deepEqual(Buffer.from(getTransactionEncoder().encode(official)), wire);
  assert.deepEqual(decodeV1Transaction(wire).serialize(), wire);
});

test('caller-provided Ed25519 signs only the V1 message and the official wire places exactly64 signature bytes at its tail', () => {
  const wallet = Keypair.generate(), original = compileV1Transaction(args([SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: wallet.publicKey, lamports: 500000000n })], wallet.publicKey));
  const message = original.message.serialize(), generatedPrivateKey = privateKey(wallet), signature = sign(null, message, generatedPrivateKey);
  const signed = attachV1Signature(original, signature), wire = signed.serialize();
  assert.equal(signature.length, 64); assert.equal(wire.length, message.length + 64); assert.equal(wire[0], 0x81);
  assert.deepEqual(wire.subarray(0, message.length), message); assert.deepEqual(wire.subarray(-64), signature);
  assert(verify(null, wire.subarray(0, -64), createPublicKey(generatedPrivateKey), wire.subarray(-64)));
  assert.deepEqual(signed.signatures[0], Uint8Array.from(signature)); assert(original.signatures[0].every(byte => byte === 0));
  assert.deepEqual(decodeV1Transaction(wire).serialize(), wire);
  assert.deepEqual(Buffer.from(getTransactionDecoder().decode(wire).signatures[wallet.publicKey.toBase58()]), signature);
  assert.throws(() => VersionedTransaction.deserialize(wire), 'the pinned legacy web3 codec cannot parse a V1 signature-tail envelope');
  for (const invalid of [Buffer.alloc(64), Buffer.alloc(63), sign(null, message, privateKey(Keypair.generate()))]) assert.throws(() => attachV1Signature(original, invalid));
  const changed = Buffer.from(wire); changed[message.length - 1] ^= 1; assert.throws(() => decodeV1Transaction(changed));
});

test('V1 permits exactly64 unique inline accounts and64 post-budget instructions, without lookup tables', () => {
  const owner = key(), programId = key(), keys = Array.from({ length: 62 }, () => ({ pubkey: key(), isWritable: false, isSigner: false }));
  const compiled = compileV1Transaction(args([dummy({ owner, programId, keys })], owner));
  assert.equal(compiled.message.staticAccountKeys.length, 64);
  assert.throws(() => compileV1Transaction(args([dummy({ owner, programId, keys: [...keys, { pubkey: key(), isSigner: false, isWritable: false }] })], owner)), error => error.code === 'TRANSACTION_PACKET_TOO_LARGE');
  const guard = SystemProgram.transfer({ fromPubkey: owner, toPubkey: owner, lamports: 500000000n });
  const sixtyFour = Array(64).fill(guard);
  assert.equal(compileV1Transaction(args([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ...sixtyFour], owner)).instructions.length, 64);
  assert.throws(() => compileV1Transaction(args([...sixtyFour, guard], owner)), error => error.code === 'TRANSACTION_PACKET_TOO_LARGE');
});

test('4096-byte official wire is accepted and4097 bytes is rejected before simulation or signing', () => {
  const owner = key(), programId = key(), make = length => dummy({ owner, programId, data: Buffer.alloc(length, 7) });
  const emptySize = compileV1Transaction(args([make(0)], owner)).serialize().length, remaining = 4096 - emptySize;
  assert.equal(compileV1Transaction(args([make(remaining)], owner)).serialize().length, 4096);
  assert.throws(() => compileV1Transaction(args([make(remaining + 1)], owner)), error => error.code === 'TRANSACTION_PACKET_TOO_LARGE');
});

test('V1 resources use an exact total priority fee and positive explicit limits within protocol caps', () => {
  const owner = key(), instruction = dummy({ owner });
  for (const config of [{ computeUnitLimit: 0 }, { computeUnitLimit: 1400001 }, { computeUnitLimit: 1.5 },
    { loadedAccountsDataSizeLimit: 0 }, { loadedAccountsDataSizeLimit: 67108865 }, { loadedAccountsDataSizeLimit: 1.5 },
    { priorityFeeLamports: 50000 }, { priorityFeeLamports: -1n }, { priorityFeeLamports: 1n << 64n }]) {
    assert.throws(() => compileV1Transaction(args([instruction], owner, config)));
  }
  for (const computeUnitLimit of [1, 100000, 1400000]) {
    const value = compileV1Transaction(args([instruction], owner, { computeUnitLimit, loadedAccountsDataSizeLimit: 294912, priorityFeeLamports: 50000n }));
    assert.equal(value.message.config.priorityFeeLamports, 50000n, 'the total fee is never multiplied by compute units');
    assert.equal(value.message.config.computeUnitLimit, computeUnitLimit); assert.equal(value.message.config.loadedAccountsDataSizeLimit, 294912);
  }
  const foreign = dummy({ owner, keys: [{ pubkey: key(), isSigner: true, isWritable: false }] });
  assert.throws(() => compileV1Transaction(args([foreign], owner)), /only the selected owner signer/);
  assert.throws(() => compileV1Transaction(args([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })], owner)));
  assert.throws(() => compileV1Transaction(args(Array(2), owner)));
});

test('canonical decoding rejects legacy envelopes, extra/truncated bytes, duplicated addresses, missing limits and additional signers', () => {
  const owner = key(), transaction = compileV1Transaction(args([dummy({ owner, keys: [{ pubkey: key(), isWritable: false, isSigner: false }] })], owner));
  const wire = transaction.serialize();
  for (const bytes of [wire.subarray(0, wire.length - 1), Buffer.concat([wire, Buffer.from([0])]), Buffer.concat([Buffer.from([1]), wire.subarray(-64), transaction.message.serialize()])]) {
    assert.throws(() => decodeV1Transaction(bytes));
  }
  const original = getCompiledTransactionMessageDecoder().decode(transaction.message.serialize());
  for (const change of [value => { value.staticAccounts[1] = value.staticAccounts[0]; },
    value => { value.configMask = 3; value.configValues = [value.configValues[0]]; },
    value => { value.header.numReadonlyNonSignerAccounts = 255; },
    value => { value.header.numSignerAccounts = 2; }]) {
    const compiled = structuredClone(original); change(compiled);
    const messageBytes = getCompiledTransactionMessageEncoder().encode(compiled);
    const signatures = { [compiled.staticAccounts[0]]: null };
    if (compiled.header.numSignerAccounts === 2) signatures[compiled.staticAccounts[1]] = null;
    assert.throws(() => decodeV1Transaction(getTransactionEncoder().encode({ messageBytes, signatures })));
  }
});

test('compiled message, wire, signature and returned instruction copies cannot mutate the packet approved for signing', () => {
  const owner = key(), instruction = SystemProgram.transfer({ fromPubkey: owner, toPubkey: owner, lamports: 500000000n });
  const config = { priorityFeeLamports: 50000n }, transaction = compileV1Transaction(args([instruction], owner, config));
  const before = transaction.serialize(); instruction.data.fill(0); config.priorityFeeLamports = 999999n;
  transaction.instructions[0].data.fill(0); transaction.signatures[0].fill(1); transaction.message.serialize().fill(0); transaction.serialize().fill(0);
  assert.deepEqual(transaction.serialize(), before); assert.equal(transaction.message.config.priorityFeeLamports, 50000n);
  assert.equal(SystemInstruction.decodeTransfer(transaction.instructions[0]).lamports, 500000000n);
});
