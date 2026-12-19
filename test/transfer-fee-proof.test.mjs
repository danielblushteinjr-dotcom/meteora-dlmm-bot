import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ExtensionType, TransferFeeConfigLayout,
  TRANSFER_FEE_CONFIG_SIZE, AccountLayout, AccountState, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { attachTransferFeeProof } from '../src/transfer-fee-proof.mjs';

const key = () => Keypair.generate().publicKey;
function feeMint() {
  const tlvData = Buffer.alloc(4 + TRANSFER_FEE_CONFIG_SIZE);
  tlvData.writeUInt16LE(ExtensionType.TransferFeeConfig);
  tlvData.writeUInt16LE(TRANSFER_FEE_CONFIG_SIZE, 2);
  const fee = { epoch: 10n, maximumFee: 1000000000000000n, transferFeeBasisPoints: 100 };
  TransferFeeConfigLayout.encode({ transferFeeConfigAuthority: PublicKey.default,
    withdrawWithheldAuthority: PublicKey.default, withheldAmount: 0n,
    olderTransferFee: fee, newerTransferFee: fee }, tlvData.subarray(4));
  return { tlvData };
}
function tokenAccount({ mint, owner, amount = 5000n, state = AccountState.Initialized, program = TOKEN_2022_PROGRAM_ID } = {}) {
  const data = Buffer.alloc(program.equals(TOKEN_2022_PROGRAM_ID) ? 182 : AccountLayout.span);
  AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default,
    state, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
    closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  if (program.equals(TOKEN_2022_PROGRAM_ID)) {
    data[165] = 2;
    data.writeUInt16LE(ExtensionType.ImmutableOwner, 166);
    data.writeUInt16LE(ExtensionType.TransferFeeAmount, 170);
    data.writeUInt16LE(8, 172);
  }
  return { owner: program, executable: false, lamports: 2300000, data };
}
const simulated = account => account === null ? null : { ...account, owner: account.owner.toBase58(), data: [account.data.toString('base64'), 'base64'] };
function fixture({ missingBefore = false, grossX = 10000n, grossY = 4n } = {}) {
  const owner = key(), mintX = key(), mintY = key();
  const descriptor = { tokenX: mintX.toBase58(), tokenY: mintY.toBase58(),
    programX: TOKEN_2022_PROGRAM_ID.toBase58(), programY: TOKEN_PROGRAM_ID.toBase58() };
  const mints = { X: feeMint(), Y: { tlvData: Buffer.alloc(0) } };
  const plan = { kind: 'rebalance', expectedSimulationPosition: { address: key().toBase58() },
    authorizedWalletXRaw: 0n, authorizedWalletYRaw: 0n, actualWalletXRaw: 0n, actualWalletYRaw: 0n,
    withdrawnToWalletXRaw: grossX, withdrawnToWalletYRaw: grossY, grossTargetXRaw: 123456n,
    grossTargetYRaw: 234567n, claimedFeeXRaw: 123n, claimedFeeYRaw: 456n };
  let epoch = { epoch: 12, slotsInEpoch: 432000, slotIndex: 1000 };
  let before = [missingBefore ? null : tokenAccount({ mint: mintX, owner })];
  const calls = { epochs: 0, accounts: 0 };
  const address = getAssociatedTokenAddressSync(mintX, owner, false, TOKEN_2022_PROGRAM_ID);
  const connection = {
    getEpochInfo: async commitment => { assert.equal(commitment, 'confirmed'); calls.epochs++; return { ...epoch }; },
    getMultipleAccountsInfo: async (keys, commitment) => { calls.accounts++; assert.equal(commitment, 'confirmed');
      assert.deepEqual(keys.map(k => k.toBase58()), [address.toBase58()]); return before; },
  };
  const after = amount => simulated(tokenAccount({ mint: mintX, owner, amount }));
  return { plan, connection, descriptor, owner, mints, calls, address, mintX, mintY, after,
    setEpoch: value => { epoch = value; }, setBefore: value => { before = value; } };
}

test('proof uses net 1% settlement while retaining gross own-credit budgets and hard wallet caps', async () => {
  const f = fixture(); const original = { ...f.plan };
  const result = await attachTransferFeeProof(f);
  assert.equal(result, f.plan);
  for (const field of Object.keys(original)) assert.equal(result[field], original[field], field);
  assert.equal(result.transferFeeSettlements.X.transferFeeRaw, 100n);
  assert.equal(result.transferFeeSettlements.X.netAmountRaw, 9900n);
  assert.equal(result.netWithdrawnToWalletXRaw, 9900n);
  assert.equal(result.netWithdrawnToWalletYRaw, 4n);
  assert.deepEqual(result.expectedSimulationTokenAccounts, [f.address.toBase58()]);
  assert.equal(result.validateSimulationTokenAccounts([f.after(14900n)]), true);
  assert.equal(result.validateSimulationTokenAccounts([f.after(14901n)]), true, 'additional newly accrued own fees may settle');
  assert.equal(result.validateSimulationTokenAccounts([f.after(14899n)]), false);
  assert.equal(result.validateSimulationTokenAccounts([f.after(4999n)]), false, 'unrelated wallet tokens cannot be spent');
  await assert.doesNotReject(result.assertTransferFeeQuoteFresh());
});

test('missing ATA before creation is permitted, but final receiving-account proof is mandatory', async () => {
  const f = fixture({ missingBefore: true }); await attachTransferFeeProof(f);
  assert.equal(f.plan.validateSimulationTokenAccounts([f.after(9900n)]), true);
  assert.equal(f.plan.validateSimulationTokenAccounts([f.after(9899n)]), false);
  for (const accounts of [null, [], [null], [undefined], [f.after(9900n), f.after(9900n)]]) {
    if (Array.isArray(accounts) && accounts[0] === undefined && accounts.length === 1) {
      assert.throws(() => f.plan.validateSimulationTokenAccounts(accounts));
    } else assert.equal(f.plan.validateSimulationTokenAccounts(accounts), false);
  }
});

test('zero residual still proves existing unrelated wallet holdings cannot decrease', async () => {
  const f = fixture({ grossX: 0n }); await attachTransferFeeProof(f);
  assert.equal(f.plan.transferFeeSettlements.X.transferFeeRaw, 0n);
  assert.equal(f.plan.validateSimulationTokenAccounts([f.after(5000n)]), true);
  assert.equal(f.plan.validateSimulationTokenAccounts([f.after(4999n)]), false);
});

test('receiving-account proof checks public-credit compatibility before and after simulation', async () => {
  const addConfidential = (account, allowPublic) => {
    const data = Buffer.alloc(account.data.length + 4 + 295);
    account.data.copy(data);
    const offset = account.data.length;
    data.writeUInt16LE(5, offset); data.writeUInt16LE(295, offset + 2);
    data[offset + 4] = 1; data[offset + 4 + 261] = 1; data[offset + 4 + 262] = Number(allowPublic);
    return { ...account, data };
  };
  const f = fixture();
  f.setBefore([addConfidential(tokenAccount({ mint: f.mintX, owner: f.owner }), false)]);
  await assert.rejects(attachTransferFeeProof(f), /non.confidential|public.*credit/i);
  f.setBefore([addConfidential(tokenAccount({ mint: f.mintX, owner: f.owner }), true)]);
  await attachTransferFeeProof(f);
  const after = allowPublic => simulated(addConfidential(tokenAccount({ mint: f.mintX, owner: f.owner, amount: 14900n }), allowPublic));
  assert.equal(f.plan.validateSimulationTokenAccounts([after(true)]), true);
  assert.throws(() => f.plan.validateSimulationTokenAccounts([after(false)]), /non.confidential|public.*credit/i);
});

test('receiving-account identity, mint, token program and frozen-state mismatches reject proof', async () => {
  for (const change of [{ mint: key() }, { owner: key() }, { state: AccountState.Frozen }, { program: TOKEN_PROGRAM_ID }]) {
    const f = fixture();
    f.setBefore([tokenAccount({ mint: f.mintX, owner: f.owner, ...change })]);
    await assert.rejects(attachTransferFeeProof(f));
  }
  const f = fixture(); await attachTransferFeeProof(f);
  for (const change of [{ mint: key() }, { owner: key() }, { state: AccountState.Frozen }, { program: TOKEN_PROGRAM_ID }]) {
    assert.throws(() => f.plan.validateSimulationTokenAccounts([simulated(tokenAccount({ mint: f.mintX, owner: f.owner, amount: 14900n, ...change }))]));
  }
  for (const data of [null, ['', 'hex'], [5, 'base64'], Buffer.alloc(182)]) {
    assert.throws(() => f.plan.validateSimulationTokenAccounts([{ ...f.after(14900n), data }]));
  }
});

test('transfer-fee proof rejects missing selected-position proof or any external funding authorization', async () => {
  for (const change of [{ kind: 'create' }, { expectedSimulationPosition: null },
    ...['authorizedWalletXRaw', 'authorizedWalletYRaw', 'actualWalletXRaw', 'actualWalletYRaw'].map(field => ({ [field]: 1n }))]) {
    const f = fixture(); Object.assign(f.plan, change);
    await assert.rejects(attachTransferFeeProof(f), /existing position and zero external wallet funding/);
    assert.deepEqual(f.calls, { epochs: 0, accounts: 0 });
  }
  const g = fixture(); g.mints.X.tlvData = g.mints.X.tlvData.subarray(0, -1);
  await assert.rejects(attachTransferFeeProof(g), /configuration length/);
  assert.deepEqual(g.calls, { epochs: 0, accounts: 0 });
});

test('metadata-only tokens skip transfer-fee proof without making RPC requests', async () => {
  const f = fixture(); const tlvData = Buffer.alloc(4); tlvData.writeUInt16LE(ExtensionType.MetadataPointer);
  f.mints.X = { tlvData }; const original = { ...f.plan };
  assert.equal(await attachTransferFeeProof(f), f.plan);
  assert.deepEqual(f.plan, original);
  assert.deepEqual(f.calls, { epochs: 0, accounts: 0 });
});

test('freshness guard rejects epoch switches, unsafe epoch boundaries and expired quotes', async t => {
  const f = fixture(); let now = 1000000; t.mock.method(Date, 'now', () => now);
  await attachTransferFeeProof(f);
  const stale = error => error.code === 'STALE_PLAN';
  f.setEpoch({ epoch: 13, slotsInEpoch: 432000, slotIndex: 1000 });
  await assert.rejects(f.plan.assertTransferFeeQuoteFresh(), stale);
  f.setEpoch({ epoch: 12, slotsInEpoch: 432000, slotIndex: 431851 });
  await assert.rejects(f.plan.assertTransferFeeQuoteFresh(), stale);
  for (const slotIndex of [-1, 432000, 432001]) {
    f.setEpoch({ epoch: 12, slotsInEpoch: 432000, slotIndex });
    await assert.rejects(f.plan.assertTransferFeeQuoteFresh(), stale);
  }
  f.setEpoch({ epoch: 12, slotsInEpoch: 432000, slotIndex: 431850 });
  await assert.doesNotReject(f.plan.assertTransferFeeQuoteFresh());
  f.setEpoch({ epoch: 12, slotsInEpoch: 432000, slotIndex: 1000 });
  now += 30001;
  await assert.rejects(f.plan.assertTransferFeeQuoteFresh(), stale);
});

test('incomplete epoch or account snapshots reject attachment', async () => {
  for (const epoch of [null, { epoch: -1 }, { epoch: '12' }, { epoch: NaN }]) {
    const f = fixture(); f.connection.getEpochInfo = async () => epoch;
    await assert.rejects(attachTransferFeeProof(f), /could not be verified/);
  }
  const g = fixture(); g.setBefore([]);
  await assert.rejects(attachTransferFeeProof(g), /could not be verified/);
});
