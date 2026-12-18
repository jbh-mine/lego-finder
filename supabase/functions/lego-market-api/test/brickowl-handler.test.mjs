import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createOwlHandler, createOwlRpc } from '../brickowl-handler.mjs';
const BASE = 'https://lkiyqjjihattcoykgpnn.supabase.co/functions/v1/lego-market-api';
const NOW = Date.parse('2026-12-18T06:00:00Z');
const TOKEN = 'synthetic-collector-token-for-owl-transport-only';
const LEASE = 'e86d569d-7f5a-462a-a1ad-03239f1e9450';
const metrics = () => ({ salesAverage6m: 100, salesMin6m: 80, salesMax6m: 120, salesAverage2y: 90,
  salesMin2y: 70, salesMax2y: 130, askingAverage: 110, askingMin: 90, askingMax: 125, askingLots: 2, askingUnits: 3 });
const publish = () => ({ leaseId: LEASE, setNum: '10294-1', boid: '123456', observedAt: new Date(NOW).toISOString(), summary: { new: metrics(), used: metrics() } });
const post = body => ({ method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function setup(options = {}) {
  const calls = [];
  const handler = createOwlHandler({ now: () => NOW, rpc: async (...args) => { calls.push(args); return { httpStatus: 200, body: { ok: true } }; }, ...options });
  return { calls, handler, async request(path, options = {}) {
    const response = await handler(new Request(BASE + path, options));
    return { response, body: response.status === 204 ? null : await response.json() };
  } };
}

test('public health allows only exact origin and never caches collector state', async () => {
  const app = setup();
  const result = await app.request('/v1/brickowl/health', { headers: { Origin: 'https://jbh-mine.github.io' } });
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get('Access-Control-Allow-Origin'), 'https://jbh-mine.github.io');
  assert.equal(result.response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(app.calls, [['health', {}, null]]);
  assert.equal((await app.request('/v1/brickowl/health', { headers: { Origin: 'https://jbh-mine.github.io.evil.invalid' } })).response.status, 403);
  assert.equal(app.calls.length, 1);
});
test('exact numeric variants and condition are forwarded independently of seven examples', async () => {
  const app = setup();
  await app.request('/v1/brickowl/market/10294?condition=used');
  await app.request('/v1/brickowl/market/10182-2');
  assert.deepEqual(app.calls, [['get', { setNum: '10294-1', condition: 'used' }, null], ['get', { setNum: '10182-2', condition: 'new' }, null]]);
  for (const prefix of ['', '/lego-market-api', '/functions/v1/lego-market-api']) {
    assert.equal((await app.handler(new Request('https://example.invalid' + prefix + '/v1/brickowl/health'))).status, 200);
  }
});
test('malformed IDs, unknown or repeated parameters and invalid conditions never reach SQL', async () => {
  const app = setup();
  for (const path of ['/market/123?condition=NEW', '/market/123?condition=', '/market/123?condition=new&condition=used',
    '/market/123?currency=KRW', '/market/123?url=https://evil.invalid', '/market/%ZZ', '/market/123%2fsecret', '/market/MOC-1',
    '/market/1234567890123-1', '/health?token=secret']) {
    assert.equal((await app.request('/v1/brickowl' + path)).response.status, 400, path);
  }
  assert.equal(app.calls.length, 0);
});
test('worker authentication reaches SQL as a SHA-256 digest only', async () => {
  const app = setup();
  assert.equal((await app.request('/v1/brickowl/collector/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).response.status, 401);
  await app.request('/v1/brickowl/collector/heartbeat', post({ providerConfigured: true }));
  await app.request('/v1/brickowl/collector/claim', post({}));
  const digest = createHash('sha256').update(TOKEN).digest('hex');
  assert.deepEqual(app.calls, [['heartbeat', { providerConfigured: true }, digest], ['claim', {}, digest]]);
  assert.ok(!JSON.stringify(app.calls).includes(TOKEN));
});
test('strict publish accepts only separate sales averages and asking metrics, without fabricated transactions', async () => {
  const app = setup(), body = publish();
  assert.equal((await app.request('/v1/brickowl/collector/publish', post(body))).response.status, 200);
  assert.deepEqual(app.calls[0].slice(0, 2), ['publish', body]);
  assert.equal((await app.request('/v1/brickowl/collector/failure', post({ leaseId: LEASE, setNum: '10294-1', errorCode: 'AMBIGUOUS_SET' }))).response.status, 200);
  for (const mutate of [b => b.summary.new.salesAverage6m = 0, b => b.summary.new.askingLots = -1,
    b => b.summary.new.salesMin6m = 130, b => b.summary.used.salesAverage2y = '100',
    b => b.summary.new.sampleCount = 10, b => b.summary.new.tradeDate = '2026-01-01',
    b => b.boid = '123456-1', b => b.setNum = '10294', b => b.observedAt = '2026-02-30T06:00:00Z',
    b => b.observedAt = new Date(NOW + 61000).toISOString(), b => b.observedAt = new Date(NOW - 300001).toISOString()]) {
    const invalid = publish(); mutate(invalid);
    assert.equal((await app.request('/v1/brickowl/collector/publish', post(invalid))).response.status, 400);
  }
  assert.equal(app.calls.length, 2);
});
test('missing data remains null, and extra worker fields or raw provider errors are rejected', async () => {
  const app = setup(), body = publish();
  body.summary.used = Object.fromEntries(Object.keys(body.summary.used).map(key => [key, null]));
  assert.equal((await app.request('/v1/brickowl/collector/publish', post(body))).response.status, 200);
  for (const [action, body] of [['heartbeat', { providerConfigured: 'true' }], ['claim', { sql: 'select secret' }],
    ['failure', { leaseId: LEASE, setNum: '10294-1', errorCode: 'PRIVATE-UPSTREAM-ERROR' }],
    ['failure', { leaseId: LEASE, setNum: '10294-1', errorCode: 'NOT_FOUND', message: TOKEN }]]) {
    assert.equal((await app.request('/v1/brickowl/collector/' + action, post(body))).response.status, 400);
  }
});
test('body limits, method restrictions, preflight validation and rate limits fail closed', async () => {
  const app = setup();
  assert.equal((await app.request('/v1/brickowl/health', { method: 'POST' })).response.status, 405);
  assert.equal((await app.request('/v1/brickowl/collector/claim', { ...post({}), headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'text/plain' } })).response.status, 415);
  assert.equal((await app.request('/v1/brickowl/collector/claim', post({ padding: 'x'.repeat(1048576) }))).response.status, 413);
  assert.equal((await app.request('/v1/brickowl/health', { method: 'OPTIONS', headers: { Origin: 'https://jbh-mine.github.io', 'Access-Control-Request-Method': 'DELETE' } })).response.status, 403);
  assert.equal((await app.request('/v1/brickowl/health', { method: 'OPTIONS', headers: { Origin: 'https://jbh-mine.github.io', 'Access-Control-Request-Headers': 'Cookie' } })).response.status, 403);
  assert.equal((await app.request('/v1/brickowl/health', { method: 'OPTIONS', headers: { Origin: 'https://jbh-mine.github.io', 'Access-Control-Request-Method': 'GET' } })).response.status, 204);
  const limited = setup();
  for (let i = 0; i < 60; i++) assert.equal((await limited.request('/v1/brickowl/health')).response.status, 200);
  const last = await limited.request('/v1/brickowl/health');
  assert.equal(last.response.status, 429); assert.equal(last.response.headers.get('Retry-After'), '60');
});
test('private storage errors never return raw exceptions and invalid RPC responses are rejected', async () => {
  for (const rpc of [async () => { throw new Error(TOKEN); }, async () => ({ httpStatus: 204, body: {} }), async () => null]) {
    const result = await setup({ rpc }).request('/v1/brickowl/health');
    assert.equal(result.response.status, 503); assert.equal(result.body.error.code, 'STORAGE_UNAVAILABLE');
    assert.ok(!JSON.stringify(result.body).includes(TOKEN));
  }
});
test('RPC transport invokes only service-only Brick Owl dispatch and bounds upstream response', async () => {
  const calls = [];
  const rpc = createOwlRpc({ url: 'https://example.supabase.co', serviceKey: 'synthetic-service-key', fetchImpl: async (...args) => {
    calls.push(args); return new Response(JSON.stringify({ httpStatus: 200, body: { ok: true } }));
  } });
  assert.deepEqual(await rpc('get', { setNum: '10294-1', condition: 'new' }), { httpStatus: 200, body: { ok: true } });
  assert.equal(calls[0][0], 'https://example.supabase.co/rest/v1/rpc/lego_brickowl_dispatch');
  assert.equal(calls[0][1].redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0][1].body), { p_action: 'get', p_payload: { setNum: '10294-1', condition: 'new' }, p_worker_digest: null });
  const bad = createOwlRpc({ url: 'https://example.supabase.co', serviceKey: 'synthetic-service-key', fetchImpl: async () => new Response('secret', { status: 500 }) });
  await assert.rejects(() => bad('health', {}), /transport failed/);
  assert.throws(() => createOwlRpc({ url: 'https://evil.invalid', serviceKey: 'synthetic-service-key' }));
});

test('publish preserves real provider values whose rounded average is just outside three-decimal extrema', async () => {
  const app = setup(), body = publish();
  Object.assign(body.summary.new, { salesAverage6m: 659.76, salesMin6m: 659.762, salesMax6m: 659.762 });
  Object.assign(body.summary.used, { salesAverage2y: 458.14, salesMin2y: 458.136, salesMax2y: 458.136 });
  assert.equal((await app.request('/v1/brickowl/collector/publish', post(body))).response.status, 200);
  assert.deepEqual(app.calls[0].slice(0, 2), ['publish', body]);
});

test('half-cent average rounding does not permit material mismatches or inverted extrema', async () => {
  const app = setup();
  for (const [average, minimum, maximum] of [['salesAverage6m', 'salesMin6m', 'salesMax6m'],
    ['salesAverage2y', 'salesMin2y', 'salesMax2y'], ['askingAverage', 'askingMin', 'askingMax']]) {
    for (const [value, min, max] of [[659.76, 659.766, 660], [458.14, 458, 458.134], [100, 100.001, 100]]) {
      const body = publish(); Object.assign(body.summary.new, { [average]: value, [minimum]: min, [maximum]: max });
      assert.equal((await app.request('/v1/brickowl/collector/publish', post(body))).response.status, 400);
    }
  }
  assert.equal(app.calls.length, 0);
  for (const [value, min, max] of [[659.76, 659.765, 660], [458.14, 458, 458.135]]) {
    const body = publish(); Object.assign(body.summary.new, { salesAverage6m: value, salesMin6m: min, salesMax6m: max });
    assert.equal((await app.request('/v1/brickowl/collector/publish', post(body))).response.status, 200);
  }
});
