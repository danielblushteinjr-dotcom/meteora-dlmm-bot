import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PublicKey } from '@solana/web3.js';
import { main, parseControlOptions } from '../src/control-server.mjs';
import { DEFAULT_POOL } from '../src/pool-config.mjs';

class FakeServer extends EventEmitter {
  listening = false;
  closeCount = 0;
  closeConnectionsCount = 0;
  listen(port, host, ready) {
    this.port = port; this.host = host;
    if (this.listenError) queueMicrotask(() => this.emit('error', this.listenError));
    else { this.listening = true; queueMicrotask(ready); }
  }
  closeAllConnections() { this.closeConnectionsCount++; }
  close(callback = () => {}) { this.closeCount++; this.listening = false; this.emit('close'); callback(); }
}

function fixture(t, { owner = PublicKey.default.toBase58(), wallet = true, portfolio = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-control-startup-'));
  t.after(() => {
    const target = path.resolve(directory);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('meteora-control-startup-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(directory, 'bot.env'), `BOT_OWNER_PUBLIC_KEY=${owner}\nBOT_BINS=2\nBOT_MIN_SOL=0.5\nRPC_HTTP_URL=https://rpc.invalid/?api-key=fixture-secret\n`);
  if (wallet) fs.writeFileSync(path.join(directory, 'wallet.dpapi'), 'fixture wallet placeholder: never loaded or decrypted');
  if (portfolio) fs.writeFileSync(path.join(directory, 'portfolio.json'), JSON.stringify({ version: 1,
    owner, fundingPolicy: 'positions_only', selections: [{ pool: DEFAULT_POOL, positionAddress: owner }] }));
  const snapshot = () => Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), 'utf8')]));
  return { directory, owner, snapshot };
}

test('dashboard CLI accepts legacy startup and explicit profile checks while rejecting ambiguous flags', () => {
  assert.deepEqual(parseControlOptions([]), { startBot: false, checkOnly: false, profile: null });
  assert.deepEqual(parseControlOptions(['--start-bot']), { startBot: true, checkOnly: false, profile: null });
  assert.deepEqual(parseControlOptions(['--profile', 'saved profile', '--check-only']),
    { startBot: false, checkOnly: true, profile: path.resolve('saved profile') });
  for (const args of [['--profile'], ['--profile', ''], ['--profile', '--start-bot'],
    ['--start-bot', '--start-bot'], ['--profile', 'a', '--profile', 'b'], ['--check-only'],
    ['--profile', 'a', '--check-only', '--start-bot'], ['--unknown']]) assert.throws(() => parseControlOptions(args));
});

test('a closed-position empty manifest opens the dashboard without falling back to a legacy position', async t => {
  const found = fixture(t), server = new FakeServer(), output = [];
  fs.appendFileSync(path.join(found.directory, 'bot.env'), `BOT_POSITION_ADDRESS=${found.owner}\n`);
  fs.writeFileSync(path.join(found.directory, 'portfolio.json'), JSON.stringify({ version: 1,
    owner: found.owner, fundingPolicy: 'positions_only', selections: [], emptyReason: 'closed_positions' }));
  let starts = 0;
  await main(['--profile', found.directory], { platform: 'win32', environment: { BOT_CONTROL_PORT: '8790' },
    print: line => output.push(JSON.parse(line)), controllerFactory: () => ({ start() { starts++; } }), serverFactory: () => server });
  assert.equal(server.listening, true);
  assert.equal(output[0].positions, 0);
  assert.equal(starts, 0);
  server.close();
});

test('check-only validates the selected saved profile without listeners, controllers, wallet reads, or mutations', async t => {
  const found = fixture(t);
  const before = found.snapshot();
  const environment = { BOT_CONTROL_PORT: '8788', BOT_ENV_FILE: 'wrong.env', BOT_STATE_FILE: 'wrong-state', BOT_WALLET_FILE: 'wrong-wallet' };
  const previous = { ...environment };
  const output = [];
  const result = await main(['--profile', found.directory, '--check-only'], {
    platform: 'win32', environment, print: line => output.push(JSON.parse(line)),
    controllerFactory() { assert.fail('A profile check must not construct a trading controller.'); },
    serverFactory() { assert.fail('A profile check must not create an HTTP listener.'); },
  });
  assert.deepEqual(result, { checked: true });
  assert.deepEqual(environment, previous);
  assert.deepEqual(found.snapshot(), before);
  assert.deepEqual(output, [{ event: 'profile_checked', directory: found.directory, owner: found.owner,
    positions: 1, reserveLamports: '500000000' }]);
  assert.ok(!JSON.stringify(output).includes('fixture-secret'));
});

test('explicit profile binds controller and worker-inherited paths until its own dashboard closes', async t => {
  const found = fixture(t), server = new FakeServer(), output = [];
  const environment = { BOT_CONTROL_PORT: '8788', BOT_ENV_FILE: 'wrong.env', BOT_STATE_FILE: 'wrong-state', BOT_WALLET_FILE: 'wrong-wallet' };
  const previous = { ...environment };
  let starts = 0;
  await main(['--profile', found.directory, '--start-bot'], {
    platform: 'win32', environment, print: line => output.push(JSON.parse(line)),
    controllerFactory({ loadConfig }) {
      const config = loadConfig();
      assert.equal(config.envFile, path.join(found.directory, 'bot.env'));
      assert.equal(config.stateFile, path.join(found.directory, 'state.json'));
      assert.equal(config.walletFile, path.join(found.directory, 'wallet.dpapi'));
      assert.equal(config.ownerPublicKey, found.owner);
      return { async start() { starts++; assert.equal(environment.BOT_STATE_FILE, config.stateFile); } };
    }, serverFactory: () => server,
  });
  assert.equal(starts, 1);
  assert.equal(server.host, '127.0.0.1');
  assert.equal(server.port, 8788);
  assert.equal(server.listening, true);
  assert.equal(environment.BOT_WALLET_FILE, path.join(found.directory, 'wallet.dpapi'));
  assert.equal(output.at(-1).event, 'dashboard_ready');
  server.close();
  assert.deepEqual(environment, previous);
});

test('missing or incomplete profiles fail before any dashboard or trading startup', async t => {
  const missing = fixture(t); fs.unlinkSync(path.join(missing.directory, 'bot.env'));
  const cases = [[missing, /no bot.env/], [fixture(t, { owner: '' }), /public wallet/],
    [fixture(t, { wallet: false }), /saved signing wallet/], [fixture(t, { portfolio: false }), /saved positions/]];
  for (const [found, expected] of cases) {
    const before = found.snapshot();
    await assert.rejects(main(['--profile', found.directory, '--start-bot'], {
      platform: 'win32', environment: {}, print() {},
      controllerFactory() { assert.fail('Invalid profiles must not start a controller.'); },
      serverFactory() { assert.fail('Invalid profiles must not open a listener.'); },
    }), expected);
    assert.deepEqual(found.snapshot(), before);
  }
});

test('bot startup failure exposes a redacted cause, closes only its new dashboard, and does not retry', async t => {
  const found = fixture(t), server = new FakeServer(), output = [];
  const environment = { BOT_CONTROL_PORT: '8788' }, previous = { ...environment };
  let starts = 0;
  await assert.rejects(main(['--profile', found.directory, '--start-bot'], {
    platform: 'win32', environment, print: line => output.push(JSON.parse(line)), serverFactory: () => server,
    controllerFactory: () => ({ async start() { starts++; throw new Error('Reserve lookup failed at https://other.invalid/private?key=secret token=hidden'); } }),
  }), error => {
    assert.match(error.message, /^Bot startup failed: Reserve lookup failed/);
    for (const secret of ['https://', 'other.invalid', 'secret', 'hidden']) assert.ok(!error.message.includes(secret));
    return true;
  });
  assert.equal(starts, 1);
  assert.equal(server.closeCount, 1);
  assert.equal(server.closeConnectionsCount, 1);
  assert.equal(server.listening, false);
  assert.equal(output.some(event => event.event === 'dashboard_ready'), false);
  assert.deepEqual(environment, previous);
});

test('occupied dashboard port is reported without starting, killing, or closing an existing worker', async t => {
  const found = fixture(t), server = new FakeServer();
  server.listenError = Object.assign(new Error('listen failed'), { code: 'EADDRINUSE' });
  const environment = { BOT_CONTROL_PORT: '8788' }, previous = { ...environment };
  await assert.rejects(main(['--profile', found.directory, '--start-bot'], {
    platform: 'win32', environment, print() {}, serverFactory: () => server,
    controllerFactory: () => ({ async start() { assert.fail('An occupied port must not start a second worker.'); } }),
  }), /port 8788 is already in use/);
  assert.equal(server.closeCount, 0);
  assert.deepEqual(environment, previous);
});

test('starting only the dashboard does not call the bot start method', async () => {
  const server = new FakeServer();
  await main([], { environment: {}, print() {}, serverFactory: () => server,
    controllerFactory: () => ({ start() { assert.fail('The dashboard alone cannot enable trading.'); } }) });
  assert.equal(server.listening, true);
  server.close();
});
