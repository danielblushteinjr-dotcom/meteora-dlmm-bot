import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

// Accept only a complete 64-byte account export. The SDK verifies that the
// public half belongs to the private half before we compare the saved address.
export function parseSecretImport(text, expectedPublicKey) {
  let bytes;
  try {
    if (typeof text !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(text)) throw new Error();
    bytes = bs58.decode(text);
    if (bytes.length !== 64) throw new Error();
    const wallet = Keypair.fromSecretKey(bytes);
    if (!wallet.publicKey.equals(new PublicKey(expectedPublicKey))) throw new Error();
    // The keypair retains this buffer. Its caller clears it after storage.
    return wallet;
  } catch {
    bytes?.fill(0);
    throw new Error('A valid Base58 private key matching the configured account is required.');
  }
}
