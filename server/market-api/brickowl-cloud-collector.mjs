import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { retryCloudOperation, isTransientCloudError, cloudRetryAfter } from './brickowl-retry.mjs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadOwlCollectorConfig, owlPublishSummary } from './brickowl-collector.mjs';
import { loadDailyCloudSnapshot } from './brickowl-cloud-provider.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET = /^\d{1,12}-\d{1,6}$/;
const BOID = /^[1-9]\d{0,11}$/;
const SAFE_CODES = new Set(['NOT_FOUND', 'AMBIGUOUS_SET', 'PROVIDER_AUTH', 'UPSTREAM_INVALID', 'UPSTREAM_UNAVAILABLE',
  'UPSTREAM_RATE_LIMITED', 'UPSTREAM_SCOPE_MISMATCH', 'COLLECTION_STOPPED', 'CACHE_INVALID', 'NOT_CONFIGURED',
  'INVALID_CONFIGURATION', 'BRIDGE_UNAVAILABLE', 'BRIDGE_INVALID', 'UNAUTHORIZED', 'LEASE_EXPIRED', 'QUOTA_EXCEEDED',
  'RATE_LIMITED', 'STORAGE_UNAVAILABLE', 'MAINTENANCE_FAILED', 'OPERATION_BUSY', 'OPERATION_BACKOFF']);
const ITEM_FAILURES = new Set(['NOT_FOUND', 'AMBIGUOUS_SET', 'UPSTREAM_INVALID', 'UPSTREAM_SCOPE_MISMATCH']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export class CloudCollectorError extends Error {
  constructor(code, retryAfterMs = 0) { super('Brick Owl cloud collection could not complete.'); this.code = code; if (retryAfterMs > 0) this.retryAfterMs = retryAfterMs; }
}
export const safeCloudCode = error => ['STORAGE_UNAVAILABLE', 'OPERATION_BUSY', 'OPERATION_BACKOFF'].includes(error?.code)
  ? 'BRIDGE_UNAVAILABLE' : SAFE_CODES.has(error?.code) ? error.code : 'UPSTREAM_INVALID';

export class BrickOwlCloudCollector {
  constructor(config, { transport = fetch, snapshotLoader = loadDailyCloudSnapshot, now = Date.now,
    wait = (milliseconds, options) => sleep(milliseconds, undefined, options), log = () => {} } = {}) {
    this.config = config; this.transport = transport; this.snapshotLoader = snapshotLoader; this.now = now; this.wait = wait; this.log = log;
  }
  async bridge(action, payload, signal) {
    const operation = () => this.bridgeOnce(action, payload, signal);
    // A lost claim response may already have leased jobs. Those leases expire;
    // requesting another claim immediately must not silently abandon them.
    if (action === 'claim-batch') return operation();
    return retryCloudOperation(operation, { signal, now: this.now, wait: this.wait,
      deadline: this.deadline || this.now() + 120000,
      onRetry: async event => this.log({ event: 'brickowl-bridge-retry', action, attempt: event.attempt, errorCode: safeCloudCode(event.error), nextRetryAt: event.nextRetryAt }) });
  }
  async bridgeOnce(action, payload, signal) {
    try {
      if (signal?.aborted) throw new CloudCollectorError('COLLECTION_STOPPED');
      const response = await this.transport(this.config.apiUrl + '/v1/brickowl/collector/' + action, {
        method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + this.config.token, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      });
      if (response.redirected) throw new CloudCollectorError('BRIDGE_INVALID');
      if ([401, 403].includes(response.status)) throw new CloudCollectorError('UNAUTHORIZED');
      if (response.status === 429) throw new CloudCollectorError('RATE_LIMITED', cloudRetryAfter(response.headers.get('retry-after'), this.now()) || 60000);
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 1024 * 1024)) throw new CloudCollectorError('BRIDGE_INVALID');
      const reader = response.body?.getReader(); if (!reader) throw new CloudCollectorError('BRIDGE_INVALID');
      const chunks = []; let bytes = 0;
      try { while (true) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength;
        if (bytes > 1024 * 1024) { await reader.cancel().catch(() => {}); throw new CloudCollectorError('BRIDGE_INVALID'); } chunks.push(value); } }
      finally { reader.releaseLock(); }
      const body = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      if (!response.ok || data?.error) throw new CloudCollectorError(SAFE_CODES.has(data?.error?.code) ? data.error.code : response.status >= 400 && response.status < 500 ? 'BRIDGE_INVALID' : 'BRIDGE_UNAVAILABLE', cloudRetryAfter(response.headers.get('retry-after'), this.now()));
      if (!object(data) || (action === 'claim-batch' ? !Array.isArray(data.jobs) : data.ok !== true)) throw new CloudCollectorError('BRIDGE_INVALID');
      return data;
    } catch (error) {
      if (error instanceof CloudCollectorError) throw error;
      if (error?.code === 'UPSTREAM_INVALID') throw new CloudCollectorError('UPSTREAM_INVALID');
      if (signal?.aborted) throw new CloudCollectorError('COLLECTION_STOPPED');
      throw new CloudCollectorError('BRIDGE_UNAVAILABLE');
    }
  }
  async run({ signal, maxDurationMs = 20 * 60 * 1000 } = {}) {
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 20 * 60 * 1000) throw new CloudCollectorError('INVALID_CONFIGURATION');
    if (!this.config.configured) throw new CloudCollectorError('NOT_CONFIGURED');
    const deadline = this.now() + maxDurationMs;
    const active = signal ? AbortSignal.any([signal, AbortSignal.timeout(maxDurationMs)]) : AbortSignal.timeout(maxDurationMs);
    const counts = { batches: 0, claimed: 0, published: 0, unavailable: 0 };
    await this.bridge('heartbeat', { providerConfigured: true, mode: 'github-actions' }, active);
    const { snapshot, cacheHit, cacheRecovered = false } = await this.snapshotLoader({ apiKey: this.config.apiKey, cacheDir: this.config.cacheDir,
      transport: this.transport, now: this.now, signal: active, wait: this.wait, deadline,
      onRetry: async event => this.log({ event: 'brickowl-provider-retry', attempt: event.attempt, errorCode: safeCloudCode(event.error), nextRetryAt: event.nextRetryAt }) });
    this.cacheWritten ||= !cacheHit;
    this.log({ event: 'brickowl-cloud-dataset', cacheHit, cacheRecovered, fetchedAt: snapshot.fetchedAt, catalogRows: snapshot.rowCount });
    let previousBatchStart = null;
    while (!active.aborted && this.now() + 5000 < deadline) {
      // At most one claim/publish pair starts per second, leaving substantial
      // headroom below the Edge worker's per-minute request budget.
      if (previousBatchStart !== null) {
        const delay = Math.max(0, previousBatchStart + 1000 - this.now());
        if (this.now() + delay + 5000 >= deadline) break;
        if (delay) {
          try { await this.wait(delay, { signal: active }); }
          catch (error) { if (active.aborted) throw new CloudCollectorError('COLLECTION_STOPPED'); throw error; }
        }
      }
      if (active.aborted || this.now() + 5000 >= deadline) break;
      previousBatchStart = this.now();
      const { jobs } = await this.bridge('claim-batch', {}, active);
      if (jobs.length > 100 || jobs.some(job => !object(job) || !UUID.test(job.leaseId) || typeof job.setNum !== 'string' || !SET.test(job.setNum) || job.boid != null && (typeof job.boid !== 'string' || !BOID.test(job.boid))) ||
          new Set(jobs.map(job => job.setNum)).size !== jobs.length || new Set(jobs.map(job => job.leaseId)).size !== jobs.length) throw new CloudCollectorError('BRIDGE_INVALID');
      if (!jobs.length) return { state: 'idle', cacheHit, ...counts };
      const items = jobs.map(job => {
        try {
          const mapping = snapshot.resolveSet(job.setNum);
          if (mapping.setNum !== job.setNum || typeof mapping.boid !== 'string' || !BOID.test(mapping.boid)) throw new CloudCollectorError('UPSTREAM_SCOPE_MISMATCH');
          const result = snapshot.getPriceHistory(mapping.boid), summary = owlPublishSummary(result);
          return { leaseId: job.leaseId, setNum: job.setNum, boid: mapping.boid, observedAt: new Date(this.now()).toISOString(), summary };
        } catch (error) {
          return { leaseId: job.leaseId, setNum: job.setNum, errorCode: ITEM_FAILURES.has(error?.code) ? error.code : 'UPSTREAM_INVALID' };
        }
      });
      const ack = await this.bridge('publish-batch', { items }, active);
      if (!Array.isArray(ack.results) || ack.results.length !== items.length || new Set(ack.results.map(row => row?.setNum)).size !== items.length ||
          ack.results.some(row => !object(row) || typeof row.setNum !== 'string' || !items.some(item => item.setNum === row.setNum) || typeof row.ok !== 'boolean' || row.errorCode != null && !SAFE_CODES.has(row.errorCode))) throw new CloudCollectorError('BRIDGE_INVALID');
      if (ack.results.some(row => row.ok !== true)) throw new CloudCollectorError(ack.results.find(row => row.ok !== true)?.errorCode || 'BRIDGE_UNAVAILABLE');
      counts.batches++; counts.claimed += items.length;
      counts.unavailable += items.filter(item => Object.hasOwn(item, 'errorCode')).length;
      counts.published += items.filter(item => !Object.hasOwn(item, 'errorCode')).length;
      this.log({ event: 'brickowl-cloud-progress', ...counts });
    }
    if (signal?.aborted) throw new CloudCollectorError('COLLECTION_STOPPED');
    return { state: 'time-budget', cacheHit, ...counts };
  }
  async runWithRecovery({ signal, maxDurationMs = 20 * 60 * 1000, runId = randomUUID() } = {}) {
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 20 * 60 * 1000 ||
        typeof runId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(runId)) throw new CloudCollectorError('INVALID_CONFIGURATION');
    this.deadline = this.now() + maxDurationMs;
    const active = signal ? AbortSignal.any([signal, AbortSignal.timeout(maxDurationMs)]) : AbortSignal.timeout(maxDurationMs);
    const lifecycle = (event, attempt, extra = {}) => this.bridge('operation', { name: 'collector', event, runId, attempt, ...extra }, active);
    let lastError; this.operationStarted = false;
    try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (active.aborted || this.now() + 1000 >= this.deadline) throw new CloudCollectorError('COLLECTION_STOPPED');
      this.attempt = attempt; this.retryAt = null; this.failureReported = false; this.operationStarted = false;
      await lifecycle('start', attempt); this.operationStarted = true;
      let maintenanceError = null;
      try { const maintenance = await this.bridge('maintain', {}, active); if (!['succeeded', 'idle'].includes(maintenance.operations?.maintenance?.state)) maintenanceError = new CloudCollectorError('MAINTENANCE_FAILED'); } catch (error) { maintenanceError = error; }
      try {
        const result = await this.run({ signal: active, maxDurationMs: Math.max(1000, this.deadline - this.now()) });
        await lifecycle('success', attempt);
        if (!maintenanceError) return { ...result, attempts: attempt };
        // Current-price collection succeeded, even when the separate maintenance
        // operation still failed. Preserve that truthful success in the DB.
        lastError = new CloudCollectorError('MAINTENANCE_FAILED');
      } catch (error) {
        lastError = error;
        const delay = Math.max(2000 * 2 ** (attempt - 1), error.retryAfterMs || 0);
        const retryable = isTransientCloudError(error) || error.code === 'LEASE_EXPIRED';
        const inlineRetry = retryable && attempt < 3 && !active.aborted && this.now() + delay + 1000 < this.deadline;
        // A timestamp represents a planned in-job retry or an explicit upstream
        // backoff boundary. Exhausting attempts does not schedule another 8s retry.
        const upstreamBackoff = retryable && Number.isSafeInteger(error.retryAfterMs) && error.retryAfterMs > 0 && error.retryAfterMs <= 26 * 60 * 60 * 1000;
        const retryAt = inlineRetry ? new Date(this.now() + delay).toISOString()
          : upstreamBackoff ? new Date(this.now() + error.retryAfterMs).toISOString() : null;
        this.retryAt = retryAt;
        try { await lifecycle('failure', attempt, { errorCode: safeCloudCode(error), retryAt }); this.failureReported = true; } catch { /* The watchdog recovers silence after a DB outage. */ }
      }
      // The DB's maintenance watchdog owns its retryAt. Do not rerun successful
      // price collection simply because maintenance is waiting for that retry.
      if (lastError?.code === 'MAINTENANCE_FAILED') throw lastError;
      const retryable = isTransientCloudError(lastError) || ['MAINTENANCE_FAILED', 'LEASE_EXPIRED'].includes(lastError.code);
      const delay = Math.max(2000 * 2 ** (attempt - 1), lastError.retryAfterMs || 0);
      if (!retryable || attempt === 3 || this.now() + delay + 1000 >= this.deadline) throw lastError;
      this.log({ event: 'brickowl-cloud-retry', attempt: attempt + 1, errorCode: safeCloudCode(lastError), nextRetryAt: new Date(this.now() + delay).toISOString() });
      try { await this.wait(delay, { signal: active }); } catch { throw new CloudCollectorError('COLLECTION_STOPPED'); }
    }
    throw lastError;
    } catch (error) {
      if (this.operationStarted && !this.failureReported && error?.code !== 'MAINTENANCE_FAILED') {
        try { await this.bridgeOnce('operation', { name: 'collector', event: 'failure', runId, attempt: this.attempt,
          errorCode: safeCloudCode(error), retryAt: this.retryAt }, AbortSignal.timeout(5000)); } catch { /* Durable stale-run recovery is the final fallback. */ }
      }
      throw error;
    }
  }
}

export async function startBrickOwlCloudCollector({ env = process.env, args = process.argv.slice(2), log = value => console.log(JSON.stringify(value)) } = {}) {
  if (args.length) throw new CloudCollectorError('INVALID_CONFIGURATION');
  const base = loadOwlCollectorConfig(env);
  const seconds = env.BRICKOWL_CLOUD_MAX_SECONDS === undefined ? 1200 : Number(env.BRICKOWL_CLOUD_MAX_SECONDS);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 1200) throw new CloudCollectorError('INVALID_CONFIGURATION');
  const worker = new BrickOwlCloudCollector({ ...base, cacheDir: resolve(env.BRICKOWL_CACHE_DIR || '.collector-cache') }, { log });
  const controller = new AbortController(), stop = () => controller.abort(); process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try {
    const runId = env.GITHUB_RUN_ID ? env.GITHUB_RUN_ID + '-' + (env.GITHUB_RUN_ATTEMPT || '1') : randomUUID();
    const result = await worker.runWithRecovery({ signal: controller.signal, maxDurationMs: seconds * 1000, runId });
    log({ event: 'brickowl-cloud-complete', ...result }); return result;
  } finally {
    process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, 'cache-written=' + Boolean(worker.cacheWritten) + '\n');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBrickOwlCloudCollector().catch(error => { console.error(JSON.stringify({ event: 'brickowl-cloud-failed', errorCode: safeCloudCode(error) })); process.exitCode = 1; });
}
