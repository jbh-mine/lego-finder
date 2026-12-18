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

test('heartbeat accepts legacy and explicit collector modes but never arbitrary host metadata', async () => {
  const app = setup();
  for (const body of [{ providerConfigured: true }, { providerConfigured: true, mode: 'pc' }, { providerConfigured: true, mode: 'github-actions' }]) {
    assert.equal((await app.request('/v1/brickowl/collector/heartbeat', post(body))).response.status, 200);
    assert.deepEqual(app.calls.at(-1), ['heartbeat', body, createHash('sha256').update(TOKEN).digest('hex')]);
  }
  for (const body of [{ providerConfigured: true, mode: 'untrusted-host' }, { providerConfigured: true, mode: null },
    { providerConfigured: true, mode: 'github-actions', token: TOKEN }]) {
    assert.equal((await app.request('/v1/brickowl/collector/heartbeat', post(body))).response.status, 400);
  }
  assert.equal(app.calls.length, 3);
});

test('authenticated batch claim maps the route to SQL and bounds exact returned jobs', async () => {
  const calls = [], jobs = [{ leaseId: LEASE, setNum: '10294-1', boid: null }];
  const app = setup({ rpc: async (...args) => { calls.push(args); return { httpStatus: 200, body: { jobs } }; } });
  const unauthorized = await app.request('/v1/brickowl/collector/claim-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauthorized.response.status, 401);
  assert.equal(calls.length, 0);
  const result = await app.request('/v1/brickowl/collector/claim-batch', post({}));
  assert.equal(result.response.status, 200); assert.deepEqual(result.body, { jobs });
  assert.deepEqual(calls, [['claim_batch', {}, createHash('sha256').update(TOKEN).digest('hex')]]);
  assert.equal((await app.request('/v1/brickowl/collector/claim-batch', post({ limit: 10000 }))).response.status, 400);
  assert.equal(calls.length, 1);
});

test('batch publication accepts up to 100 validated snapshots or safe failures with private authentication', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...publish(), leaseId: 'e86d569d-7f5a-462a-a1ad-' + String(i).padStart(12, '0'), setNum: (10000 + i) + '-1' }));
  items[99] = { leaseId: items[99].leaseId, setNum: items[99].setNum, errorCode: 'NOT_FOUND' };
  const results = items.map(item => ({ setNum: item.setNum, ok: true })), calls = [];
  const app = setup({ rpc: async (...args) => { calls.push(args); return { httpStatus: 200, body: { ok: true, results } }; } });
  const result = await app.request('/v1/brickowl/collector/publish-batch', post({ items }));
  assert.equal(result.response.status, 200); assert.deepEqual(result.body.results, results);
  assert.deepEqual(calls, [['publish_batch', { items }, createHash('sha256').update(TOKEN).digest('hex')]]);
  assert.ok(!JSON.stringify(calls).includes(TOKEN));
});

test('an invalid or duplicate batch item rejects the entire request before any SQL work', async () => {
  const app = setup(), second = () => ({ ...publish(), leaseId: 'e86d569d-7f5a-462a-a1ad-03239f1e9451', setNum: '75192-1' });
  const invalidTime = second(); invalidTime.observedAt = new Date(NOW - 300001).toISOString();
  const invalidPrice = second(); invalidPrice.summary.new.salesAverage6m = 0;
  const invalidFailure = { leaseId: second().leaseId, setNum: second().setNum, errorCode: TOKEN };
  const invalidBodies = [{}, { items: [] }, { items: null }, { items: [null] }, { items: [[]] },
    { items: [publish()], unsafe: true }, { items: [publish(), { ...second(), setNum: '10294-1' }] },
    { items: [publish(), { ...second(), leaseId: LEASE.toUpperCase() }] }, { items: [publish(), invalidTime] },
    { items: [publish(), invalidPrice] }, { items: [publish(), invalidFailure] },
    { items: [publish(), { ...second(), summary: null }] }, { items: Array.from({ length: 101 }, publish) }];
  for (const body of invalidBodies) {
    assert.equal((await app.request('/v1/brickowl/collector/publish-batch', post(body))).response.status, 400);
  }
  assert.equal(app.calls.length, 0);
  assert.equal((await app.request('/v1/brickowl/collector/publish-batch', {
    ...post({ items: [publish()] }), headers: { ...post({}).headers, 'Content-Length': '1048577' },
  })).response.status, 413);
  assert.equal((await app.request('/v1/brickowl/collector/publish-batch', post({ items: [], padding: 'x'.repeat(1048576) }))).response.status, 413);
  assert.equal(app.calls.length, 0);
});

test('invalid batch acknowledgments are not reported as collection success', async () => {
  for (const body of [{ jobs: Array.from({ length: 101 }, () => ({ leaseId: LEASE, setNum: '10294-1', boid: null })) },
    { jobs: [{ leaseId: LEASE, setNum: '10294-1', boid: '123-1' }] },
    { jobs: [{ leaseId: LEASE, setNum: '10294-1', boid: null }, { leaseId: LEASE, setNum: '75192-1', boid: null }] }]) {
    const app = setup({ rpc: async () => ({ httpStatus: 200, body }) });
    assert.equal((await app.request('/v1/brickowl/collector/claim-batch', post({}))).response.status, 503);
  }
  for (const results of [[], [{ setNum: '75192-1', ok: true }], [{ setNum: '10294-1', ok: false, errorCode: TOKEN }],
    [{ setNum: '10294-1', ok: true, errorCode: 'LEASE_EXPIRED' }]]) {
    const app = setup({ rpc: async () => ({ httpStatus: 200, body: { ok: true, results } }) });
    const result = await app.request('/v1/brickowl/collector/publish-batch', post({ items: [publish()] }));
    assert.equal(result.response.status, 503); assert.ok(!JSON.stringify(result.body).includes(TOKEN));
  }
  const app = setup({ rpc: async () => ({ httpStatus: 200, body: { ok: true, results: [{ setNum: '10294-1', ok: false, errorCode: 'LEASE_EXPIRED' }] } }) });
  assert.equal((await app.request('/v1/brickowl/collector/publish-batch', post({ items: [publish()] }))).response.status, 200);
});

test('public cloud collection metadata is optional for rollout and validated when supplied', async () => {
  const collection = { trackedProducts: 77, dueProducts: 26, productLimit: null, refreshHours: 24, scheduleMinutes: 60 };
  const resultBody = { collector: { mode: 'github-actions' }, collection };
  const app = setup({ rpc: async () => ({ httpStatus: 200, body: resultBody }) });
  const result = await app.request('/v1/brickowl/health');
  assert.equal(result.response.status, 200); assert.deepEqual(result.body, resultBody);
  for (const body of [{ ...resultBody, collector: { mode: 'secret-host' } }, { ...resultBody, collection: { ...collection, dueProducts: 78 } },
    { ...resultBody, collection: { ...collection, trackedProducts: -1 } }, { ...resultBody, collection: { ...collection, productLimit: 50 } },
    { ...resultBody, collection: { ...collection, scheduleMinutes: '60' } }, { ...resultBody, collection: null }]) {
    const invalid = setup({ rpc: async () => ({ httpStatus: 200, body }) });
    assert.equal((await invalid.request('/v1/brickowl/health')).response.status, 503);
  }
  assert.equal((await setup().request('/v1/brickowl/health')).response.status, 200);
});

function storageCapacity(overrides = {}) {
  return { mode: 'normal', databaseBytes: 13000000, databaseBudgetBytes: 400000000, legoBytes: 200000,
    legoBudgetBytes: 128000000, dailyRows: 1, dailyRowLimit: 100000, monthlyRows: 1, monthlyRowLimit: 500000,
    dailyRetentionDays: 45, monthlyRetentionMonths: 36, historyWritesPaused: false, lastMaintenanceAt: new Date(NOW).toISOString(), ...overrides };
}
function monthlyPublicBody() {
  return { schemaVersion: 1, provider: 'brickowl', query: { setNum: '10294-1', condition: 'new', currency: 'GBP' }, observedAt: new Date(NOW).toISOString(),
    history: [{ date: '2026-12-18', observedAt: new Date(NOW).toISOString(), value: 100, basis: 'rolling-6m-sales-average', source: 'Brick Owl', currency: 'GBP', condition: 'new' }],
    monthlyHistory: [{ month: '2026-12', value: 95, observedDays: 2, firstObservedAt: '2026-12-01T06:00:00Z', lastObservedAt: new Date(NOW).toISOString(),
      basis: 'monthly-median-of-rolling-6m-sales-average', source: 'Brick Owl', currency: 'GBP', condition: 'new' }], capacity: storageCapacity() };
}

test('public storage metadata and authoritative month-to-date summaries preserve actual provenance', async () => {
  for (const [mode, historyWritesPaused] of [['normal', false], ['compact', false], ['latest-only', true]]) {
    const body = monthlyPublicBody(); body.capacity = storageCapacity({ mode, historyWritesPaused });
    const app = setup({ rpc: async () => ({ httpStatus: 200, body }) });
    const result = await app.request('/v1/brickowl/market/10294-1');
    assert.equal(result.response.status, 200); assert.deepEqual(result.body, body);
  }
});

test('invalid storage budgets, modes and monthly data fail closed at the RPC response boundary', async () => {
  const changes = [
    body => body.capacity.databaseBytes = -1,
    body => body.capacity.databaseBudgetBytes = 0,
    body => body.capacity.mode = 'unlimited',
    body => body.capacity.historyWritesPaused = true,
    body => body.capacity.collectorToken = TOKEN,
    body => body.monthlyHistory[0].source = 'BrickLink',
    body => body.monthlyHistory[0].currency = 'KRW',
    body => body.monthlyHistory[0].condition = 'used',
    body => body.monthlyHistory[0].observedDays = 32,
    body => body.monthlyHistory[0].firstObservedAt = new Date(NOW + 1000).toISOString(),
    body => body.monthlyHistory[0].lastObservedAt = '2026-12-17T06:00:00Z',
    body => body.monthlyHistory.push({ ...body.monthlyHistory[0] }),
    body => { body.monthlyHistory[0].observedDays = 1; body.monthlyHistory[0].firstObservedAt = new Date(NOW).toISOString(); },
  ];
  for (const change of changes) {
    const body = monthlyPublicBody(); change(body);
    const result = await setup({ rpc: async () => ({ httpStatus: 200, body }) }).request('/v1/brickowl/market/10294-1');
    assert.equal(result.response.status, 503); assert.equal(result.body.error.code, 'STORAGE_UNAVAILABLE');
    assert.equal(JSON.stringify(result.body).includes(TOKEN), false);
  }
});

test('monthly evidence and capacity metadata remain optional for existing clients and health', async () => {
  const body = { ok: true, storage: 'supabase', capacity: storageCapacity({ databaseBudgetBytes: 100000000, legoBudgetBytes: 5000000 }) };
  const result = await setup({ rpc: async () => ({ httpStatus: 200, body }) }).request('/v1/brickowl/health');
  assert.equal(result.response.status, 200); assert.deepEqual(result.body, body);
  const previous = await setup().request('/v1/brickowl/health'); assert.equal(previous.response.status, 200);
});
function operationalState(overrides = {}) {
  return { state: 'succeeded', lastAttemptAt: new Date(NOW - 60000).toISOString(), lastSuccessAt: new Date(NOW - 30000).toISOString(),
    lastErrorAt: null, lastErrorCode: null, consecutiveFailures: 0, nextRetryAt: null, ...overrides };
}
const operationalBody = () => ({ collector: operationalState(), maintenance: operationalState() });

test('operation lifecycle authenticates the existing collector token and forwards exact safe events', async () => {
  const calls = [], app = setup({ rpc: async (...args) => { calls.push(args); return { httpStatus: 200, body: { ok: true } }; } });
  const common = { name: 'collector', runId: 'github-123_1', attempt: 1 };
  assert.equal((await app.request('/v1/brickowl/collector/operation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...common, event: 'start' }) })).response.status, 401);
  for (const body of [{ ...common, event: 'start' }, { ...common, event: 'success' },
    { ...common, event: 'failure', errorCode: 'UPSTREAM_UNAVAILABLE', retryAt: new Date(NOW + 1000).toISOString() }]) {
    const result = await app.request('/v1/brickowl/collector/operation', post(body)); assert.equal(result.response.status, 200);
    assert.deepEqual(calls.at(-1), ['operation', body, createHash('sha256').update(TOKEN).digest('hex')]);
  }
});

test('invalid lifecycle events cannot fabricate maintenance success or pass raw errors', async () => {
  const calls = [], app = setup({ rpc: async (...args) => { calls.push(args); return { httpStatus: 200, body: { ok: true } }; } });
  const good = { name: 'collector', event: 'start', runId: 'github-123_1', attempt: 1 };
  for (const body of [{ ...good, name: 'maintenance' }, { ...good, runId: 'x'.repeat(81) }, { ...good, runId: 'unsafe/query' },
    { ...good, attempt: 0 }, { ...good, attempt: 4 }, { ...good, attempt: '1' }, { ...good, event: 'reset' },
    { ...good, event: 'failure', errorCode: TOKEN, retryAt: null }, { ...good, event: 'failure', errorCode: 'DB_ERROR', retryAt: 'later' },
    { ...good, event: 'failure', errorCode: 'DB_TIMEOUT', retryAt: null, stack: TOKEN }, { ...good, token: TOKEN }]) {
    assert.equal((await app.request('/v1/brickowl/collector/operation', post(body))).response.status, 400);
  }
  assert.equal(calls.length, 0);
});

test('maintenance is an authenticated execution request and reports its real state separately from the acknowledgment', async () => {
  const calls = [], operations = operationalBody(); operations.maintenance = operationalState({ state: 'retrying', lastErrorAt: new Date(NOW).toISOString(), lastErrorCode: 'DB_TIMEOUT', consecutiveFailures: 1, nextRetryAt: new Date(NOW + 60000).toISOString() });
  const app = setup({ rpc: async (...args) => { calls.push(args); return { httpStatus: 200, body: { ok: true, operations } }; } });
  assert.equal((await app.request('/v1/brickowl/collector/maintain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).response.status, 401);
  const result = await app.request('/v1/brickowl/collector/maintain', post({}));
  assert.equal(result.response.status, 200); assert.equal(result.body.operations.maintenance.state, 'retrying');
  assert.equal(calls[0][0], 'maintain'); assert.equal(calls[0][2], createHash('sha256').update(TOKEN).digest('hex'));
  assert.equal((await app.request('/v1/brickowl/collector/maintain', post({ success: true }))).response.status, 400);
});

test('operation states are optional for old responses but strict whenever returned by health or market', async () => {
  for (const path of ['/v1/brickowl/health', '/v1/brickowl/market/10294-1']) {
    const operations = operationalBody(), app = setup({ rpc: async () => ({ httpStatus: 200, body: { operations } }) });
    assert.equal((await app.request(path)).response.status, 200);
    for (const change of [value => value.collector.state = 'fake-success', value => value.collector.errorMessage = TOKEN,
      value => value.collector.lastErrorCode = 'PRIVATE_TOKEN', value => value.collector.lastErrorAt = new Date(NOW).toISOString(),
      value => value.maintenance.consecutiveFailures = -1, value => value.maintenance.nextRetryAt = 'soon',
      value => value.collector.lastAttemptAt = new Date(NOW + 61000).toISOString(), value => value.maintenance = null]) {
      const invalid = operationalBody(); change(invalid);
      const result = await setup({ rpc: async () => ({ httpStatus: 200, body: { operations: invalid } }) }).request(path);
      assert.equal(result.response.status, 503); assert.equal(JSON.stringify(result.body).includes(TOKEN), false);
    }
  }
});
