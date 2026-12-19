import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import { readTransferFeeConfig, transferFeeSettlement } from './transfer-fees.mjs';
import { assertPublicTokenAccountExtensions } from './token-extensions.mjs';

/** Gross pool credits remain internal. Prove the spendable proceeds of any external settlement. */
export async function attachTransferFeeProof({ plan, connection, descriptor, owner, mints }) {
  const sides = ['X', 'Y'].filter(side => readTransferFeeConfig(mints[side]));
  if (!sides.length) return plan;
  if (plan.kind !== 'rebalance' || !plan.expectedSimulationPosition ||
      ['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw'].some(key => plan[key] !== 0n)) {
    throw new Error('Transfer-fee pools require an existing position and zero external wallet funding.');
  }
  const ownerKey = owner instanceof PublicKey ? owner : new PublicKey(owner);
  const addresses = sides.map(side => getAssociatedTokenAddressSync(new PublicKey(descriptor[`token${side}`]), ownerKey,
    false, new PublicKey(descriptor[`program${side}`])));
  const [epochInfo, before] = await Promise.all([
    connection.getEpochInfo('confirmed'), connection.getMultipleAccountsInfo(addresses, 'confirmed'),
  ]);
  if (!Number.isSafeInteger(epochInfo?.epoch) || epochInfo.epoch < 0 || !Array.isArray(before) || before.length !== sides.length) {
    throw new Error('The transfer-fee epoch and receiving accounts could not be verified.');
  }
  const amount = (account, index, simulated = false) => {
    if (account === null) return 0n;
    if (!account || (simulated && (!Array.isArray(account.data) || account.data[1] !== 'base64' || typeof account.data[0] !== 'string'))) {
      throw new Error('Missing transfer-fee receiving account.');
    }
    const side = sides[index], program = new PublicKey(descriptor[`program${side}`]);
    const parsed = unpackAccount(addresses[index], simulated ? { ...account, owner: new PublicKey(account.owner),
      data: Buffer.from(account.data[0], 'base64') } : account, program);
    if (!parsed.owner.equals(ownerKey) || parsed.mint.toBase58() !== descriptor[`token${side}`] || parsed.isFrozen) {
      throw new Error('Transfer-fee receiving account identity or state is invalid.');
    }
    assertPublicTokenAccountExtensions(parsed);
    return parsed.amount;
  };
  const baselines = before.map((account, index) => amount(account, index));
  const settlements = sides.map(side => transferFeeSettlement({ mint: mints[side], epoch: epochInfo.epoch,
    grossAmountRaw: plan[`withdrawnToWallet${side}Raw`] }));
  const quotedAtMs = Date.now();
  Object.assign(plan, {
    transferFeeSettlements: Object.fromEntries(sides.map((side, index) => [side, settlements[index]])),
    netWithdrawnToWalletXRaw: plan.withdrawnToWalletXRaw,
    netWithdrawnToWalletYRaw: plan.withdrawnToWalletYRaw,
    expectedSimulationTokenAccounts: addresses.map(key => key.toBase58()),
    validateSimulationTokenAccounts(accounts) {
      if (!Array.isArray(accounts) || accounts.length !== sides.length) return false;
      return accounts.every((account, index) => account !== null &&
        amount(account, index, true) >= baselines[index] + settlements[index].netAmountRaw);
    },
    // Fee updates activate on epoch boundaries. Do not sign a stale settlement quote.
    async assertTransferFeeQuoteFresh() {
      const fresh = await connection.getEpochInfo('confirmed');
      if (fresh?.epoch !== epochInfo.epoch || Date.now() - quotedAtMs > 30_000 ||
          !Number.isSafeInteger(fresh?.slotsInEpoch) || !Number.isSafeInteger(fresh?.slotIndex) ||
          fresh.slotsInEpoch <= 0 || fresh.slotIndex < 0 || fresh.slotIndex >= fresh.slotsInEpoch ||
          fresh.slotsInEpoch - fresh.slotIndex < 150) {
        const error = new Error('The token transfer-fee quote expired or is too close to an epoch change. Refresh and replan.');
        error.code = 'STALE_PLAN'; throw error;
      }
    },
  });
  sides.forEach((side, index) => { plan[`netWithdrawnToWallet${side}Raw`] = settlements[index].netAmountRaw; });
  return plan;
}
