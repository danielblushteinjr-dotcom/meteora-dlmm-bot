import test from 'node:test';
import assert from 'node:assert/strict';
import { createEqualProofFreshness } from '../src/equal-proof-freshness.mjs';

const epochInfo = overrides => ({ epoch: 1072, absoluteSlot: 463000005, slotIndex: 1000, slotsInEpoch: 432000, ...overrides });

test('slow planning can sign only after a fresh successful whole-state proof, at its actual bank slot', async () => {
  let time = 0, reads = 0;
  const lease = createEqualProofFreshness({ epoch: 1072, now: () => time });
  const connection = { async getEpochInfo(config) {
    reads++; assert.deepEqual(config, { commitment: 'confirmed', minContextSlot: 463000000 }); return epochInfo();
  } };
  time = 90000; // Planning time alone never authorizes signing.
  await assert.rejects(lease.assertFresh(connection), { code: 'STALE_PLAN' }); assert.equal(reads, 0);
  lease.markVerified({ slot: 463000000, clockSlot: 463000000, epoch: 1072 });
  time += 25000;
  await lease.assertFresh(connection); assert.equal(reads, 1);
  time += 5001;
  await assert.rejects(lease.assertFresh(connection), { code: 'STALE_PLAN' }); assert.equal(reads, 1);
});

test('mismatched bank or epoch cannot create or preserve a successful-proof lease', async () => {
  for (const changed of [{ slot: -1 }, { slot: NaN }, { slot: undefined }, { clockSlot: 463000001 }, { epoch: 1073 }, { epoch: NaN }]) {
    const lease = createEqualProofFreshness({ epoch: 1072, now: () => 1000 });
    const proof = { slot: 463000000, clockSlot: 463000000, epoch: 1072 };
    lease.markVerified(proof);
    assert.throws(() => lease.markVerified({ ...proof, ...changed }), { code: 'STALE_PLAN' });
    await assert.rejects(lease.assertFresh({ getEpochInfo: () => { throw Error('Must not query without a valid proof.'); } }), { code: 'STALE_PLAN' });
  }
});

test('a failed new whole-state validation invalidates the prior successful proof, including a mint-fingerprint failure', async () => {
  const lease = createEqualProofFreshness({ epoch: 1072, now: () => 1000 });
  lease.markVerified({ slot: 463000000, clockSlot: 463000000, epoch: 1072 });
  // Adapter calls invalidate before decoding and checking actual mint/state data;
  // a failed mint, position, baseline or equality check never calls markVerified.
  lease.invalidate();
  await assert.rejects(lease.assertFresh({ getEpochInfo: () => { throw Error('No valid full-state proof.'); } }), { code: 'STALE_PLAN' });
});

test('old banks, changed epochs and unsafe or near-boundary schedules fail closed', async () => {
  for (const changed of [{ absoluteSlot: 462999999 }, { absoluteSlot: undefined }, { absoluteSlot: NaN }, { epoch: 1073 },
    { slotIndex: NaN }, { slotIndex: -1 }, { slotsInEpoch: NaN }, { slotsInEpoch: 0 }, { slotIndex: 432000 }, { slotIndex: 431851 }]) {
    const lease = createEqualProofFreshness({ epoch: 1072, now: () => 1000 });
    lease.markVerified({ slot: 463000000, clockSlot: 463000000, epoch: 1072 });
    await assert.rejects(lease.assertFresh({ getEpochInfo: async () => epochInfo(changed) }), { code: 'STALE_PLAN' });
  }
});

test('a slow epoch RPC, clock rollback or intervening failed validation cannot extend the signing lease', async () => {
  for (const action of ['rpc_delay', 'rollback', 'invalidated']) {
    let time = 1000;
    const lease = createEqualProofFreshness({ epoch: 1072, now: () => time });
    lease.markVerified({ slot: 463000000, clockSlot: 463000000, epoch: 1072 });
    const connection = { async getEpochInfo() {
      if (action === 'rpc_delay') time += 30001;
      else if (action === 'rollback') time--;
      else lease.invalidate();
      return epochInfo();
    } };
    await assert.rejects(lease.assertFresh(connection), { code: 'STALE_PLAN' });
  }
});
