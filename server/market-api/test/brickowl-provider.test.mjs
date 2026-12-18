import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrickOwlProvider, normalizePriceHistory, normalizeSetMapping, BRICKOWL_BASE, BRICKOWL_USER_AGENT } from '../brickowl-provider.mjs';

// Synthetic numbers; field names follow the complete API response posted at
// https://www.brickowl.com/forum/thread/17389 . Never publish these as prices.
const fixture = () => ({
  '6months_average_new': '80.25', '6months_min_new': '70', '6months_max_new': '95',
  '6months_average_used': '50', '6months_min_used': '40', '6months_max_used': '65',
  '2year_average_new': '75', '2year_min_new': '60', '2year_max_new': '100',
  '2year_average_used': '45', '2year_min_used': '30', '2year_max_used': '65',
  current_average_new: '105', current_min_new: '99', current_max_new: '120',
  current_average_used: '55', current_min_used: '49', current_max_used: '75',
  current_total_lots_new: '4', current_total_amount_new: '8',
  current_total_lots_used: '6', current_total_amount_used: '13',
});
const json = (data, init) => new Response(JSON.stringify(data), init);
const key = 'test-only-api-secret';
const make = transport => createBrickOwlProvider({ apiKey: key }, { transport, now: () => Date.parse('2026-12-18T05:00:00Z') });
const hasCode = code => error => error.code === code && !error.message.includes(key);

test('normalization separates six-month sales, two-year sales and live asking prices in both categories', () => {
  const result = normalizePriceHistory(fixture(), { boid: '123456', condition: 'N' });
  assert.equal(result.provider, 'brickowl'); assert.equal(result.currency, 'GBP');
  assert.equal(result.status, 'available');
  assert.deepEqual(result.aggregates.new.sixMonths, { average: 80.25, min: 70, max: 95 });
  assert.deepEqual(result.aggregates.used.twoYears, { average: 45, min: 30, max: 65 });
  assert.deepEqual(result.aggregates.new.asking, { average: 105, min: 99, max: 120, lots: 4, units: 8 });
  assert.equal(result.current.value, 80.25); assert.equal(result.current.lowestAskingPrice, 99);
  assert.equal(result.current.sampleCount, null); assert.equal(result.current.latestTradeAt, null);
  assert.equal(result.current.latestPrice, null); assert.deepEqual(result.trades, []);
  assert.equal(result.quality.salesSampleCountKnown, false);
  assert.equal(result.quality.taxBasis, 'unknown');
  assert.equal(result.sourceUrl, 'https://www.brickowl.com/boid/123456');
  assert.equal(normalizePriceHistory(fixture(), { condition: 'U' }).current.value, 50);
});

test('missing or zero sales prices stay unavailable even when stock asking prices exist', () => {
  const data = fixture();
  data['6months_average_new'] = '0'; data['6months_min_new'] = ''; data['6months_max_new'] = null;
  data.current_total_lots_new = '0';
  const result = normalizePriceHistory(data);
  assert.equal(result.status, 'unavailable'); assert.equal(result.current.value, null);
  assert.equal(result.current.min, null); assert.equal(result.current.max, null);
  assert.equal(result.current.lowestAskingPrice, 99); assert.equal(result.current.askingLots, 0);
  assert.equal(result.current.sampleCount, null);
});

test('malformed statistics, inconsistent ranges and different currency fail closed', () => {
  for (const value of ['-1', '1e6', 'NaN', true, {}, 1_000_000_001, '0.123456789']) {
    assert.throws(() => normalizePriceHistory({ ...fixture(), '6months_average_new': value }), hasCode('UPSTREAM_INVALID'));
  }
  assert.throws(() => normalizePriceHistory({ ...fixture(), '6months_min_new': '90' }), hasCode('UPSTREAM_INVALID'));
  assert.throws(() => normalizePriceHistory({ ...fixture(), current_total_lots_new: '1.5' }), hasCode('UPSTREAM_INVALID'));
  assert.throws(() => normalizePriceHistory({ ...fixture(), currency: 'KRW' }), hasCode('UPSTREAM_SCOPE_MISMATCH'));
  assert.throws(() => normalizePriceHistory({ ...fixture(), boid: '234567' }, { boid: '123456' }), hasCode('UPSTREAM_SCOPE_MISMATCH'));
  for (const payload of [null, [], {}, { unexpected: 'text' }]) assert.throws(() => normalizePriceHistory(payload), hasCode('UPSTREAM_INVALID'));
});

test('exact lookup preserves variant, fixes Set/Rebrickable filters, and puts secrets only in the bearer header', async () => {
  let call;
  const provider = make(async (url, init) => { call = { url: new URL(url), init }; return json({ boids: ['123456'] }); });
  const result = await provider.resolveSet('75192-2');
  assert.deepEqual(result, { setNum: '75192-2', boid: '123456', sourceUrl: 'https://www.brickowl.com/boid/123456' });
  assert.equal(call.url.origin + call.url.pathname, BRICKOWL_BASE + '/catalog/id_lookup');
  assert.equal(call.url.searchParams.get('id'), '75192-2');
  assert.equal(call.url.searchParams.get('type'), 'Set');
  assert.equal(call.url.searchParams.get('id_type'), 'rebrickable_id');
  assert.equal(call.url.searchParams.has('key'), false); assert.equal(call.url.href.includes(key), false);
  assert.equal(call.init.redirect, 'error');
  assert.equal(call.init.headers.Authorization, 'Bearer ' + key);
  assert.equal(call.init.headers['User-Agent'], BRICKOWL_USER_AGENT);
  assert.equal(JSON.stringify(provider).includes(key), false);
});

test('one price request returns all condition summaries, with retrieval time but no manufactured sale time', async () => {
  let calls = 0;
  const provider = make(async (url, init) => {
    calls++; const target = new URL(url);
    assert.equal(target.pathname, '/v1/catalog/price_history');
    assert.equal(target.searchParams.get('boid'), '123456');
    assert.equal(target.searchParams.has('key'), false);
    assert.equal(init.headers.Authorization, 'Bearer ' + key);
    return json(fixture());
  });
  const result = await provider.getPriceHistory('123456', { condition: 'U' });
  assert.equal(calls, 1); assert.equal(result.current.value, 50);
  assert.equal(result.aggregates.new.sixMonths.average, 80.25);
  assert.equal(result.retrievedAt, '2026-12-18T05:00:00.000Z');
  assert.equal(result.current.latestTradeAt, null); assert.deepEqual(result.trades, []);
});

test('mapping rejects ambiguity, empty matches, colored BOIDs and unsupported response shapes', () => {
  assert.deepEqual(normalizeSetMapping(['123456', 123456], '1-1').boid, '123456');
  assert.throws(() => normalizeSetMapping({ boids: ['123456', '234567'] }, '1-1'), hasCode('AMBIGUOUS_SET'));
  assert.throws(() => normalizeSetMapping([], '1-1'), hasCode('NOT_FOUND'));
  for (const payload of [{ boid: '123456' }, { results: ['123456'] }, ['123456-1'], [{ boid: '123456' }], [true], [null]]) {
    assert.throws(() => normalizeSetMapping(payload, '1-1'), hasCode('UPSTREAM_INVALID'));
  }
});

test('invalid set, BOID, condition or missing key is rejected before any network request', async () => {
  let calls = 0; const provider = make(async () => { calls++; return json(fixture()); });
  for (const id of ['75192', '75192-1?key=x', '../75192-1', '75192-0', 'https://example.com']) {
    await assert.rejects(provider.resolveSet(id), hasCode('INVALID_SET'));
  }
  await assert.rejects(provider.getPriceHistory('123456?url=evil'), hasCode('INVALID_SET'));
  await assert.rejects(provider.getPriceHistory('123456', { condition: 'sealed' }), hasCode('INVALID_SCOPE'));
  const empty = createBrickOwlProvider({}, { transport: async () => { calls++; } });
  assert.equal(empty.configured, false);
  await assert.rejects(empty.getPriceHistory('123456'), hasCode('NOT_CONFIGURED'));
  assert.equal(calls, 0);
  assert.throws(() => createBrickOwlProvider({ apiKey: 'secret\r\nInjected: yes' }), hasCode('NOT_CONFIGURED'));
});

test('HTTP authentication, quota and provider failures are distinct and do not echo response bodies', async () => {
  for (const [status, code] of [[401, 'PROVIDER_AUTH'], [403, 'PROVIDER_AUTH'], [404, 'NOT_FOUND'], [429, 'UPSTREAM_RATE_LIMITED'], [500, 'UPSTREAM_UNAVAILABLE'], [302, 'UPSTREAM_UNAVAILABLE']]) {
    await assert.rejects(make(async () => new Response(key, { status })).getPriceHistory('123456'), hasCode(code));
  }
  await assert.rejects(make(async () => { throw new Error(key); }).getPriceHistory('123456'), hasCode('UPSTREAM_UNAVAILABLE'));
  await assert.rejects(make(async () => json({ error: 'Invalid API key ' + key })).getPriceHistory('123456'), hasCode('PROVIDER_AUTH'));
  await assert.rejects(make(async () => json({ error: 'Quota reached ' + key })).getPriceHistory('123456'), hasCode('UPSTREAM_RATE_LIMITED'));
});

test('malformed or oversized response bodies are bounded, including declared and streamed byte size', async () => {
  await assert.rejects(make(async () => new Response('not json ' + key)).getPriceHistory('123456'), hasCode('UPSTREAM_INVALID'));
  const declared = createBrickOwlProvider({ apiKey: key, maxBytes: 128 }, { transport: async () => new Response('{}', { headers: { 'content-length': '129' } }) });
  await assert.rejects(declared.getPriceHistory('123456'), hasCode('UPSTREAM_INVALID'));
  let signal;
  const streamed = createBrickOwlProvider({ apiKey: key, maxBytes: 128 }, { transport: async (url, init) => { signal = init.signal; return new Response('x'.repeat(129)); } });
  await assert.rejects(streamed.getPriceHistory('123456'), hasCode('UPSTREAM_INVALID'));
  assert.equal(signal.aborted, true);
  await assert.rejects(make(async () => new Response(Uint8Array.of(0xff))).getPriceHistory('123456'), hasCode('UPSTREAM_INVALID'));
});

test('the deadline aborts stalled headers and stalled body reads', async () => {
  let signal;
  const stalledHeaders = createBrickOwlProvider({ apiKey: key, timeoutMs: 15 }, { transport: (url, init) => { signal = init.signal; return new Promise(() => {}); } });
  await assert.rejects(stalledHeaders.getPriceHistory('123456'), hasCode('UPSTREAM_UNAVAILABLE'));
  assert.equal(signal.aborted, true);
  const stalledBody = createBrickOwlProvider({ apiKey: key, timeoutMs: 15 }, { transport: async (url, init) => {
    signal = init.signal; return new Response(new ReadableStream({ start() {} }));
  } });
  await assert.rejects(stalledBody.getPriceHistory('123456'), hasCode('UPSTREAM_UNAVAILABLE'));
  assert.equal(signal.aborted, true);
});

test('an external abort prevents a request or interrupts lookup and price bodies immediately, without echoing its reason', async () => {
  const already = new AbortController(); already.abort(new Error(key));
  let calls = 0;
  const provider = make(async () => { calls++; return json(fixture()); });
  const isAbort = error => error.name === 'AbortError' && !error.message.includes(key);
  await assert.rejects(provider.getPriceHistory('123456', { signal: already.signal }), isAbort);
  await assert.rejects(provider.resolveSet('75192-1', { signal: already.signal }), isAbort);
  assert.equal(calls, 0);

  const lookupCancel = new AbortController(); let requestSignal;
  const pendingLookup = createBrickOwlProvider({ apiKey: key }, { transport: (url, init) => { requestSignal = init.signal; return new Promise(() => {}); } });
  const lookup = pendingLookup.resolveSet('75192-1', { signal: lookupCancel.signal });
  lookupCancel.abort(new Error(key));
  await assert.rejects(lookup, isAbort);
  assert.equal(requestSignal.aborted, true);

  const bodyCancel = new AbortController();
  const body = createBrickOwlProvider({ apiKey: key }, { transport: async (url, init) => {
    requestSignal = init.signal; return new Response(new ReadableStream({ start() {} }));
  } });
  const pending = body.getPriceHistory('123456', { signal: bodyCancel.signal });
  await new Promise(setImmediate);
  bodyCancel.abort(new Error(key));
  await assert.rejects(pending, isAbort);
  assert.equal(requestSignal.aborted, true);
});

test('external abort listeners are removed after a completed request; twelve-digit BOIDs keep leading zeros', async () => {
  const cancel = new AbortController(); let requestSignal;
  const provider = make(async (url, init) => { requestSignal = init.signal; return json(fixture()); });
  const result = await provider.getPriceHistory('000000123456', { signal: cancel.signal });
  cancel.abort();
  assert.equal(requestSignal.aborted, false);
  assert.equal(result.boid, '000000123456');
  await assert.rejects(provider.getPriceHistory('1234567890123'), hasCode('INVALID_SET'));
  await assert.rejects(provider.getPriceHistory('000'), hasCode('INVALID_SET'));
});


test('authenticated response rounding preserves source extrema and does not manufacture trades', () => {
  const payload = {
    boid: '925240', currency: 'GBP',
    '6months_average_new': '659.76', '6months_min_new': '659.762', '6months_max_new': '659.762',
    '2year_average_used': '458.14', '2year_min_used': '458.136', '2year_max_used': '458.136',
  };
  const result = normalizePriceHistory(payload, { boid: '925240', condition: 'N' });
  assert.equal(result.current.value, 659.76);
  assert.deepEqual(result.aggregates.new.sixMonths, { average: 659.76, min: 659.762, max: 659.762 });
  assert.deepEqual(result.aggregates.used.twoYears, { average: 458.14, min: 458.136, max: 458.136 });
  assert.equal(result.current.sampleCount, null);
  assert.deepEqual(result.trades, []);
});

test('average rounding tolerates at most half a penny and minimum remains below maximum', () => {
  assert.equal(normalizePriceHistory({ ...fixture(), '6months_min_new': '80.255' }).current.min, 80.255);
  assert.equal(normalizePriceHistory({ ...fixture(), '6months_max_new': '80.245' }).current.max, 80.245);
  for (const changed of [
    { '6months_min_new': '80.25501' },
    { '6months_max_new': '80.24499' },
    { '6months_min_new': '80.25', '6months_max_new': '80.249' },
  ]) assert.throws(() => normalizePriceHistory({ ...fixture(), ...changed }), hasCode('UPSTREAM_INVALID'));
});

test('empty Rebrickable mapping tries the exact set number without stripping its variant', async () => {
  const calls = [];
  const provider = make(async (url, init) => {
    calls.push({ url: new URL(url), init });
    return json(calls.length === 1 ? { boids: [] } : { boids: ['925240'] });
  });
  const result = await provider.resolveSet('10294-1');
  assert.deepEqual(result, { setNum: '10294-1', boid: '925240', sourceUrl: 'https://www.brickowl.com/boid/925240' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.url.searchParams.get('id_type')), ['rebrickable_id', 'set_number']);
  for (const call of calls) {
    assert.equal(call.url.origin + call.url.pathname, BRICKOWL_BASE + '/catalog/id_lookup');
    assert.equal(call.url.searchParams.get('id'), '10294-1');
    assert.equal(call.url.searchParams.get('type'), 'Set');
    assert.equal(call.url.searchParams.has('key'), false);
    assert.equal(call.url.href.includes(key), false);
    assert.equal(call.init.headers.Authorization, 'Bearer ' + key);
  }
});

test('the exact fallback remains bounded and rejects absent or ambiguous results', async () => {
  for (const [payload, code] of [[{ boids: [] }, 'NOT_FOUND'], [{ boids: ['123456', '234567'] }, 'AMBIGUOUS_SET']]) {
    let calls = 0;
    const provider = make(async url => {
      const target = new URL(url);
      assert.equal(target.searchParams.get('id'), '75192-2');
      calls++;
      return json(calls === 1 ? { boids: [] } : payload);
    });
    await assert.rejects(provider.resolveSet('75192-2'), hasCode(code));
    assert.equal(calls, 2);
  }
});

test('malformed, ambiguous, authentication and HTTP failures never trigger set-number fallback', async () => {
  const cases = [
    [() => json({ boid: '123456' }), 'UPSTREAM_INVALID'],
    [() => json({ boids: ['123456', '234567'] }), 'AMBIGUOUS_SET'],
    [() => json({ error: 'Invalid API key ' + key }), 'PROVIDER_AUTH'],
    [() => new Response('', { status: 401 }), 'PROVIDER_AUTH'],
    [() => new Response('', { status: 404 }), 'NOT_FOUND'],
  ];
  for (const [response, code] of cases) {
    let calls = 0;
    const provider = make(async () => { calls++; return response(); });
    await assert.rejects(provider.resolveSet('10294-1'), hasCode(code));
    assert.equal(calls, 1);
  }
});
