import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBotOptions } from '../src/bot.mjs';

const base = { startingSide: 'SOL', positionAddress: '' };

test('first-position deposit is exact lamports, transient, and requires one tick', () => {
  const options = parseBotOptions('run', ['--live', '--once', '--deposit-sol', '1'], base);
  assert.equal(options.config.initialDepositLamports, 1_000_000_000n);
  assert.equal(options.live, true);
  assert.equal(options.once, true);
  assert.equal(base.initialDepositLamports, undefined);
  assert.equal(parseBotOptions('run', [], base).config.initialDepositLamports, undefined);
  assert.equal(parseBotOptions('run', ['--once', '--deposit-sol', '0.000000001'], base).config.initialDepositLamports, 1n);
});

test('deposit test rejects loops, recovery, wrong side, existing adoption and malformed amounts', () => {
  for (const args of [
    ['--deposit-sol', '1'], ['--live', '--resume', '--once', '--deposit-sol', '1'],
    ['--once', '--deposit-sol'], ['--once', '--deposit-sol', '0'],
    ['--once', '--deposit-sol', '-1'], ['--once', '--deposit-sol', '1e0'],
    ['--once', '--deposit-sol', '0.0000000001'],
    ['--once', '--deposit-sol', '1', '--deposit-sol', '2'],
  ]) assert.throws(() => parseBotOptions('run', args, base));
  assert.throws(() => parseBotOptions('run', ['--once', '--deposit-sol', '1'], { ...base, startingSide: 'USDC' }));
  assert.throws(() => parseBotOptions('run', ['--once', '--deposit-sol', '1'], { ...base, positionAddress: 'existing-position' }));
});

test('diagnostic commands cannot accidentally accept a funded creation or live flag', () => {
  assert.equal(parseBotOptions('doctor', ['--offline'], base).offline, true);
  assert.throws(() => parseBotOptions('doctor', ['--live', '--once', '--deposit-sol', '1'], base));
  assert.throws(() => parseBotOptions('status', ['--live'], base));
  assert.throws(() => parseBotOptions('run', ['--offline'], base));
});
