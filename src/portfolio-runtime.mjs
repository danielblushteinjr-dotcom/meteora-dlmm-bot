import fs from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { redactError } from './bot-config.mjs';
import { isRpcRateLimitError, isRpcUnavailableError } from './rpc.mjs';

/** One wallet, one complete tick at a time. Pending signatures have priority over every new action. */
export async function runPortfolio({ connection, baseConfig, entries, logger = () => {}, once = false, manualActive, manualRequestId }) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 3) throw new Error('A portfolio requires one to three selected positions.');
  const pools = entries.map(({ config }) => new PublicKey(config.poolAddress).toBase58());
  const positions = entries.map(({ config }) => new PublicKey(config.positionAddress).toBase58());
  const owners = entries.map(({ engine }) => new PublicKey(engine.owner).toBase58());
  if (new Set(positions).size !== entries.length || new Set(owners).size !== 1) {
    throw new Error('Portfolio entries must use one wallet and distinct selected positions.');
  }
  if (entries.some(({ config }) => config.stopRequestFile !== baseConfig.stopRequestFile)) throw new Error('Every selected position must use the global Stop request.');
  const stopped = () => Boolean(baseConfig.stopRequestFile && fs.existsSync(baseConfig.stopRequestFile));
  const errors = [];
  const summary = () => ({ pending: entries.filter(({ engine }) => engine.state.pending).map(({ config }) => config.positionAddress),
    paused: entries.filter(({ engine }) => engine.state.pausedReason).map(({ config }) => config.positionAddress), errors });
  if (stopped()) return summary();
  if (manualRequestId && (!manualActive || !once)) throw new Error('Dedicated manual execution requires a one-time live coordinator.');
  let stop = false, running = false, timer = null, poll = null, stopPoll = null, manualPoll = null, modePoll = null, manualWake = Boolean(manualActive);
  let globalRetryAt = 0, barrierSignature, inFlightIndex = null;
  const wanted = new Set(entries.map((_entry, index) => index));
  const retryAt = entries.map(() => 0);
  const failures = entries.map(() => 0);
  const rpcWaiting = entries.map(() => false);
  // These are fresh-source retries, never retries of a prepared packet. Cap
  // the quick burst per position so changing quotes cannot monopolize the RPC.
  const compoundRetries = entries.map(() => 0);
  const recycleFollowups = entries.map(() => 0);
  const lastBins = new Map();
  const modeVersions = new Map();
  const subscriptions = [];
  let finish, fail;
  const finished = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  const pendingIndex = () => entries.findIndex(({ engine }) => Boolean(engine.state.pending));
  const active = index => !entries[index].engine.state.pausedReason;
  const stopLoop = () => {
    if (stop) return;
    stop = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    logger({ event: 'stopping', message: 'Waiting for the active position operation to finish; all positions remain open.' });
    if (!running) finish();
  };
  const step = async (index, reconcileOnly) => {
    const { engine, config } = entries[index];
    wanted.delete(index);
    inFlightIndex = index;
    try {
      let result, recoveredRecycle = false;
      if (reconcileOnly) {
        const wasRecycle = engine.state.pending?.activeRecycle === true;
        if (typeof engine.reconcilePending !== 'function') throw new Error('Pending transactions require explicit signature reconciliation.');
        await engine.reconcilePending();
        if (wasRecycle && !engine.state.pending && !engine.state.pausedReason) {
          recoveredRecycle = true;
          result = { retry: { kind: 'active-recycle', reason: 'fresh_position_check' } };
        }
      } else result = await engine.tick();
      if (rpcWaiting[index]) logger({ event: 'rpc_recovered', pool: config.poolAddress, position: config.positionAddress,
        message: 'RPC requests are working again.' });
      rpcWaiting[index] = false;
      failures[index] = 0;
      if (engine.state.pending) {
        compoundRetries[index] = 0;
        recycleFollowups[index] = 0;
        retryAt[index] = Date.now() + Math.max(250, config.retryBackoffMs ?? 2000);
      } else if (!once && (!reconcileOnly || recoveredRecycle) && !stop && !engine.state.pausedReason && !stopped() &&
          result?.retry?.kind === 'active-recycle' && /^[a-z_]{1,80}$/.test(result.retry.reason ?? '')) {
        compoundRetries[index] = 0;
        const confirmedEndpoint = !reconcileOnly && result.status === 'confirmed' && result.retry.reason === 'confirmed_endpoint_step';
        recycleFollowups[index] = confirmedEndpoint ? 0 : Math.min(recycleFollowups[index] + 1, 4);
        // A confirmed endpoint needs only the normal stream debounce before a
        // fresh check. Unsent replans retain their bounded RPC retry pacing.
        // Keep a timer turn even when debounce=0, so Stop and siblings can run.
        const delay = confirmedEndpoint ? Math.max(1, config.debounceMs ?? baseConfig.debounceMs ?? 40)
          : recycleFollowups[index] <= 3 ? 1000 : Math.max(5000, config.fallbackPollMs ?? baseConfig.fallbackPollMs ?? 5000,
            config.retryBackoffMs ?? baseConfig.retryBackoffMs ?? 2000);
        retryAt[index] = Date.now() + delay;
        wanted.add(index);
        logger({ event: 'active_recycle_followup', pool: config.poolAddress, position: config.positionAddress,
          retryAfterMs: delay, reason: result.retry.reason,
          message: confirmedEndpoint
            ? 'The endpoint step is confirmed. Refreshing this position without the catch-up cooldown.'
            : 'Refreshing this position before checking the next endpoint step or independent Spot fee deposit.' });
      } else if (!once && !reconcileOnly && !stop && !engine.state.pausedReason && !stopped() &&
          result?.retry?.kind === 'fee-compound' && /^[a-z_]{1,80}$/.test(result.retry.reason ?? '')) {
        recycleFollowups[index] = 0;
        compoundRetries[index] = Math.min(compoundRetries[index] + 1, 4);
        const quick = compoundRetries[index] <= 3;
        const delay = quick ? 1000 : Math.max(5000, config.fallbackPollMs ?? baseConfig.fallbackPollMs ?? 5000,
          config.retryBackoffMs ?? baseConfig.retryBackoffMs ?? 2000);
        retryAt[index] = Date.now() + delay;
        wanted.add(index);
        logger({ event: 'fee_compound_retry', pool: config.poolAddress, position: config.positionAddress,
          reason: result.retry.reason, retryAfterMs: delay, quickAttempt: quick ? compoundRetries[index] : null,
          message: 'Fees are still due. Refreshing position amounts and rebuilding an unsigned plan before another attempt.' });
      } else {
        compoundRetries[index] = 0;
        recycleFollowups[index] = 0;
        retryAt[index] = 0;
      }
    } catch (error) {
      const limited = error?.status !== 'failed' && isRpcRateLimitError(error);
      const unavailable = error?.status !== 'failed' && isRpcUnavailableError(error);
      const waiting = limited || unavailable;
      if (waiting) rpcWaiting[index] = true;
      if (!waiting) failures[index]++;
      const backoff = waiting ? Math.min(unavailable ? 30000 : 2147000000, Math.max(1000, error.retryAfterMs || 10000))
        : Math.min((config.retryBackoffMs ?? 2000) * 2 ** Math.min(failures[index] - 1, 4), 30000);
      retryAt[index] = Date.now() + backoff;
      if (waiting) globalRetryAt = Math.max(globalRetryAt, retryAt[index]);
      const detail = { pool: config.poolAddress, position: config.positionAddress, message: redactError(error, config) };
      errors.push(detail);
      if (errors.length > 100) errors.shift();
      logger({ event: limited ? 'rpc_rate_limited' : unavailable ? 'rpc_unavailable' : 'position_error', ...detail,
        retryAfterMs: waiting ? backoff : undefined, pendingSignature: engine.state.pending?.signature,
        paused: Boolean(engine.state.pausedReason) });
      if (!engine.state.pausedReason || engine.state.pending) wanted.add(index);
    } finally { inFlightIndex = null; }
  };
  const barrierLog = index => {
    const pending = entries[index].engine.state.pending;
    if (pending.signature !== barrierSignature) {
      barrierSignature = pending.signature;
      logger({ event: 'portfolio_pending_barrier', position: entries[index].config.positionAddress,
        signature: pending.signature, message: 'Reconciling this exact transaction; no other selected position may spend.' });
    }
  };
  const manualStep = async () => {
    if (!manualActive) return false;
    manualWake = false;
    await manualActive.recover();
    const job = await manualActive.claim(manualRequestId);
    if (!job) return false;
    const index = entries.findIndex(entry => entry.config.positionAddress === job.positionAddress && entry.config.poolAddress === job.poolAddress);
    if (index < 0) throw new Error('The claimed manual request does not identify a selected position.');
    const { engine, config } = entries[index];
    let error;
    try {
      if (stopped()) throw Object.assign(new Error('Stop requested before the manual action.'), { code: 'STOP_REQUESTED' });
      await engine.rebalanceActive(job, { onPrepared: pending => manualActive.prepared(job, pending) });
    } catch (failure) { error = failure; }
    await manualActive.settle(job, engine, error);
    logger({ event: error ? 'manual_active_failed' : 'manual_active_finished', requestId: job.id,
      pool: config.poolAddress, position: config.positionAddress, pendingSignature: engine.state.pending?.signature,
      message: error ? redactError(error, config) : 'Manual request processing finished; the durable receipt determines confirmation.' });
    return true;
  };
  if (once) {
    const processed = new Set();
    while (!stop && !stopped()) {
      const pending = pendingIndex();
      if (pending >= 0) {
        barrierLog(pending);
        if (processed.has(pending)) break;
        processed.add(pending);
        await step(pending, true);
        if (entries[pending].engine.state.pending) break;
        continue;
      }
      const manualRan = await manualStep();
      if (manualRequestId) break;
      if (manualRan) continue;
      const next = entries.findIndex((_entry, index) => !processed.has(index) && active(index));
      if (next < 0) break;
      processed.add(next);
      await step(next, false);
    }
    return summary();
  }
  const schedule = () => {
    if (stop || running || timer !== null) return;
    const now = Date.now();
    const pending = pendingIndex();
    const candidates = pending >= 0 ? [pending] : [...wanted].filter(active);
    if (!candidates.length && manualWake) candidates.push(0);
    if (!candidates.length) {
      if (entries.every((_entry, index) => !active(index))) stopLoop();
      return;
    }
    const due = Math.max(globalRetryAt, Math.min(...candidates.map(index => retryAt[index])));
    timer = setTimeout(() => { drain().catch(error => { stop = true; fail(error); }); },
      Math.max(baseConfig.debounceMs ?? 40, due - now));
  };
  const drain = async () => {
    timer = null;
    if (running || stop) return;
    running = true;
    try {
      while (!stop) {
        if (stopped()) { stopLoop(); break; }
        const now = Date.now();
        if (globalRetryAt > now) break;
        const pending = pendingIndex();
        if (pending >= 0) {
          barrierLog(pending);
          if (retryAt[pending] > now) break;
          await step(pending, true);
          if (entries[pending].engine.state.pending) break;
          barrierSignature = undefined;
          continue;
        }
        if (await manualStep()) continue;
        const next = [...wanted].find(index => active(index) && retryAt[index] <= now);
        if (next === undefined) break;
        await step(next, false);
      }
    } finally {
      running = false;
      if (stop) finish(); else schedule();
    }
  };
  const request = index => {
    if (stop) return;
    if (stopped()) { stopLoop(); return; }
    wanted.add(index);
    schedule();
  };
  const requestAll = () => entries.forEach((_entry, index) => request(index));
  // An in-flight tick already supplies this periodic check. Keep real stream,
  // wallet and mode changes queued, but do not immediately repeat a slow tick
  // merely because a fallback deadline elapsed while it was running.
  const requestFallback = () => entries.forEach((_entry, index) => { if (index !== inFlightIndex) request(index); });
  const pollMode = (index, initialize = false) => {
    const { engine, config } = entries[index];
    if (typeof engine.readActiveMode !== 'function' && typeof engine.readEdgeMode !== 'function') return;
    try {
      const mode = engine.readActiveMode?.();
      const edge = engine.readEdgeMode?.();
      const generation = `${mode ? `${mode.id}:${mode.revision}:${mode.enabled}` : 'off'}:${edge ? `${edge.id}:${edge.revision}:${edge.enabled}:${edge.width}:${edge.strategyVersion}` : 'edge-off'}`;
      if (modeVersions.get(index) !== generation) {
        modeVersions.set(index, generation);
        if (!initialize) request(index);
      }
    } catch (error) {
      logger({ event: 'active_mode_read_error', position: config.positionAddress, message: redactError(error, config) });
      if (!initialize) request(index);
    }
  };
  try {
    process.once('SIGINT', stopLoop);
    process.once('SIGTERM', stopLoop);
    const poolEntries = new Map();
    for (const [index] of entries.entries()) {
      pollMode(index, true);
      const selected = poolEntries.get(pools[index]) ?? [];
      selected.push(index); poolEntries.set(pools[index], selected);
    }
    for (const [poolAddress, indices] of poolEntries) {
      const subscription = connection.onAccountChange(new PublicKey(poolAddress), account => {
        for (const index of indices) {
          const { engine } = entries[index];
          if (stop || (!active(index) && !engine.state.pending)) continue;
          let changed = true;
          try {
            if (typeof engine.adapter?.decodeActiveBin === 'function') {
              const bin = engine.adapter.decodeActiveBin(account);
              if (!Number.isSafeInteger(bin)) throw new Error('The pool stream returned an invalid active bin.');
              const observed = engine.lastObservedActiveBin;
              const previous = lastBins.get(index);
              lastBins.set(index, { bin, observed });
              if (inFlightIndex !== index && Number.isSafeInteger(observed) && bin === observed) changed = false;
              // Each position has its own refreshed bin and in-flight state.
              // A sibling's refresh must never suppress this position's wake.
              if (previous?.bin === bin && previous.observed === observed) changed = false;
            }
          } catch (error) {
            logger({ event: 'pool_stream_decode_error', pool: poolAddress, position: positions[index], message: redactError(error, entries[index].config) });
          }
          if (changed) request(index);
        }
      }, 'confirmed');
      subscriptions.push(subscription);
    }
    subscriptions.push(connection.onAccountChange(new PublicKey(owners[0]), requestAll, 'confirmed'));
    poll = setInterval(requestFallback, baseConfig.fallbackPollMs ?? 5000);
    modePoll = setInterval(() => entries.forEach((_entry, index) => pollMode(index)), 250);
    if (manualActive) manualPoll = setInterval(() => { manualWake = true; schedule(); }, 250);
    if (baseConfig.stopRequestFile) stopPoll = setInterval(() => { if (stopped()) stopLoop(); }, 250);
    logger({ event: 'watching_portfolio', pools, positions, streaming: true, activeModeProtocolVersion: 1, edgeModeProtocolVersion: 4,
      fundingPolicy: 'positions_only', message: 'Selected positions share one serialized wallet executor.' });
    schedule();
    await finished;
    return summary();
  } finally {
    stop = true;
    if (timer !== null) clearTimeout(timer);
    if (poll !== null) clearInterval(poll);
    if (stopPoll !== null) clearInterval(stopPoll);
    if (manualPoll !== null) clearInterval(manualPoll);
    if (modePoll !== null) clearInterval(modePoll);
    process.removeListener('SIGINT', stopLoop);
    process.removeListener('SIGTERM', stopLoop);
    await Promise.allSettled(subscriptions.map(id => Promise.resolve().then(() => connection.removeAccountChangeListener(id))));
  }
}
