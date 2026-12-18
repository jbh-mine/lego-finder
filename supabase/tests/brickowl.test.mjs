// Local in-memory fixtures only. Never apply these prices or tokens to a hosted project.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { before, after, beforeEach, afterEach, test } from 'node:test';
let module;
try { module = await import('@electric-sql/pglite'); }
catch (error) { if (!process.env.PGLITE_MODULE_PATH) throw error; module = await import(pathToFileURL(process.env.PGLITE_MODULE_PATH).href); }
let db;
const HASH = 'a'.repeat(64);
const metrics = (value = 100) => ({ salesAverage6m: value, salesMin6m: value - 20, salesMax6m: value + 20,
  salesAverage2y: 90, salesMin2y: 60, salesMax2y: 130, askingAverage: 110, askingMin: 90, askingMax: 125, askingLots: 2, askingUnits: 3 });
const empty = () => Object.fromEntries(Object.keys(metrics()).map(key => [key, null]));
async function dispatch(action, payload = {}, digest = HASH) {
  return (await db.query('select public.lego_brickowl_dispatch($1,$2::jsonb,$3) as result', [action, JSON.stringify(payload), digest])).rows[0].result;
}
async function watch(setNum = '10294-1', condition = 'new') { return dispatch('get', { setNum, condition }, null); }
async function claim(setNum = '10294-1') {
  await dispatch('heartbeat', { providerConfigured: true }); await watch(setNum);
  await db.exec('update lego_market.owl_settings set last_claim_at=null');
  return (await dispatch('claim')).body.job;
}
function published(job, value = 100) {
  return { leaseId: job.leaseId, setNum: job.setNum, boid: '123456', observedAt: new Date().toISOString(), summary: { new: metrics(value), used: metrics(value - 20) } };
}
before(async () => {
  db = await module.PGlite.create();
  await db.exec(await readFile(new URL('./bootstrap.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../brickowl.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../brickowl-price-rounding.sql', import.meta.url), 'utf8'));
});
after(async () => { if (db) await db.close(); });
beforeEach(async () => { await db.exec('begin'); await db.query('update lego_market.settings set collector_token_hash=$1', [HASH]); });
afterEach(async () => { await db.exec('rollback; reset role;'); });

test('all Owl data and helpers are private; service-only RPC preserves Kuji and BrickLink grants', async () => {
  const result = await db.query(`select
    (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='lego_market' and c.relname in ('owl_settings','owl_watches','owl_observations') and c.relrowsecurity) as protected,
    has_function_privilege('anon','public.lego_brickowl_dispatch(text,jsonb,text)','execute') as anon_rpc,
    has_function_privilege('authenticated','public.lego_brickowl_dispatch(text,jsonb,text)','execute') as auth_rpc,
    has_function_privilege('service_role','public.lego_brickowl_dispatch(text,jsonb,text)','execute') as service_rpc,
    has_table_privilege('anon','lego_market.owl_observations','select') as anon_rows,
    has_table_privilege('authenticated','public.kuji_probe','select') as kuji_grant,
    (select count(*)::int from public.kuji_probe) as kuji_rows,
    (select count(*)::int from lego_market.scopes) as legacy_scopes`);
  assert.deepEqual(result.rows, [{ protected: 3, anon_rpc: false, auth_rpc: false, service_rpc: true, anon_rows: false, kuji_grant: true, kuji_rows: 1, legacy_scopes: 0 }]);
  await db.exec('set local role service_role');
  assert.equal((await dispatch('health', {}, null)).httpStatus, 200);
});
test('worker writes require the pre-existing collector digest; price query is public and pending', async () => {
  assert.equal((await dispatch('heartbeat', { providerConfigured: true }, null)).httpStatus, 401);
  assert.equal((await dispatch('heartbeat', { providerConfigured: true }, 'b'.repeat(64))).httpStatus, 401);
  const result = await watch();
  assert.equal(result.httpStatus, 200); assert.equal(result.body.status, 'pending');
  assert.equal(result.body.current, null); assert.deepEqual(result.body.history, []);
  assert.equal(result.body.errorCode, 'NOT_CONFIGURED'); assert.equal(result.body.sourceUrl, null);
  await dispatch('heartbeat', { providerConfigured: true });
  assert.equal((await dispatch('health')).body.collector.online, true);
  assert.equal((await dispatch('health')).body.collector.configured, true);
  assert.equal((await dispatch('health')).body.collector.lastSuccessAt, null);
  assert.equal((await watch()).body.errorCode, 'COLLECTION_PENDING');
  assert.equal((await db.query('select provider_configured from lego_market.settings')).rows[0].provider_configured, false);
});
test('numeric variants are separate; malformed, unknown and empty scopes never enter storage', async () => {
  for (const payload of [{ setNum: '10294' }, { setNum: 'MOC-1' }, { setNum: '../secret' }, { setNum: '10294-1', condition: null },
    { setNum: '10294-1', condition: 'N' }, { setNum: '10294-1', currency: 'KRW' }, { setNum: '10294-1', url: 'https://evil.invalid' }]) {
    assert.equal((await dispatch('get', payload)).httpStatus, 400);
  }
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_watches')).rows[0].n, 0);
  await watch('10294-1'); await watch('10294-2');
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_watches')).rows[0].n, 2);
});
test('leases serialize provider reads and reject expired or wrong-product publications', async () => {
  const job = await claim(); assert.equal(job.setNum, '10294-1'); assert.equal(job.boid, null);
  assert.equal((await dispatch('claim')).body.job, null);
  assert.equal((await dispatch('publish', { ...published(job), setNum: '75192-1' })).httpStatus, 400);
  await db.exec("update lego_market.owl_watches set leased_until=clock_timestamp()-interval '1 second'");
  assert.equal((await dispatch('publish', published(job))).httpStatus, 409);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n, 0);
});
test('valid publication stores one UTC guide observation for each condition and labels its basis', async () => {
  const body = published(await claim());
  assert.equal((await dispatch('publish', body)).httpStatus, 200);
  const fresh = (await watch()).body;
  assert.equal(fresh.provider, 'brickowl'); assert.equal(fresh.query.currency, 'GBP'); assert.equal(fresh.status, 'fresh');
  assert.equal(fresh.current.salesAverage6m, 100); assert.equal(fresh.current.askingMin, 90);
  assert.equal(fresh.sourceUrl, 'https://www.brickowl.com/boid/123456');
  assert.ok(fresh.collector.lastSuccessAt); assert.equal(fresh.history.length, 1);
  assert.equal(fresh.history[0].value, 100); assert.equal(fresh.history[0].basis, 'rolling-6m-sales-average');
  assert.equal(fresh.history[0].source, 'Brick Owl'); assert.equal(fresh.history[0].condition, 'new');
  const used = (await watch('10294-1', 'used')).body;
  assert.equal(used.history[0].value, 80); assert.equal(used.history[0].condition, 'used');
  assert.ok(!Object.hasOwn(fresh, 'trades')); assert.ok(!Object.hasOwn(fresh.current, 'sampleCount'));
  await db.exec("update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '1 second'");
  const second = await claim();
  assert.equal((await dispatch('publish', published(second, 105))).httpStatus, 200);
  assert.equal((await watch()).body.history.length, 1);
  assert.equal((await watch()).body.history[0].value, 105);
});
test('rounded supplier averages preserve their original extrema and daily guide values', async () => {
  const body = published(await claim());
  body.summary.new = { ...metrics(), salesAverage6m: 659.76, salesMin6m: 659.762, salesMax6m: 659.762 };
  body.summary.used = { ...empty(), salesAverage2y: 458.14, salesMin2y: 458.136, salesMax2y: 458.136 };
  assert.equal((await dispatch('publish', body)).httpStatus, 200);
  const fresh = (await watch()).body;
  assert.equal(fresh.current.salesAverage6m, 659.76);
  assert.equal(fresh.current.salesMin6m, 659.762);
  assert.equal(fresh.current.salesMax6m, 659.762);
  assert.equal(fresh.history[0].value, 659.76);
  const used = (await watch('10294-1', 'used')).body;
  assert.equal(used.status, 'no-sales');
  assert.equal(used.current.salesAverage2y, 458.14);
  assert.equal(used.current.salesMax2y, 458.136);
  assert.deepEqual(used.history, []);
});

test('average bounds permit at most half a penny while extrema must stay ordered', async () => {
  for (const [average, minimum, maximum] of [
    ['salesAverage6m', 'salesMin6m', 'salesMax6m'],
    ['salesAverage2y', 'salesMin2y', 'salesMax2y'],
    ['askingAverage', 'askingMin', 'askingMax'],
  ]) {
    for (const [low, high, expected] of [[100.005, 120, true], [80, 99.995, true],
      [100.005001, 120, false], [80, 99.994999, false], [100.001, 100, false]]) {
      const summary = { new: { ...metrics(), [average]: 100, [minimum]: low, [maximum]: high }, used: empty() };
      const result = await db.query('select lego_market.owl_valid_summary($1::jsonb) as valid', [JSON.stringify(summary)]);
      assert.equal(result.rows[0].valid, expected, average + ' range ' + low + '..' + high);
    }
  }
});

test('missing sales stay absent; current asking prices do not become sales observations', async () => {
  const body = published(await claim());
  body.summary.new = { ...empty(), askingMin: 90, askingLots: 2 };
  body.summary.used = empty();
  assert.equal((await dispatch('publish', body)).httpStatus, 200);
  const result = (await watch()).body;
  assert.equal(result.status, 'no-sales'); assert.equal(result.current.askingMin, 90);
  assert.equal(result.current.salesAverage6m, null); assert.deepEqual(result.history, []);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n, 0);
});
test('malformed summaries, fabricated samples, future timestamps and mapping changes fail closed', async () => {
  const job = await claim();
  for (const mutate of [b => b.summary.new.salesAverage6m = -1, b => b.summary.new.salesMin6m = 200,
    b => b.summary.used.askingLots = 1.5, b => b.summary.new.salesAverage2y = '90', b => b.summary.new.sampleCount = 10,
    b => b.boid = '123456-1', b => b.observedAt = new Date(Date.now() + 120000).toISOString(),
    b => b.observedAt = new Date(Date.now() - 360000).toISOString(), b => b.extra = 'private']) {
    const body = published(job); mutate(body);
    assert.equal((await dispatch('publish', body)).httpStatus, 400);
  }
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n, 0);
  assert.equal((await dispatch('publish', published(job))).httpStatus, 200);
  await db.exec("update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '1 second'");
  const next = await claim();
  assert.equal((await dispatch('publish', { ...published(next), boid: '999999' })).httpStatus, 400);
});
test('expiry and provider failures preserve the dated last-good value without declaring a fresh price', async () => {
  assert.equal((await dispatch('publish', published(await claim()))).httpStatus, 200);
  await db.exec("update lego_market.owl_watches set expires_at=clock_timestamp()-interval '1 second',next_attempt_at=clock_timestamp()-interval '1 second'");
  assert.equal((await watch()).body.status, 'stale');
  const job = await claim();
  assert.equal((await dispatch('failure', { leaseId: job.leaseId, setNum: job.setNum, errorCode: 'PROVIDER_AUTH' })).httpStatus, 200);
  const response = (await watch()).body;
  assert.equal(response.status, 'stale'); assert.equal(response.errorCode, 'PROVIDER_AUTH');
  assert.equal(response.current.salesAverage6m, 100); assert.equal(response.history.length, 1);
  assert.equal((await dispatch('claim')).body.job, null);
});
test('not-found backs off one day and unsafe error strings are never persisted', async () => {
  const job = await claim();
  assert.equal((await dispatch('failure', { leaseId: job.leaseId, setNum: job.setNum, errorCode: 'SECRET' })).httpStatus, 400);
  assert.equal((await dispatch('failure', { leaseId: job.leaseId, setNum: job.setNum, errorCode: 'NOT_FOUND' })).httpStatus, 200);
  const result = await db.query("select next_attempt_at>clock_timestamp()+interval '23 hours' as backed_off from lego_market.owl_watches");
  assert.equal(result.rows[0].backed_off, true);
  assert.equal((await dispatch('claim')).body.job, null);
});
test('watch capacity stays bounded, retained observations survive inactive watches, and old rows expire', async () => {
  assert.equal((await dispatch('publish', published(await claim()))).httpStatus, 200);
  for (let i = 1; i <= 55; i++) await watch(String(20000 + i) + '-1');
  const result = await db.query('select (select count(*)::int from lego_market.owl_watches where active) as active,(select count(*)::int from lego_market.owl_watches) as all_watches');
  assert.deepEqual(result.rows, [{ active: 50, all_watches: 51 }]);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n, 2);
  await db.exec("update lego_market.owl_watches set requested_at=clock_timestamp()-interval '8 days'; update lego_market.owl_observations set date=(clock_timestamp() at time zone 'UTC')::date-1095; select lego_market.owl_cleanup()");
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_watches')).rows[0].n, 0);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n, 0);
});
test('our 200-product daily free-storage budget cannot be bypassed by more searches', async () => {
  await dispatch('heartbeat', { providerConfigured: true }); await watch();
  await db.exec("update lego_market.owl_settings set quota_day=(clock_timestamp() at time zone 'UTC')::date,claims_today=200");
  const result = await dispatch('claim');
  assert.equal(result.httpStatus, 429); assert.equal(result.body.error.code, 'QUOTA_EXCEEDED');
  assert.ok(result.body.retryAfterSeconds > 0);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_watches where lease_id is not null')).rows[0].n, 0);
});