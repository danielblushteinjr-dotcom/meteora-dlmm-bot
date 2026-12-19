import assert from 'node:assert/strict';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { DEFAULT_POOL } from '../src/pool-config.mjs';
import { PositionResidualManager } from '../src/position-residual-manager.mjs';
import { emptyPositionResiduals, verifyPositionResidualHistory } from '../src/position-residuals.mjs';
import { RpcRateLimitError } from '../src/rpc.mjs';

const owner = PublicKey.default.toBase58(), pool = DEFAULT_POOL;
const positionAddress = new PublicKey(new Uint8Array(32).fill(8)).toBase58();
const signature = number => bs58.encode(new Uint8Array(64).fill(number));
const oldSignature = signature(3), newSignature = signature(4);
const tokenAccount = getAssociatedTokenAddressSync(new PublicKey(pool.tokenY), new PublicKey(owner), false, new PublicKey(pool.programY)).toBase58();
const config = { minReserveLamports: 50_000_000n, maxTxFeeLamports: 100_000n, executionBufferLamports: 10_000_000n };
const balances = { nativeLamports: 2_000_000_000n, xRaw: 0n, yRaw: 1_000_000n };

function stocked({ xRaw = '50000000', yRaw = '20' } = {}) {
  const state = emptyPositionResiduals(owner);
  state.revision = 1;
  state.positions[positionAddress] = { pool, positionAddress, xRaw, yRaw, lastSignature: oldSignature, lastSlot: 100 };
  state.checkpoints[owner] = { signature: oldSignature, slot: 100 };
  state.checkpoints[tokenAccount] = { signature: oldSignature, slot: 100 };
  return state;
}

function fixture({ state = stocked(), historyReader = async ({ state }) => ({ state, invalidated: [] }),
  transactionReader = async () => ({ verified: true }), capture, saveFailure = false, connection = {} } = {}) {
  const walletState = { owner, positionResiduals: state }, saves = [], logs = [], order = [];
  let clock = 1000, failSave = saveFailure;
  const journal = { save(value) {
    order.push('root-save');
    if (failSave) { failSave = false; throw new Error('Synthetic root disk failure'); }
    saves.push(structuredClone(value));
  } };
  const manager = new PositionResidualManager({ owner, connection, journal, walletState, clock: () => clock,
    logger: value => logs.push(value), historyReader,
    transactionReader: async (...args) => { order.push('read-exact-transaction'); return transactionReader(...args); },
    capture: capture ?? (({ state, intent, signature }) => {
      order.push('capture-confirmed');
      if (state.positions[intent.positionAddress]?.lastSignature === signature) return state;
      const next = structuredClone(state); next.revision++;
      next.positions[intent.positionAddress] = { pool: intent.pool, positionAddress: intent.positionAddress,
        xRaw: '7', yRaw: '21', lastSignature: signature, lastSlot: 101 };
      return next;
    }) });
  return { manager, walletState, saves, logs, order, journal,
    advance: value => { clock += value; }, failNextSave: () => { failSave = true; } };
}

test('native carry is capped below the reserve, fee and rent buffer while token carry uses only its own stock', async () => {
  const h = fixture();
  const reservation = await h.manager.prepare({ pool, positionAddress,
    balances: { ...balances, nativeLamports: 110_000_000n }, config });
  assert.equal(reservation.intent.creditXRaw, '50000000');
  assert.equal(reservation.intent.usedXRaw, '49900000');
  assert.equal(reservation.positionCarry.xRaw, '49900000');
  assert.equal(reservation.positionCarry.yRaw, '20', 'unrelated wallet token balance is excluded');
  assert.equal(reservation.intent.usedYRaw, '20');
  assert.equal(reservation.intent.stateRevision, 1);
  assert.equal(await reservation.assertAuthorized(), true);
  const low = await h.manager.prepare({ pool, positionAddress, balances: { ...balances, nativeLamports: 50_000_000n }, config });
  assert.equal(low.intent.usedXRaw, '0');
  assert.equal(low.positionCarry.yRaw, '20');
});

test('an empty tracker cannot turn arbitrary existing wallet funds into position capital', async () => {
  const h = fixture({ state: emptyPositionResiduals(owner) });
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances });
  assert.equal(reservation.positionCarry, null);
  assert.equal(reservation.intent.creditXRaw, '0'); assert.equal(reservation.intent.creditYRaw, '0');
  assert.equal(reservation.intent.usedXRaw, '0'); assert.equal(reservation.intent.usedYRaw, '0');
  assert.equal(h.saves.length, 0);
});

test('rotations reserve zero deferred credit while keeping its full durable stock available for a later fee-only retry', async () => {
  const h = fixture();
  const rotation = await h.manager.prepare({ pool, positionAddress, config, balances, useCredits: false });
  assert.equal(rotation.intent.creditXRaw, '50000000'); assert.equal(rotation.intent.creditYRaw, '20');
  assert.equal(rotation.intent.usedXRaw, '0'); assert.equal(rotation.intent.usedYRaw, '0');
  assert.equal(rotation.positionCarry, null); assert.equal(await rotation.assertAuthorized(), true);
  const feeRetry = await h.manager.prepare({ pool, positionAddress, config, balances });
  assert.equal(feeRetry.positionCarry.xRaw, '50000000'); assert.equal(feeRetry.positionCarry.yRaw, '20');
  assert.equal(h.saves.length, 0, 'excluding credit from a rotation never deletes or spends it');
  await assert.rejects(h.manager.prepare({ pool, positionAddress, config, balances, useCredits: 'false' }), { code: 'STALE_PLAN' });
});

test('a missing token balance stops authorization rather than borrowing replacement wallet money', async () => {
  const h = fixture();
  await assert.rejects(h.manager.prepare({ pool, positionAddress, config,
    balances: { ...balances, yRaw: 19n } }), error => error.code === 'STALE_PLAN' && error.replanReason === 'position_residual_credit_changed');
  assert.equal(h.walletState.positionResiduals.positions[positionAddress].yRaw, '20');
});

test('history revocation invalidates a prepared carry before transaction submission', async () => {
  let revoked = false;
  const h = fixture({ historyReader: async ({ state }) => {
    if (!revoked) return { state, invalidated: [] };
    const next = structuredClone(state); next.revision++; next.positions[positionAddress].yRaw = '0';
    return { state: next, invalidated: [{ account: tokenAccount, reason: 'unrecognized_spending', positions: [positionAddress] }] };
  } });
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances });
  revoked = true; h.advance(501);
  await assert.rejects(reservation.assertAuthorized(), error => error.code === 'STALE_PLAN');
  assert.equal(h.saves.at(-1).positionResiduals.positions[positionAddress].yRaw, '0');
  assert(h.logs.some(entry => entry.event === 'position_leftover_credit_invalidated'));
});

test('confirmed credit is durably persisted before the caller may clear its child pending receipt', async () => {
  const h = fixture();
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances });
  const intent = { ...reservation.intent, messageHash: 'a'.repeat(64) };
  await h.manager.confirmed({ intent, signature: newSignature }).then(() => h.order.push('child-can-clear'));
  assert.deepEqual(h.order, ['read-exact-transaction', 'capture-confirmed', 'root-save', 'child-can-clear']);
  assert.equal(h.saves.at(-1).positionResiduals.positions[positionAddress].lastSignature, newSignature);
  assert.equal(h.walletState.positionResiduals.positions[positionAddress].yRaw, '21');
  assert(h.logs.some(entry => entry.event === 'position_leftovers_recorded'));
});

test('root disk failure leaves the old in-memory stock and forces a durable retry after confirmation', async () => {
  const h = fixture({ saveFailure: true });
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances });
  const intent = { ...reservation.intent, messageHash: 'a'.repeat(64) };
  await assert.rejects(h.manager.confirmed({ intent, signature: newSignature }), /disk failure/);
  assert.equal(h.walletState.positionResiduals.positions[positionAddress].lastSignature, oldSignature);
  assert.equal(h.walletState.positionResiduals.positions[positionAddress].yRaw, '20');
  assert.equal(h.saves.length, 0);
  await h.manager.confirmed({ intent, signature: newSignature });
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].positionResiduals.positions[positionAddress].lastSignature, newSignature);
  const restarted = fixture({ state: JSON.parse(JSON.stringify(h.saves[0].positionResiduals)) });
  await restarted.manager.confirmed({ intent, signature: newSignature });
  assert.equal(restarted.manager.state.positions[positionAddress].yRaw, '21', 'idempotent recovery does not add the same surplus twice');
  assert.equal(restarted.saves.length, 0, 'the already durable unchanged state needs no new write');
});

test('unavailable confirmed proof retains the pending barrier without changing credit', async () => {
  const h = fixture({ transactionReader: async () => { throw new RpcRateLimitError(); } });
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances });
  await assert.rejects(h.manager.confirmed({ intent: { ...reservation.intent, messageHash: 'a'.repeat(64) }, signature: newSignature }), /rate limit/);
  assert.equal(h.saves.length, 0);
  assert.equal(h.manager.state.positions[positionAddress].lastSignature, oldSignature);
});

test('manual spending followed by an incoming transfer cannot recreate invalidated position stock', async () => {
  const state = stocked({ xRaw: '0' });
  const tokenTransfer = Buffer.alloc(10); tokenTransfer[0] = 12; tokenTransfer.writeBigUInt64LE(5n, 1); tokenTransfer[9] = pool.decimalsY;
  const keys = [owner, tokenAccount, pool.tokenY, new PublicKey(new Uint8Array(32).fill(20)).toBase58(), pool.programY];
  const token = amount => ({ accountIndex: 1, mint: pool.tokenY, owner, programId: pool.programY,
    uiTokenAmount: { amount: String(amount), decimals: pool.decimalsY } });
  let incoming = false;
  const connection = { getSignaturesForAddress: async () => incoming ? [
    { signature: signature(6), slot: 102, confirmationStatus: 'confirmed' },
    { signature: signature(5), slot: 101, confirmationStatus: 'confirmed' },
    { signature: oldSignature, slot: 100, confirmationStatus: 'finalized' },
  ] : [{ signature: signature(5), slot: 101, confirmationStatus: 'confirmed' },
    { signature: oldSignature, slot: 100, confirmationStatus: 'finalized' }],
    _rpcRequest: async () => ({ result: { slot: 101, transaction: { message: { accountKeys: keys,
      instructions: [{ programIdIndex: 4, accounts: [1, 2, 3, 0], data: bs58.encode(tokenTransfer) }] } },
      meta: { err: null, fee: 55000, innerInstructions: [], preBalances: [1000000000, 2039280, 0, 0, 0],
        postBalances: [999945000, 2039280, 0, 0, 0], preTokenBalances: [token(100)], postTokenBalances: [token(95)] } } }) };
  const h = fixture({ state, connection, historyReader: verifyPositionResidualHistory });
  const first = await h.manager.prepare({ pool, positionAddress, config, balances });
  assert.equal(first.positionCarry, null);
  incoming = true; h.advance(1000);
  const second = await h.manager.prepare({ pool, positionAddress, config, balances: { ...balances, yRaw: 10000n } });
  assert.equal(second.positionCarry, null, 'new wallet capital never restores spent ownership');
  assert.equal(h.manager.state.positions[positionAddress].yRaw, '0');
});

test('historical migration only attempts the latest trusted automatic return and never revives a zeroed record', async () => {
  let reads = 0;
  const connection = { _rpcRequest: async () => { reads++; return { result: null }; } };
  const trusted = { owner, poolAddress: pool.address, positionAddress, phase: 'ready', pending: null,
    lastConfirmedSignature: oldSignature, lastReturnedToWallet: { signature: oldSignature, xRaw: '1', yRaw: '20' },
    lastActiveFollow: { strategyVersion: 5, signature: oldSignature } };
  for (const changes of [{ lastConfirmedSignature: signature(7) }, { lastActiveFollow: null }, { pending: {} }]) {
    const h = fixture({ state: emptyPositionResiduals(owner), connection });
    await h.manager.prepare({ pool, positionAddress, config, balances, journalState: { ...trusted, ...changes } });
  }
  assert.equal(reads, 0);
  const noProof = fixture({ state: emptyPositionResiduals(owner), connection });
  const reservation = await noProof.manager.prepare({ pool, positionAddress, config, balances, journalState: trusted });
  assert.equal(reads, 1); assert.equal(reservation.positionCarry, null);
  assert(noProof.logs.some(entry => entry.event === 'historical_leftovers_unverified'));
  const invalidated = fixture({ state: stocked({ xRaw: '0', yRaw: '0' }), connection });
  await invalidated.manager.prepare({ pool, positionAddress, config, balances, journalState: trusted });
  assert.equal(reads, 1, 'a historical receipt cannot seed an invalidated record again');
});

test('expired unconfirmed carry cannot remain authorized or be resurrected by another restart', async () => {
  const h = fixture();
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances });
  const intent = { ...reservation.intent, messageHash: 'a'.repeat(64) };
  h.failNextSave();
  await assert.rejects(h.manager.expired({ intent }), /disk failure/);
  assert.equal(h.manager.state.positions[positionAddress].yRaw, '20', 'failed persistence must leave the barrier and old in-memory state intact');
  await h.manager.expired({ intent });
  assert.equal(h.manager.state.positions[positionAddress].xRaw, '0');
  assert.equal(h.manager.state.positions[positionAddress].yRaw, '0');
  await assert.rejects(reservation.assertAuthorized(), error => error.code === 'STALE_PLAN');
  const count = h.saves.length;
  await h.manager.expired({ intent });
  assert.equal(h.saves.length, count, 'recovery cannot credit or consume the same expired packet twice');
});

test('expired zero-use rotations retain their own deferred stock without granting it to a replacement position', async () => {
  let historyChecks = 0;
  const h = fixture({ historyReader: async ({ state }) => { historyChecks++; return { state, invalidated: [] }; } });
  const reservation = await h.manager.prepare({ pool, positionAddress, config, balances, useCredits: false });
  const intent = { ...reservation.intent, messageHash: 'a'.repeat(64) };
  await h.manager.expired({ intent });
  assert.equal(h.manager.state.positions[positionAddress].xRaw, '50000000');
  assert.equal(h.manager.state.positions[positionAddress].yRaw, '20');
  assert.equal(h.saves.length, 0, 'an expired packet with zero carry authority cannot consume its old credit');
  const replacementAddress = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
  const replacement = await h.manager.prepare({ pool, positionAddress: replacementAddress, config, balances });
  assert.equal(replacement.positionCarry, null); assert.equal(replacement.intent.creditXRaw, '0'); assert.equal(replacement.intent.creditYRaw, '0');
  const retry = await h.manager.prepare({ pool, positionAddress, config, balances });
  assert.equal(retry.positionCarry.xRaw, '50000000'); assert.equal(retry.positionCarry.yRaw, '20');
  assert.equal(historyChecks, 3, 'every later prepare rechecks full history before any deferred credit can be spent');
});
