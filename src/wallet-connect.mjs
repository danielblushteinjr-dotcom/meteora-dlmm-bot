import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { readBotConfig } from './bot-config.mjs';
import { storeWallet } from './wallet.mjs';
import { parseSecretImport } from './secret-import.mjs';

function ready() {
  if (process.platform !== 'win32') throw new Error('The protected local prompt requires Windows.');
  let config;
  try {
    config = readBotConfig();
    if (new PublicKey(config.ownerPublicKey).toBase58() !== config.ownerPublicKey) throw new Error();
  } catch {
    throw new Error('Run setup with the public Solana address for this account first.');
  }
  if (fs.existsSync(config.walletFile)) throw new Error('A wallet is already connected. No changes were made.');
  return config;
}

async function importFromPipe(config) {
  if (process.stdin.isTTY) throw new Error('Use npm.cmd run wallet:connect to open the hidden prompt.');
  const input = Buffer.alloc(128);
  let size = 0, wallet;
  try {
    for await (const chunk of process.stdin) {
      try {
        if (size + chunk.length > input.length) throw new Error();
        size += chunk.copy(input, size);
      } finally { chunk.fill(0); }
    }
    wallet = parseSecretImport(input.toString('utf8', 0, size).trim(), config.ownerPublicKey);
    storeWallet(wallet, config.walletFile);
  } catch {
    // Never echo parser input, OS exceptions, or process output.
    throw new Error('Import failed. Check the account, Base58 private key and Windows profile.');
  } finally {
    input.fill(0);
    // The pinned web3.js secretKey getter returns a copy.
    wallet?._keypair?.secretKey?.fill(0);
  }
}

function launchPrompt(config) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run wallet:connect in an interactive Windows terminal.');
  const directory = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const prompt = fileURLToPath(new URL('../scripts/Connect-Wallet.ps1', import.meta.url));
  // This setting applies only to the child process. Group Policy still applies.
  const result = spawnSync(path.join(directory, 'powershell.exe'), [
    '-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', prompt,
    '-NodePath', process.execPath, '-ExpectedOwner', config.ownerPublicKey,
  ], { stdio: 'inherit', env: { ...process.env, PSModulePath: path.join(directory, 'Modules') } });
  if (result.error || result.status !== 0) throw new Error('The local signing wallet could not be connected.');
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('npm.cmd run wallet:connect opens a hidden PowerShell prompt for the matching account Base58 private key.');
    console.log('Use --check to validate setup without importing a key. Neither operation starts trading.');
    return;
  }
  const config = ready();
  if (!args.length) return launchPrompt(config);
  if (args.length === 1 && args[0] === '--check') {
    console.log(JSON.stringify({ expectedOwner: config.ownerPublicKey, canImport: true, tradingStarted: false }));
    return;
  }
  if (args.length === 2 && args[0] === '--stdin' && args[1] === config.ownerPublicKey) {
    return importFromPipe(config);
  }
  throw new Error('Use npm.cmd run wallet:connect with no arguments.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
