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
  await db.exec(await readFile(new URL('../brickowl-cloud.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../brickowl-capacity.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../brickowl-recovery.sql', import.meta.url), 'utf8'));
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
test('not-found backs off seven days and unsafe error strings are never persisted', async () => {
  const job = await claim();
  assert.equal((await dispatch('failure', { leaseId: job.leaseId, setNum: job.setNum, errorCode: 'SECRET' })).httpStatus, 400);
  assert.equal((await dispatch('failure', { leaseId: job.leaseId, setNum: job.setNum, errorCode: 'NOT_FOUND' })).httpStatus, 200);
  const result = await db.query("select next_attempt_at>clock_timestamp()+interval '167 hours' as backed_off from lego_market.owl_watches");
  assert.equal(result.rows[0].backed_off, true);
  assert.equal((await dispatch('claim')).body.job, null);
});
test('every searched product stays tracked beyond fifty and after seven days without another visit', async () => {
  assert.equal((await dispatch('publish', published(await claim()))).httpStatus, 200);
  for (let i=1;i<=55;i++) await watch(String(20000+i)+'-1');
  const counts=async()=>(await db.query('select (select count(*)::int from lego_market.owl_watches where active) as active,(select count(*)::int from lego_market.owl_watches) as all_watches')).rows;
  assert.deepEqual(await counts(),[{active:56,all_watches:56}]);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,2);
  await db.exec("update lego_market.owl_watches set requested_at=clock_timestamp()-interval '8 days'; update lego_market.owl_observations set date=(clock_timestamp() at time zone 'UTC')::date-1095; select lego_market.owl_cleanup()");
  assert.deepEqual(await counts(),[{active:56,all_watches:56}]);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,0);
  const health=(await dispatch('health')).body;
  assert.deepEqual(health.collection,{trackedProducts:56,dueProducts:55,productLimit:null,refreshHours:24,scheduleMinutes:60});
  assert.deepEqual((await watch()).body.collection,health.collection);
});

test('product claims count activity without the former 200-product limit', async () => {
  await dispatch('heartbeat',{providerConfigured:true}); await watch();
  await db.exec("update lego_market.owl_settings set quota_day=(clock_timestamp() at time zone 'UTC')::date,claims_today=200");
  const result=await dispatch('claim');
  assert.equal(result.httpStatus,200);assert.equal(result.body.job.setNum,'10294-1');
  assert.equal((await db.query('select claims_today from lego_market.owl_settings')).rows[0].claims_today,201);
  await db.exec("update lego_market.owl_watches set lease_id=null,leased_until=null,next_attempt_at=clock_timestamp(); update lego_market.owl_settings set quota_day=(clock_timestamp() at time zone 'UTC')::date-1,last_claim_at=null");
  assert.equal((await dispatch('claim')).httpStatus,200);
  assert.equal((await db.query('select claims_today from lego_market.owl_settings')).rows[0].claims_today,1);
});

test('cloud batches cover the complete queue while isolating outstanding leases', async () => {
  await dispatch('heartbeat',{providerConfigured:true,mode:'github-actions'});
  await db.exec("insert into lego_market.owl_watches(set_num,requested_at,next_attempt_at) select (30000+i)::text||'-1',clock_timestamp(),clock_timestamp()-interval '1 hour' from generate_series(1,205) i");
  const one=(await dispatch('claim_batch')).body.jobs;
  const two=(await dispatch('claim_batch')).body.jobs;
  const three=(await dispatch('claim_batch')).body.jobs;
  assert.deepEqual([one.length,two.length,three.length],[100,100,5]);
  const all=[...one,...two,...three];
  assert.equal(new Set(all.map(job=>job.setNum)).size,205);
  assert.equal(new Set(all.map(job=>job.leaseId)).size,205);
  assert.ok(all.every(job=>job.boid===null));
  assert.deepEqual((await dispatch('claim_batch')).body.jobs,[]);
  const state=(await dispatch('health')).body;
  assert.equal(state.collection.trackedProducts,205);assert.equal(state.collection.dueProducts,0);assert.equal(state.collection.productLimit,null);
  assert.equal((await db.query('select claims_today from lego_market.owl_settings')).rows[0].claims_today,205);
});

test('expired leases rejoin after products that were already waiting', async () => {
  await dispatch('heartbeat',{providerConfigured:true});await watch('41001-1');await watch('41002-1');
  await db.exec("update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '2 hours' where set_num='41001-1'; update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '1 hour' where set_num='41002-1'");
  const first=(await dispatch('claim')).body.job;assert.equal(first.setNum,'41001-1');
  const deferred=(await db.query("select next_attempt_at=leased_until and next_attempt_at>clock_timestamp()+interval '100 seconds' as deferred from lego_market.owl_watches where set_num='41001-1'")).rows[0];
  assert.equal(deferred.deferred,true);
  await db.exec("update lego_market.owl_watches set leased_until=clock_timestamp()-interval '1 second' where set_num='41001-1'; update lego_market.owl_settings set last_claim_at=null");
  const second=(await dispatch('claim')).body.job;assert.equal(second.setNum,'41002-1');
  assert.equal((await dispatch('publish',published(first))).httpStatus,409);
  assert.equal((await dispatch('publish',published(second))).httpStatus,200);
  await db.exec("update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '1 second' where set_num='41001-1'; update lego_market.owl_settings set last_claim_at=null");
  const retry=(await dispatch('claim')).body.job;
  assert.equal(retry.setNum,'41001-1');assert.notEqual(retry.leaseId,first.leaseId);
});

test('batch publication reports each success, safe failure and expired lease', async () => {
  await dispatch('heartbeat',{providerConfigured:true,mode:'github-actions'});
  for(const id of ['51001-1','51002-1','51003-1'])await watch(id);
  const jobs=(await dispatch('claim_batch')).body.jobs;assert.equal(jobs.length,3);
  await db.query("update lego_market.owl_watches set leased_until=clock_timestamp()-interval '1 second' where set_num=$1",[jobs[2].setNum]);
  const items=[published(jobs[0]),{leaseId:jobs[1].leaseId,setNum:jobs[1].setNum,errorCode:'NOT_FOUND'},published(jobs[2])];
  const result=await dispatch('publish_batch',{items});assert.equal(result.httpStatus,200);
  assert.deepEqual(result.body,{ok:true,results:[{setNum:jobs[0].setNum,ok:true},{setNum:jobs[1].setNum,ok:true},{setNum:jobs[2].setNum,ok:false,errorCode:'LEASE_EXPIRED'}]});
  assert.equal((await watch(jobs[0].setNum)).body.history.length,1);
  assert.equal((await watch(jobs[1].setNum)).body.errorCode,'NOT_FOUND');
  assert.equal((await watch(jobs[2].setNum)).body.current,null);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,2);
});

test('invalid or duplicate batch envelopes cannot partly publish other prices', async () => {
  await dispatch('heartbeat',{providerConfigured:true,mode:'github-actions'});await watch('52001-1');await watch('52002-1');
  const jobs=(await dispatch('claim_batch')).body.jobs;
  const good=published(jobs[0]);const bad=published(jobs[1]);bad.summary.new.salesAverage6m=-1;
  assert.equal((await dispatch('publish_batch',{items:[good,bad]})).httpStatus,400);
  assert.equal((await dispatch('publish_batch',{items:[]})).httpStatus,400);
  assert.equal((await dispatch('publish_batch',{items:Array.from({length:101},()=>good)})).httpStatus,400);
  assert.equal((await dispatch('publish_batch',{items:[good,{...published(jobs[1]),setNum:good.setNum}]})).httpStatus,400);
  assert.equal((await dispatch('publish_batch',{items:[good,{...published(jobs[1]),leaseId:good.leaseId.toUpperCase()}]})).httpStatus,400);
  assert.equal((await dispatch('publish_batch',{items:[good],extra:true})).httpStatus,400);
  const future=published(jobs[1]);future.observedAt=new Date(Date.now()+120000).toISOString();
  assert.equal((await dispatch('publish_batch',{items:[good,future]})).httpStatus,400);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,0);
  assert.equal((await watch(jobs[0].setNum)).body.current,null);
  assert.equal((await dispatch('publish_batch',{items:jobs.map(job=>published(job))})).httpStatus,200);
});

test('batch worker actions require the private token and reject unknown request fields', async () => {
  await dispatch('heartbeat',{providerConfigured:true});await watch();
  assert.equal((await dispatch('claim_batch',{},null)).httpStatus,401);
  assert.equal((await dispatch('claim_batch',{},'b'.repeat(64))).httpStatus,401);
  assert.equal((await dispatch('claim_batch',{limit:100})).httpStatus,400);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_watches where lease_id is not null')).rows[0].n,0);
  const job=(await dispatch('claim_batch')).body.jobs[0];
  assert.equal((await dispatch('publish_batch',{items:[published(job)]},null)).httpStatus,401);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,0);
});

test('cloud health permits hourly runs while legacy PC health keeps its shorter deadline', async () => {
  for(const mode of [null,'other',12])assert.equal((await dispatch('heartbeat',{providerConfigured:true,mode})).httpStatus,400);
  assert.equal((await dispatch('heartbeat',{providerConfigured:true,mode:'github-actions'})).httpStatus,200);
  await db.exec("update lego_market.owl_settings set worker_last_seen_at=clock_timestamp()-interval '90 minutes'");
  assert.equal((await dispatch('health')).body.collector.online,true);assert.equal((await dispatch('health')).body.collector.mode,'github-actions');
  await db.exec("update lego_market.owl_settings set worker_last_seen_at=clock_timestamp()-interval '121 minutes'");
  assert.equal((await dispatch('health')).body.collector.online,false);
  await dispatch('heartbeat',{providerConfigured:true});assert.equal((await dispatch('health')).body.collector.mode,'pc');
  await db.exec("update lego_market.owl_settings set worker_last_seen_at=clock_timestamp()-interval '6 minutes'");
  assert.equal((await dispatch('health')).body.collector.online,false);
});

test('daily worker retention cleanup does not delete searched products or run on a public get', async () => {
  assert.equal((await dispatch('publish',published(await claim()))).httpStatus,200);
  await db.exec("update lego_market.owl_observations set date=(clock_timestamp() at time zone 'UTC')::date-1095; update lego_market.owl_watches set requested_at=clock_timestamp()-interval '60 days'; update lego_market.owl_settings set last_cleanup_at=null");
  assert.equal((await watch()).body.history.length,0);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,2);
  await dispatch('heartbeat',{providerConfigured:true,mode:'github-actions'});
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,0);
  assert.deepEqual((await db.query('select active from lego_market.owl_watches')).rows,[{active:true}]);
  assert.ok((await db.query('select last_cleanup_at from lego_market.owl_settings')).rows[0].last_cleanup_at);
});

test('additive cloud migration restores retired products while preserving prices and unrelated grants', async () => {
  assert.equal((await dispatch('publish',published(await claim()))).httpStatus,200);
  const saved=(await db.query('select * from lego_market.owl_observations order by condition')).rows;
  await db.exec("update lego_market.owl_watches set active=false,requested_at=clock_timestamp()-interval '30 days'");
  const migration=(await readFile(new URL('../brickowl-cloud.sql',import.meta.url),'utf8')).replace(/^begin;$/gm,'').replace(/^commit;$/gm,'');
  await db.exec(migration);
  assert.deepEqual((await db.query('select * from lego_market.owl_observations order by condition')).rows,saved);
  assert.deepEqual((await db.query('select active from lego_market.owl_watches')).rows,[{active:true}]);
  const unrelated=(await db.query("select has_function_privilege('anon','public.lego_brickowl_dispatch(text,jsonb,text)','execute') as public_rpc,has_table_privilege('authenticated','public.kuji_probe','select') as kuji_grant,(select count(*)::int from public.kuji_probe) as kuji_rows,(select count(*)::int from lego_market.scopes) as legacy_scopes")).rows[0];
  assert.deepEqual(unrelated,{public_rpc:false,kuji_grant:true,kuji_rows:1,legacy_scopes:0});
});


test('capacity and monthly observations have a separate honest public contract and private access', async () => {
  const job=await claim();assert.equal((await dispatch('publish',published(job))).httpStatus,200);
  const result=(await watch()).body;
  assert.equal(result.history.length,1);assert.equal(result.monthlyHistory.length,1);
  const month=result.monthlyHistory[0];
  assert.deepEqual(Object.keys(month).sort(),['month','value','observedDays','firstObservedAt','lastObservedAt','basis','source','currency','condition'].sort());
  assert.equal(month.month,new Date().toISOString().slice(0,7));assert.equal(month.value,100);assert.equal(month.observedDays,1);
  assert.equal(month.basis,'monthly-median-of-rolling-6m-sales-average');assert.equal(month.source,'Brick Owl');assert.equal(month.currency,'GBP');assert.equal(month.condition,'new');
  assert.deepEqual(Object.keys(result.capacity).sort(),['mode','databaseBytes','databaseBudgetBytes','legoBytes','legoBudgetBytes','dailyRows','dailyRowLimit','monthlyRows','monthlyRowLimit','dailyRetentionDays','monthlyRetentionMonths','historyWritesPaused','lastMaintenanceAt'].sort());
  assert.equal(result.capacity.databaseBudgetBytes,400000000);assert.equal(result.capacity.legoBudgetBytes,128000000);
  assert.equal(result.capacity.dailyRetentionDays,45);assert.equal(result.capacity.monthlyRetentionMonths,36);
  assert.equal(result.capacity.dailyRows,2);assert.equal(result.capacity.monthlyRows,2);assert.equal(result.capacity.historyWritesPaused,false);
  const privateAccess=(await db.query("select has_table_privilege('anon','lego_market.owl_monthly_observations','select') as anon_months,has_table_privilege('authenticated','lego_market.owl_monthly_observations','select') as auth_months,has_table_privilege('service_role','lego_market.owl_observations','truncate') as service_daily_reclaim,has_table_privilege('service_role','lego_market.owl_monthly_observations','truncate') as no_monthly_reclaim,has_function_privilege('anon','lego_market.owl_maintain_history()','execute') as anon_maintenance")).rows[0];
  assert.deepEqual(privateAccess,{anon_months:false,auth_months:false,service_daily_reclaim:true,no_monthly_reclaim:false,anon_maintenance:false});
});

test('same UTC day price changes replace its vector slot without adding another observation', async () => {
  const first=published(await claim());assert.equal((await dispatch('publish',first)).httpStatus,200);
  await db.exec("update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '1 second'; update lego_market.owl_settings set last_claim_at=null");
  const second=published((await dispatch('claim')).body.job,120);assert.equal((await dispatch('publish',second)).httpStatus,200);
  const response=(await watch()).body;
  assert.equal(response.history.length,1);assert.equal(response.history[0].value,120);
  assert.equal(response.monthlyHistory.length,1);assert.equal(response.monthlyHistory[0].value,120);assert.equal(response.monthlyHistory[0].observedDays,1);
  const state=(await db.query("select observed_days,(select count(*)::int from unnest(day_values) v where v is not null) as slots from lego_market.owl_monthly_observations where condition='new'")).rows[0];
  assert.deepEqual(state,{observed_days:1,slots:1});assert.equal(response.capacity.dailyRows,2);assert.equal(response.capacity.monthlyRows,2);
});

test('old raw observations compact to exact decimal monthly medians without invented dates', async () => {
  await watch();
  const date=(await db.query("select (date_trunc('month',clock_timestamp() at time zone 'UTC')-interval '3 months')::date::text as month")).rows[0].month;
  for(const [day,value]of[[2,0.1],[3,0.2]]){const d=date.slice(0,8)+String(day).padStart(2,'0');await db.query("insert into lego_market.owl_observations(set_num,condition,date,observed_at,value) values('10294-1','new',$1,$2,$3)",[d,d+'T12:00:00.000Z',value]);}
  await db.exec('select lego_market.owl_maintain_history()');
  const rows=(await db.query("select value::text,observed_days,day_values is null as vector_released from lego_market.owl_monthly_observations")).rows;
  assert.deepEqual(rows,[{value:'0.15000000000000000000',observed_days:2,vector_released:true}]);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,0);
  const result=(await watch()).body;assert.deepEqual(result.history,[]);assert.equal(result.monthlyHistory[0].value,0.15);assert.equal(result.monthlyHistory[0].observedDays,2);
  assert.equal(result.monthlyHistory[0].firstObservedAt,date.slice(0,8)+'02T12:00:00.000Z');assert.equal(result.monthlyHistory[0].lastObservedAt,date.slice(0,8)+'03T12:00:00.000Z');
  await db.exec('select lego_market.owl_maintain_history()');
  assert.deepEqual((await db.query("select value::text,observed_days,day_values is null as vector_released from lego_market.owl_monthly_observations")).rows,rows);
});

test('logical daily capacity pruning preserves the full exact current month median', async () => {
  await watch();
  const month=new Date().toISOString().slice(0,7);
  for(let day=1;day<=10;day++){const d=month+'-'+String(day).padStart(2,'0');await db.query('select lego_market.owl_record_observation($1,$2,$3,$4,$5)',['10294-1','new',d,d+'T12:00:00.000Z',day]);}
  await db.exec('update lego_market.owl_settings set daily_row_limit=3; select lego_market.owl_maintain_history()');
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,2);
  let point=(await watch()).body.monthlyHistory[0];assert.equal(point.value,5.5);assert.equal(point.observedDays,10);
  const d=month+'-10';await db.query('select lego_market.owl_record_observation($1,$2,$3,$4,$5)',['10294-1','new',d,d+'T13:00:00.000Z',100]);
  point=(await watch()).body.monthlyHistory[0];assert.equal(point.value,5.5);assert.equal(point.observedDays,10);
  assert.equal((await watch()).body.capacity.dailyRows,2);
});

test('monthly row and age budgets keep the newest available history without removing current prices', async () => {
  await watch();
  await db.exec("insert into lego_market.owl_observations(set_num,condition,date,observed_at,value) select '10294-1','new',(date_trunc('month',clock_timestamp() at time zone 'UTC')-make_interval(months=>i))::date+1,(date_trunc('month',clock_timestamp() at time zone 'UTC')-make_interval(months=>i))+interval '1 day 12 hours',100+i from generate_series(1,7) i");
  await db.exec('update lego_market.owl_settings set monthly_row_limit=4; select lego_market.owl_maintain_history()');
  const result=(await watch()).body;assert.equal(result.monthlyHistory.length,3);assert.ok(result.monthlyHistory[0].month<result.monthlyHistory[2].month);
  assert.deepEqual(result.monthlyHistory.map(p=>p.value),[103,102,101]);assert.ok(result.capacity.monthlyRows<=result.capacity.monthlyRowLimit);
  assert.deepEqual((await db.query('select active from lego_market.owl_watches')).rows,[{active:true}]);
});

test('physical pressure reclaims only represented raw history and preserves live collection', async () => {
  const before=published(await claim());assert.equal((await dispatch('publish',before)).httpStatus,200);
  const saved=(await watch()).body.monthlyHistory;
  await db.exec('update lego_market.owl_settings set database_budget_bytes=1; select lego_market.owl_maintain_history()');
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,0);
  const pressured=(await watch()).body;assert.equal(pressured.capacity.mode,'latest-only');assert.equal(pressured.capacity.historyWritesPaused,true);assert.equal(pressured.current.salesAverage6m,100);assert.deepEqual(pressured.monthlyHistory,saved);
  await db.exec("update lego_market.owl_watches set next_attempt_at=clock_timestamp()-interval '1 second'; update lego_market.owl_settings set last_claim_at=null");
  const next=(await dispatch('claim')).body.job;assert.ok(next);assert.equal((await dispatch('publish',published(next,130))).httpStatus,200);
  const after=(await watch()).body;assert.equal(after.status,'fresh');assert.equal(after.current.salesAverage6m,130);assert.deepEqual(after.history,[]);assert.equal(after.monthlyHistory[0].value,130);assert.equal(after.monthlyHistory[0].observedDays,1);
  assert.equal((await watch('99999-1')).body.error.code,'STORAGE_CAPACITY');assert.equal((await db.query('select count(*)::int as n from lego_market.owl_watches')).rows[0].n,1);
  assert.deepEqual((await db.query('select count(*)::int as n from public.kuji_probe')).rows,[{n:1}]);
});

test('capacity migration is repeatable without overwriting monthly vectors or existing observations', async () => {
  assert.equal((await dispatch('publish',published(await claim()))).httpStatus,200);
  const before=(await watch()).body;
  const migration=(await readFile(new URL('../brickowl-capacity.sql',import.meta.url),'utf8')).replace(/^begin;$/gm,'').replace(/^commit;$/gm,'');
  await db.exec(migration);
  const after=(await watch()).body;
  assert.deepEqual(after.current,before.current);assert.deepEqual(after.history,before.history);assert.deepEqual(after.monthlyHistory,before.monthlyHistory);
  assert.equal(after.capacity.dailyRows,2);assert.equal(after.capacity.monthlyRows,2);
});


test('empty raw history with allocated pages is physically reclaimed under pressure', async () => {
  assert.equal((await dispatch('publish',published(await claim()))).httpStatus,200);
  const allocated=(await db.query("select pg_relation_size('lego_market.owl_observations'::regclass)::int as bytes")).rows[0].bytes;
  assert.ok(allocated>0);
  await db.exec("update lego_market.owl_observations set date=(clock_timestamp() at time zone 'UTC')::date-46; update lego_market.owl_settings set database_budget_bytes=1; select lego_market.owl_maintain_history()");
  const after=(await db.query("select pg_relation_size('lego_market.owl_observations'::regclass)::int as bytes,(select count(*)::int from lego_market.owl_observations) as rows")).rows[0];
  assert.deepEqual(after,{bytes:0,rows:0});
  assert.equal((await watch()).body.current.salesAverage6m,100);
});

const operation = (event, runId = 'test-run-1', attempt = 1, extra = {}) => dispatch('operation', { name: 'collector', event, runId, attempt, ...extra });
const operations = async () => (await dispatch('health')).body.operations;
const stripTransaction = sql => sql.replace(/^begin;$/gm, '').replace(/^commit;$/gm, '');

test('operations expose exactly safe public fields and cannot claim a price publication', async () => {
  const names = ['state','lastAttemptAt','lastSuccessAt','lastErrorAt','lastErrorCode','consecutiveFailures','nextRetryAt'].sort();
  const initial = await operations();
  assert.deepEqual(Object.keys(initial).sort(), ['collector','maintenance']);
  for (const component of Object.values(initial)) assert.deepEqual(Object.keys(component).sort(), names);
  assert.equal(initial.collector.state, 'idle');
  assert.equal((await operation('start')).httpStatus, 200);
  assert.equal((await operation('success')).httpStatus, 200);
  assert.equal((await operations()).collector.state, 'succeeded');
  assert.ok((await operations()).collector.lastSuccessAt);
  assert.equal((await dispatch('health')).body.collector.lastSuccessAt, null);
  assert.deepEqual((await db.query(`select has_table_privilege('anon','lego_market.owl_operations','select') as anon,
    has_table_privilege('authenticated','lego_market.owl_operations','update') as auth,
    has_function_privilege('anon','lego_market.owl_report_operation(jsonb)','execute') as helper`)).rows, [{anon:false,auth:false,helper:false}]);
  assert.equal((await watch()).body.operations.collector.state, 'succeeded');
});

test('operation lifecycle deduplicates failed attempts and retains the historical error after recovery', async () => {
  const retryAt = new Date(Date.now()+60000).toISOString();
  await operation('start');
  await operation('failure','test-run-1',1,{errorCode:'UPSTREAM_UNAVAILABLE',retryAt});
  const failed = (await operations()).collector;
  assert.equal(failed.state,'retrying');assert.equal(failed.consecutiveFailures,1);assert.equal(failed.nextRetryAt,retryAt);
  await operation('failure','test-run-1',1,{errorCode:'UPSTREAM_UNAVAILABLE',retryAt});
  await operation('start','test-run-1',1);
  assert.deepEqual((await operations()).collector,failed);
  await operation('start','test-run-1',2);await operation('success','test-run-1',2);
  const recovered=(await operations()).collector;
  assert.equal(recovered.state,'succeeded');assert.equal(recovered.consecutiveFailures,0);assert.equal(recovered.nextRetryAt,null);
  assert.equal(recovered.lastErrorAt,failed.lastErrorAt);assert.equal(recovered.lastErrorCode,'UPSTREAM_UNAVAILABLE');
  await operation('failure','test-run-1',2,{errorCode:'PROVIDER_AUTH',retryAt:null});
  assert.deepEqual((await operations()).collector,recovered);
});

test('late old starts and outcomes cannot replace a newer completed run; active runs are exclusive', async () => {
  await operation('start','old-A');
  const busy=await operation('start','new-B');assert.equal(busy.httpStatus,409);assert.equal(busy.body.error.code,'OPERATION_BUSY');
  await operation('success','old-A');await operation('start','new-B');await operation('success','new-B');
  const newer=(await operations()).collector;
  await operation('start','old-A',2);await operation('failure','old-A',2,{errorCode:'PROVIDER_AUTH',retryAt:null});
  await operation('success','old-A');assert.deepEqual((await operations()).collector,newer);
  for(let i=0;i<36;i++){await operation('start',`bounded-${i}`);await operation('success',`bounded-${i}`);}
  assert.equal((await db.query("select cardinality(retired_run_ids)::int as n from lego_market.owl_operations where name='collector'")).rows[0].n,32);
});

test('worker lifecycle rejects impersonated maintenance, unknown fields, unsafe codes and malformed IDs', async () => {
  for(const payload of [
    {name:'maintenance',event:'success',runId:'a',attempt:1}, {name:'collector',event:'start',runId:'a b',attempt:1},
    {name:'collector',event:'start',runId:'https://example.invalid',attempt:1}, {name:'collector',event:'start',runId:'a',attempt:0},
    {name:'collector',event:'start',runId:'a',attempt:1,secret:'redact'},
    {name:'collector',event:'failure',runId:'a',attempt:1,errorCode:'raw key error',retryAt:null},
    {name:'collector',event:'failure',runId:'a',attempt:1,errorCode:'OPERATION_BUSY',retryAt:null},
    {name:'collector',event:'failure',runId:'a',attempt:1,errorCode:'DB_ERROR',retryAt:'2020-01-01T00:00:00Z'}
  ]) assert.equal((await dispatch('operation',payload)).httpStatus,400);
  assert.equal((await dispatch('operation',{name:'collector',event:'start',runId:'a',attempt:1},null)).httpStatus,401);
  assert.equal((await dispatch('maintain',{},null)).httpStatus,401);
  assert.equal((await dispatch('maintain',{event:'success'})).httpStatus,400);
  await operation('start');await operation('failure','test-run-1',1,{errorCode:'PROVIDER_AUTH',retryAt:new Date(Date.now()+60000).toISOString()});
  assert.equal((await operations()).collector.state,'needs-action');assert.equal((await operations()).collector.nextRetryAt,null);
});

test('public status detects hard-killed and missed runs without overwriting stored error history', async () => {
  await db.exec("update lego_market.owl_operations set state='running',last_attempt_at=clock_timestamp()-interval '26 minutes' where name='collector'");
  assert.equal((await operations()).collector.state,'stalled');
  await db.exec("update lego_market.owl_operations set state='succeeded',last_success_at=clock_timestamp()-interval '121 minutes' where name='collector'");
  assert.equal((await operations()).collector.state,'stalled');
  for(const state of ['needs-action','retrying']){
    await db.query("update lego_market.owl_operations set state=$1 where name='collector'",[state]);
    assert.equal((await operations()).collector.state,state);
  }
  await db.exec("update lego_market.owl_settings set maintenance_paused=true; update lego_market.owl_operations set state='retrying',next_retry_at=clock_timestamp()+interval '1 hour' where name='maintenance'");
  assert.equal((await operations()).maintenance.state,'idle');assert.equal((await operations()).maintenance.nextRetryAt,null);
});

test('mixed batch lost acknowledgements replay without changing prices, counters or failure backoff', async () => {
  await dispatch('heartbeat',{providerConfigured:true});await watch('10294-1');await watch('75192-1');
  const jobs=(await dispatch('claim_batch')).body.jobs;
  const items=[published(jobs[0]),{leaseId:jobs[1].leaseId,setNum:jobs[1].setNum,errorCode:'NOT_FOUND'}];
  const first=await dispatch('publish_batch',{items});assert.ok(first.body.results.every(r=>r.ok));
  const snapshot=await db.query('select * from lego_market.owl_watches order by set_num');
  const rows=await db.query('select * from lego_market.owl_observations order by set_num,condition');
  const counts=await db.query('select claims_today,last_success_at from lego_market.owl_settings');
  assert.ok((await dispatch('publish_batch',{items})).body.results.every(r=>r.ok));
  assert.deepEqual((await db.query('select * from lego_market.owl_watches order by set_num')).rows,snapshot.rows);
  assert.deepEqual((await db.query('select * from lego_market.owl_observations order by set_num,condition')).rows,rows.rows);
  assert.deepEqual((await db.query('select claims_today,last_success_at from lego_market.owl_settings')).rows,counts.rows);
  assert.equal((await dispatch('publish',{...items[0],boid:'999999'})).httpStatus,400);
  assert.equal((await dispatch('failure',{...items[1],errorCode:'PROVIDER_AUTH'})).httpStatus,400);
  assert.deepEqual((await db.query('select * from lego_market.owl_watches order by set_num')).rows,snapshot.rows);
});

test('publication receipts compare timestamps semantically and preserve the original observation', async () => {
  const item=published(await claim());item.observedAt=item.observedAt.replace(/\.\d{3}Z$/,'Z');
  assert.equal((await dispatch('publish',item)).httpStatus,200);
  assert.equal((await dispatch('publish',{...item,observedAt:new Date(item.observedAt).toISOString()})).httpStatus,200);
  assert.equal((await db.query('select count(*)::int as n from lego_market.owl_observations')).rows[0].n,2);
});

test('maintenance records real completion, respects operator pause and skips a premature retry', async () => {
  await db.exec("update lego_market.owl_operations set state='idle',last_success_at=null where name='maintenance'");
  const done=await dispatch('maintain');assert.equal(done.httpStatus,200);assert.equal(done.body.ok,true);assert.equal(done.body.operations.maintenance.state,'succeeded');
  const before=done.body.operations.maintenance;
  assert.deepEqual((await dispatch('maintain')).body.operations.maintenance,before);
  await db.exec("update lego_market.owl_operations set state='retrying',next_retry_at=clock_timestamp()+interval '15 minutes' where name='maintenance'");
  assert.equal((await dispatch('maintain')).body.operations.maintenance.state,'retrying');
  await db.exec('update lego_market.owl_settings set maintenance_paused=true');
  assert.equal((await dispatch('maintain')).body.operations.maintenance.state,'idle');
  assert.equal((await db.query("select state from lego_market.owl_operations where name='maintenance'")).rows[0].state,'retrying');
});

test('maintenance retries only transient transactions up to three times and retains sanitized recovery history', async () => {
  await db.exec(`update lego_market.owl_operations set state='idle',last_success_at=null where name='maintenance';
    create sequence lego_market.test_maintenance_calls;
    create or replace function lego_market.owl_maintain_history() returns void language plpgsql set search_path='' as $$
    begin if nextval('lego_market.test_maintenance_calls')<3 then raise exception using errcode='40001',message='private secret must never escape';end if;end $$;`);
  const result=(await dispatch('maintain')).body;assert.equal(result.ok,true);assert.equal(result.operations.maintenance.state,'succeeded');
  assert.equal(result.operations.maintenance.lastErrorCode,'DB_TRANSIENT');assert.ok(result.operations.maintenance.lastErrorAt);
  assert.equal(result.operations.maintenance.consecutiveFailures,0);assert.equal(result.operations.maintenance.nextRetryAt,null);
  assert.equal((await db.query('select last_value::int as n from lego_market.test_maintenance_calls')).rows[0].n,3);
  assert.ok(!JSON.stringify(result).includes('private secret'));
});

test('permanent and timeout maintenance errors are visible without rolling back valid price collection', async () => {
  for(const [sqlstate,error,state,retries] of [['40P01','DB_TRANSIENT','retrying',3],['57014','DB_TIMEOUT','retrying',1],['42501','DB_PERMISSION','needs-action',1],['53100','DB_CAPACITY','retrying',1],['XX000','DB_ERROR','retrying',1]]){
    await db.exec(`drop sequence if exists lego_market.test_maintenance_calls;create sequence lego_market.test_maintenance_calls;
      create or replace function lego_market.owl_maintain_history() returns void language plpgsql set search_path='' as $$
      begin perform nextval('lego_market.test_maintenance_calls');raise exception using errcode='${sqlstate}',message='hidden credential';end $$;
      update lego_market.owl_operations set state='idle',next_retry_at=null where name='maintenance';`);
    const result=(await dispatch('maintain')).body;
    assert.equal(result.ok,true);assert.equal(result.operations.maintenance.state,state);assert.equal(result.operations.maintenance.lastErrorCode,error);
    assert.equal((await db.query('select last_value::int as n from lego_market.test_maintenance_calls')).rows[0].n,retries);
    assert.equal(result.operations.maintenance.nextRetryAt===null,state==='needs-action');assert.ok(!JSON.stringify(result).includes('hidden credential'));
    assert.equal((await dispatch('maintain')).body.operations.maintenance.state,state);
    assert.equal((await db.query('select last_value::int as n from lego_market.test_maintenance_calls')).rows[0].n,retries);
  }
  await db.exec('update lego_market.owl_settings set last_cleanup_at=null');
  const job=await claim();assert.ok(job);assert.equal((await dispatch('publish',published(job))).httpStatus,200);
  assert.equal((await watch()).body.current.salesAverage6m,100);assert.equal((await operations()).maintenance.lastErrorCode,'DB_ERROR');
});

test('recovery migration is repeatable and preserves publication receipts, lifecycle, prices and Kuji access', async () => {
  const item=published(await claim());await dispatch('publish',item);await operation('start');await operation('success');
  const saved=(await watch()).body;
  await db.exec(stripTransaction(await readFile(new URL('../brickowl-recovery.sql',import.meta.url),'utf8')));
  const after=(await watch()).body;
  assert.deepEqual(after.operations,saved.operations);assert.deepEqual(after.current,saved.current);assert.deepEqual(after.history,saved.history);
  assert.equal((await dispatch('publish',item)).httpStatus,200);
  assert.equal((await db.query("select has_table_privilege('authenticated','public.kuji_probe','select') as allowed")).rows[0].allowed,true);
});

test('owner watchdog repairs only its fixed maintenance schedule and respects deliberate pause', async () => {
  await db.exec(`create schema cron;
    create table cron.job(jobid bigint generated always as identity primary key,jobname text unique,username text not null default current_user,schedule text,command text,active boolean default true);
    create table cron.job_run_details(jobid bigint,start_time timestamptz);
    create function cron.schedule(job_name text,schedule text,command text) returns bigint language plpgsql as $$declare id bigint;begin
      insert into cron.job(jobname,schedule,command) values(job_name,schedule,command) on conflict(jobname) do update set schedule=excluded.schedule,command=excluded.command returning jobid into id;return id;end $$;
    create function cron.alter_job(job_id bigint,schedule text default null,command text default null,database text default null,username text default null,active boolean default null) returns void language sql as $$
      update cron.job set active=coalesce(alter_job.active,job.active) where jobid=job_id $$;
    insert into cron.job(jobname,schedule,command,active) values('kuji-independent','* * * * *','select 42',false);`);
  await db.exec(stripTransaction(await readFile(new URL('../brickowl-history-cron.sql',import.meta.url),'utf8')));
  await db.exec("update cron.job set active=false,schedule='0 0 * * *',command='select 0' where jobname='lego-owl-history-maintenance-v1';select lego_market.owl_recovery_watchdog()");
  const repaired=(await db.query("select active,schedule,command=lego_market.owl_maintenance_command() as correct from cron.job where jobname='lego-owl-history-maintenance-v1'")).rows[0];
  assert.deepEqual(repaired,{active:true,schedule:'43 * * * *',correct:true});
  assert.deepEqual((await db.query("select active,schedule,command from cron.job where jobname='kuji-independent'")).rows,[{active:false,schedule:'* * * * *',command:'select 42'}]);
  assert.equal((await db.query("select has_function_privilege('service_role','lego_market.owl_recovery_watchdog()','execute') as allowed")).rows[0].allowed,false);
  await db.exec("delete from cron.job where jobname='lego-owl-history-maintenance-v1';select lego_market.owl_recovery_watchdog()");
  assert.equal((await db.query("select count(*)::int as n from cron.job where jobname='lego-owl-history-maintenance-v1'")).rows[0].n,1);
  await db.exec("update lego_market.owl_settings set maintenance_paused=true;update cron.job set active=false where jobname='lego-owl-history-maintenance-v1';select lego_market.owl_recovery_watchdog()");
  assert.equal((await db.query("select active from cron.job where jobname='lego-owl-history-maintenance-v1'")).rows[0].active,false);
});
