import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Keypair, PublicKey } from '@solana/web3.js';

const format = 'windows-dpapi-v1';

// Without an explicit key, Windows PowerShell protects the SecureString using
// DPAPI for the current Windows user. The child exchanges data over pipes.
// A process running as that user can also decrypt this file.
function runPowerShell(script, input) {
  if (process.platform !== 'win32') throw new Error('This signing wallet requires Windows.');
  const directory = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const result = spawnSync(path.join(directory, 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      input, windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024,
      env: { ...process.env, PSModulePath: path.join(directory, 'Modules') },
    });
  try {
    if (result.error || result.status !== 0) throw new Error('Windows wallet protection failed.');
    return result.stdout.toString('utf8').trim();
  } finally {
    result.stdout?.fill(0);
    result.stderr?.fill(0);
  }
}

function encryptWindows(plaintext) {
  return runPowerShell(`
    $ErrorActionPreference = 'Stop'
    $secret = ConvertTo-SecureString -String ([Console]::In.ReadToEnd()) -AsPlainText -Force
    try { ConvertFrom-SecureString -SecureString $secret }
    finally { $secret.Dispose() }
  `, plaintext);
}

function decryptWindows(ciphertext) {
  return runPowerShell(`
    $ErrorActionPreference = 'Stop'
    $secret = ConvertTo-SecureString -String ([Console]::In.ReadToEnd())
    $ptr = [IntPtr]::Zero
    try {
      $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
      [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    } finally {
      if ($ptr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
      $secret.Dispose()
    }
  `, ciphertext);
}

function readRecord(walletFile) {
  try {
    const stat = fs.lstatSync(walletFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new Error();
    const record = JSON.parse(fs.readFileSync(walletFile, 'utf8'));
    if (record?.format !== format || typeof record.publicKey !== 'string' ||
        typeof record.ciphertext !== 'string' || !/^[a-f0-9]+$/i.test(record.ciphertext) ||
        new PublicKey(record.publicKey).toBase58() !== record.publicKey) throw new Error();
    return record;
  } catch {
    throw new Error('Expected an encrypted Windows wallet file for this profile.');
  }
}

export function readWalletOwner(walletFile) {
  if (!fs.existsSync(walletFile)) return null;
  return new PublicKey(readRecord(walletFile).publicKey);
}

export function loadWallet(walletFile) {
  if (!fs.existsSync(walletFile)) throw new Error('Connect a signing wallet with npm.cmd run wallet:connect first.');
  const record = readRecord(walletFile);
  let bytes, raw;
  try {
    bytes = JSON.parse(decryptWindows(record.ciphertext));
    if (!Array.isArray(bytes) || bytes.length !== 64 ||
        bytes.some(value => !Number.isInteger(value) || value < 0 || value > 255)) throw new Error();
    raw = Uint8Array.from(bytes);
    const wallet = Keypair.fromSecretKey(raw);
    if (wallet.publicKey.toBase58() !== record.publicKey) throw new Error();
    return wallet;
  } catch {
    raw?.fill(0);
    throw new Error('Could not unlock and verify this wallet under the current Windows account.');
  } finally {
    if (Array.isArray(bytes)) bytes.fill(0);
  }
}

export function storeWallet(wallet, walletFile) {
  if (fs.existsSync(walletFile)) throw new Error('The existing signing wallet cannot be overwritten.');
  const publicKey = wallet.publicKey.toBase58();
  const raw = wallet.secretKey;
  const bytes = Array.from(raw);
  try {
    const ciphertext = encryptWindows(JSON.stringify(bytes));
    if (!/^[a-f0-9]+$/i.test(ciphertext)) throw new Error('Windows wallet protection failed.');
    fs.mkdirSync(path.dirname(walletFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(walletFile, JSON.stringify({ format, publicKey, ciphertext }), { flag: 'wx', mode: 0o600 });
    return publicKey;
  } finally {
    raw.fill(0);
    bytes.fill(0);
  }
}
