import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { Journal } from '../src/journal.mjs';

const address = number => new PublicKey(new Uint8Array(32).fill(number)).toBase58();
test('returned-capital metadata is signature-bound, bounded and never a free-form wallet credit', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-returned-journal-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('meteora-returned-journal-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const journal = new Journal(path.join(directory, 'state.json'), address(1), address(2));
  const state = { ...journal.load(), positionAddress: address(3) };
  const signature = bs58.encode(new Uint8Array(64).fill(4));
  const returned = { xRaw: '0', yRaw: '123' };
  const final = { ...returned, signature, at: new Date().toISOString() };
  const pending = { signature, blockhash: address(4), lastValidBlockHeight: 100, kind: 'rebalance',
    positionAddress: address(3), stepIndex: 0, totalSteps: 1, side: 'X', walletFundingActivated: true,
    minBinId: 1, maxBinId: 1, fundedBinIds: [1], previousMinBinId: -1, previousMaxBinId: -1,
    returnedToWallet: returned };
  const write = value => fs.writeFileSync(journal.file, JSON.stringify(value));
  write({ ...state, pending, lastReturnedToWallet: final });
  assert.deepEqual(journal.load().pending.returnedToWallet, returned);
  assert.deepEqual(journal.load().lastReturnedToWallet, final);
  for (const change of [{ xRaw: '-1' }, { xRaw: '001' }, { xRaw: 10 }, { yRaw: '18446744073709551616' }]) {
    write({ ...state, pending: { ...pending, returnedToWallet: { ...returned, ...change } } });
    assert.throws(() => journal.load(), /returned-capital metadata/);
  }
  for (const change of [{ signature: 'invalid' }, { at: 'invalid' }, { xRaw: '-1' }]) {
    write({ ...state, lastReturnedToWallet: { ...final, ...change } });
    assert.throws(() => journal.load(), /returned-capital metadata/);
  }
  write({ ...state, pending: { ...pending, walletFundingActivated: false, fundedBinIds: undefined } });
  assert.throws(() => journal.load(), /returned-capital metadata/);
  write({ ...state, lastExecutionError: { at: final.at, message: 'Simulation rejected instruction 5: custom error 3012.' } });
  assert.match(journal.load().lastExecutionError.message, /3012/);
  for (const error of [null, [], { at: 'invalid', message: 'Failed.' }, { at: final.at, message: '' },
    { at: final.at, message: 'x'.repeat(1001) }, { at: final.at, message: 3012 }]) {
    write({ ...state, lastExecutionError: error });
    assert.throws(() => journal.load(), /execution-error metadata/);
  }
});
