import test from 'node:test';
import assert from 'node:assert/strict';
import { planActiveBinFunding, compositionFeeProtocolBound, validateActivePlacementRequest } from '../src/active-placement.mjs';

const Q64 = 1n << 64n;

test('manual active placement selects one own asset by exact raw value, retaining the other', () => {
  const input = { activeBin: -400, xRaw: 100n, yRaw: 200n, activePriceQ64: 3n * Q64 };
  const x = planActiveBinFunding(input);
  assert.equal(x.side, 'X'); assert.equal(x.amountRaw, 100n); assert.equal(x.unselectedYRaw, 200n);
  assert.deepEqual(x.fundedBinIds, [-400]); assert.equal(x.favorXInActiveBin, true);
  const y = planActiveBinFunding({ ...input, oneBinAssetPolicy: 'Y' });
  assert.equal(y.side, 'Y'); assert.equal(y.amountRaw, 200n); assert.equal(y.unselectedXRaw, 100n);
  assert.equal(y.favorXInActiveBin, false);
  assert.equal(planActiveBinFunding({ ...input, xRaw: 0n }).side, 'Y');
  assert.equal(planActiveBinFunding({ ...input, activePriceQ64: 2n * Q64 }).side, 'X');
  assert.throws(() => planActiveBinFunding({ ...input, xRaw: 0n, oneBinAssetPolicy: 'X' }), /no own principal/);
});

test('protocol composition ceiling is conservatively rounded and explicitly permits up to eleven percent', () => {
  const result = compositionFeeProtocolBound({ amountRaw: 101n, maximumFeeRate: 100000000n, feePrecision: 1000000000n });
  assert.equal(result.maximumFeeRaw, 12n); assert.equal(result.maximumBasisPoints, 1100);
  assert.throws(() => compositionFeeProtocolBound({ amountRaw: 1n, maximumFeeRate: 1n, feePrecision: 0n }));
});

test('active request binds wallet, pool, position and a maximum thirty-second lifetime', () => {
  const now = 100000, binding = { owner: 'owner', poolAddress: 'pool', positionAddress: 'position', now };
  const request = { id: 'synthetic_request_123', ...binding, requestedAtMs: now - 1, expiresAtMs: now + 29999, placement: 'active' };
  assert.equal(validateActivePlacementRequest(request, binding), request.id);
  for (const patch of [{ owner: 'other' }, { poolAddress: 'other' }, { positionAddress: 'other' }, { placement: 'inactive' },
    { id: '' }, { expiresAtMs: now }, { requestedAtMs: now + 1 }, { expiresAtMs: now + 30000 }]) {
    assert.throws(() => validateActivePlacementRequest({ ...request, ...patch }, binding));
  }
});
