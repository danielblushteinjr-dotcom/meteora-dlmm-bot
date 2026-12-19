import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { randomUUID } from 'node:crypto';
import { Journal } from '../src/journal.mjs';

const address = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();

test('fee-only journal metadata preserves the exact previous layout for atomic pending claims', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-fee-journal-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-fee-journal-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const journal = new Journal(path.join(directory, 'state.json'), address(1), address(2));
  const state = { ...journal.load(), positionAddress: address(3), walletFundingActivated: true };
  const base = { kind: 'rebalance', compoundOnly: true, signature: bs58.encode(new Uint8Array(64).fill(4)),
    blockhash: address(4), lastValidBlockHeight: 100, positionAddress: address(3), stepIndex: 0, totalSteps: 1,
    side: 'BOTH', walletFundingActivated: true, minBinId: -2, maxBinId: -1, fundedBinIds: [-2, -1],
    previousMinBinId: -2, previousMaxBinId: -1, previousFundedBinIds: [-2, -1] };
  const write = pending => fs.writeFileSync(journal.file, JSON.stringify({ ...state, pending }));
  for (const follow of [false, true]) for (const layout of [[-2], [-2, -1], [-3, -1], [-4, -3, -2, -1, 0], [-5, -4, -2, -1, 0]]) {
    const pending = { ...base, minBinId: layout[0], maxBinId: layout.at(-1), fundedBinIds: layout,
      previousMinBinId: layout[0], previousMaxBinId: layout.at(-1), previousFundedBinIds: [...layout],
      ...(follow ? { activeModeId: randomUUID(), activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64) } : {}) };
    write(pending); assert.deepEqual(journal.load().pending, pending);
  }
  for (const change of [{ compoundOnly: false }, { compoundOnly: 'true' }, { kind: 'close' }, { walletFundingActivated: false },
    { totalSteps: 2 }, { stepIndex: 1, totalSteps: 2 }, { previousFundedBinIds: undefined },
    { previousMinBinId: -3, previousFundedBinIds: [-3, -1] }, { fundedBinIds: [-2] },
    { manualActiveRequestId: randomUUID(), manualActiveExpiresAtMs: Date.now() + 30000 }]) {
    write({ ...base, ...change }); assert.throws(() => journal.load(), /invalid .*metadata/);
  }
  write({ ...base, compoundOnly: undefined });
  assert.throws(() => journal.load(), /funded-bin recovery metadata/, 'ordinary BOTH plans must retain the original inactive-gap requirement');
});
