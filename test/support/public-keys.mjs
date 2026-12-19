import { Keypair } from '@solana/web3.js';

// Tests refer to accounts by number. Keep a consistent public key per
// account within this process, without storing any private material.
const addresses = new Map();
export function fixturePublicKey(id) {
  if (!addresses.has(id)) addresses.set(id, Keypair.generate().publicKey);
  return addresses.get(id);
}
