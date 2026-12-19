import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@solana/web3.js';
import { readBotConfig } from '../src/bot-config.mjs';
import { LocalBotController } from '../src/local-controller.mjs';

test('setup isolates a public address, preserves existing profiles and cannot start a worker', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dlmm-setup-test-'));
  const folder = path.join(root, 'MeteoraDLMM-Standalone');
  t.after(() => {
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('dlmm-setup-test-')) return;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const owner = Keypair.generate().publicKey.toBase58();
  const env = { ...process.env, LOCALAPPDATA: root, BOT_CONTROL_PORT: '1',
    BOT_ENV_FILE: path.join(root, 'alternate.env'), RPC_HTTP_URL: 'https://unused.invalid' };
  const setup = input => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/local.mjs', import.meta.url)), 'setup'],
    { env, input: input + '\n', encoding: 'utf8', timeout: 20000 });
  const invalid = setup('invalid-data-should-not-be-echoed');
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /invalid-data-should-not-be-echoed/);
  assert.equal(fs.existsSync(folder), false);
  const ok = setup(owner);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(setup(Keypair.generate().publicKey.toBase58()).status, 1);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['bot.env', 'portfolio.json']);
  assert.equal(fs.existsSync(env.BOT_ENV_FILE), false);
  const config = readBotConfig({ BOT_ENV_FILE: path.join(folder, 'bot.env'),
    BOT_STATE_FILE: path.join(folder, 'state.json'), BOT_WALLET_FILE: path.join(folder, 'wallet.dpapi') });
  assert.equal(config.rpcHttpUrl, 'https://api.mainnet-beta.solana.com');
  const controller = new LocalBotController({ loadConfig: () => config });
  const status = controller.status();
  assert.equal(status.owner, owner);
  assert.equal(status.running, false);
  assert.equal(status.signingWalletPresent, false);
  assert.equal(status.needsPoolSelection, true);
  assert.deepEqual(status.portfolio.selections, []);
  assert.equal(status.config.bootstrapWhenMissing, false);
  assert.equal(status.config.walletFundingLimit, 'positions_only');
  assert.equal(status.config.manageFees, false);
  assert.equal(status.config.minReserveLamports, '50000000');
  await assert.rejects(controller.start(), /wallet|select/i);
  assert.equal(controller.status().running, false);
});
