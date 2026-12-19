import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { BotEngine } from '../src/engine.mjs';
import { Journal } from '../src/journal.mjs';
import { decodeV1Transaction } from '../src/v1-transaction.mjs';
import { activeRecycleOperationSide } from '../src/active-recycle-plan.mjs';
import { activeCompatibleCreditFixture } from './support/active-compatible-credit-fixture.mjs';
import { normalizePoolDescriptor } from '../src/pool-config.mjs';

// Synthetic SDK-encoded instructions, synthetic signing key and fully mocked
// RPC exercise the actual executor and engine persistence callbacks together.
test('v8 executor and engine persist reloadable real-Journal records for partial, claim-only, carry and rotation actions', async t => {
  for (const options of [{}, { claimOnly: true }, { claimOnly: true, tokenOnly: true }, { onlyY: true },
    { action: 'reinvest_spot', carry: true }, { action: 'recycle_up' }, { action: 'recycle_down' }]) {
    const f = activeCompatibleCreditFixture(options), p = f.plan;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-compatible-execution-'));
    const journal = new Journal(path.join(directory, 'state.json'), f.owner.toBase58(), f.pool.toBase58());
    journal.lock();
    t.after(() => { journal.unlock(); assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
      assert(path.basename(directory).startsWith('meteora-compatible-execution-')); fs.rmSync(directory, { recursive: true, force: true }); });
    const state = { ...journal.load(), phase: 'ready', positionAddress: p.positionAddress, walletFundingActivated: true };
    p.transactionVersion = 1; p.v1LoadedAccountsDataSizeLimit = 2097152; delete p.addressLookupTables;
    p.side = activeRecycleOperationSide({ depositedXRaw: p.feeDepositedXRaw ?? p.positionCreditLedger.deposit.grossDebitXRaw,
      depositedYRaw: p.feeDepositedYRaw ?? p.positionCreditLedger.deposit.grossDebitYRaw,
      claimedFeeXRaw: p.claimedFeeXRaw, claimedFeeYRaw: p.claimedFeeYRaw });
    if (p.claimsFees) p.solFeeQuoteUsdMicro = 0n;
    p.positionResidualTracking = true;
    p.positionResidualIntent = { version: 1, owner: f.owner.toBase58(), pool: normalizePoolDescriptor(p.pool), positionAddress: p.positionAddress,
      stateRevision: 0, creditXRaw: '100', creditYRaw: '200',
      usedXRaw: String(p.authorizedPositionCreditsXRaw ?? 0n), usedYRaw: String(p.authorizedPositionCreditsYRaw ?? 0n) };
    let submitted = false, captured = false;
    const connection = {
      async getLatestBlockhash() { return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100 }; },
      async getBalance() { return 2_000_000_000; },
      async getFeeForMessage() { return { value: 55_000 }; },
      async simulateTransaction(_transaction, config) { return { context: { slot: 100 }, value: { err: null,
        accounts: config.accounts.addresses.map(address => address === f.owner.toBase58() ? { lamports: 1_999_945_000 } : null) } }; },
      async sendRawTransaction(bytes) {
        const saved = journal.load().pending;
        assert.equal(saved.side, p.side); assert.notEqual(saved.side, 'NONE'); assert.equal(saved.strategyVersion, 8);
        assert.equal(saved.feeReinvestmentPolicy, 'no-swap-compatible');
        assert.equal(saved.positionResidualCapture.usedXRaw, p.positionResidualIntent.usedXRaw);
        assert.equal(saved.positionResidualCapture.messageHash.length, 64);
        if (p.feeDepositBinIds) {
          assert.deepEqual(saved.feeDepositBinIds, p.feeDepositBinIds); assert.equal(saved.feeClaimOnly, p.feeClaimOnly);
          assert.equal(saved.feeDepositedXRaw, String(p.feeDepositedXRaw)); assert.equal(saved.feeDepositedYRaw, String(p.feeDepositedYRaw));
        }
        if (p.claimsFees) { assert.equal(saved.compoundReceipt.solFeeUsdMicro, '0'); assert.equal(saved.compoundReceipt.totalFeeUsdMicro, '20000000'); }
        submitted = true; return bs58.encode(decodeV1Transaction(bytes).signatures[0]);
      },
      async getSignatureStatuses() { return { value: [{ err: null, confirmationStatus: 'confirmed', slot: 100 }] }; },
    };
    const engine = new BotEngine({ connection, adapter: {}, owner: f.owner, wallet: f.wallet, journal, state, live: true,
      residualManager: { async confirmed({ intent }) { assert.equal(intent.messageHash.length, 64); captured = true; } },
      config: { pool: p.pool, poolAddress: p.pool.address, positionAddress: p.positionAddress,
        executionMode: 'rebalance', manageExistingOnly: true, useWalletFunds: true, twoSided: true,
        walletFundingLimit: 'positions_only', minReserveLamports: 50_000_000n, positionResidualTracking: true, width: 5 } });
    engine.currentPlan = p; engine.lastPosition = { minBinId: 7, maxBinId: 11, fundedBinIds: [7, 8, 9, 10, 11] };
    await engine.executor.execute(p);
    const saved = journal.load();
    assert.equal(submitted, true); assert.equal(captured, true); assert.equal(saved.pending, null);
    assert.equal(saved.lastActiveFollow.strategyVersion, 8);
    if (p.claimsFees) { assert.equal(saved.lastCompound.strategyVersion, 8); assert.equal(saved.lastCompound.solFeeUsdMicro, '0'); }
  }
});
