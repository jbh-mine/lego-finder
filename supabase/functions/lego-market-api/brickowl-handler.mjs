const ORIGIN = 'https://jbh-mine.github.io';
const MAX_BODY = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET = /^\d{1,12}-\d{1,6}$/;
const BOID = /^\d{1,12}$/;
const METRICS = ['salesAverage6m', 'salesMin6m', 'salesMax6m', 'salesAverage2y', 'salesMin2y', 'salesMax2y',
  'askingAverage', 'askingMin', 'askingMax', 'askingLots', 'askingUnits'];
// Brick Owl rounds averages to two decimals while extrema retain three.
const PRICE_ROUNDING_TOLERANCE = 0.005 + 1e-9;
const FAILURES = new Set(['NOT_FOUND', 'PROVIDER_AUTH', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RATE_LIMITED',
  'UPSTREAM_INVALID', 'UPSTREAM_SCOPE_MISMATCH', 'UPSTREAM_FAILED', 'QUOTA_EXCEEDED', 'PAYLOAD_TOO_LARGE', 'AMBIGUOUS_SET']);
class HttpError extends Error {
  constructor(status, code, retryAfterSeconds = 0) { super(code); Object.assign(this, { status, code, retryAfterSeconds }); }
}
const fail = (status, code, retry = 0) => { throw new HttpError(status, code, retry); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER;
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
function validMetrics(value) {
  if (!fields(value, METRICS) || METRICS.some(key => value[key] !== null && !(key === 'askingLots' || key === 'askingUnits' ? count(value[key]) : positive(value[key])))) return false;
  for (const [average, minimum, maximum] of [['salesAverage6m', 'salesMin6m', 'salesMax6m'], ['salesAverage2y', 'salesMin2y', 'salesMax2y'], ['askingAverage', 'askingMin', 'askingMax']]) {
    if (value[minimum] !== null && value[maximum] !== null && value[minimum] > value[maximum]) return false;
    if (value[average] !== null && (value[minimum] !== null && value[average] < value[minimum] - PRICE_ROUNDING_TOLERANCE ||
        value[maximum] !== null && value[average] > value[maximum] + PRICE_ROUNDING_TOLERANCE)) return false;
  }
  return true;
}
const OPERATION_STATES = new Set(['idle', 'running', 'succeeded', 'retrying', 'failed', 'needs-action', 'stalled']);
const OPERATION_ERRORS = new Set(['NOT_FOUND', 'AMBIGUOUS_SET', 'PROVIDER_AUTH', 'UPSTREAM_INVALID', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RATE_LIMITED',
  'UPSTREAM_SCOPE_MISMATCH', 'COLLECTION_STOPPED', 'CACHE_INVALID', 'NOT_CONFIGURED', 'INVALID_CONFIGURATION', 'BRIDGE_UNAVAILABLE', 'BRIDGE_INVALID',
  'UNAUTHORIZED', 'LEASE_EXPIRED', 'QUOTA_EXCEEDED', 'RATE_LIMITED', 'RETRY_EXHAUSTED', 'DB_TRANSIENT', 'DB_TIMEOUT', 'DB_PERMISSION', 'DB_CAPACITY', 'DB_ERROR', 'MAINTENANCE_FAILED']);
const OPERATION_FIELDS = ['state', 'lastAttemptAt', 'lastSuccessAt', 'lastErrorAt', 'lastErrorCode', 'consecutiveFailures', 'nextRetryAt'];
function validOperations(value, now) {
  if (!fields(value, ['collector', 'maintenance'])) return false;
  return ['collector', 'maintenance'].every(name => {
    const row = value[name];
    return fields(row, OPERATION_FIELDS) && OPERATION_STATES.has(row.state) &&
      ['lastAttemptAt', 'lastSuccessAt', 'lastErrorAt'].every(key => row[key] === null || (timestamp(row[key]) && Date.parse(row[key]) <= now + 60000)) &&
      (row.nextRetryAt === null || timestamp(row.nextRetryAt)) && count(row.consecutiveFailures) &&
      (row.lastErrorCode === null || OPERATION_ERRORS.has(row.lastErrorCode)) && (row.lastErrorCode === null) === (row.lastErrorAt === null) &&
      (row.state !== 'succeeded' || row.consecutiveFailures === 0);
  });
}
function validateWorker(action, body, now) {
  let valid;
  if (action === 'heartbeat') valid =
    (fields(body, ['providerConfigured']) || fields(body, ['providerConfigured', 'mode']) && ['pc', 'github-actions'].includes(body.mode)) &&
    typeof body.providerConfigured === 'boolean';
  else if (action === 'operation') {
    const common = typeof body.runId === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(body.runId) && body.name === 'collector' &&
      Number.isInteger(body.attempt) && body.attempt >= 1 && body.attempt <= 3;
    if (body.event === 'start' || body.event === 'success') valid = common && fields(body, ['name', 'event', 'runId', 'attempt']);
    else if (body.event === 'failure') valid = common && fields(body, ['name', 'event', 'runId', 'attempt', 'errorCode', 'retryAt']) &&
      OPERATION_ERRORS.has(body.errorCode) && (body.retryAt === null || timestamp(body.retryAt));
    else valid = false;
  }
  else if (action === 'claim' || action === 'claim_batch' || action === 'maintain') valid = fields(body, []);
  else if (action === 'publish_batch') {
    valid = fields(body, ['items']) && Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 100;
    if (valid) {
      const sets = new Set(), leases = new Set();
      for (const item of body.items) {
        if (!object(item)) { valid = false; break; }
        validateWorker(Object.hasOwn(item, 'errorCode') ? 'failure' : 'publish', item, now);
        if (sets.has(item.setNum) || leases.has(item.leaseId.toLowerCase())) { valid = false; break; }
        sets.add(item.setNum); leases.add(item.leaseId.toLowerCase());
      }
    }
  }
  else {
    valid = typeof body.leaseId === 'string' && UUID.test(body.leaseId) && typeof body.setNum === 'string' && SET.test(body.setNum);
    if (action === 'failure') valid = valid && fields(body, ['leaseId', 'setNum', 'errorCode']) && FAILURES.has(body.errorCode);
    else valid = valid && fields(body, ['leaseId', 'setNum', 'boid', 'observedAt', 'summary']) &&
      typeof body.boid === 'string' && BOID.test(body.boid) && timestamp(body.observedAt) &&
      Date.parse(body.observedAt) <= now + 60000 && Date.parse(body.observedAt) >= now - 300000 &&
      fields(body.summary, ['new', 'used']) && validMetrics(body.summary.new) && validMetrics(body.summary.used);
  }
  if (!valid) fail(400, 'INVALID_REQUEST');
}
function validCollection(value) {
  return fields(value, ['trackedProducts', 'dueProducts', 'productLimit', 'refreshHours', 'scheduleMinutes']) &&
    Number.isSafeInteger(value.trackedProducts) && value.trackedProducts >= 0 &&
    Number.isSafeInteger(value.dueProducts) && value.dueProducts >= 0 && value.dueProducts <= value.trackedProducts &&
    value.productLimit === null && value.refreshHours === 24 && value.scheduleMinutes === 60;
}
const MONTHLY_FIELDS = ['month', 'value', 'observedDays', 'firstObservedAt', 'lastObservedAt', 'basis', 'source', 'currency', 'condition'];
const CAPACITY_FIELDS = ['mode', 'databaseBytes', 'databaseBudgetBytes', 'legoBytes', 'legoBudgetBytes', 'dailyRows', 'dailyRowLimit', 'monthlyRows', 'monthlyRowLimit', 'dailyRetentionDays', 'monthlyRetentionMonths', 'historyWritesPaused', 'lastMaintenanceAt'];
function validCapacity(value) {
  if (!fields(value, CAPACITY_FIELDS) || !['normal', 'compact', 'latest-only'].includes(value.mode) ||
      typeof value.historyWritesPaused !== 'boolean' || value.historyWritesPaused !== (value.mode === 'latest-only') ||
      !(value.lastMaintenanceAt === null || timestamp(value.lastMaintenanceAt))) return false;
  const zeroAllowed = ['databaseBytes', 'legoBytes', 'dailyRows', 'monthlyRows'];
  return [...zeroAllowed, 'databaseBudgetBytes', 'legoBudgetBytes', 'dailyRowLimit', 'monthlyRowLimit', 'dailyRetentionDays', 'monthlyRetentionMonths']
    .every(name => Number.isSafeInteger(value[name]) && value[name] >= (zeroAllowed.includes(name) ? 0 : 1));
}
function validMonthlyHistory(rows, body, now) {
  if (!Array.isArray(rows) || rows.length > 1200 || new Set(rows.map(row => row?.month)).size !== rows.length) return false;
  if (!rows.length) return true;
  const condition = body.query?.condition;
  if (!['new', 'used'].includes(condition) || !timestamp(body.observedAt) || !Array.isArray(body.history)) return false;
  for (const row of rows) {
    if (!fields(row, MONTHLY_FIELDS) || typeof row.month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(row.month) ||
        !timestamp(row.firstObservedAt) || !timestamp(row.lastObservedAt) || row.firstObservedAt.slice(0, 7) !== row.month || row.lastObservedAt.slice(0, 7) !== row.month ||
        row.source !== 'Brick Owl' || row.currency !== 'GBP' || row.condition !== condition || row.basis !== 'monthly-median-of-rolling-6m-sales-average' ||
        !positive(row.value) || row.value > 1e9 || !Number.isSafeInteger(row.observedDays) || row.observedDays < 1) return false;
    const first = Date.parse(row.firstObservedAt), last = Date.parse(row.lastObservedAt);
    if (first > last || last > now || last > Date.parse(body.observedAt) ||
        row.observedDays < (row.firstObservedAt.slice(0, 10) === row.lastObservedAt.slice(0, 10) ? 1 : 2) ||
        row.observedDays > (Date.parse(row.lastObservedAt.slice(0, 10)) - Date.parse(row.firstObservedAt.slice(0, 10))) / 86400000 + 1) return false;
    const daily = new Map();
    for (const point of body.history.filter(point => typeof point?.date === 'string' && point.date.slice(0, 7) === row.month)) {
      if (!timestamp(point.observedAt) || Date.parse(point.observedAt) < first || Date.parse(point.observedAt) > last || !positive(point.value)) return false;
      const previous = daily.get(point.date);
      if (!previous || Date.parse(previous.observedAt) < Date.parse(point.observedAt)) daily.set(point.date, point);
    }
    if (daily.size > row.observedDays) return false;
    if (daily.size && daily.size === row.observedDays) {
      const prices = [...daily.values()].map(point => point.value).sort((a, b) => a - b), middle = Math.floor(prices.length / 2);
      const exactMedian = prices.length % 2 ? prices[middle] : (prices[middle - 1] + prices[middle]) / 2;
      if (Math.abs(exactMedian - row.value) > Math.max(1, row.value) * Number.EPSILON * 4) return false;
    }
  }
  return true;
}
function validateBatchResult(action, body, payload) {
  if (action === 'claim_batch') {
    if (!fields(body, ['jobs']) || !Array.isArray(body.jobs) || body.jobs.length > 100) return false;
    const sets = new Set(), leases = new Set();
    for (const job of body.jobs) {
      if (!fields(job, ['leaseId', 'setNum', 'boid']) || typeof job.leaseId !== 'string' || !UUID.test(job.leaseId) ||
          typeof job.setNum !== 'string' || !SET.test(job.setNum) || !(job.boid === null || typeof job.boid === 'string' && BOID.test(job.boid)) ||
          sets.has(job.setNum) || leases.has(job.leaseId.toLowerCase())) return false;
      sets.add(job.setNum); leases.add(job.leaseId.toLowerCase());
    }
  } else if (action === 'publish_batch') {
    if (!fields(body, ['ok', 'results']) || body.ok !== true || !Array.isArray(body.results) || body.results.length !== payload.items.length) return false;
    const expected = new Set(payload.items.map(item => item.setNum)), received = new Set();
    for (const row of body.results) {
      if (!(fields(row, ['setNum', 'ok']) || fields(row, ['setNum', 'ok', 'errorCode'])) || typeof row.ok !== 'boolean' ||
          typeof row.setNum !== 'string' || !expected.has(row.setNum) || received.has(row.setNum) ||
          (Object.hasOwn(row, 'errorCode') && (row.ok || typeof row.errorCode !== 'string' || !/^[A-Z_]{1,64}$/.test(row.errorCode)))) return false;
      received.add(row.setNum);
    }
  }
  return true;
}
async function readLimited(stream, maximum) {
  if (!stream) return '';
  const reader = stream.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > maximum) { await reader.cancel(); fail(413, 'BODY_TOO_LARGE'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { fail(400, 'INVALID_BODY'); }
}
async function bodyOf(request) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') || '')) fail(415, 'UNSUPPORTED_MEDIA_TYPE');
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) fail(413, 'BODY_TOO_LARGE');
  let body;
  try { body = JSON.parse(await readLimited(request.body, MAX_BODY)); }
  catch (error) { if (error instanceof HttpError) throw error; fail(400, 'INVALID_BODY'); }
  if (!object(body)) fail(400, 'INVALID_BODY');
  return body;
}
async function digestOf(request) {
  const token = /^Bearer ([\x21-\x7e]{32,512})$/.exec(request.headers.get('authorization') || '')?.[1];
  if (!token) fail(401, 'UNAUTHORIZED');
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))), value => value.toString(16).padStart(2, '0')).join('');
}
function pathOf(pathname) {
  for (const prefix of ['/functions/v1/lego-market-api', '/lego-market-api']) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return pathname.slice(prefix.length) || '/';
  }
  return pathname;
}
function ipOf(request) {
  const candidate = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',').at(-1).trim();
  return candidate && /^[0-9a-f:.]{1,64}$/i.test(candidate) ? candidate : 'unknown';
}
export function createOwlHandler({ rpc, now = Date.now, allowedOrigin = ORIGIN, maxClients = 10000 } = {}) {
  if (typeof rpc !== 'function') throw new Error('A Brick Owl RPC transport is required.');
  const clients = new Map();
  return async request => {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    const send = (status, body, extra = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status,
      headers: { ...headers, ...(body?.retryAfterSeconds > 0 ? { 'Retry-After': String(Math.ceil(body.retryAfterSeconds)) } : {}), ...extra } });
    try {
      const origin = request.headers.get('origin');
      if (origin && origin !== allowedOrigin) fail(403, 'ORIGIN_DENIED');
      if (origin) Object.assign(headers, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Expose-Headers': 'Retry-After' });
      if (request.method === 'OPTIONS') {
        const method = request.headers.get('access-control-request-method');
        const requested = (request.headers.get('access-control-request-headers') || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
        if (method && !['GET', 'POST'].includes(method) || requested.some(name => !['content-type', 'authorization'].includes(name))) fail(403, 'PREFLIGHT_DENIED');
        return send(204, null);
      }
      const url = new URL(request.url), path = pathOf(url.pathname);
      const collector = /^\/v1\/brickowl\/collector\/(heartbeat|claim|publish|failure|claim-batch|publish-batch|operation|maintain)$/.exec(path);
      const market = /^\/v1\/brickowl\/market\/([^/]+)$/.exec(path);
      const method = collector ? 'POST' : path === '/v1/brickowl/health' || market ? 'GET' : null;
      if (!method) fail(404, 'NOT_FOUND');
      if (request.method !== method) return send(405, { schemaVersion: 1, provider: 'brickowl', error: { code: 'METHOD_NOT_ALLOWED', message: 'Unsupported HTTP method.' }, retryAfterSeconds: 0 }, { Allow: method });
      const key = (collector ? 'worker|' : 'public|') + ipOf(request), window = Math.floor(now() / 60000);
      if (clients.size >= maxClients) for (const [id, value] of clients) if (value.window !== window) clients.delete(id);
      if (!clients.has(key) && clients.size >= maxClients) fail(429, 'RATE_LIMITED', 60);
      const counter = clients.get(key)?.window === window ? clients.get(key) : { window, calls: 0 };
      counter.calls++; clients.set(key, counter);
      if (counter.calls > (collector ? 360 : 60)) fail(429, 'RATE_LIMITED', 60);
      let action, payload, workerDigest = null;
      if (collector) {
        if (url.searchParams.size) fail(400, 'INVALID_PARAMETER');
        workerDigest = await digestOf(request); payload = await bodyOf(request); action = collector[1].replace('-', '_');
        validateWorker(action, payload, now());
      } else if (market) {
        if ([...url.searchParams.keys()].some(key => key !== 'condition') || url.searchParams.getAll('condition').length > 1) fail(400, 'INVALID_PARAMETER');
        let setNum; try { setNum = decodeURIComponent(market[1]); } catch { fail(400, 'INVALID_SET'); }
        if (!/^\d{1,12}(?:-\d{1,6})?$/.test(setNum)) fail(400, 'INVALID_SET');
        if (!setNum.includes('-')) setNum += '-1';
        const condition = url.searchParams.get('condition') ?? 'new';
        if (!['new', 'used'].includes(condition)) fail(400, 'INVALID_SCOPE');
        action = 'get'; payload = { setNum, condition };
      } else { if (url.searchParams.size) fail(400, 'INVALID_PARAMETER'); action = 'health'; payload = {}; }
      const result = await rpc(action, payload, workerDigest);
      if (!object(result) || !Number.isInteger(result.httpStatus) || result.httpStatus < 200 || result.httpStatus > 599 || result.httpStatus === 204 || !object(result.body)) fail(503, 'STORAGE_UNAVAILABLE', 30);
      if (result.httpStatus < 300 && (!validateBatchResult(action, result.body, payload) ||
          (Object.hasOwn(result.body, 'collection') && !validCollection(result.body.collection)) ||
          (Object.hasOwn(result.body, 'capacity') && !validCapacity(result.body.capacity)) ||
          (Object.hasOwn(result.body, 'operations') && !validOperations(result.body.operations, now())) ||
          (['operation', 'maintain'].includes(action) && result.body.ok !== true) ||
          (Object.hasOwn(result.body, 'monthlyHistory') && !validMonthlyHistory(result.body.monthlyHistory, result.body, now())) ||
          (result.body.collector && Object.hasOwn(result.body.collector, 'mode') && !['pc', 'github-actions'].includes(result.body.collector.mode)))) fail(503, 'STORAGE_UNAVAILABLE', 30);
      return send(result.httpStatus, result.body);
    } catch (error) {
      const safe = error instanceof HttpError ? error : new HttpError(503, 'STORAGE_UNAVAILABLE', 30);
      return send(safe.status, { schemaVersion: 1, provider: 'brickowl', error: { code: safe.code, message: 'Brick Owl request could not complete.' }, retryAfterSeconds: safe.retryAfterSeconds });
    }
  };
}
export function createOwlRpc({ url, serviceKey, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  let endpoint;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !/^[a-z0-9]+\.supabase\.co$/.test(parsed.hostname) || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/' || typeof serviceKey !== 'string' || !serviceKey) throw new Error();
    endpoint = parsed.origin + '/rest/v1/rpc/lego_brickowl_dispatch';
  } catch { throw new Error('Supabase server configuration is unavailable.'); }
  return async (action, payload, workerDigest = null) => {
    try {
      const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error',
        headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ p_action: action, p_payload: payload, p_worker_digest: workerDigest }), signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error();
      return JSON.parse(await readLimited(response.body, 2 * MAX_BODY));
    } catch { throw new Error('Brick Owl storage transport failed.'); }
  };
}
