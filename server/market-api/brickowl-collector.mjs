import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBrickOwlProvider } from './brickowl-provider.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET = /^[0-9]{1,12}-[0-9]{1,6}$/;
const BOID = /^[0-9]{1,12}$/;
const SAFE_ERRORS = new Set(['NOT_FOUND','PROVIDER_AUTH','UPSTREAM_UNAVAILABLE','UPSTREAM_INVALID','UPSTREAM_RATE_LIMITED','AMBIGUOUS_SET','UPSTREAM_SCOPE_MISMATCH','UNAUTHORIZED','LEASE_EXPIRED','BRIDGE_UNAVAILABLE','BRIDGE_INVALID']);
export class OwlCollectorError extends Error {
  constructor(code) { super('Brick Owl collector operation failed'); this.code = code; }
}
function secret(env, name) {
  try { return String(env[name] !== undefined ? env[name] : env[name + '_FILE'] ? readFileSync(env[name + '_FILE'], 'utf8') : '').replace(/[\r\n]+$/, ''); }
  catch { throw new OwlCollectorError('INVALID_CONFIGURATION'); }
}
export function loadOwlCollectorConfig(env = process.env) {
  let parsed;
  try { parsed = new URL(env.LEGO_SUPABASE_API_URL); } catch { throw new OwlCollectorError('INVALID_CONFIGURATION'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new OwlCollectorError('INVALID_CONFIGURATION');
  const token = secret(env, 'LEGO_COLLECTOR_TOKEN');
  const apiKey = secret(env, 'BRICKOWL_API_KEY');
  if (!/^[\x21-\x7e]{32,512}$/.test(token) || (apiKey && !/^[\x21-\x7e]{16,512}$/.test(apiKey))) throw new OwlCollectorError('INVALID_CONFIGURATION');
  return { apiUrl: parsed.href.replace(/\/$/, ''), token, apiKey, configured: Boolean(apiKey), bridgeTimeoutMs: 10000, leaseMs: 110000 };
}
const positiveOrNull = value => value === null || typeof value === 'number' && Number.isFinite(value) && value > 0;
const countOrNull = value => value === null || Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
// Summaries are price-window aggregates, never transaction rows or backfilled dates.
export function owlPublishSummary(result) {
  const summary = {};
  for (const condition of ['new', 'used']) {
    const entry = result?.aggregates?.[condition];
    if (!entry?.sixMonths || !entry?.twoYears || !entry?.asking) throw new OwlCollectorError('UPSTREAM_INVALID');
    const { sixMonths, twoYears, asking } = entry;
    const row = {
      salesAverage6m: sixMonths.average, salesMin6m: sixMonths.min, salesMax6m: sixMonths.max,
      salesAverage2y: twoYears.average, salesMin2y: twoYears.min, salesMax2y: twoYears.max,
      askingAverage: asking.average, askingMin: asking.min, askingMax: asking.max,
      askingLots: asking.lots, askingUnits: asking.units,
    };
    if (Object.entries(row).some(([key, value]) => !(key === 'askingLots' || key === 'askingUnits' ? countOrNull(value) : positiveOrNull(value)))) throw new OwlCollectorError('UPSTREAM_INVALID');
    summary[condition] = row;
  }
  return summary;
}
export class BrickOwlCollector {
  constructor(config, { transport = fetch, provider, now = Date.now } = {}) {
    this.config = config; this.transport = transport; this.now = now;
    this.provider = provider || (config.configured ? createBrickOwlProvider({ apiKey: config.apiKey, timeoutMs: 25000, maxBytes: 1024 * 1024 }) : null);
    this.inflight = null;
  }
  async bridge(action, payload, signal) {
    try {
      const timeout = AbortSignal.timeout(this.config.bridgeTimeoutMs);
      const response = await this.transport(this.config.apiUrl + '/v1/brickowl/collector/' + action, {
        method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + this.config.token, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const reader = response.body?.getReader();
      let text = '';
      if (reader) {
        const decoder = new TextDecoder(); let size = 0;
        try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength;
          if (size > 65536) { await reader.cancel(); throw new OwlCollectorError('BRIDGE_INVALID'); }
          text += decoder.decode(value, { stream: true }); } text += decoder.decode(); }
        finally { reader.releaseLock(); }
      } else { text = await response.text(); if (Buffer.byteLength(text) > 65536) throw new OwlCollectorError('BRIDGE_INVALID'); }
      const data = JSON.parse(text);
      if (!response.ok || data.error) throw new OwlCollectorError(SAFE_ERRORS.has(data?.error?.code) ? data.error.code : 'BRIDGE_UNAVAILABLE');
      if (!data || typeof data !== 'object' || Array.isArray(data) || (action === 'claim' ? !Object.hasOwn(data, 'job') : data.ok !== true)) throw new OwlCollectorError('BRIDGE_INVALID');
      return data;
    } catch (error) {
      if (signal?.aborted) { const stopped = new Error('Stopped'); stopped.name = 'AbortError'; throw stopped; }
      if (error instanceof OwlCollectorError) throw error;
      throw new OwlCollectorError('BRIDGE_UNAVAILABLE');
    }
  }
  async collect(signal) {
    if (signal?.aborted) return { state: 'stopped' };
    await this.bridge('heartbeat', { providerConfigured: this.config.configured }, signal);
    if (!this.config.configured) return { state: 'not-configured' };
    const started = this.now();
    const { job } = await this.bridge('claim', {}, signal);
    if (job === null) return { state: 'idle' };
    if (!job || !UUID.test(job.leaseId) || !SET.test(job.setNum) || (job.boid != null && !BOID.test(job.boid))) throw new OwlCollectorError('BRIDGE_INVALID');
    const timeout = AbortSignal.timeout(this.config.leaseMs);
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let publishing = false;
    try {
      const resolved = job.boid ? { setNum: job.setNum, boid: job.boid } : await this.provider.resolveSet(job.setNum, { signal: active });
      if (!resolved || resolved.setNum !== job.setNum || !BOID.test(resolved.boid)) throw new OwlCollectorError('UPSTREAM_INVALID');
      const result = await this.provider.getPriceHistory(resolved.boid, { signal: active });
      const summary = owlPublishSummary(result);
      if (active.aborted || this.now() - started >= this.config.leaseMs) throw new OwlCollectorError('LEASE_EXPIRED');
      const observedAt = new Date(this.now()).toISOString();
      publishing = true;
      await this.bridge('publish', { leaseId: job.leaseId, setNum: job.setNum, boid: resolved.boid, observedAt, summary }, active);
      return { state: 'published', setNum: job.setNum, observedAt };
    } catch (error) {
      if (signal?.aborted) return { state: 'stopped' };
      const errorCode = active.aborted ? 'LEASE_EXPIRED' : SAFE_ERRORS.has(error.code) ? error.code : 'UPSTREAM_INVALID';
      // A lost publish response may already have committed. Never report it as a new failed publication.
      if (!publishing && errorCode !== 'LEASE_EXPIRED') await this.bridge('failure', { leaseId: job.leaseId, setNum: job.setNum, errorCode }, signal);
      return { state: 'failed', errorCode, setNum: job.setNum };
    }
  }
  async runOnce(options = {}) {
    if (this.inflight) return this.inflight;
    this.inflight = this.collect(options.signal);
    try { return await this.inflight; } finally { this.inflight = null; }
  }
}
export async function startBrickOwlCollector({ env = process.env, args = process.argv.slice(2), log = value => console.log(JSON.stringify(value)) } = {}) {
  if (args.some(arg => arg !== '--once') || args.length > 1) throw new OwlCollectorError('INVALID_ARGUMENT');
  const config = loadOwlCollectorConfig(env), worker = new BrickOwlCollector(config), controller = new AbortController();
  const stop = () => controller.abort(); process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try {
    do {
      try { log({ event: 'brickowl-collector', ...await worker.runOnce({ signal: controller.signal }) }); }
      catch (error) { log({ event: 'brickowl-collector', state: 'failed', errorCode: error instanceof OwlCollectorError ? error.code : 'UPSTREAM_INVALID' }); }
      if (args.includes('--once') || controller.signal.aborted) break;
      try { await sleep(60000, undefined, { signal: controller.signal }); } catch { break; }
    } while (!controller.signal.aborted);
  } finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBrickOwlCollector().catch(() => { console.error(JSON.stringify({ event: 'brickowl-collector', state: 'failed', errorCode: 'INVALID_CONFIGURATION' })); process.exitCode = 1; });
}