import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { normalizePoolDescriptor } from './pool-config.mjs';
import { decodeV1Transaction } from './v1-transaction.mjs';
import { isRpcRateLimitError, isRpcUnavailableError, RpcRateLimitError, RpcUnavailableError } from './rpc.mjs';

const U64 = (1n << 64n) - 1n;
const HISTORY_LIMIT = 64;
const proofFailure = message => Object.assign(new Error(`Position residual proof: ${message}`), { code: 'POSITION_RESIDUAL_PROOF_UNAVAILABLE' });
const fail = message => { throw proofFailure(message); };
const address = value => {
  if (typeof value !== 'string') fail('a public address is invalid.');
  try { if (new PublicKey(value).toBase58() === value) return value; } catch {}
  fail('a public address is invalid.');
};
const signature = value => {
  if (typeof value !== 'string') fail('a signature is invalid.');
  try { if (bs58.decode(value).length === 64 && bs58.encode(bs58.decode(value)) === value) return value; } catch {}
  fail('a signature is invalid.');
};
const raw = value => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > U64) fail('a token amount is invalid.');
  return BigInt(value);
};
const integer = value => Number.isSafeInteger(value) && value >= 0;
const lamports = value => { if (!integer(value)) fail('a native balance is unsafe.'); return BigInt(value); };
const shape = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const financialPool = input => {
  const pool = normalizePoolDescriptor(input);
  return Object.fromEntries(['address', 'tokenX', 'tokenY', 'decimalsX', 'decimalsY', 'programX', 'programY'].map(key => [key, pool[key]]));
};
const samePool = (left, right) => JSON.stringify(financialPool(left)) === JSON.stringify(financialPool(right));
const ata = (owner, pool, side) => getAssociatedTokenAddressSync(new PublicKey(pool[`token${side}`]), new PublicKey(owner), false,
  new PublicKey(pool[`program${side}`])).toBase58();
const clone = value => structuredClone(value);

/** Stored in the locked root journal, shared by every selected position. */
export function emptyPositionResiduals(owner) {
  return { version: 1, owner: address(owner), revision: 0, positions: {}, checkpoints: {} };
}

export function assertPositionResiduals(state, { owner = state?.owner } = {}) {
  if (!shape(state, ['version', 'owner', 'revision', 'positions', 'checkpoints']) || state.version !== 1 ||
      state.owner !== address(owner) || !integer(state.revision) || !state.positions || typeof state.positions !== 'object' ||
      Array.isArray(state.positions) || !state.checkpoints || typeof state.checkpoints !== 'object' || Array.isArray(state.checkpoints) ||
      Object.keys(state.positions).length > 4096 || Object.keys(state.checkpoints).length > 8192) fail('the stored residual state is invalid.');
  for (const [positionAddress, item] of Object.entries(state.positions)) {
    address(positionAddress);
    if (!shape(item, ['pool', 'positionAddress', 'xRaw', 'yRaw', 'lastSignature', 'lastSlot']) || item.positionAddress !== positionAddress ||
        !integer(item.lastSlot)) fail('a stored position binding is invalid.');
    normalizePoolDescriptor(item.pool); raw(item.xRaw); raw(item.yRaw); signature(item.lastSignature);
  }
  for (const [account, checkpoint] of Object.entries(state.checkpoints)) {
    address(account);
    if (!shape(checkpoint, ['signature', 'slot']) || !integer(checkpoint.slot)) fail('a history checkpoint is invalid.');
    signature(checkpoint.signature);
  }
  return state;
}

export function assertPositionResidualIntent(intent, { capture = false } = {}) {
  const fields = ['version', 'owner', 'pool', 'positionAddress', 'stateRevision', 'creditXRaw', 'creditYRaw', 'usedXRaw', 'usedYRaw',
    ...(capture ? ['messageHash'] : [])];
  if (!shape(intent, fields) || intent.version !== 1 || !integer(intent.stateRevision) ||
      (capture && (typeof intent.messageHash !== 'string' || !/^[0-9a-f]{64}$/.test(intent.messageHash)))) fail('the prepared residual intent is invalid.');
  address(intent.owner); address(intent.positionAddress); normalizePoolDescriptor(intent.pool);
  if (raw(intent.usedXRaw) > raw(intent.creditXRaw) || raw(intent.usedYRaw) > raw(intent.creditYRaw)) fail('the carry exceeds its position stock.');
  return intent;
}

export function positionResidualCredit({ state, pool, positionAddress }) {
  assertPositionResiduals(state); address(positionAddress);
  const descriptor = normalizePoolDescriptor(pool), entry = state.positions[positionAddress];
  if (entry && !samePool(entry.pool, descriptor)) fail('the position credit belongs to another pool or mint.');
  const xRaw = entry?.xRaw ?? '0', yRaw = entry?.yRaw ?? '0';
  const receiptId = createHash('sha256').update(JSON.stringify({ version: 1, owner: state.owner, revision: state.revision,
    pool: financialPool(descriptor), positionAddress, xRaw, yRaw, lastSignature: entry?.lastSignature ?? null })).digest('hex');
  return { version: 1, receiptId, owner: state.owner, poolAddress: descriptor.address, positionAddress, xRaw, yRaw };
}

function decodeConfirmed(result, expectedSignature, expectedHash) {
  signature(expectedSignature);
  if (!result || !integer(result.slot) || !result.meta || result.meta.err !== null ||
      !Array.isArray(result.transaction) || result.transaction.length !== 2 || result.transaction[1] !== 'base64' ||
      typeof result.transaction[0] !== 'string' || result.transaction[0].length > 6000) fail('the confirmed transaction is incomplete or failed.');
  let wire, decoded;
  try {
    wire = Buffer.from(result.transaction[0], 'base64');
    if (wire.toString('base64') !== result.transaction[0]) fail('the signed transaction encoding is invalid.');
    decoded = decodeV1Transaction(wire);
  } catch { fail('the signed transaction cannot be verified.'); }
  const messageHash = createHash('sha256').update(decoded.message.serialize()).digest('hex');
  if (expectedHash !== null && messageHash !== expectedHash || bs58.encode(decoded.signatures[0]) !== expectedSignature) fail('the confirmed message differs from the prepared transaction.');
  const keys = decoded.message.staticAccountKeys.map(key => key.toBase58());
  const { preBalances, postBalances } = result.meta;
  if (!Array.isArray(preBalances) || !Array.isArray(postBalances) || preBalances.length !== keys.length || postBalances.length !== keys.length ||
      [...preBalances, ...postBalances].some(value => !integer(value))) fail('the confirmed native balances are incomplete.');
  return { keys, decoded, messageHash };
}

async function rpcTransaction(connection, expectedSignature, encoding) {
  if (typeof connection?._rpcRequest !== 'function') fail('a transaction-proof transport is unavailable.');
  const reply = await connection._rpcRequest('getTransaction', [signature(expectedSignature), {
    commitment: 'confirmed', encoding, maxSupportedTransactionVersion: 1,
  }]);
  if (reply?.error) {
    if (isRpcRateLimitError(reply.error) || reply.error.code === -32005) throw new RpcRateLimitError();
    throw new RpcUnavailableError();
  }
  return reply?.result ?? null;
}

/** Read-only: a successful public transaction must match the persisted signed message. */
export async function readConfirmedResidualTransaction(connection, { signature: expectedSignature, messageHash }) {
  if (typeof messageHash !== 'string' || !/^[0-9a-f]{64}$/.test(messageHash)) fail('the prepared message hash is invalid.');
  const result = await rpcTransaction(connection, expectedSignature, 'base64');
  decodeConfirmed(result, expectedSignature, messageHash);
  return result;
}

/** Migration only: caller must bind this signature to its trusted automatic journal receipt. */
export async function readHistoricalResidualTransaction(connection, { signature: expectedSignature }) {
  const result = await rpcTransaction(connection, expectedSignature, 'base64');
  decodeConfirmed(result, expectedSignature, null);
  return result;
}

function tokenAmount(meta, phase, accountIndex, pool, side, owner) {
  const balances = meta[`${phase}TokenBalances`];
  if (!Array.isArray(balances)) fail('the confirmed token balances are incomplete.');
  const found = balances.filter(item => item?.accountIndex === accountIndex);
  if (!found.length && meta[phase === 'pre' ? 'preBalances' : 'postBalances'][accountIndex] === 0) return 0n;
  if (found.length !== 1 || found[0].mint !== pool[`token${side}`] || found[0].owner !== owner ||
      found[0].programId !== pool[`program${side}`] || found[0].uiTokenAmount?.decimals !== pool[`decimals${side}`]) fail('the confirmed token-account identity is invalid.');
  return raw(found[0].uiTokenAmount.amount);
}

/** Pure, immutable and idempotent. Called only after exact-signature confirmation. */
export function capturePositionResiduals({ state, intent, signature: expectedSignature, transaction }) {
  assertPositionResiduals(state); assertPositionResidualIntent(intent, { capture: true });
  if (intent.owner !== state.owner || intent.stateRevision > state.revision) fail('the residual intent belongs to another state.');
  const pool = normalizePoolDescriptor(intent.pool), prior = state.positions[intent.positionAddress];
  const { keys } = decodeConfirmed(transaction, expectedSignature, intent.messageHash);
  if (keys[0] !== intent.owner || !keys.includes(pool.address) || !keys.includes(intent.positionAddress) ||
      prior && !samePool(prior.pool, pool)) fail('the signed transaction has the wrong position, owner or order.');
  if (prior?.lastSignature === expectedSignature && prior.lastSlot === transaction.slot) return state;
  if (prior && (transaction.slot <= prior.lastSlot || raw(prior.xRaw) > raw(intent.creditXRaw) ||
      raw(prior.yRaw) > raw(intent.creditYRaw))) fail('the previous position stock or transaction order changed.');
  const positionIndex = keys.indexOf(intent.positionAddress), addresses = { X: ata(intent.owner, pool, 'X'), Y: ata(intent.owner, pool, 'Y') };
  const amounts = {};
  for (const side of ['X', 'Y']) {
    const accountIndex = keys.indexOf(addresses[side]);
    if (accountIndex < 0) fail('the signed position receiving account is missing.');
    const previous = raw(prior?.[side === 'X' ? 'xRaw' : 'yRaw'] ?? '0');
    let delta;
    if (pool.nativeSolSide === side) {
      if (transaction.meta.postBalances[accountIndex] !== 0) fail('the native receiving account was not closed.');
      const positionRefund = lamports(transaction.meta.preBalances[positionIndex]) - lamports(transaction.meta.postBalances[positionIndex]);
      // Keep network fees and newly paid rent deducted. Remove refunds of old
      // account rent (and any preexisting wrapped SOL) so they cannot become LP credit.
      delta = lamports(transaction.meta.postBalances[0]) - lamports(transaction.meta.preBalances[0]) -
        lamports(transaction.meta.preBalances[accountIndex]) - (positionRefund > 0n ? positionRefund : 0n);
    } else {
      delta = tokenAmount(transaction.meta, 'post', accountIndex, pool, side, intent.owner) -
        tokenAmount(transaction.meta, 'pre', accountIndex, pool, side, intent.owner);
    }
    const next = previous + delta;
    // A prior stock may have been invalidated by manual activity. Never restore
    // it from later incoming capital, and never invent a debt or spendable credit.
    amounts[side] = next > 0n ? next : 0n;
    if (amounts[side] > U64) fail('the confirmed residual exceeds u64.');
  }
  const next = clone(state);
  next.revision++;
  next.positions[intent.positionAddress] = { pool, positionAddress: intent.positionAddress,
    xRaw: amounts.X.toString(), yRaw: amounts.Y.toString(), lastSignature: expectedSignature, lastSlot: transaction.slot };
  // A sibling can pay a network fee from the same native wallet. Never allow
  // aggregate credits to include the native reserve or overdraw a shared ATA.
  for (const side of ['X', 'Y']) {
    const native = pool.nativeSolSide === side;
    const matching = Object.values(next.positions).flatMap(item => ['X', 'Y'].flatMap(candidate =>
      item.pool[`token${candidate}`] === pool[`token${side}`] && item.pool[`program${candidate}`] === pool[`program${side}`]
        ? [{ item, field: candidate === 'X' ? 'xRaw' : 'yRaw' }] : []));
    const total = matching.reduce((sum, value) => sum + raw(value.item[value.field]), 0n);
    const ownerPost = lamports(transaction.meta.postBalances[0]);
    const available = native ? ownerPost > 50_000_000n ? ownerPost - 50_000_000n : 0n
      : tokenAmount(transaction.meta, 'post', keys.indexOf(addresses[side]), pool, side, intent.owner);
    if (total > available) for (const value of matching) value.item[value.field] = '0';
  }
  for (const account of [intent.owner, addresses.X, addresses.Y]) next.checkpoints[account] = { signature: expectedSignature, slot: transaction.slot };
  return assertPositionResiduals(next);
}

/** Adopt only the conservative guaranteed return in the most recent trusted automatic receipt. */
export function seedGuaranteedPositionResidual({ state, pool, positionAddress, journalState, transaction }) {
  assertPositionResiduals(state); address(positionAddress);
  if (Object.hasOwn(state.positions, positionAddress)) return state;
  const descriptor = normalizePoolDescriptor(pool), receipt = journalState?.lastReturnedToWallet;
  const follow = [5, 6, 7, 8].includes(journalState?.lastActiveFollow?.strategyVersion) ? journalState.lastActiveFollow
    : journalState?.lastEdgeFollow?.strategyVersion === 4 ? journalState.lastEdgeFollow : null;
  if (!journalState || journalState.owner !== state.owner || journalState.poolAddress !== descriptor.address ||
      journalState.positionAddress !== positionAddress || journalState.phase !== 'ready' || journalState.pending ||
      journalState.newPositionAddress || journalState.nextSide || !receipt || receipt.signature !== journalState.lastConfirmedSignature ||
      follow?.signature !== receipt.signature) fail('historical returns do not match the latest automatic receipt.');
  const xRaw = raw(receipt.xRaw), yRaw = raw(receipt.yRaw), verified = decodeConfirmed(transaction, receipt.signature, null);
  const intent = { version: 1, owner: state.owner, pool: descriptor, positionAddress, stateRevision: state.revision,
    creditXRaw: '0', creditYRaw: '0', usedXRaw: '0', usedYRaw: '0', messageHash: verified.messageHash };
  const next = capturePositionResiduals({ state, intent, signature: receipt.signature, transaction });
  next.positions[positionAddress].xRaw = (raw(next.positions[positionAddress].xRaw) < xRaw ? raw(next.positions[positionAddress].xRaw) : xRaw).toString();
  next.positions[positionAddress].yRaw = (raw(next.positions[positionAddress].yRaw) < yRaw ? raw(next.positions[positionAddress].yRaw) : yRaw).toString();
  return assertPositionResiduals(next);
}

function watchedAccounts(state) {
  const watched = new Map();
  for (const [positionAddress, item] of Object.entries(state.positions)) for (const side of ['X', 'Y']) {
    if (raw(item[side === 'X' ? 'xRaw' : 'yRaw']) === 0n) continue;
    const native = item.pool.nativeSolSide === side;
    const account = native ? state.owner : ata(state.owner, item.pool, side);
    const watchers = watched.get(account) ?? [];
    watchers.push({ positionAddress, side, native, pool: item.pool }); watched.set(account, watchers);
  }
  return watched;
}

function historyKeys(transaction) {
  const rawKeys = transaction?.transaction?.message?.accountKeys;
  if (!Array.isArray(rawKeys)) fail('history account keys are incomplete.');
  const keys = rawKeys.map(key => address(typeof key === 'string' ? key : key?.pubkey));
  keys.push(...(transaction.meta?.loadedAddresses?.writable ?? []).map(address), ...(transaction.meta?.loadedAddresses?.readonly ?? []).map(address));
  if (new Set(keys).size !== keys.length) fail('history account keys are ambiguous.');
  return keys;
}

function unknownDebit(transaction, account, watchers, owner) {
  if (!transaction?.meta || transaction.meta.err !== null) return true;
  const keys = historyKeys(transaction), index = keys.indexOf(account);
  if (index < 0) fail('history does not contain the watched account.');
  const top = transaction.transaction.message.instructions;
  if (!Array.isArray(top) || !Array.isArray(transaction.meta.innerInstructions)) return true;
  const instructions = [...top, ...transaction.meta.innerInstructions.flatMap(group => {
    if (!Array.isArray(group?.instructions)) fail('history inner instructions are incomplete.');
    return group.instructions;
  })];
  if (watchers[0].native) {
    if (lamports(transaction.meta.postBalances?.[index]) < lamports(transaction.meta.preBalances?.[index]) ||
        keys[0] === owner && lamports(transaction.meta.fee) > 0n) return true;
    return instructions.some(instruction => {
      if (keys[instruction?.programIdIndex] !== '11111111111111111111111111111111' || instruction.accounts?.[0] !== index) return false;
      let data; try { data = Buffer.from(bs58.decode(instruction.data)); } catch { return true; }
      // A reserve self-transfer changes no balance. Every other native-source
      // system action is conservatively an outgoing wallet operation.
      return !(data.length === 12 && data.readUInt32LE(0) === 2 && instruction.accounts.length === 2 && instruction.accounts[1] === index);
    });
  }
  const { pool, side } = watchers[0];
  // Account closure/recreation is not a fresh contribution from a position.
  if (!integer(transaction.meta.preBalances?.[index]) || !integer(transaction.meta.postBalances?.[index]) ||
      transaction.meta.preBalances[index] === 0 || transaction.meta.postBalances[index] === 0) return true;
  if (tokenAmount(transaction.meta, 'post', index, pool, side, owner) < tokenAmount(transaction.meta, 'pre', index, pool, side, owner)) return true;
  return instructions.some(instruction => {
    if (keys[instruction?.programIdIndex] !== pool[`program${side}`] || instruction.accounts?.[0] !== index) return false;
    let data; try { data = Buffer.from(bs58.decode(instruction.data)); } catch { return true; }
    // SPL Transfer/TransferChecked self-transfers are balance-floor checks.
    // Outgoing transfers, burns, delegation/authority changes, and unfamiliar
    // source-account extensions all invalidate the previous spendable stock.
    if (data[0] === 3 && data.length === 9 && instruction.accounts?.[1] === index) return false;
    if (data[0] === 12 && data.length === 10 && instruction.accounts?.[2] === index) return false;
    return true;
  });
}

/** Incoming transfers never create credit. Unknown spending cancels all affected shared-asset stocks. */
export async function verifyPositionResidualHistory({ connection, state, ignoreSignature = null }) {
  assertPositionResiduals(state);
  if (ignoreSignature !== null) signature(ignoreSignature);
  if (typeof connection?.getSignaturesForAddress !== 'function') fail('a residual history transport is unavailable.');
  const next = clone(state), invalidated = [], cache = new Map(); let changed = false;
  const transactionFor = value => {
    if (!cache.has(value)) cache.set(value, rpcTransaction(connection, value, 'json'));
    return cache.get(value);
  };
  for (const [account, watchers] of watchedAccounts(state)) {
    const checkpoint = state.checkpoints[account];
    let rows, reason = null;
    try {
      rows = await connection.getSignaturesForAddress(new PublicKey(account), { limit: HISTORY_LIMIT }, 'confirmed');
      if (!Array.isArray(rows) || !rows.length || rows.length > HISTORY_LIMIT || new Set(rows.map(row => row?.signature)).size !== rows.length ||
          rows.some((row, index) => !row || !integer(row.slot) || index > 0 && row.slot > rows[index - 1].slot ||
          typeof row.signature !== 'string' || !['confirmed', 'finalized'].includes(row.confirmationStatus))) reason = 'history_unavailable';
      else {
        rows.forEach(row => signature(row.signature));
        const index = checkpoint ? rows.findIndex(row => row.signature === checkpoint.signature && row.slot === checkpoint.slot) : -1;
        if (index < 0) reason = 'history_gap';
        else for (const row of rows.slice(0, index)) {
          if (row.signature === ignoreSignature) continue;
          const transaction = await transactionFor(row.signature);
          if (!transaction || transaction.slot !== row.slot || unknownDebit(transaction, account, watchers, state.owner)) { reason = 'unrecognized_spending'; break; }
        }
      }
    } catch (error) {
      if (isRpcRateLimitError(error) || isRpcUnavailableError(error)) throw error;
      reason = 'history_unavailable';
    }
    if (reason) {
      for (const watcher of watchers) next.positions[watcher.positionAddress][watcher.side === 'X' ? 'xRaw' : 'yRaw'] = '0';
      invalidated.push({ account, reason, positions: [...new Set(watchers.map(item => item.positionAddress))] });
      changed = true;
    }
    if (rows?.length && integer(rows[0]?.slot)) {
      try {
        const head = { signature: signature(rows[0].signature), slot: rows[0].slot };
        if (JSON.stringify(next.checkpoints[account]) !== JSON.stringify(head)) { next.checkpoints[account] = head; changed = true; }
      } catch { /* A malformed head can never authorize spending. */ }
    }
  }
  if (changed) next.revision++;
  return { state: changed ? assertPositionResiduals(next) : state, invalidated };
}
