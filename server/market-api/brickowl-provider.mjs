import { ApiError } from './config.mjs';

export const BRICKOWL_BASE = 'https://api.brickowl.com/v1';
export const BRICKOWL_USER_AGENT = 'LEGOFinder/1.0 (+https://jbh-mine.github.io/lego-finder/)';
export const BRICKOWL_PRICE_BASIS = 'rolling-6m-average';
const MAX_PRICE_GBP = 1_000_000_000;
// The API rounds some averages to two decimals while extrema retain three.
// Preserve source numbers; allow half a penny plus numeric epsilon for the
// average only. The ordering of minimum and maximum remains strict.
const AVERAGE_ROUNDING_TOLERANCE_GBP = 0.005 + 1e-9;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new ApiError('UPSTREAM_INVALID', 'Brick Owl returned an invalid response.');

function rejectApiError(payload) {
  if (!isObject(payload) || (!payload.error && !payload.error_code && payload.success !== false)) return;
  // Inspect an upstream message only to classify it. Never return it: it can echo a key.
  const message = [payload.error, payload.error_code, payload.message].map(value => typeof value === 'string' ? value : '').join(' ');
  if (/key|auth|permission|access.?denied|forbidden/i.test(message)) throw new ApiError('PROVIDER_AUTH', 'Brick Owl rejected API access.');
  if (/quota|rate|limit|too many/i.test(message)) throw new ApiError('UPSTREAM_RATE_LIMITED', 'Brick Owl temporarily limited requests.');
  throw invalid();
}

function price(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!['string', 'number'].includes(typeof value)) throw invalid();
  const text = String(value).trim();
  if (!text) return null;
  if (!/^\d+(?:\.\d{1,8})?$/.test(text)) throw invalid();
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_PRICE_GBP) throw invalid();
  return amount === 0 ? null : amount;
}

function count(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value))) throw invalid();
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > 2147483647) throw invalid();
  return result;
}

function statistics(payload, prefix, condition) {
  const result = {
    average: price(payload[prefix + '_average_' + condition]),
    min: price(payload[prefix + '_min_' + condition]),
    max: price(payload[prefix + '_max_' + condition]),
  };
  if ((result.min !== null && result.max !== null && result.min > result.max) ||
      (result.average !== null && result.min !== null && result.min - result.average > AVERAGE_ROUNDING_TOLERANCE_GBP) ||
      (result.average !== null && result.max !== null && result.average - result.max > AVERAGE_ROUNDING_TOLERANCE_GBP)) throw invalid();
  return result;
}

function canonicalBoid(boid, errorCode = 'INVALID_SET') {
  if (!['number', 'string'].includes(typeof boid) || (!/^\d{1,12}$/.test(String(boid)) || Number(boid) === 0)) {
    throw new ApiError(errorCode, 'A valid Brick Owl SET identifier is required.', errorCode === 'INVALID_SET' ? 400 : 503, 0);
  }
  return String(boid);
}

function conditionCode(condition) {
  if (condition === 'N' || condition === 'new') return 'N';
  if (condition === 'U' || condition === 'used') return 'U';
  throw new ApiError('INVALID_SCOPE', 'Use the New or Used Brick Owl price category.', 400, 0);
}

/**
 * Field names follow the real response published on Brick Owl's forum:
 * https://www.brickowl.com/forum/thread/17389
 * These are rolling sales summaries and current inventory asking summaries,
 * NOT dated transactions. The API supplies no sold-order count or sale dates.
 */
export function normalizePriceHistory(payload, { boid = null, condition = 'N' } = {}) {
  rejectApiError(payload);
  if (!isObject(payload)) throw invalid();
  const responseBoid = payload.boid === undefined ? null : canonicalBoid(payload.boid, 'UPSTREAM_SCOPE_MISMATCH');
  const requestedBoid = boid === null ? responseBoid : canonicalBoid(boid);
  if (responseBoid !== null && requestedBoid !== responseBoid) {
    throw new ApiError('UPSTREAM_SCOPE_MISMATCH', 'Brick Owl returned a different SET.');
  }
  if (payload.currency !== undefined && payload.currency !== 'GBP') throw new ApiError('UPSTREAM_SCOPE_MISMATCH', 'Brick Owl prices must be in GBP.');
  const selectedCondition = conditionCode(condition);
  const fields = ['new', 'used'].flatMap(kind => ['6months', '2year', 'current'].flatMap(prefix => ['average', 'min', 'max'].map(stat => prefix + '_' + stat + '_' + kind)));
  if (!fields.some(field => Object.hasOwn(payload, field))) throw invalid();
  const aggregates = Object.fromEntries(['new', 'used'].map(kind => [kind, {
    sixMonths: statistics(payload, '6months', kind),
    twoYears: statistics(payload, '2year', kind),
    asking: { ...statistics(payload, 'current', kind), lots: count(payload['current_total_lots_' + kind]), units: count(payload['current_total_amount_' + kind]) },
  }]));
  const selected = aggregates[selectedCondition === 'N' ? 'new' : 'used'];
  const six = selected.sixMonths;
  return {
    provider: 'brickowl', boid: requestedBoid, currency: 'GBP', condition: selectedCondition,
    sourceUrl: requestedBoid === null ? null : 'https://www.brickowl.com/boid/' + requestedBoid,
    status: six.average === null ? 'unavailable' : 'available',
    current: {
      value: six.average, basis: BRICKOWL_PRICE_BASIS, sampleCount: null,
      min: six.min, max: six.max, latestPrice: null, latestTradeAt: null,
      sixMonthAverage: six.average, twoYearAverage: selected.twoYears.average,
      lowestAskingPrice: selected.asking.min, askingLots: selected.asking.lots, askingUnits: selected.asking.units,
    },
    aggregates, trades: [],
    quality: { historyKind: 'daily-aggregate-observations', salesSampleCountKnown: false,
      tradeDatesKnown: false, historyComplete: false, subconditionKnown: false, windowMonths: 6,
      taxBasis: 'unknown', refreshPeriodHours: 24 },
  };
}

/**
 * Authenticated checks on 2026-12-18 confirmed the object/boids shape:
 * 10294-1 had no rebrickable_id match but one exact set_number match.
 * A flat array is also handled explicitly; other shapes fail closed.
 * https://github.com/brick-directory/afol-skills/blob/main/skills/brickowl/references/openapi/brickowl.yaml
 */
export function normalizeSetMapping(payload, setNum) {
  rejectApiError(payload);
  const rows = Array.isArray(payload) ? payload : isObject(payload) && Array.isArray(payload.boids) ? payload.boids : null;
  if (!rows) throw invalid();
  const boids = [...new Set(rows.map(row => canonicalBoid(row, 'UPSTREAM_INVALID')))];
  if (!boids.length) throw new ApiError('NOT_FOUND', 'Brick Owl has no matching SET mapping.', 404, 86400);
  if (boids.length !== 1) throw new ApiError('AMBIGUOUS_SET', 'Brick Owl returned more than one matching SET.', 503, 86400);
  return { setNum, boid: boids[0], sourceUrl: 'https://www.brickowl.com/boid/' + boids[0] };
}

export class BrickOwlProvider {
  #apiKey;
  #transport;
  #timeoutMs;
  #maxBytes;
  #now;

  constructor({ apiKey = '', timeoutMs = 10000, maxBytes = 1_000_000 } = {}, { transport = fetch, now = Date.now } = {}) {
    if (typeof apiKey !== 'string' || (apiKey && !/^[A-Za-z0-9._~+/=-]{1,1024}$/.test(apiKey))) {
      throw new ApiError('NOT_CONFIGURED', 'Brick Owl API authentication is not configured.');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 30000 ||
        !Number.isInteger(maxBytes) || maxBytes < 128 || maxBytes > 5_000_000 || typeof transport !== 'function' || typeof now !== 'function') {
      throw new TypeError('Invalid Brick Owl provider configuration.');
    }
    this.#apiKey = apiKey; this.#transport = transport; this.#timeoutMs = timeoutMs; this.#maxBytes = maxBytes; this.#now = now;
  }

  get configured() { return Boolean(this.#apiKey); }

  async #get(path, params, { signal } = {}) {
    const cancelled = () => new DOMException('The Brick Owl request was aborted.', 'AbortError');
    if (signal?.aborted) throw cancelled();
    if (!this.#apiKey) throw new ApiError('NOT_CONFIGURED', 'Brick Owl API authentication is not configured.');
    const url = new URL(BRICKOWL_BASE + path);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    const controller = new AbortController();
    let timer, rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => { controller.abort(); rejectAbort(cancelled()); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new ApiError('UPSTREAM_UNAVAILABLE', 'Brick Owl request failed or timed out.')); }, this.#timeoutMs);
    });
    const read = async () => {
      let response;
      try {
        response = await this.#transport(url.href, { method: 'GET', redirect: 'error', signal: controller.signal,
          headers: { Authorization: 'Bearer ' + this.#apiKey, Accept: 'application/json', 'User-Agent': BRICKOWL_USER_AGENT } });
      } catch {
        if (signal?.aborted) throw cancelled();
        throw new ApiError('UPSTREAM_UNAVAILABLE', 'Brick Owl request failed or timed out.');
      }
      if (response.status === 401 || response.status === 403) throw new ApiError('PROVIDER_AUTH', 'Brick Owl rejected API access.');
      if (response.status === 404) throw new ApiError('NOT_FOUND', 'Brick Owl has no matching SET.', 404, 86400);
      if (response.status === 429) throw new ApiError('UPSTREAM_RATE_LIMITED', 'Brick Owl temporarily limited requests.');
      if (!response.ok || response.redirected) throw new ApiError('UPSTREAM_UNAVAILABLE', 'Brick Owl returned an HTTP error.');
      if (response.url && new URL(response.url).origin !== new URL(BRICKOWL_BASE).origin) throw invalid();
      const length = response.headers?.get('content-length');
      if (length !== null && length !== undefined && (!/^\d+$/.test(length) || Number(length) > this.#maxBytes)) {
        controller.abort(); throw invalid();
      }
      let payload;
      try {
        const reader = response.body?.getReader();
        if (!reader) throw invalid();
        const chunks = [];
        let bytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > this.#maxBytes) { controller.abort(); await reader.cancel().catch(() => {}); throw invalid(); }
          chunks.push(value);
        }
        const body = new Uint8Array(bytes);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
        payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      } catch { throw invalid(); }
      rejectApiError(payload);
      return payload;
    };
    try { return await Promise.race([read(), deadline, aborted]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }

  async resolveSet(setNum, options = {}) {
    if (typeof setNum !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,32}-[1-9]\d{0,5}$/.test(setNum)) {
      throw new ApiError('INVALID_SET', 'An exact catalog set number including its variant is required.', 400, 0);
    }
    // Never strip the variant or fall back to a fuzzy/name lookup.
    const payload = await this.#get('/catalog/id_lookup', { type: 'Set', id_type: 'rebrickable_id', id: setNum }, options);
    try { return normalizeSetMapping(payload, setNum); }
    catch (error) {
      // Only a valid empty mapping may try the other exact identifier.
      // HTTP errors, malformed responses and ambiguity must fail closed.
      if (error.code !== 'NOT_FOUND') throw error;
    }
    const exactSet = await this.#get('/catalog/id_lookup', { type: 'Set', id_type: 'set_number', id: setNum }, options);
    return normalizeSetMapping(exactSet, setNum);
  }

  async getPriceHistory(boid, options = {}) {
    const id = canonicalBoid(boid), condition = conditionCode(options.condition ?? 'N');
    const payload = await this.#get('/catalog/price_history', { boid: id }, options);
    const result = normalizePriceHistory(payload, { boid: id, condition });
    const timestamp = this.#now();
    if (!Number.isFinite(timestamp)) throw new TypeError('Invalid Brick Owl retrieval time.');
    return { ...result, retrievedAt: new Date(timestamp).toISOString() };
  }
}

export function createBrickOwlProvider(config, dependencies) { return new BrickOwlProvider(config, dependencies); }
