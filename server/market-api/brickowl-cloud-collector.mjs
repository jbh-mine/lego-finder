import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadOwlCollectorConfig, owlPublishSummary } from './brickowl-collector.mjs';
import { loadDailyCloudSnapshot } from './brickowl-cloud-provider.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET = /^\d{1,12}-\d{1,6}$/;
const BOID = /^[1-9]\d{0,11}$/;
const SAFE_CODES = new Set(['NOT_FOUND', 'AMBIGUOUS_SET', 'PROVIDER_AUTH', 'UPSTREAM_INVALID', 'UPSTREAM_UNAVAILABLE',
  'UPSTREAM_RATE_LIMITED', 'UPSTREAM_SCOPE_MISMATCH', 'COLLECTION_STOPPED', 'CACHE_INVALID', 'NOT_CONFIGURED',
  'INVALID_CONFIGURATION', 'BRIDGE_UNAVAILABLE', 'BRIDGE_INVALID', 'UNAUTHORIZED', 'LEASE_EXPIRED', 'QUOTA_EXCEEDED']);
const ITEM_FAILURES = new Set(['NOT_FOUND', 'AMBIGUOUS_SET', 'UPSTREAM_INVALID', 'UPSTREAM_SCOPE_MISMATCH']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export class CloudCollectorError extends Error {
  constructor(code) { super('Brick Owl cloud collection could not complete.'); this.code = code; }
}
export const safeCloudCode = error => SAFE_CODES.has(error?.code) ? error.code : 'UPSTREAM_INVALID';

export class BrickOwlCloudCollector {
  constructor(config, { transport = fetch, snapshotLoader = loadDailyCloudSnapshot, now = Date.now,
    wait = (milliseconds, options) => sleep(milliseconds, undefined, options), log = () => {} } = {}) {
    this.config = config; this.transport = transport; this.snapshotLoader = snapshotLoader; this.now = now; this.wait = wait; this.log = log;
  }
  async bridge(action, payload, signal) {
    try {
      if (signal?.aborted) throw new CloudCollectorError('COLLECTION_STOPPED');
      const response = await this.transport(this.config.apiUrl + '/v1/brickowl/collector/' + action, {
        method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + this.config.token, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      });
      if (response.redirected) throw new CloudCollectorError('BRIDGE_UNAVAILABLE');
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
      if (!response.ok || data?.error) throw new CloudCollectorError(SAFE_CODES.has(data?.error?.code) ? data.error.code : 'BRIDGE_UNAVAILABLE');
      if (!object(data) || (action === 'claim-batch' ? !Array.isArray(data.jobs) : data.ok !== true)) throw new CloudCollectorError('BRIDGE_INVALID');
      return data;
    } catch (error) {
      if (error instanceof CloudCollectorError) throw error;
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
    const { snapshot, cacheHit } = await this.snapshotLoader({ apiKey: this.config.apiKey, cacheDir: this.config.cacheDir,
      transport: this.transport, now: this.now, signal: active });
    this.log({ event: 'brickowl-cloud-dataset', cacheHit, fetchedAt: snapshot.fetchedAt, catalogRows: snapshot.rowCount });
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
      if (ack.results.some(row => row.ok !== true)) throw new CloudCollectorError('BRIDGE_UNAVAILABLE');
      counts.batches++; counts.claimed += items.length;
      counts.unavailable += items.filter(item => Object.hasOwn(item, 'errorCode')).length;
      counts.published += items.filter(item => !Object.hasOwn(item, 'errorCode')).length;
      this.log({ event: 'brickowl-cloud-progress', ...counts });
    }
    if (signal?.aborted) throw new CloudCollectorError('COLLECTION_STOPPED');
    return { state: 'time-budget', cacheHit, ...counts };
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
    const result = await worker.run({ signal: controller.signal, maxDurationMs: seconds * 1000 });
    log({ event: 'brickowl-cloud-complete', ...result }); return result;
  } finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBrickOwlCloudCollector().catch(error => { console.error(JSON.stringify({ event: 'brickowl-cloud-failed', errorCode: safeCloudCode(error) })); process.exitCode = 1; });
}
