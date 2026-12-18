import { setTimeout as sleep } from 'node:timers/promises';

export const isTransientCloudError = error => ['UPSTREAM_UNAVAILABLE', 'UPSTREAM_RATE_LIMITED', 'BRIDGE_UNAVAILABLE', 'STORAGE_UNAVAILABLE', 'RATE_LIMITED'].includes(error?.code);
const stopped = () => Object.assign(new Error('The cloud operation was stopped.'), { code: 'COLLECTION_STOPPED' });
const invalidRetryAfter = () => Object.assign(new Error('The upstream retry time is invalid.'), { code: 'UPSTREAM_INVALID' });
export function cloudRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string') return 0;
  if (value.length > 128 || !Number.isSafeInteger(now)) throw invalidRetryAfter();
  const numeric = /^\d+$/.test(value.trim());
  const seconds = numeric ? Number(value.trim()) : NaN;
  if (numeric && !Number.isSafeInteger(seconds)) throw invalidRetryAfter();
  const milliseconds = numeric ? seconds * 1000 : Date.parse(value) - now;
  if (numeric && !Number.isSafeInteger(milliseconds) || milliseconds > 26 * 60 * 60 * 1000) throw invalidRetryAfter();
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.ceil(milliseconds) : 0;
}

// Bounded backoff; a server's longer Retry-After is never shortened into a hot
// retry loop. The outer job deadline always wins over another attempt.
export async function retryCloudOperation(operation, { signal, now = Date.now,
  wait = (milliseconds, options) => sleep(milliseconds, undefined, options), deadline = now() + 120000,
  maxAttempts = 3, retryable = isTransientCloudError, onRetry = async () => {} } = {}) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3 || !Number.isFinite(deadline)) throw new TypeError('Invalid retry configuration.');
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted || now() >= deadline) throw stopped();
    try { return await operation(attempt); }
    catch (error) {
      if (signal?.aborted || error?.code === 'COLLECTION_STOPPED') throw stopped();
      const delay = Math.max(2000 * 2 ** (attempt - 1), Number.isSafeInteger(error?.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : 0);
      if (attempt >= maxAttempts || !retryable(error) || now() + delay + 1000 >= deadline) throw error;
      try { await onRetry({ attempt: attempt + 1, error, nextRetryAt: new Date(now() + delay).toISOString() }); } catch { /* Status reporting must not prevent a recovery attempt. */ }
      try { await wait(delay, { signal }); } catch (waitError) { if (signal?.aborted) throw stopped(); throw waitError; }
    }
  }
}
