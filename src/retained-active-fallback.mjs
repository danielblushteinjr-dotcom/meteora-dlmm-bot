// A private marker keeps ordinary stale, quote, reserve and proof failures out
// of the retained-active optimization fallback.
const retainedProfileFailures = new WeakSet();

export function retainedActiveProfileWait(cause) {
  const error = Object.assign(new Error('The retained active liquidity cannot fund the equal-value profile; rebuild from the original position.'),
    { code: 'EQUAL_WAIT', cause });
  retainedProfileFailures.add(error);
  return error;
}

/** Planning only: each attempt owns entirely separate credits and SVM proofs. */
export async function withRetainedActiveFallback({ buildAttempt, assertAuthorized, onFallback }) {
  if (typeof buildAttempt !== 'function' || typeof assertAuthorized !== 'function' ||
      (onFallback !== undefined && typeof onFallback !== 'function')) throw new TypeError('A bound builder and mode authorization are required.');
  if (await assertAuthorized() !== true) throw Object.assign(new Error('Edge-range mode changed before planning.'), { code: 'EDGE_MODE_CHANGED' });
  try {
    return await buildAttempt({ allowRetainedActive: true });
  } catch (error) {
    if (!retainedProfileFailures.has(error)) throw error;
  }
  if (await assertAuthorized() !== true) throw Object.assign(new Error('Edge-range mode changed before rebuilding.'), { code: 'EDGE_MODE_CHANGED' });
  onFallback?.();
  // No recursive retry: a stale/failed native-recycle build goes back to the
  // engine's normal fresh-state wait/replan path.
  return buildAttempt({ allowRetainedActive: false });
}
