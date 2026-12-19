import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';
import { DEFAULT_POOL, CLASSIC_TOKEN_PROGRAM, normalizePoolDescriptor } from '../src/pool-config.mjs';
import { portfolioPositionConfig, savePortfolioSelection } from '../src/portfolio-store.mjs';
import { manualActiveFile, readManualActive, queueManualActive, claimManualActive, updateManualActive,
  cancelManualActive, hasOutstandingManualActive, MANUAL_ACTIVE_TTL_MS } from '../src/manual-active-store.mjs';

const key = n => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const owner = key(1);
const selections = [10, 20].map(n => ({ pool: normalizePoolDescriptor({ address: key(n), tokenX: key(n + 1), tokenY: key(n + 2),
  decimalsX: 6, decimalsY: 9, programX: CLASSIC_TOKEN_PROGRAM, programY: CLASSIC_TOKEN_PROGRAM }), positionAddress: key(n + 3) }));
const signature = bs58.encode(new Uint8Array(64).fill(4));
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-manual-active-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-manual-active-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const config = { envFile: path.join(directory, 'bot.env'), stateFile: path.join(directory, 'state.json'),
    ownerPublicKey: owner, poolAddress: DEFAULT_POOL.address, width: 2, oneBinAssetPolicy: 'larger' };
  config.stopRequestFile = config.stateFile + '.stop';
  fs.writeFileSync(config.envFile, 'BOT_BINS=2\n');
  const save = { config, fundingPolicy: 'positions_only', selections: selections.map(item => ({ poolAddress: item.pool.address,
    positionAddress: item.positionAddress })), inspectSelection: async ({ pool }) => {
      const item = selections.find(item => item.pool.address === pool);
      return { owner, pool: item.pool, positions: [{ address: item.positionAddress, owner, poolAddress: pool, eligible: true, hasLiquidity: true }] };
    }, isAlive: () => false };
  await savePortfolioSelection(save);
  const child = portfolioPositionConfig(config, selections[0], { count: 2 });
  const journal = new Journal(child.stateFile, owner, child.poolAddress);
  const mutate = changes => { journal.lock(); try { journal.save({ ...journal.load(), ...changes }); } finally { journal.unlock(); } };
  const now = Date.now(); const requestId = randomUUID();
  const queue = changes => queueManualActive({ config, requestId, positionAddress: selections[0].positionAddress, now, ...changes });
  const pending = job => ({ kind: 'rebalance', signature, blockhash: key(6), lastValidBlockHeight: 100, positionAddress: job.positionAddress,
    stepIndex: 0, totalSteps: 1, side: 'X', walletFundingActivated: true, minBinId: 7, maxBinId: 7, fundedBinIds: [7],
    previousMinBinId: 6, previousMaxBinId: 6, previousFundedBinIds: [6], manualActiveRequestId: job.id, manualActiveExpiresAtMs: job.expiresAtMs });
  return { directory, config, save, now, requestId, queue, journal, mutate, pending };
}

test('manual IDs are durable and idempotent and bind to exactly one selected position', async t => {
  const f = await fixture(t);
  assert.equal(readManualActive(f.config).jobs.length, 0);
  const job = f.queue();
  assert.equal(job.state, 'queued'); assert.equal(job.placement, 'active');
  assert.equal(job.expiresAtMs - job.requestedAtMs, MANUAL_ACTIVE_TTL_MS);
  assert.deepEqual(f.queue(), job);
  assert.equal(readManualActive(f.config).jobs.length, 1);
  assert.throws(() => f.queue({ positionAddress: selections[1].positionAddress }), /another position/);
  assert.throws(() => f.queue({ requestId: randomUUID() }), /unresolved/);
  assert.throws(() => f.queue({ requestId: 'not-a-uuid' }), /UUID/);
  assert.throws(() => f.queue({ requestId: randomUUID(), positionAddress: key(90) }), /selected portfolio/);
});

test('claiming is globally serialized and expiry never executes a stale manual request', async t => {
  const f = await fixture(t); const job = f.queue();
  const second = f.queue({ requestId: randomUUID(), positionAddress: selections[1].positionAddress });
  assert.equal(claimManualActive({ config: f.config, now: f.now }).id, job.id);
  assert.equal(claimManualActive({ config: f.config, now: f.now }), null);
  updateManualActive({ config: f.config, requestId: job.id, state: 'failed', message: 'Unsigned quote expired.', now: f.now });
  assert.equal(claimManualActive({ config: f.config, now: f.now }).id, second.id);
  const f2 = await fixture(t); f2.queue();
  const before = fs.readFileSync(manualActiveFile(f2.config), 'utf8');
  assert.equal(readManualActive(f2.config, { now: f2.now + 30000 }).jobs[0].state, 'expired');
  assert.equal(fs.readFileSync(manualActiveFile(f2.config), 'utf8'), before, 'status reads do not write');
  assert.equal(claimManualActive({ config: f2.config, now: f2.now + 30000 }), null);
  assert.equal(hasOutstandingManualActive(f2.config, { now: f2.now + 30000 }), false);
});

test('prepared signatures and final receipts are required and unknown submissions cannot be canceled', async t => {
  const f = await fixture(t); const job = f.queue(); claimManualActive({ config: f.config, now: f.now });
  assert.throws(() => updateManualActive({ config: f.config, requestId: job.id, state: 'submitted', signature }), /prepared journal/);
  f.mutate({ pending: f.pending(job) });
  const update = changes => updateManualActive({ config: f.config, requestId: job.id, now: f.now, ...changes });
  assert.equal(update({ state: 'submitted', signature }).state, 'submitted');
  assert.throws(() => cancelManualActive({ config: f.config, requestId: job.id }), /Unsupported|Reconcile/);
  assert.throws(() => update({ state: 'confirmed', signature }), /confirmed manual receipt/);
  assert.equal(update({ state: 'uncertain', signature }).state, 'uncertain');
  assert.equal(readManualActive(f.config, { now: f.now + 90000 }).jobs[0].state, 'uncertain', 'expiry cannot discard a prepared signature');
  f.mutate({ pending: null, lastManualActive: { requestId: job.id, signature, at: new Date().toISOString() } });
  assert.equal(update({ state: 'confirmed', signature, processId: 2147483647 }).state, 'confirmed', 'a new worker can recover only the exact receipt');
  assert.equal(f.queue().state, 'confirmed', 'a completed request is never relaunched');
});

test('dead claimed workers produce a terminal read-only view but can never be reclaimed for another trade', async t => {
  const f = await fixture(t); const job = f.queue();
  claimManualActive({ config: f.config, processId: 2147483647, now: f.now });
  const before = fs.readFileSync(manualActiveFile(f.config), 'utf8');
  assert.equal(readManualActive(f.config).jobs[0].state, 'failed');
  assert.equal(fs.readFileSync(manualActiveFile(f.config), 'utf8'), before);
  assert.equal(claimManualActive({ config: f.config, requestId: job.id, now: f.now }), null);
  assert.equal(f.queue().state, 'failed');
  const fresh = f.queue({ requestId: randomUUID() });
  assert.equal(claimManualActive({ config: f.config, requestId: fresh.id, now: f.now }).id, fresh.id);
});

test('a dead worker with a pending signature remains a barrier and can be recovered by a new PID', async t => {
  const f = await fixture(t); const job = f.queue();
  claimManualActive({ config: f.config, processId: 2147483647, now: f.now });
  f.mutate({ pending: f.pending(job) });
  assert.equal(readManualActive(f.config, { now: f.now + 90000 }).jobs[0].state, 'claimed');
  assert.equal(claimManualActive({ config: f.config, requestId: job.id, now: f.now }), null);
  assert.equal(updateManualActive({ config: f.config, requestId: job.id, state: 'submitted', signature, now: f.now }).state, 'submitted');
  f.mutate({ pending: null });
  assert.throws(() => updateManualActive({ config: f.config, requestId: job.id, state: 'failed', signature }), /failed transaction receipt|matching recovery receipt/);
  f.mutate({ lastFailure: { signature, at: new Date().toISOString() } });
  assert.equal(updateManualActive({ config: f.config, requestId: job.id, state: 'failed', signature }).state, 'failed');
});

test('selection changes cannot bypass an outstanding manual request', async t => {
  const f = await fixture(t); f.queue();
  await assert.rejects(savePortfolioSelection(f.save), /outstanding manual rebalance/);
  assert.equal(cancelManualActive({ config: f.config, requestId: f.requestId }).state, 'canceled');
  assert.equal((await savePortfolioSelection(f.save)).selected, true);
});

test('paused and staged positions cannot queue a manual active-bin operation', async t => {
  const f = await fixture(t);
  f.mutate({ pausedReason: 'Review the position.' }); assert.throws(() => f.queue(), /Review/);
  f.mutate({ pausedReason: null, newPositionAddress: key(55) }); assert.throws(() => f.queue(), /Review/);
  assert.equal(readManualActive(f.config).jobs.length, 0);
});

test('journal recovery refuses malformed manual intent and confirmation receipts', async t => {
  const f = await fixture(t); const job = f.queue(); const original = f.journal.load();
  for (const change of [{ manualActiveRequestId: 'not-a-uuid' }, { manualActiveExpiresAtMs: undefined },
    { manualActiveExpiresAtMs: -1 }, { totalSteps: 2 }, { manualActiveRequestId: undefined }]) {
    fs.writeFileSync(f.journal.file, JSON.stringify({ ...original, pending: { ...f.pending(job), ...change } }));
    assert.throws(() => f.journal.load(), /manual active-bin/);
  }
  for (const receipt of [{ requestId: 'invalid', signature, at: new Date().toISOString() },
    { requestId: job.id, signature: 'invalid', at: new Date().toISOString() },
    { requestId: job.id, signature, at: 'invalid' }]) {
    fs.writeFileSync(f.journal.file, JSON.stringify({ ...original, lastManualActive: receipt }));
    assert.throws(() => f.journal.load(), /manual active-bin receipt/);
  }
});
