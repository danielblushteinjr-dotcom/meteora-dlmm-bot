const stale = message => Object.assign(new Error(message), { code: 'STALE_PLAN' });
const safe = value => Number.isSafeInteger(value) && value >= 0;
const MAX_AGE_MS = 30_000;

/** A signing lease starts only after the complete, matching SVM state passes. */
export function createEqualProofFreshness({ epoch, now = Date.now }) {
  if (!safe(epoch) || typeof now !== 'function') throw new TypeError('Invalid equal-value proof freshness settings.');
  let proof = null;
  const current = value => {
    const at = now();
    if (!value || !safe(at) || at < value.at || at - value.at > MAX_AGE_MS) {
      throw stale('A fresh verified equal-value simulation is required before signing. Refresh and replan.');
    }
    return at;
  };
  return {
    invalidate() { proof = null; },
    markVerified({ slot, clockSlot, epoch: actualEpoch }) {
      proof = null;
      const at = now();
      if (!safe(slot) || !safe(clockSlot) || slot !== clockSlot || !safe(actualEpoch) || actualEpoch !== epoch || !safe(at)) {
        throw stale('The equal-value simulation slot or epoch does not match its actual Clock. Refresh and replan.');
      }
      proof = Object.freeze({ slot, epoch, at });
    },
    async assertFresh(connection) {
      const selected = proof;
      current(selected);
      const fresh = await connection.getEpochInfo({ commitment: 'confirmed', minContextSlot: selected.slot });
      if (proof !== selected) throw stale('The verified equal-value simulation changed before signing. Refresh and replan.');
      // The RPC request itself can be slow; do not sign on a lease that expired
      // while obtaining the epoch check.
      current(selected);
      if (!safe(fresh?.epoch) || fresh.epoch !== epoch || !safe(fresh.absoluteSlot) || fresh.absoluteSlot < selected.slot ||
          !safe(fresh.slotsInEpoch) || fresh.slotsInEpoch === 0 || !safe(fresh.slotIndex) || fresh.slotIndex >= fresh.slotsInEpoch ||
          fresh.slotsInEpoch - fresh.slotIndex < 150) {
        throw stale('The equal-value transfer-fee epoch changed or is too close to its boundary. Refresh and replan.');
      }
    },
  };
}
