import { emptyPositionResiduals, assertPositionResiduals, capturePositionResiduals,
  assertPositionResidualIntent,
  readConfirmedResidualTransaction, readHistoricalResidualTransaction, seedGuaranteedPositionResidual,
  verifyPositionResidualHistory, positionResidualCredit } from './position-residuals.mjs';

const raw = value => BigInt(value);
const stale = () => Object.assign(new Error('The selected position leftover credit changed. Refresh before reinvesting it.'),
  { code: 'STALE_PLAN', replanReason: 'position_residual_credit_changed' });

/** One manager under the existing wallet journal lock; every selected LP shares it. */
export class PositionResidualManager {
  constructor({ connection, journal, walletState, owner, logger = () => {},
    historyReader = verifyPositionResidualHistory, transactionReader = readConfirmedResidualTransaction,
    capture = capturePositionResiduals, clock = Date.now }) {
    Object.assign(this, { connection, journal, walletState, owner, logger, historyReader, transactionReader, capture, clock });
    assertPositionResiduals(this.state, { owner });
    this.historyCheckedAt = -Infinity;
  }

  get state() { return this.walletState.positionResiduals ?? emptyPositionResiduals(this.owner); }

  persist(next) {
    assertPositionResiduals(next, { owner: this.owner });
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    const proposed = { ...this.walletState, positionResiduals: next };
    this.journal.save(proposed);
    Object.assign(this.walletState, proposed);
  }

  async refreshHistory({ force = false, ignoreSignature } = {}) {
    if (!force && !ignoreSignature && this.clock() - this.historyCheckedAt < 500) return;
    const result = await this.historyReader({ connection: this.connection, state: this.state, ignoreSignature });
    this.persist(result.state);
    this.historyCheckedAt = this.clock();
    for (const item of result.invalidated ?? []) {
      try { this.logger({ event: 'position_leftover_credit_invalidated', ...item,
        message: 'Unverified wallet activity removed this leftover authorization. Unrelated wallet funds remain excluded.' }); } catch {}
    }
  }

  async prepare({ pool, positionAddress, balances, config, journalState, useCredits = true }) {
    if (typeof useCredits !== 'boolean') throw stale();
    const returned = journalState?.lastReturnedToWallet;
    const automatic = [5, 6, 7, 8].includes(journalState?.lastActiveFollow?.strategyVersion) ? journalState.lastActiveFollow
      : journalState?.lastEdgeFollow?.strategyVersion === 4 ? journalState.lastEdgeFollow : null;
    if (!this.state.positions[positionAddress] && returned && automatic && returned.signature === journalState?.lastConfirmedSignature &&
        automatic?.signature === returned?.signature && journalState.phase === 'ready' && !journalState.pending) {
      try {
        const transaction = await readHistoricalResidualTransaction(this.connection, { signature: returned.signature });
        this.persist(seedGuaranteedPositionResidual({ state: this.state, pool, positionAddress, journalState, transaction }));
      } catch (error) {
        if (error?.code !== 'POSITION_RESIDUAL_PROOF_UNAVAILABLE') throw error;
        // An old return without complete proof is never replaced by wallet funds.
        try { this.logger({ event: 'historical_leftovers_unverified', position: positionAddress,
          message: 'Historical leftovers could not be proven; only newly verified proceeds will be reinvested.' }); } catch {}
      }
    }
    await this.refreshHistory({ force: true });
    const credit = positionResidualCredit({ state: this.state, pool, positionAddress });
    const used = { X: useCredits ? raw(credit.xRaw) : 0n, Y: useCredits ? raw(credit.yRaw) : 0n };
    for (const side of ['X', 'Y']) {
      if (side === pool.nativeSolSide) {
        const spendable = raw(balances.nativeLamports) - raw(config.minReserveLamports) - raw(config.maxTxFeeLamports ?? 100000n) - raw(config.executionBufferLamports ?? 10000000n);
        used[side] = used[side] < spendable ? used[side] : spendable > 0n ? spendable : 0n;
      } else if (used[side] > raw(balances[`${side.toLowerCase()}Raw`])) {
        // A complete history check must resolve a missing balance before any
        // tracked credit may be spent. No replacement capital is inferred.
        throw stale();
      }
    }
    const intent = Object.freeze({ version: 1, owner: this.owner, pool: Object.freeze(structuredClone(pool)), positionAddress, stateRevision: this.state.revision,
      creditXRaw: credit.xRaw, creditYRaw: credit.yRaw, usedXRaw: String(used.X), usedYRaw: String(used.Y) });
    const positionCarry = used.X > 0n || used.Y > 0n ? Object.freeze({ ...credit, xRaw: String(used.X), yRaw: String(used.Y) }) : null;
    const reservation = { intent, positionCarry, balances: Object.freeze({ nativeLamports: String(balances.nativeLamports),
      xRaw: String(balances.xRaw), yRaw: String(balances.yRaw) }) };
    reservation.assertAuthorized = async () => {
      if (positionCarry) await this.refreshHistory();
      const current = positionResidualCredit({ state: this.state, pool, positionAddress });
      if (this.state.revision !== intent.stateRevision || current.receiptId !== credit.receiptId ||
          current.xRaw !== credit.xRaw || current.yRaw !== credit.yRaw) throw stale();
      return true;
    };
    return reservation;
  }

  async confirmed({ intent, signature }) {
    const transaction = await this.transactionReader(this.connection, { signature, messageHash: intent.messageHash });
    await this.refreshHistory({ force: true, ignoreSignature: signature });
    const next = this.capture({ state: this.state, intent, signature, transaction });
    this.persist(next);
    const credit = positionResidualCredit({ state: this.state, pool: intent.pool, positionAddress: intent.positionAddress });
    try {
      this.logger({ event: 'position_leftovers_recorded', position: intent.positionAddress, signature,
        xRaw: credit.xRaw, yRaw: credit.yRaw, message: 'Verified own-position leftovers remain tracked separately for this position.' });
    } catch { /* Operational logging must not hold a confirmed signature open. */ }
  }

  async expired({ intent }) {
    assertPositionResidualIntent(intent, { capture: true });
    if (intent.owner !== this.owner) throw stale();
    positionResidualCredit({ state: this.state, pool: intent.pool, positionAddress: intent.positionAddress });
    // A zero-use rotation never received authority over deferred funds. Keep
    // that stock; the next prepare still verifies its complete wallet history.
    if (intent.usedXRaw === '0' && intent.usedYRaw === '0') return;
    const entry = this.state.positions[intent.positionAddress];
    if (!entry || entry.xRaw === '0' && entry.yRaw === '0') return;
    const next = structuredClone(this.state);
    next.revision++;
    next.positions[intent.positionAddress].xRaw = '0';
    next.positions[intent.positionAddress].yRaw = '0';
    this.persist(next);
    try { this.logger({ event: 'position_leftover_credit_invalidated', position: intent.positionAddress,
      reason: 'expired_unconfirmed_transaction', message: 'The exact reinvestment outcome could not be proven. Its prior leftover credit is excluded before further spending.' }); } catch {}
  }
}
