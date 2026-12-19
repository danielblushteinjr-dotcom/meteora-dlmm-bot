export const EQUAL_RENT_CACHE_TTL_MS = 60_000;
const MAX_SIZES = 64;

/** Cache only rent by account size. Financial state and transaction proofs stay fresh. */
export function createEqualRentCache({ now = Date.now, ttlMs = EQUAL_RENT_CACHE_TTL_MS } = {}) {
  if (typeof now !== 'function' || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > EQUAL_RENT_CACHE_TTL_MS) {
    throw new TypeError('The rent cache needs a clock and a positive lifetime of at most sixty seconds.');
  }
  const connections = new WeakMap();
  return async function rentExemption(connection, size) {
    if (!connection || typeof connection.getMinimumBalanceForRentExemption !== 'function' ||
        !Number.isSafeInteger(size) || size < 0 || size > 10_000_000) {
      throw new TypeError('Rent preparation requires an RPC connection and a valid account size.');
    }
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0) throw new Error('The rent preparation clock is invalid.');
    let entries = connections.get(connection);
    if (!entries) { entries = new Map(); connections.set(connection, entries); }
    const previous = entries.get(size);
    if (previous?.pending) return previous.pending;
    if (previous && time >= previous.at && time - previous.at < ttlMs) return previous.value;
    const entry = {};
    entry.pending = Promise.resolve().then(async () => {
      const value = await connection.getMinimumBalanceForRentExemption(size, 'confirmed');
      if (!Number.isSafeInteger(value) || value < 0) throw new Error('Equal-mode rent quote is unsafe.');
      const at = now();
      if (!Number.isSafeInteger(at) || at < 0) throw new Error('The rent preparation clock is invalid.');
      entry.value = value; entry.at = at; delete entry.pending;
      return value;
    }).catch(error => { if (entries.get(size) === entry) entries.delete(size); throw error; });
    if (!entries.has(size) && entries.size >= MAX_SIZES) entries.delete(entries.keys().next().value);
    entries.set(size, entry);
    return entry.pending;
  };
}

export const equalRentExemption = createEqualRentCache();
