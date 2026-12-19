import { setTimeout as delay } from 'node:timers/promises';

export class ConfirmationTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for the submitted signature status.');
    this.name = 'ConfirmationTimeoutError';
    this.code = 'CONFIRMATION_TIMEOUT';
  }
}

export function readSignatureStatus(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response) ||
      !Array.isArray(response.value) || response.value.length !== 1 || response.value[0] === undefined) {
    throw new Error('RPC returned an invalid signature-status response.');
  }
  const status = response.value[0];
  if (status === null) return null;
  const validError = error => error === null || (typeof error === 'string' && error.length > 0) ||
    (error && typeof error === 'object' && !Array.isArray(error) && Object.keys(error).length > 0);
  if (typeof status !== 'object' || Array.isArray(status) ||
      !['processed', 'confirmed', 'finalized'].includes(status.confirmationStatus) ||
      !Object.hasOwn(status, 'err') || !validError(status.err) ||
      (status.slot !== undefined && (!Number.isSafeInteger(status.slot) || status.slot < 0)) ||
      (status.confirmations !== undefined && status.confirmations !== null &&
        (!Number.isSafeInteger(status.confirmations) || status.confirmations < 0))) {
    throw new Error('RPC returned a malformed signature status.');
  }
  return status;
}

/** Poll one already-submitted signature. This function never subscribes, signs or sends. */
export async function waitForSignatureStatus(connection, transactionDetails, timeoutMs,
  { pollMs = 500, now = Date.now, sleep = delay } = {}) {
  if (typeof connection?.getSignatureStatuses !== 'function' ||
      typeof transactionDetails?.signature !== 'string' || transactionDetails.signature.length === 0) {
    throw new TypeError('A status reader and the exact submitted signature are required.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(pollMs) || pollMs < 1 ||
      typeof now !== 'function' || typeof sleep !== 'function') {
    throw new TypeError('Confirmation timeout, poll interval and clock must be valid.');
  }
  const signature = transactionDetails.signature;
  const clock = () => {
    const value = now();
    if (!Number.isFinite(value)) throw new Error('Invalid confirmation clock.');
    return value;
  };
  const expiresAt = clock() + timeoutMs;
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ConfirmationTimeoutError());
      controller.abort();
    }, timeoutMs);
  });
  const remaining = () => {
    const value = expiresAt - clock();
    if (value <= 0) throw new ConfirmationTimeoutError();
    return value;
  };
  // Promise.race attaches rejection handlers even when an RPC settles after the
  // deadline. No detached polling loop or SDK confirmation task survives it.
  const bounded = operation => Promise.race([Promise.resolve().then(operation), deadline]);
  try {
    for (;;) {
      remaining();
      const response = await bounded(() => connection.getSignatureStatuses([signature], { searchTransactionHistory: true }));
      remaining();
      const status = readSignatureStatus(response);
      if (status && ['confirmed', 'finalized'].includes(status.confirmationStatus)) return { value: { err: status.err } };
      await bounded(() => sleep(Math.min(pollMs, remaining()), undefined, { signal: controller.signal }));
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
