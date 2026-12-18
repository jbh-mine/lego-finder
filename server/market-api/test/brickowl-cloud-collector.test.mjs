import test from 'node:test';
import assert from 'node:assert/strict';
import { BrickOwlCloudCollector, safeCloudCode } from '../brickowl-cloud-collector.mjs';

const now = Date.parse('2026-12-18T05:00:00Z');
const config = { apiUrl: 'https://example.supabase.co/functions/v1/lego-market-api', token: 'collector-test-token-not-real-000000', apiKey: 'test-cloud-key-not-real-000', configured: true, cacheDir: '/cache' };
function aggregate() { return { aggregates: Object.fromEntries(['new', 'used'].map(condition => [condition, { sixMonths: { average: 659.76, min: 659.762, max: 659.762 }, twoYears: { average: 508.52, min: 357.048, max: 659.762 }, asking: { average: 731.24, min: 465, max: 1176.165, lots: 15, units: 17 } }])) }; }
function job(n) { return { setNum: String(10000 + n) + '-1', boid: null, leaseId: '50d7d91c-806e-4ff7-a44d-' + String(n).padStart(12, '0') }; }
function setup({ batches = [[job(1)]], snapshotFailure = null, ackFailure = false, badAck = false, badSnapshot = false } = {}) {
  const calls = [], logs = [], waits = []; let index = 0, clock = now;
  const snapshotLoader = async () => { if (snapshotFailure) throw Object.assign(new Error('do not print key'), { code: snapshotFailure }); return { cacheHit: true, snapshot: { fetchedAt: new Date(now).toISOString(), rowCount: 21339,
    resolveSet: setNum => { if (badSnapshot) throw Object.assign(new Error('raw key material'), { code: 'NOT_FOUND' }); return { setNum, boid: '925240' }; }, getPriceHistory: aggregate } }; };
  const transport = async (url, options) => { const action = url.split('/').at(-1), payload = JSON.parse(options.body); calls.push({ action, payload, options, at: clock });
    if (action === 'claim-batch') return Response.json({ jobs: batches[index++] || [] });
    if (action === 'publish-batch') return Response.json({ ok: true, results: badAck ? [] : payload.items.map(item => ({ setNum: item.setNum, ok: !ackFailure })) });
    return Response.json({ ok: true }); };
  return { calls, logs, waits, advance: milliseconds => { clock += milliseconds; }, worker: new BrickOwlCloudCollector(config, { snapshotLoader, transport, now: () => clock,
    wait: async (milliseconds, { signal }) => { assert.equal(signal.aborted, false); waits.push(milliseconds); clock += milliseconds; }, log: value => logs.push(value) }) };
}
test('cloud runner drains more than fifty products through bounded batches with honest publication', async () => {
  const { worker, calls, logs } = setup({ batches: [Array.from({ length: 100 }, (_, i) => job(i + 1)), Array.from({ length: 21 }, (_, i) => job(i + 101))] });
  const result = await worker.run(); assert.deepEqual(result, { state: 'idle', cacheHit: true, batches: 2, claimed: 121, published: 121, unavailable: 0 });
  assert.deepEqual(calls[0].payload, { providerConfigured: true, mode: 'github-actions' });
  const publications = calls.filter(call => call.action === 'publish-batch'); assert.deepEqual(publications.map(call => call.payload.items.length), [100, 21]);
  assert.equal(publications[0].payload.items[0].summary.new.salesAverage6m, 659.76);
  assert.equal(publications[0].payload.items[0].observedAt, new Date(now).toISOString());
  assert.equal(JSON.stringify(logs).includes(config.apiKey), false); assert.equal(JSON.stringify(logs).includes(config.token), false);
});
test('empty queue exits immediately and unavailable products are recorded without invented observations', async () => {
  const empty = setup({ batches: [] }); assert.equal((await empty.worker.run()).claimed, 0); assert.deepEqual(empty.calls.map(c => c.action), ['heartbeat', 'claim-batch']);
  const absent = setup({ badSnapshot: true }); const result = await absent.worker.run(); assert.equal(result.published, 0); assert.equal(result.unavailable, 1);
  assert.deepEqual(absent.calls.find(call => call.action === 'publish-batch').payload.items[0], { leaseId: job(1).leaseId, setNum: job(1).setNum, errorCode: 'NOT_FOUND' });
});
test('provider authentication and quota failures cannot claim or publish work', async () => {
  for (const code of ['PROVIDER_AUTH', 'UPSTREAM_RATE_LIMITED']) {
    const { worker, calls } = setup({ snapshotFailure: code }); await assert.rejects(worker.run(), error => error.code === code);
    assert.deepEqual(calls.map(c => c.action), ['heartbeat']);
  }
});
test('malformed or failed publish acknowledgments never count as successful completion', async () => {
  for (const setting of [{ ackFailure: true }, { badAck: true }]) {
    const { worker, calls } = setup(setting); await assert.rejects(worker.run(), error => ['BRIDGE_INVALID', 'BRIDGE_UNAVAILABLE'].includes(error.code));
    assert.equal(calls.filter(call => call.action === 'publish-batch').length, 1);
  }
});
test('duplicate or oversized jobs fail closed before creating a publication', async () => {
  for (const batches of [[[job(1), job(1)]], [Array.from({ length: 101 }, (_, i) => job(i + 1))]]) {
    const { worker, calls } = setup({ batches }); await assert.rejects(worker.run(), error => error.code === 'BRIDGE_INVALID'); assert.equal(calls.some(c => c.action === 'publish-batch'), false);
  }
});
test('time budget is a duration bound rather than a tracked product count cap', async () => {
  const { worker, calls } = setup(); let tick = now; worker.now = () => { tick += 1000; return tick; };
  const result = await worker.run({ maxDurationMs: 5000 }); assert.equal(result.state, 'time-budget'); assert.equal(result.claimed, 0); assert.equal(calls.some(c => c.action === 'claim-batch'), false);
});
test('unconfigured credentials fail instead of publishing a successful heartbeat', async () => {
  const worker = new BrickOwlCloudCollector({ ...config, configured: false }); await assert.rejects(worker.run(), error => error.code === 'NOT_CONFIGURED');
});
test('first batch starts immediately and subsequent claim/publish pairs are paced at one-second starts', async () => {
  const { worker, calls, waits } = setup({ batches: [[job(1)], [job(2)]] });
  const result = await worker.run(); assert.equal(result.published, 2);
  assert.deepEqual(calls.filter(call => call.action === 'claim-batch').map(call => call.at), [now, now + 1000, now + 2000]);
  assert.deepEqual(waits, [1000, 1000]);
});
test('time spent in publication counts toward pacing and is never followed by an unnecessary wait', async () => {
  const state = setup({ batches: [[job(1)], [job(2)]] }), original = state.worker.transport;
  state.worker.transport = async (url, options) => { const response = await original(url, options); if (url.endsWith('/publish-batch')) state.advance(1400); return response; };
  await state.worker.run(); assert.deepEqual(state.waits, []);
  assert.deepEqual(state.calls.filter(call => call.action === 'claim-batch').map(call => call.at), [now, now + 1400, now + 2800]);
});
test('cancellation during pacing prevents another claim and leaves no partially published batch', async () => {
  const state = setup({ batches: [[job(1)], [job(2)]] }), controller = new AbortController();
  state.worker.wait = async (milliseconds, { signal }) => { assert.equal(milliseconds, 1000); controller.abort(); assert.equal(signal.aborted, true); throw new Error('private abort reason'); };
  await assert.rejects(state.worker.run({ signal: controller.signal }), error => error.code === 'COLLECTION_STOPPED' && !error.message.includes('private'));
  assert.equal(state.calls.filter(call => call.action === 'claim-batch').length, 1); assert.equal(state.calls.filter(call => call.action === 'publish-batch').length, 1);
});
test('near the deadline the runner stops before pacing or claiming another batch', async () => {
  const state = setup({ batches: [[job(1)], [job(2)]] }), original = state.worker.transport;
  state.worker.transport = async (url, options) => { const response = await original(url, options); if (url.endsWith('/publish-batch')) state.advance(100); return response; };
  const result = await state.worker.run({ maxDurationMs: 5500 }); assert.equal(result.state, 'time-budget'); assert.equal(result.published, 1);
  assert.deepEqual(state.waits, []); assert.equal(state.calls.filter(call => call.action === 'claim-batch').length, 1);
});

function recoverySetup({ failures = [], maintenanceState = 'succeeded', brokenMaintenance = false, controller } = {}) {
 const calls=[],waits=[];let clock=now,load=0;
 const worker=new BrickOwlCloudCollector(config,{now:()=>clock,wait:async milliseconds=>{waits.push(milliseconds);clock+=milliseconds;},
 snapshotLoader:async()=>{const failure=failures[load++];if(failure)throw Object.assign(new Error(config.apiKey),{code:failure});return{cacheHit:true,snapshot:{rowCount:21338,fetchedAt:new Date(clock).toISOString()}};},
 transport:async(url,options)=>{const action=url.split('/').at(-1),payload=JSON.parse(options.body);calls.push({action,payload,signal:options.signal});
 if(action==='maintain')return Response.json({ok:true,operations:{maintenance:{state:maintenanceState}}});
 if(action==='claim-batch'){if(controller){controller.abort();throw Error(config.token);}return Response.json({jobs:[]});}
 return Response.json({ok:true});}});
 return{worker,calls,waits,getLoads:()=>load};
}
test('a transient collection failure records retry state then a truthful idle run success',async()=>{
 const state=recoverySetup({failures:['UPSTREAM_UNAVAILABLE','UPSTREAM_UNAVAILABLE']});
 const result=await state.worker.runWithRecovery({runId:'1234-1'});assert.equal(result.attempts,3);assert.equal(result.state,'idle');assert.equal(state.getLoads(),3);assert.deepEqual(state.waits,[2000,4000]);
 const events=state.calls.filter(x=>x.action==='operation').map(x=>x.payload);assert.deepEqual(events.map(x=>x.event),['start','failure','start','failure','start','success']);assert.deepEqual(events.map(x=>x.attempt),[1,1,2,2,3,3]);assert.ok(events.filter(x=>x.event==='failure').every(x=>x.retryAt&&x.errorCode==='UPSTREAM_UNAVAILABLE'));
});
test('permanent provider authentication failures are exposed without hot retries',async()=>{
 const state=recoverySetup({failures:['PROVIDER_AUTH']});await assert.rejects(state.worker.runWithRecovery({runId:'1234-1'}),e=>e.code==='PROVIDER_AUTH');assert.equal(state.getLoads(),1);assert.deepEqual(state.waits,[]);
 const failure=state.calls.find(x=>x.action==='operation'&&x.payload.event==='failure');assert.equal(failure.payload.retryAt,null);assert.equal(failure.payload.errorCode,'PROVIDER_AUTH');assert.equal(state.calls.some(x=>x.action==='publish-batch'),false);
});
test('maintenance failure does not prevent actual price collection or overwrite its success',async()=>{
 const state=recoverySetup({maintenanceState:'retrying'});await assert.rejects(state.worker.runWithRecovery({runId:'1234-1'}),e=>e.code==='MAINTENANCE_FAILED');assert.equal(state.getLoads(),1);
 assert.ok(state.calls.some(x=>x.action==='claim-batch'));assert.deepEqual(state.calls.filter(x=>x.action==='operation').map(x=>x.payload.event),['start','success']);assert.deepEqual(state.waits,[]);
});
test('an aborted run reports its terminal status through an independent short signal',async()=>{
 const controller=new AbortController(),state=recoverySetup({controller});await assert.rejects(state.worker.runWithRecovery({runId:'1234-1',signal:controller.signal}),e=>e.code==='COLLECTION_STOPPED');
 const failure=state.calls.find(x=>x.action==='operation'&&x.payload.event==='failure');assert.equal(failure.payload.errorCode,'COLLECTION_STOPPED');assert.equal(failure.signal.aborted,false);assert.equal(state.calls.filter(x=>x.action==='claim-batch').length,1);
});
test('a transient lost publication acknowledgment retries exactly the same lease and snapshot',async()=>{
 const state=setup(),original=state.worker.transport;let published=false;
 state.worker.transport=async(url,options)=>{const r=await original(url,options);if(url.endsWith('/publish-batch')&&!published){published=true;throw Error(config.token);}return r;};
 const result=await state.worker.run();assert.equal(result.published,1);const writes=state.calls.filter(x=>x.action==='publish-batch');assert.equal(writes.length,2);assert.deepEqual(writes[1].payload,writes[0].payload);
});
test('a lost claim acknowledgment is not immediately claimed again inside the request',async()=>{
 const state=setup(),original=state.worker.transport;state.worker.transport=async(url,options)=>{await original(url,options);if(url.endsWith('/claim-batch'))throw Error(config.token);return Response.json({ok:true});};
 await assert.rejects(state.worker.run(),e=>e.code==='BRIDGE_UNAVAILABLE');assert.equal(state.calls.filter(x=>x.action==='claim-batch').length,1);
});

test('public operation errors normalize internal storage and ownership codes',async()=>{
 for(const code of['STORAGE_UNAVAILABLE','OPERATION_BUSY','OPERATION_BACKOFF'])assert.equal(safeCloudCode({code}),'BRIDGE_UNAVAILABLE');
 const state=recoverySetup({failures:['STORAGE_UNAVAILABLE']});await state.worker.runWithRecovery({runId:'1234-1'});
 assert.equal(state.calls.find(x=>x.action==='operation'&&x.payload.event==='failure').payload.errorCode,'BRIDGE_UNAVAILABLE');
});
test('deliberately paused maintenance remains idle without failing healthy collection',async()=>{
 const state=recoverySetup({maintenanceState:'idle'});const result=await state.worker.runWithRecovery({runId:'1234-1'});assert.equal(result.state,'idle');assert.equal(result.attempts,1);assert.deepEqual(state.calls.filter(x=>x.action==='operation').map(x=>x.payload.event),['start','success']);
});
test('an operation start rejected for ownership or backoff cannot publish a failure event',async()=>{
 for(const code of['OPERATION_BUSY','OPERATION_BACKOFF']){const state=recoverySetup(),original=state.worker.transport;state.worker.transport=async(url,options)=>url.endsWith('/operation')?Response.json({error:{code}},{status:409}):original(url,options);
 await assert.rejects(state.worker.runWithRecovery({runId:'1234-1'}),e=>e.code===code);assert.equal(state.getLoads(),0);assert.equal(state.calls.some(x=>x.action==='operation'&&x.payload.event==='failure'),false);}
});


test('an invalid bridge Retry-After is exposed safely without retrying publication',async()=>{
 const state=setup();let calls=0;state.worker.transport=async()=>{calls++;return new Response('private',{status:429,headers:{'retry-after':'999999999999999999999'}});};
 await assert.rejects(state.worker.bridge('publish-batch',{}),e=>e.code==='UPSTREAM_INVALID'&&!e.message.includes('private'));assert.equal(calls,1);assert.deepEqual(state.waits,[]);
});


test('exhausted attempts and a spent budget never advertise an unscheduled short retry',async()=>{
 const exhausted=recoverySetup({failures:['UPSTREAM_UNAVAILABLE','UPSTREAM_UNAVAILABLE','UPSTREAM_UNAVAILABLE']});
 await assert.rejects(exhausted.worker.runWithRecovery({runId:'1234-1'}),e=>e.code==='UPSTREAM_UNAVAILABLE');
 const failures=exhausted.calls.filter(x=>x.action==='operation'&&x.payload.event==='failure');assert.ok(failures[0].payload.retryAt);assert.ok(failures[1].payload.retryAt);assert.equal(failures[2].payload.retryAt,null);assert.deepEqual(exhausted.waits,[2000,4000]);
 const budget=recoverySetup({failures:['UPSTREAM_UNAVAILABLE']});await assert.rejects(budget.worker.runWithRecovery({runId:'1234-1',maxDurationMs:3000}),e=>e.code==='UPSTREAM_UNAVAILABLE');assert.equal(budget.calls.find(x=>x.action==='operation'&&x.payload.event==='failure').payload.retryAt,null);assert.deepEqual(budget.waits,[]);
});

test('an upstream quota reset remains visible even when it lies outside the in-job budget',async()=>{
 const state=recoverySetup();state.worker.snapshotLoader=async()=>{throw Object.assign(new Error('safe'),{code:'UPSTREAM_RATE_LIMITED',retryAfterMs:24*3600000});};
 await assert.rejects(state.worker.runWithRecovery({runId:'1234-1'}),e=>e.code==='UPSTREAM_RATE_LIMITED');assert.equal(state.calls.find(x=>x.action==='operation'&&x.payload.event==='failure').payload.retryAt,new Date(now+24*3600000).toISOString());assert.deepEqual(state.waits,[]);
});
