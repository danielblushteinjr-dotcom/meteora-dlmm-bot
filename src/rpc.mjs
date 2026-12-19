import { setTimeout as delay } from 'node:timers/promises';

export class RpcRateLimitError extends Error {
  constructor(retryAfterMs = 10000) {
    super('429 RPC rate limit; waiting before refreshing the plan.');
    this.name = 'RpcRateLimitError';
    this.code = 'RPC_RATE_LIMITED';
    this.retryAfterMs = Math.max(1, Math.ceil(retryAfterMs));
  }
}

export function isRpcRateLimitError(error) {
  if (!error) return false;
  if (error.code === 'RPC_RATE_LIMITED' || error.status === 429 || error.statusCode === 429 || error.code === 429) return true;
  return /\b429\b[^\n]*(?:too many requests|rate limit)|too many requests|rate limits? exceeded/i.test(String(error.message || error));
}

const UNAVAILABLE_MESSAGE = 'The Solana RPC is temporarily unavailable. Waiting before retrying.';

export class RpcUnavailableError extends Error {
  constructor(retryAfterMs = 10000) {
    super(UNAVAILABLE_MESSAGE);
    this.name = 'RpcUnavailableError';
    this.code = 'RPC_UNAVAILABLE';
    this.retryAfterMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(60000, Math.ceil(retryAfterMs)) : 10000;
  }
}

export function isRpcUnavailableError(error) {
  if (!error) return false;
  if (error.code === 'RPC_UNAVAILABLE') return true;
  // The pinned SDK drops the error type/code in these two read wrappers.
  // Accept only our fixed transport error, never arbitrary provider bodies.
  const message = typeof error === 'string' ? error : error.message;
  return typeof message === 'string' &&
    /^(?:failed to get (?:balance of account|info about account) [1-9A-HJ-NP-Za-km-z]{32,44}: )?RpcUnavailableError: The Solana RPC is temporarily unavailable\. Waiting before retrying\.$/.test(message);
}

function transportFailure(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'TimeoutError') return true;
  if (error.name === 'TypeError' && error.message === 'fetch failed') return true;
  const codes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
    'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);
  return codes.has(error.code) || codes.has(error.cause?.code);
}

function retryDelay(header, now, fallback) {
  if (header == null || header.trim() === '') return fallback;
  const seconds = Number(header);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.min(milliseconds, 2147000000) : fallback;
}

function methodsOf(body) {
  try {
    const value = JSON.parse(body);
    const requests = Array.isArray(value) ? value : [value];
    return requests.length ? requests.map(request => typeof request.method === 'string' ? request.method : 'unknown') : ['unknown'];
  } catch { return ['unknown']; }
}

/** Limit RPC bursts and expose cooldowns to the strategy. Never replay a request. */
export function createRpcFetch({ fetchImpl = globalThis.fetch, now = Date.now, sleep = delay,
  maxConcurrent = 2, minIntervalMs = 150, windowMs = 10000, totalLimit = 40, methodLimit = 16,
  cooldownMs = 10000, requestTimeoutMs = 15000, smoothRequests = true } = {}) {
  for (const [name, value] of Object.entries({ maxConcurrent, windowMs, cooldownMs, requestTimeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer.`);
  }
  if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0 ||
      [totalLimit, methodLimit].some(value => value !== Infinity && (!Number.isSafeInteger(value) || value < 1)) ||
      typeof smoothRequests !== 'boolean') {
    throw new RangeError('Invalid local RPC request budget.');
  }
  // Leave headroom for the dashboard and worker sharing the public endpoint's IP.
  // Pacing avoids spending a whole rolling-window allowance in a short burst.
  const totalSpacingMs = smoothRequests && totalLimit !== Infinity ? windowMs / totalLimit : 0;
  const methodSpacingMs = smoothRequests && methodLimit !== Infinity ? windowMs / methodLimit : 0;
  let active = 0;
  let lastStart = -Infinity;
  let nextTotalStart = -Infinity;
  let blockedUntil = 0;
  let blockedKind = 'rate';
  const releases = new Set();
  const history = [];
  const methodHistory = new Map();
  const nextMethodStart = new Map();
  const checkCooldown = () => {
    if (blockedUntil > now()) throw blockedKind === 'unavailable'
      ? new RpcUnavailableError(blockedUntil - now()) : new RpcRateLimitError(blockedUntil - now());
  };
  const block = (kind, milliseconds) => {
    const until = now() + milliseconds;
    if (until >= blockedUntil) { blockedUntil = until; blockedKind = kind; }
  };
  const unavailable = () => {
    block('unavailable', Math.min(cooldownMs, 60000));
    return new RpcUnavailableError(blockedUntil - now());
  };
  function waitForRelease(signal) {
    return new Promise((resolve, reject) => {
      const cleanup = () => { releases.delete(release); signal?.removeEventListener('abort', abort); };
      const release = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal.reason); };
      releases.add(release);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  async function acquire(methods, signal) {
    const counts = new Map();
    for (const method of methods) counts.set(method, (counts.get(method) || 0) + 1);
    if (methods.length > totalLimit || [...counts.values()].some(count => count > methodLimit)) {
      throw new Error('The RPC batch exceeds the local request budget.');
    }
    for (;;) {
      checkCooldown(); signal?.throwIfAborted();
      if (active >= maxConcurrent) { await waitForRelease(signal); continue; }
      const time = now();
      while (history.length && history[0] <= time - windowMs) history.shift();
      let waitMs = Math.max(0, lastStart + minIntervalMs - time, nextTotalStart - time);
      if (history.length + methods.length > totalLimit) waitMs = Math.max(waitMs, history[history.length + methods.length - totalLimit - 1] + windowMs - time);
      for (const [method, count] of counts) {
        const times = methodHistory.get(method) || [];
        while (times.length && times[0] <= time - windowMs) times.shift();
        methodHistory.set(method, times);
        waitMs = Math.max(waitMs, (nextMethodStart.get(method) ?? -Infinity) - time);
        if (times.length + count > methodLimit) waitMs = Math.max(waitMs, times[times.length + count - methodLimit - 1] + windowMs - time);
      }
      if (waitMs > 0) {
        // Do not hold admission or a network slot while a method is throttled:
        // reserve/status/send requests with available budgets can still proceed.
        await sleep(Math.ceil(waitMs), undefined, signal ? { signal } : undefined);
        continue;
      }
      // No await between checking and reserving: concurrent callers cannot
      // oversubscribe either budget or the active network-attempt allowance.
      lastStart = time;
      nextTotalStart = time + totalSpacingMs * methods.length;
      history.push(...methods.map(() => time));
      for (const [method, count] of counts) {
        methodHistory.get(method).push(...Array(count).fill(time));
        nextMethodStart.set(method, time + methodSpacingMs * count);
      }
      active++;
      return;
    }
  }
  return async (url, options = {}) => {
    const methods = methodsOf(options.body);
    checkCooldown();
    await acquire(methods, options.signal);
    try {
      checkCooldown(); options.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      let response;
      try {
        response = await fetchImpl(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
      } catch (error) {
        if (!options.signal?.aborted && transportFailure(error)) throw unavailable();
        throw error;
      }
      if ([408, 500, 502, 503, 504].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw unavailable();
      }
      let rateLimited = response.status === 429;
      if (!rateLimited && response.ok) {
        // Some RPC providers report a JSON-RPC 429 inside an HTTP 200 response.
        const body = await response.clone().json().catch(error => {
          if (!options.signal?.aborted && transportFailure(error)) throw unavailable();
          return null;
        });
        const entries = Array.isArray(body) ? body : [body];
        rateLimited = entries.some(entry => entry?.error?.code === 429);
      }
      if (rateLimited) {
        const milliseconds = retryDelay(response.headers.get('retry-after'), now(), cooldownMs);
        block('rate', milliseconds);
        await response.body?.cancel().catch(() => {});
        throw new RpcRateLimitError(blockedUntil - now());
      }
      return response;
    } finally {
      active--;
      // Wake all slot waiters. A throttled method must not strand an eligible
      // caller after the last in-flight attempt has released its slot.
      for (const release of [...releases]) release();
    }
  };
}
