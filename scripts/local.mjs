// Only the wallet:connect command can prompt for a private key. Starting the
// dashboard does not launch the trading worker or clear a previous stop request.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { PublicKey } from '@solana/web3.js';
import { readBotConfig, redactError } from '../src/bot-config.mjs';
import { readPortfolio } from '../src/portfolio-store.mjs';

function bindProfile() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !path.isAbsolute(process.env.LOCALAPPDATA)) {
    throw Error('Use Windows with a local user profile for the dashboard and encrypted wallet.');
  }
  const dir = path.join(process.env.LOCALAPPDATA, 'MeteoraDLMM-Standalone');
  // Do not accidentally load a different installation's wallet, RPC or trading options.
  for (const name of Object.keys(process.env)) {
    if (/^(BOT_|RPC_HTTP_URL$|RPC_WS_URL$)/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    BOT_ENV_FILE: path.join(dir, 'bot.env'),
    BOT_WALLET_FILE: path.join(dir, 'wallet.dpapi'),
    BOT_STATE_FILE: path.join(dir, 'state.json'),
    BOT_CONTROL_PORT: '8787',
  });
  return dir;
}

function publicAddress(value) {
  try {
    const key = new PublicKey(value);
    if (key.toBase58() === value && PublicKey.isOnCurve(key.toBytes())) return value;
  } catch { /* Never echo unexpected input. */ }
  throw Error('Expected a public Solana wallet address. Setup only accepts a public address.');
}

async function setup(dir) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    throw Error('A local profile already exists. It was preserved. Use npm.cmd start to reopen the dashboard.');
  }
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  let owner;
  try { owner = publicAddress((await cli.question('Public Solana receiving address only (never a key or phrase) > ')).trim()); }
  finally { cli.close(); }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const writeNew = (name, body) => fs.writeFileSync(path.join(dir, name), body, { flag: 'wx', mode: 0o600 });
  writeNew('bot.env', [
    '# Private local settings. Never put wallet secrets in this file.',
    'BOT_OWNER_PUBLIC_KEY=' + owner,
    'RPC_HTTP_URL=https://api.mainnet-beta.solana.com',
    'RPC_WS_URL=',
    'BOT_MIN_SOL=0.05',
    'BOT_MANAGE_FEES=false',
    'BOT_BOOTSTRAP_NEW_POSITION=false',
    'BOT_EXECUTION_MODE=rebalance',
    'BOT_BINS=2',
    'BOT_EDGE_SWAP_SLIPPAGE_BPS=10',
    '',
  ].join('\n'));
  // The portfolio store uses this representation whenever there is no selected LP.
  writeNew('portfolio.json', JSON.stringify({
    version: 1, owner, fundingPolicy: 'positions_only', selections: [], emptyReason: 'closed_positions',
  }, null, 2) + '\n');
  console.log('No signing key was requested. Open the dashboard with npm.cmd start.');
  console.log('RPC settings file:', process.env.BOT_ENV_FILE);
}

function runTool(file, args = []) {
  const program = fileURLToPath(new URL('../src/' + file, import.meta.url));
  const result = spawnSync(process.execPath, [program, ...args], { stdio: 'inherit' });
  if (result.error || result.status !== 0) process.exitCode = 1;
}

let config;
try {
  const dir = bindProfile();
  const action = process.argv[2];
  if (process.argv.length !== 3) throw Error('This command does not accept additional arguments.');
  if (action === 'setup') await setup(dir);
  else if (action === 'stop') runTool('stop.mjs');
  else {
    if (!fs.existsSync(process.env.BOT_ENV_FILE)) throw Error('Run npm.cmd run setup first.');
    config = readBotConfig();
    publicAddress(config.ownerPublicKey);
    const portfolio = readPortfolio(config);
    if (!portfolio || portfolio.fundingPolicy !== 'positions_only' || config.bootstrapWhenMissing) {
      throw Error('Expected a position-only profile. Check the local portfolio and settings.');
    }
    if (action === 'dashboard') {
      const { main } = await import('../src/control-server.mjs');
      await main([]);
    } else if (action === 'connect') runTool('wallet-connect.mjs');
    else if (action === 'check') runTool('portfolio-bot.mjs', ['doctor', '--offline']);
    else throw Error('Unknown command.');
  }
} catch (error) {
  console.error(redactError(error, config).replace(/(?:https?|wss?):\/\/\S+/gi, '[URL redacted]'));
  process.exitCode = 1;
}
