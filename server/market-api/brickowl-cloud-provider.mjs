import { readFile, writeFile, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { retryCloudOperation, cloudRetryAfter } from './brickowl-retry.mjs';
import { BRICKOWL_BASE, BRICKOWL_USER_AGENT, normalizePriceHistory } from './brickowl-provider.mjs';

const MAX_BYTES = 60 * 1024 * 1024;
const BOID = /^[1-9]\d{0,11}$/;
const SET = /^\d{1,12}-\d{1,6}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export class CloudProviderError extends Error {
  constructor(code, retryAfterMs = 0) { super('Brick Owl daily catalog operation failed.'); this.code = code; if (retryAfterMs > 0) this.retryAfterMs = retryAfterMs; }
}
const invalid = () => new CloudProviderError('UPSTREAM_INVALID');
const columns = ['boid', ...['new', 'used'].flatMap(kind => [
  ...['6months', '2year', 'current'].flatMap(prefix => ['average', 'min', 'max'].map(metric => prefix + '_' + metric + '_' + kind)),
  'current_total_lots_' + kind, 'current_total_amount_' + kind,
])];

// Header-based RFC 4180 parsing. Quoted commas, doubled quotes and CRLF are
// supported; malformed quoting, duplicate headers and truncated rows fail closed.
export function parsePriceCsv(text) {
  if (typeof text !== 'string' || !text || Buffer.byteLength(text) > MAX_BYTES) throw invalid();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const records = []; let row = [], value = '', quoted = false, closed = false;
  const cell = () => { row.push(value); value = ''; closed = false; if (row.length > 256) throw invalid(); };
  const record = () => { cell(); records.push(row); row = []; if (records.length > 500001) throw invalid(); };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') { if (text[i + 1] === '"') { value += '"'; i++; } else { quoted = false; closed = true; } }
      else value += char;
    } else if (char === ',') cell();
    else if (char === '\r' || char === '\n') { record(); if (char === '\r' && text[i + 1] === '\n') i++; }
    else if (closed) throw invalid();
    else if (char === '"') { if (value) throw invalid(); quoted = true; }
    else value += char;
    if (value.length > 8192) throw invalid();
  }
  if (quoted) throw invalid();
  if (value || row.length || closed) record();
  if (!records.length) throw invalid();
  const header = records.shift();
  if (new Set(header).size !== header.length || header.some(name => !/^[a-zA-Z0-9_]+$/.test(name)) || columns.some(name => !header.includes(name))) throw invalid();
  const result = new Map();
  for (const cells of records) {
    if (cells.length !== header.length) throw invalid();
    const item = Object.fromEntries(header.map((name, i) => [name, cells[i]]));
    if (!BOID.test(item.boid) || result.has(item.boid)) throw invalid();
    result.set(item.boid, item);
  }
  if (!result.size) throw invalid();
  return result;
}

export function reverseIdList(payload) {
  if (!object(payload) || !object(payload.boids)) throw invalid();
  const result = new Map();
  for (const [boid, ids] of Object.entries(payload.boids)) {
    if (!BOID.test(boid) || !Array.isArray(ids) || ids.some(id => typeof id !== 'string' || id.length > 128)) throw invalid();
    for (const id of ids) {
      // Preserve variants. Unsupported identifiers are never fuzzily converted.
      if (!SET.test(id)) continue;
      if (!result.has(id)) result.set(id, new Set());
      result.get(id).add(boid);
    }
  }
  return result;
}

export function buildCloudSnapshot({ csv, rebrickable, setNumbers, fetchedAt }) {
  const rows = parsePriceCsv(csv), primary = reverseIdList(rebrickable), fallback = reverseIdList(setNumbers);
  if (typeof fetchedAt !== 'string' || !Number.isFinite(Date.parse(fetchedAt))) throw invalid();
  return {
    fetchedAt, rowCount: rows.size,
    resolveSet(setNum) {
      if (typeof setNum !== 'string' || !SET.test(setNum)) throw new CloudProviderError('INVALID_SET');
      const matches = primary.get(setNum) || fallback.get(setNum);
      if (!matches?.size) throw new CloudProviderError('NOT_FOUND');
      if (matches.size !== 1) throw new CloudProviderError('AMBIGUOUS_SET');
      const boid = [...matches][0];
      return { setNum, boid };
    },
    getPriceHistory(boid) {
      if (typeof boid !== 'string' || !BOID.test(boid)) throw new CloudProviderError('INVALID_SET');
      const row = rows.get(boid);
      if (!row) throw new CloudProviderError('NOT_FOUND');
      return { ...normalizePriceHistory(row, { boid }), retrievedAt: fetchedAt };
    },
  };
}

function checkApiError(payload) {
  if (!object(payload) || !(payload.error || payload.error_code || payload.success === false)) return;
  const message = [payload.error, payload.error_code, payload.message].filter(value => typeof value === 'string').join(' ');
  if (/key|auth|permission|access.?denied|forbidden/i.test(message)) throw new CloudProviderError('PROVIDER_AUTH');
  if (/quota|rate|limit|too many/i.test(message)) throw new CloudProviderError('UPSTREAM_RATE_LIMITED');
  throw invalid();
}

export async function fetchCloudText(path, params, { apiKey, transport = fetch, signal, maxBytes = MAX_BYTES, timeoutMs = 90000 } = {}) {
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9._~+/=-]{16,512}$/.test(apiKey)) throw new CloudProviderError('NOT_CONFIGURED');
  const url = new URL(BRICKOWL_BASE + path);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const controller = new AbortController(); let rejectAbort, timer;
  const interrupted = new Promise((_, reject) => { rejectAbort = reject; });
  const abort = () => { controller.abort(); rejectAbort(new CloudProviderError('COLLECTION_STOPPED')); };
  if (signal?.aborted) throw new CloudProviderError('COLLECTION_STOPPED');
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new CloudProviderError('UPSTREAM_UNAVAILABLE')); }, timeoutMs); });
  const read = async () => {
    let response;
    try { response = await transport(url.href, { method: 'GET', redirect: 'error', signal: controller.signal,
      headers: { Authorization: 'Bearer ' + apiKey, Accept: path.endsWith('price_history_bulk') ? 'text/csv' : 'application/json', 'User-Agent': BRICKOWL_USER_AGENT } }); }
    catch { throw new CloudProviderError('UPSTREAM_UNAVAILABLE'); }
    if ([401, 403].includes(response.status)) throw new CloudProviderError('PROVIDER_AUTH');
    if (response.status === 429) throw new CloudProviderError('UPSTREAM_RATE_LIMITED', cloudRetryAfter(response.headers.get('retry-after')));
    if (response.status === 404) throw invalid();
    if (!response.ok || response.redirected || response.url && new URL(response.url).origin !== new URL(BRICKOWL_BASE).origin) throw new CloudProviderError('UPSTREAM_UNAVAILABLE', cloudRetryAfter(response.headers.get('retry-after')));
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) throw invalid();
    const reader = response.body?.getReader(); if (!reader) throw invalid();
    const chunks = []; let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        bytes += value.byteLength; if (bytes > maxBytes) { await reader.cancel().catch(() => {}); throw invalid(); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const body = new Uint8Array(bytes); let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { throw invalid(); }
    if (/^\s*\{/.test(text)) { try { checkApiError(JSON.parse(text)); } catch (error) { if (error instanceof CloudProviderError) throw error; } }
    return text;
  };
  try { return await Promise.race([read(), timeout, interrupted]); }
  catch (error) { if (error instanceof CloudProviderError) throw error; throw new CloudProviderError(error?.code === 'UPSTREAM_INVALID' ? 'UPSTREAM_INVALID' : 'UPSTREAM_UNAVAILABLE'); }
  finally { clearTimeout(timer); controller.abort(); signal?.removeEventListener('abort', abort); }
}

async function boundedFile(path, maxBytes = MAX_BYTES) {
  const info = await stat(path); if (!info.isFile() || info.size > maxBytes) throw invalid();
  return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
}
async function atomicFile(path, content) {
  const temporary = path + '.' + randomBytes(8).toString('hex') + '.tmp';
  await writeFile(temporary, content, { mode: 0o600 }); await rename(temporary, path);
}

// The quota guard is checked before a cache miss downloads any catalog data.
// Its current official user/quota response is normalized below.
export function requireCloudDownloadQuota(payload, required = [['catalog/price_history_bulk', 1], ['catalog/id_list', 2]], now = Date.now()) {
  checkApiError(payload);
  if (!object(payload) || !Number.isSafeInteger(payload.reset_time) || payload.reset_time <= 0 || !Array.isArray(payload.methods)) throw invalid();
  const resetAt = payload.reset_time * 1000;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(resetAt) || !Number.isFinite(new Date(resetAt).getTime()) ||
      resetAt < now - 60000 || resetAt > now + 26 * 60 * 60 * 1000) throw invalid();
  const methods = new Map();
  for (const entry of payload.methods) {
    if (!object(entry) || typeof entry.method !== 'string' || methods.has(entry.method) ||
        !Number.isSafeInteger(entry.usage) || entry.usage < 0 || !Number.isSafeInteger(entry.quota) || entry.quota < 0) throw invalid();
    methods.set(entry.method, entry);
  }
  for (const [method, requests] of required) {
    const entry = methods.get(method); if (!entry) throw invalid();
    if (entry.usage + requests > entry.quota) throw new CloudProviderError('UPSTREAM_RATE_LIMITED', Math.max(1000, payload.reset_time * 1000 - now));
  }
  return { resetTime: payload.reset_time };
}

export async function loadDailyCloudSnapshot({ apiKey, cacheDir, transport = fetch, now = Date.now, signal, wait,
  deadline = now() + 20 * 60 * 1000, onRetry = async () => {} } = {}) {
  if (typeof cacheDir !== 'string' || !cacheDir) throw new CloudProviderError('INVALID_CONFIGURATION');
  const fetchedAt = new Date(now()).toISOString(), date = fetchedAt.slice(0, 10), directory = join(cacheDir, date);
  const files = ['price-history.csv', 'ids-rebrickable.json', 'ids-set-number.json'];
  let cached, cacheRecovered = false;
  try { cached = JSON.parse(await boundedFile(join(directory, 'metadata.json'), 4096)); }
  catch (error) { if (error.code !== 'ENOENT') cacheRecovered = true; }
  if (cached) {
    try {
      if (![1, 2].includes(cached.schemaVersion) || cached.date !== date || typeof cached.fetchedAt !== 'string' || cached.fetchedAt.slice(0, 10) !== date || !Number.isFinite(Date.parse(cached.fetchedAt)) || Date.parse(cached.fetchedAt) > now() + 60000) throw invalid();
      if (cached.schemaVersion === 2 && (typeof cached.generation !== 'string' || !/^[a-f0-9]{16}$/.test(cached.generation))) throw invalid();
      const source = cached.schemaVersion === 2 ? join(directory, cached.generation) : directory;
      const [csv, rebrickable, setNumbers] = await Promise.all(files.map(file => boundedFile(join(source, file))));
      return { snapshot: buildCloudSnapshot({ csv, rebrickable: JSON.parse(rebrickable), setNumbers: JSON.parse(setNumbers), fetchedAt: cached.fetchedAt }), cacheHit: true, cacheRecovered: false };
    } catch { cacheRecovered = true; }
  }
  const options = { apiKey, transport, signal };
  const retryOptions = { now, signal, deadline, onRetry, ...(wait ? { wait } : {}) };
  const quota = async () => {
    const text = await retryCloudOperation(() => fetchCloudText('/user/quota', {}, { ...options, maxBytes: 2 * 1024 * 1024, timeoutMs: 15000 }), retryOptions);
    try { return JSON.parse(text); } catch { throw invalid(); }
  };
  // Recheck the official quota before every catalog attempt, including retries.
  const catalog = (path, params) => retryCloudOperation(async () => {
    requireCloudDownloadQuota(await quota(), [[path.slice(1), 1]], now());
    return fetchCloudText(path, params, options);
  }, retryOptions);
  requireCloudDownloadQuota(await quota(), undefined, now());
  const csv = await catalog('/catalog/price_history_bulk', { type: 'set' });
  const rebrickable = await catalog('/catalog/id_list', { type: 'Set', id_type: 'rebrickable_id' });
  const setNumbers = await catalog('/catalog/id_list', { type: 'Set', id_type: 'set_number' });
  let snapshot;
  try { snapshot = buildCloudSnapshot({ csv, rebrickable: JSON.parse(rebrickable), setNumbers: JSON.parse(setNumbers), fetchedAt }); }
  catch (error) { if (error instanceof CloudProviderError) throw error; throw invalid(); }
  // Write a complete new generation first. Only the final atomic metadata switch
  // exposes it, so an interrupted repair never mixes partially replaced files.
  const generation = randomBytes(8).toString('hex'), destination = join(directory, generation);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const [index, content] of [csv, rebrickable, setNumbers].entries()) await atomicFile(join(destination, files[index]), content);
  await atomicFile(join(directory, 'metadata.json'), JSON.stringify({ schemaVersion: 2, date, fetchedAt, generation }));
  return { snapshot, cacheHit: false, cacheRecovered };
}
