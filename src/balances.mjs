import { PublicKey, SystemProgram } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import { DEFAULT_POOL, NATIVE_SOL_MINT, USDC_MINT, normalizePoolDescriptor } from './pool-config.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';

export async function getWalletBalances(connection, owner, pairOrConfig = DEFAULT_POOL) {
  owner = owner instanceof PublicKey ? owner : new PublicKey(owner);
  const pool = normalizePoolDescriptor(pairOrConfig?.pool ?? pairOrConfig);
  const programX = new PublicKey(pool.programX), programY = new PublicKey(pool.programY);
  const ataX = getAssociatedTokenAddressSync(new PublicKey(pool.tokenX), owner, false, programX);
  const ataY = getAssociatedTokenAddressSync(new PublicKey(pool.tokenY), owner, false, programY);
  // One fresh account snapshot keeps native SOL and both token amounts at the
  // same confirmed bank while avoiding a separate getBalance request.
  const accounts = await connection.getMultipleAccountsInfo([owner, ataX, ataY], 'confirmed');
  if (!Array.isArray(accounts) || accounts.length !== 3) throw new Error('RPC did not return the native wallet and both selected token accounts.');
  const nativeAccount = accounts[0];
  if (!nativeAccount) throw new Error('The native SOL wallet account is missing.');
  if (!(nativeAccount.owner instanceof PublicKey) || !nativeAccount.owner.equals(SystemProgram.programId) ||
      nativeAccount.executable !== false || !Buffer.isBuffer(nativeAccount.data) || nativeAccount.data.length !== 0) {
    throw new Error('Unexpected native SOL wallet account identity or state.');
  }
  const native = nativeAccount.lamports;
  if (!Number.isSafeInteger(native) || native < 0) throw new Error('RPC returned an unsafe native balance.');
  const amount = (address, account, mint, program) => {
    if (account === null) return 0n;
    if (!account || !account.owner?.equals(program)) throw new Error('Unexpected selected token account program.');
    const parsed = unpackAccount(address, account, program);
    if (!parsed.owner.equals(owner) || parsed.mint.toBase58() !== mint) throw new Error('Unexpected associated token account identity.');
    assertPublicTokenAccountExtensions(parsed);
    return parsed.amount;
  };
  const xRaw = amount(ataX, accounts[1], pool.tokenX, programX);
  const yRaw = amount(ataY, accounts[2], pool.tokenY, programY);
  return { nativeLamports: BigInt(native), xRaw, yRaw,
    wrappedSolRaw: pool.tokenX === NATIVE_SOL_MINT ? xRaw : pool.tokenY === NATIVE_SOL_MINT ? yRaw : 0n,
    usdcRaw: pool.tokenX === USDC_MINT ? xRaw : pool.tokenY === USDC_MINT ? yRaw : 0n };
}
