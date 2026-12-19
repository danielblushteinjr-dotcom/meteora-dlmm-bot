import assert from 'node:assert/strict';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import test from 'node:test';
import bs58 from 'bs58';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { compileV1Transaction, attachV1Signature } from '../src/v1-transaction.mjs';
import { emptyPositionResiduals, assertPositionResiduals, assertPositionResidualIntent, positionResidualCredit,
  readConfirmedResidualTransaction, readHistoricalResidualTransaction, capturePositionResiduals,
  seedGuaranteedPositionResidual, verifyPositionResidualHistory } from '../src/position-residuals.mjs';
import { RpcRateLimitError } from '../src/rpc.mjs';

const address = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();
const privateWallet = Keypair.generate(); // Synthetic unit-test key only.
const owner = privateWallet.publicKey.toBase58(), pool = DEFAULT_POOL;
const tokenAddress = side => getAssociatedTokenAddressSync(new PublicKey(pool[`token${side}`]), privateWallet.publicKey, false,
  new PublicKey(pool[`program${side}`])).toBase58();
const sig = number => bs58.encode(new Uint8Array(64).fill(number));

function fixture({ state = emptyPositionResiduals(owner), positionAddress = address(9), slot = 100,
  tokenBefore = 1000n, tokenAfter = 1020n, nativeBefore = 1_000_000_000, nativeAfter = 1_000_010_000,
  nativeAtaBefore = 0, positionRentBefore = 2000, positionRentAfter = 2000, usedXRaw = '0', usedYRaw = '0' } = {}) {
  const blockhash = new PublicKey(createHash('sha256').update(`${slot}:${positionAddress}`).digest()).toBase58();
  const transaction = compileV1Transaction({ owner: privateWallet.publicKey, blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: privateWallet.publicKey, toPubkey: privateWallet.publicKey, lamports: 1 }),
      new TransactionInstruction({ programId: new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'), data: Buffer.from([0]),
        keys: [pool.address, positionAddress, tokenAddress('X'), tokenAddress('Y')].map(value => ({ pubkey: new PublicKey(value), isSigner: false, isWritable: true })) })] });
  const key = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), privateWallet.secretKey.subarray(0, 32)]) });
  const signed = attachV1Signature(transaction, sign(null, transaction.message.serialize(), key));
  const signature = bs58.encode(signed.signatures[0]), keys = signed.message.staticAccountKeys.map(key => key.toBase58());
  const preBalances = keys.map(() => 0), postBalances = keys.map(() => 0);
  preBalances[0] = nativeBefore; postBalances[0] = nativeAfter;
  preBalances[keys.indexOf(positionAddress)] = positionRentBefore; postBalances[keys.indexOf(positionAddress)] = positionRentAfter;
  preBalances[keys.indexOf(tokenAddress('X'))] = nativeAtaBefore;
  preBalances[keys.indexOf(tokenAddress('Y'))] = postBalances[keys.indexOf(tokenAddress('Y'))] = 2039280;
  const balance = amount => ({ accountIndex: keys.indexOf(tokenAddress('Y')), mint: pool.tokenY, owner,
    programId: pool.programY, uiTokenAmount: { amount: amount.toString(), decimals: pool.decimalsY } });
  const result = { slot, transaction: [Buffer.from(signed.serialize()).toString('base64'), 'base64'],
    meta: { err: null, fee: 55000, preBalances, postBalances, preTokenBalances: [balance(tokenBefore)], postTokenBalances: [balance(tokenAfter)] } };
  const credit = positionResidualCredit({ state, pool, positionAddress });
  const intent = { version: 1, owner, pool, positionAddress, stateRevision: state.revision,
    creditXRaw: credit.xRaw, creditYRaw: credit.yRaw, usedXRaw, usedYRaw,
    messageHash: createHash('sha256').update(signed.message.serialize()).digest('hex') };
  return { state, positionAddress, result, intent, signature, keys,
    capture: () => capturePositionResiduals({ state, intent, signature, transaction: result }) };
}

function historyTransaction({ nativeBefore = 1_000_000_000, nativeAfter = nativeBefore,
  tokenBefore = 1020n, tokenAfter = tokenBefore, closed = false, error = null } = {}) {
  const keys = [owner, tokenAddress('Y')], token = amount => ({ accountIndex: 1, mint: pool.tokenY, owner,
    programId: pool.programY, uiTokenAmount: { amount: amount.toString(), decimals: pool.decimalsY } });
  return { slot: 101, transaction: { message: { accountKeys: keys, instructions: [] } }, meta: { err: error, fee: 0, innerInstructions: [],
    preBalances: [nativeBefore, 2039280], postBalances: [nativeAfter, closed ? 0 : 2039280],
    preTokenBalances: [token(tokenBefore)], postTokenBalances: closed ? [] : [token(tokenAfter)] } };
}

function historyConnection(f, transaction, { missing = false, ignore = null } = {}) {
  const newer = { signature: sig(30), slot: 101, confirmationStatus: 'confirmed' };
  return { getSignaturesForAddress: async () => [
    ...(ignore ? [{ signature: ignore, slot: 102, confirmationStatus: 'confirmed' }] : []), newer,
    ...(missing ? [] : [{ signature: f.signature, slot: 100, confirmationStatus: 'finalized' }])],
    _rpcRequest: async (_method, [signature]) => ({ result: signature === newer.signature ? transaction : null }) };
}

test('actual confirmed spendable deltas capture swap surplus and remain idempotent across restart', async () => {
  const f = fixture();
  const connection = { _rpcRequest: async () => ({ result: f.result }) };
  const confirmed = await readConfirmedResidualTransaction(connection, { signature: f.signature, messageHash: f.intent.messageHash });
  const state = capturePositionResiduals({ state: f.state, intent: f.intent, signature: f.signature, transaction: confirmed });
  assert.equal(state.positions[f.positionAddress].xRaw, '10000');
  assert.equal(state.positions[f.positionAddress].yRaw, '20');
  assert.equal(f.state.revision, 0, 'the old journal value is immutable');
  const recovered = JSON.parse(JSON.stringify(state));
  assert.equal(capturePositionResiduals({ state: recovered, intent: f.intent, signature: f.signature, transaction: confirmed }), recovered);
  assert.equal(positionResidualCredit({ state, pool, positionAddress: f.positionAddress }).receiptId.length, 64);
});

test('native network costs remain deducted and structural rent refunds cannot inflate position credit', () => {
  const f = fixture({ nativeBefore: 1_000_000_000, nativeAfter: 1_003_100_000,
    nativeAtaBefore: 2_000_000, positionRentBefore: 1_500_000, positionRentAfter: 500_000 });
  assert.equal(f.capture().positions[f.positionAddress].xRaw, '100000');
  const cost = fixture({ nativeBefore: 1_000_000_000, nativeAfter: 999_945_000 });
  assert.equal(cost.capture().positions[cost.positionAddress].xRaw, '0', 'network fee cannot be added back as principal');
});

test('wrong signed messages, failed or incomplete transactions and changed token identities create no credit', async () => {
  const f = fixture();
  for (const result of [
    { ...f.result, meta: { ...f.result.meta, err: { InstructionError: [1, { Custom: 6003 }] } } },
    { ...f.result, meta: { ...f.result.meta, postTokenBalances: [] } },
    { ...f.result, meta: { ...f.result.meta, postTokenBalances: [{ ...f.result.meta.postTokenBalances[0], owner: address(14) }] } },
    { ...f.result, meta: { ...f.result.meta, preBalances: [] } },
  ]) assert.throws(() => capturePositionResiduals({ state: f.state, intent: f.intent, signature: f.signature, transaction: result }), /residual proof/);
  await assert.rejects(readConfirmedResidualTransaction({ _rpcRequest: async () => ({ result: f.result }) },
    { signature: f.signature, messageHash: '0'.repeat(64) }), /prepared transaction/);
  assert.throws(() => capturePositionResiduals({ state: f.state, intent: f.intent, signature: sig(5), transaction: f.result }), /prepared transaction/);
});

test('shared assets remain separate across positions and consuming one stock does not consume a sibling', () => {
  const f = fixture(), state1 = f.capture();
  const second = fixture({ state: state1, positionAddress: address(10), slot: 101, tokenBefore: 1020n, tokenAfter: 1050n,
    nativeBefore: 1_000_010_000, nativeAfter: 1_000_010_000 });
  const state2 = second.capture();
  assert.equal(state2.positions[f.positionAddress].yRaw, '20');
  assert.equal(state2.positions[second.positionAddress].yRaw, '30');
  const consume = fixture({ state: state2, positionAddress: f.positionAddress, slot: 102, tokenBefore: 1050n, tokenAfter: 1033n,
    usedYRaw: '20', nativeBefore: 1_000_010_000, nativeAfter: 1_000_010_000 });
  const state3 = consume.capture();
  assert.equal(state3.positions[f.positionAddress].yRaw, '3');
  assert.equal(state3.positions[second.positionAddress].yRaw, '30');
  assert.notEqual(positionResidualCredit({ state: state2, pool, positionAddress: f.positionAddress }).receiptId,
    positionResidualCredit({ state: state3, pool, positionAddress: f.positionAddress }).receiptId);
});

test('claim-only proceeds survive rotation and partial same-position reinvestment across restart', () => {
  const claim = fixture({ tokenBefore: 1000n, tokenAfter: 2020n, nativeBefore: 1_000_000_000, nativeAfter: 1_000_001_000 });
  const claimed = JSON.parse(JSON.stringify(claim.capture()));
  assert.equal(claimed.positions[claim.positionAddress].yRaw, '1020');
  const rotation = fixture({ state: claimed, slot: 101, tokenBefore: 2020n, tokenAfter: 2023n,
    nativeBefore: 1_000_001_000, nativeAfter: 999_946_000 });
  const rotated = JSON.parse(JSON.stringify(rotation.capture()));
  assert.equal(rotated.positions[claim.positionAddress].yRaw, '1023', 'the deferred token is never spent by a zero-credit rotation');
  assert.equal(rotated.positions[claim.positionAddress].xRaw, '0', 'network fees cannot inflate deferred native credit');
  const partial = fixture({ state: rotated, slot: 102, tokenBefore: 2023n, tokenAfter: 1823n, usedYRaw: '200',
    nativeBefore: 999_946_000, nativeAfter: 999_946_000 });
  const remaining = partial.capture();
  assert.equal(remaining.positions[claim.positionAddress].yRaw, '823', 'only the actual partial deposit reduces its own stock');
  const later = fixture({ state: JSON.parse(JSON.stringify(remaining)), slot: 103, tokenBefore: 1823n, tokenAfter: 1863n,
    nativeBefore: 999_946_000, nativeAfter: 999_946_000 });
  assert.equal(later.capture().positions[claim.positionAddress].yRaw, '863');
});

test('incoming transfers never increase position credit; unknown manual spending invalidates affected assets', async () => {
  const f = fixture(), state = f.capture();
  const incoming = await verifyPositionResidualHistory({ state, connection: historyConnection(f,
    historyTransaction({ nativeAfter: 1_100_000_000, tokenAfter: 9020n })) });
  assert.equal(incoming.state.positions[f.positionAddress].xRaw, '10000');
  assert.equal(incoming.state.positions[f.positionAddress].yRaw, '20');
  assert.equal(incoming.invalidated.length, 0);
  const spent = await verifyPositionResidualHistory({ state, connection: historyConnection(f,
    historyTransaction({ nativeAfter: 999_945_000, tokenAfter: 1000n })) });
  assert.equal(spent.state.positions[f.positionAddress].xRaw, '0');
  assert.equal(spent.state.positions[f.positionAddress].yRaw, '0');
  assert.equal(spent.invalidated.length, 2);
  assert.equal(state.positions[f.positionAddress].yRaw, '20');
});

test('missing history, account recreation and ambiguous metadata cancel credit rather than adopt wallet balances', async () => {
  const f = fixture(), state = f.capture();
  for (const connection of [historyConnection(f, historyTransaction(), { missing: true }),
    historyConnection(f, historyTransaction({ closed: true })),
    historyConnection(f, { ...historyTransaction(), meta: null }),
    { getSignaturesForAddress: async () => [] }]) {
    const result = await verifyPositionResidualHistory({ state, connection });
    assert.equal(result.state.positions[f.positionAddress].yRaw, '0');
  }
  await assert.rejects(verifyPositionResidualHistory({ state,
    connection: { getSignaturesForAddress: async () => { throw new RpcRateLimitError(); } } }), /rate limit/);
});

test('the currently confirmed bot signature can be skipped while preceding manual spending is still detected', async () => {
  const f = fixture(), state = f.capture();
  const result = await verifyPositionResidualHistory({ state, ignoreSignature: sig(31), connection: historyConnection(f,
    historyTransaction({ tokenAfter: 1000n }), { ignore: sig(31) }) });
  assert.equal(result.state.positions[f.positionAddress].yRaw, '0');
  assert.equal(result.state.positions[f.positionAddress].xRaw, '10000');
});

test('outgoing transfers cannot be hidden by same-transaction incoming money or refunds', async () => {
  const f = fixture(), state = f.capture(), token = historyTransaction({ tokenAfter: 2020n });
  token.transaction.message.accountKeys.push(pool.programY, address(25), pool.tokenY);
  const transfer = Buffer.alloc(10); transfer[0] = 12; transfer.writeBigUInt64LE(10n, 1); transfer[9] = pool.decimalsY;
  token.meta.innerInstructions = [{ index: 0, instructions: [{ programIdIndex: 2, accounts: [1, 4, 3, 0], data: bs58.encode(transfer) }] }];
  const result = await verifyPositionResidualHistory({ state, connection: historyConnection(f, token) });
  assert.equal(result.state.positions[f.positionAddress].yRaw, '0', 'gross outgoing invalidates despite positive final balance');
  const fee = historyTransaction({ nativeAfter: 1_100_000_000 }); fee.meta.fee = 55000;
  const paid = await verifyPositionResidualHistory({ state, connection: historyConnection(f, fee) });
  assert.equal(paid.state.positions[f.positionAddress].xRaw, '0', 'native rent refunds do not hide outgoing fee payment');
});

test('migration adopts only minimum guaranteed automatic returns and never revives invalidated stocks', async () => {
  const f = fixture(), transaction = await readHistoricalResidualTransaction({ _rpcRequest: async () => ({ result: f.result }) }, { signature: f.signature });
  const journalState = { owner, poolAddress: pool.address, positionAddress: f.positionAddress, phase: 'ready', pending: null,
    lastConfirmedSignature: f.signature, lastReturnedToWallet: { signature: f.signature, xRaw: '5000', yRaw: '7' },
    lastActiveFollow: { strategyVersion: 5, signature: f.signature } };
  const seeded = seedGuaranteedPositionResidual({ state: f.state, pool, positionAddress: f.positionAddress, journalState, transaction });
  assert.equal(seeded.positions[f.positionAddress].xRaw, '5000');
  assert.equal(seeded.positions[f.positionAddress].yRaw, '7');
  const invalidated = await verifyPositionResidualHistory({ state: seeded, connection: historyConnection(f,
    historyTransaction({ nativeAfter: 999_945_000, tokenAfter: 1000n })) });
  assert.equal(seedGuaranteedPositionResidual({ state: invalidated.state, pool, positionAddress: f.positionAddress, journalState, transaction }), invalidated.state);
  for (const change of [{ phase: 'closing' }, { lastConfirmedSignature: sig(2) }, { lastActiveFollow: null }, { pending: {} }]) {
    assert.throws(() => seedGuaranteedPositionResidual({ state: f.state, pool, positionAddress: f.positionAddress,
      journalState: { ...journalState, ...change }, transaction }), /historical returns/);
  }
});

test('reserve shortages cannot leave the shared native floor recorded as reinvestable principal', () => {
  const f = fixture({ nativeBefore: 50_005_000, nativeAfter: 50_010_000 });
  const state = f.capture();
  const second = fixture({ state, positionAddress: address(10), slot: 101, nativeBefore: 50_010_000, nativeAfter: 50_001_000 });
  const result = second.capture();
  assert.equal(result.positions[f.positionAddress].xRaw, '0');
  assert.equal(result.positions[second.positionAddress].xRaw, '0');
});

test('malformed or cross-pool credit data cannot authorize a carry', () => {
  const f = fixture(), state = f.capture();
  for (const mutation of [s => { s.positions[f.positionAddress].xRaw = '01'; }, s => { s.owner = address(8); },
    s => { s.positions[f.positionAddress].yRaw = ((1n << 64n) + 1n).toString(); }]) {
    const bad = structuredClone(state); mutation(bad);
    assert.throws(() => assertPositionResiduals(bad, { owner }), /residual proof/);
  }
  assert.throws(() => positionResidualCredit({ state, pool: { ...pool, address: address(15) }, positionAddress: f.positionAddress }), /another pool/);
  assert.throws(() => assertPositionResidualIntent({ ...f.intent, usedYRaw: '1' }, { capture: true }), /carry exceeds/);
});
