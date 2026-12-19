import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { randomUUID } from 'node:crypto';
import { Journal } from '../src/journal.mjs';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

const key = n => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const ids = (count, lower = 100) => Array.from({ length: count }, (_, index) => lower + index);
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-normal-width-journal-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-normal-width-journal-'));
    fs.rmSync(directory, {recursive: true, force: true});
  });
  const journal = new Journal(path.join(directory, 'state.json'), key(1), key(2));
  const state = { ...journal.load(), positionAddress: key(3), walletFundingActivated: true };
  const base = (count, active = false) => {
    const dense = active || count === 1;
    const fundedBinIds = dense ? ids(count) : ids(count + 1).filter(id => id !== 100 + Math.floor(count / 2));
    return { kind: 'rebalance', signature: bs58.encode(new Uint8Array(64).fill(4)), blockhash: key(4), lastValidBlockHeight: 100,
      positionAddress: key(3), stepIndex: 0, totalSteps: 1, side: count === 1 ? 'X' : 'BOTH', walletFundingActivated: true,
      minBinId: fundedBinIds[0], maxBinId: fundedBinIds.at(-1), fundedBinIds,
      previousMinBinId: 100, previousMaxBinId: 199, previousFundedBinIds: ids(100),
      ...(active ? { activeModeId: randomUUID(), activeModeRevision: 1, activeModePortfolioFingerprint: 'a'.repeat(64) } : {}) };
  };
  const load = pending => { fs.writeFileSync(journal.file, JSON.stringify({...state,pending})); return journal.load(); };
  return {base,load};
}

test('restart retains every selected normal active and adjacent width including shrink from100', t => {
  const f = fixture(t);
  for (const width of NORMAL_BIN_WIDTHS) for (const active of [false,true]) {
    const pending = f.base(width,active);
    assert.deepEqual(f.load(pending).pending,pending);
  }
});

test('unsupported normal counts, extra gaps, duplicate bins and oversized previous layouts are rejected', t => {
  const f = fixture(t);
  for (const width of [0,6,7,9,11,99,101]) assert.throws(() => f.load(f.base(width)), /invalid .*metadata/);
  const base = f.base(100,true);
  for (const change of [{fundedBinIds:[...ids(99),198]}, {maxBinId:201},
    {previousMinBinId:100,previousMaxBinId:612,previousFundedBinIds:ids(513)}]) {
    assert.throws(() => f.load({...base,...change}), /invalid .*metadata/);
  }
});

test('wide normal fee-only recovery requires identical original layout and one atomic packet', t => {
  const f = fixture(t), pending = f.base(100,true);
  Object.assign(pending,{compoundOnly:true,previousMinBinId:pending.minBinId,previousMaxBinId:pending.maxBinId,
    previousFundedBinIds:[...pending.fundedBinIds]});
  assert.deepEqual(f.load(pending).pending,pending);
  for (const change of [{previousFundedBinIds:ids(99)},{totalSteps:2},{stepIndex:1,totalSteps:2}]) {
    assert.throws(() => f.load({...pending,...change}), /invalid .*metadata/);
  }
});

test('wide normal recovery cannot authorize legacy creation or multiple atomic steps', t => {
  const f = fixture(t), pending = f.base(100,true);
  for (const change of [{kind:'create',walletFundingActivated:false},{walletFundingActivated:false},
    {totalSteps:2},{stepIndex:1,totalSteps:2},{manualActiveRequestId:randomUUID()}]) {
    assert.throws(() => f.load({...pending,...change}), /invalid .*metadata/);
  }
});
