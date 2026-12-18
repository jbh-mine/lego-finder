import test from 'node:test';
import assert from 'node:assert/strict';
import { BrickOwlCollector, loadOwlCollectorConfig, owlPublishSummary } from '../brickowl-collector.mjs';
const id = '50d7d91c-806e-4ff7-a44d-d97d1f37ad21';
const config = { apiUrl:'https://example.supabase.co/functions/v1/lego-market-api', token:'collector-test-token-not-real-000000', apiKey:'provider-test-key-not-real', configured:true, bridgeTimeoutMs:1000, leaseMs:110000 };
function aggregates() { return { aggregates:Object.fromEntries(['new','used'].map(condition=>[condition,{sixMonths:{average:100,min:80,max:120},twoYears:{average:90,min:60,max:130},asking:{average:140,min:135,max:150,lots:5,units:10}}])) }; }
function setup({job={leaseId:id,setNum:'10294-1',boid:null},publishFails=false,priceFails=false,resolvedSet='10294-1'}={}) {
  const calls=[]; const provider={resolveSet:async()=>({setNum:resolvedSet,boid:'123456'}),getPriceHistory:async()=>{if(priceFails){const e=new Error('DO NOT LOG RAW PROVIDER BODY');e.code='PROVIDER_AUTH';throw e;}return aggregates();}};
  const transport=async(url,options)=>{const action=url.split('/').at(-1);calls.push({action,payload:JSON.parse(options.body),options});
    if(action==='publish'&&publishFails)throw new Error('Ambiguous response');
    return Response.json(action==='claim'?{job}:{ok:true});};
  return {calls,worker:new BrickOwlCollector(config,{provider,transport,now:()=>Date.parse('2026-12-18T02:00:00Z')})};
}
test('private authentication is required and keys never enter error messages',()=>{
  assert.throws(()=>loadOwlCollectorConfig({LEGO_SUPABASE_API_URL:'https://example.com',LEGO_COLLECTOR_TOKEN:'secret'}),e=>e.code==='INVALID_CONFIGURATION'&&!e.message.includes('secret'));
  assert.equal(loadOwlCollectorConfig({LEGO_SUPABASE_API_URL:config.apiUrl,LEGO_COLLECTOR_TOKEN:config.token}).configured,false);
  assert.throws(()=>loadOwlCollectorConfig({LEGO_SUPABASE_API_URL:config.apiUrl+'?key=secret',LEGO_COLLECTOR_TOKEN:config.token}));
});
test('missing provider credentials produce only an honest heartbeat, never claim a job',async()=>{
  const calls=[];const worker=new BrickOwlCollector({...config,configured:false},{transport:async(url,options)=>{calls.push(JSON.parse(options.body));return Response.json({ok:true});}});
  assert.deepEqual(await worker.runOnce(),{state:'not-configured'});assert.deepEqual(calls,[{providerConfigured:false}]);
});
test('a real collection publishes one aggregate observation with no invented trades or dates',async()=>{
  const {worker,calls}=setup();assert.equal((await worker.runOnce()).state,'published');
  assert.deepEqual(calls.map(c=>c.action),['heartbeat','claim','publish']);const payload=calls[2].payload;
  assert.equal(payload.summary.new.salesAverage6m,100);assert.equal(payload.summary.new.askingMin,135);
  assert.equal(payload.observedAt,'2026-12-18T02:00:00.000Z');assert.equal(payload.boid,'123456');
  assert.equal('trades' in payload,false);assert.equal('sampleCount' in payload.summary.new,false);
  assert.equal(calls[2].options.headers.Authorization,'Bearer '+config.token);
});
test('provider failures are safe codes and never publish fake data',async()=>{
  const {worker,calls}=setup({priceFails:true});const result=await worker.runOnce();assert.equal(result.errorCode,'PROVIDER_AUTH');
  assert.deepEqual(calls.map(c=>c.action),['heartbeat','claim','failure']);assert.equal(JSON.stringify(calls).includes('DO NOT LOG'),false);
});
test('wrong set mappings cannot become another product price',async()=>{
  const {worker,calls}=setup({resolvedSet:'75192-1'});assert.equal((await worker.runOnce()).errorCode,'UPSTREAM_INVALID');
  assert.equal(calls.some(c=>c.action==='publish'),false);
});
test('lost publish acknowledgments are not retried or relabeled as provider failure',async()=>{
  const {worker,calls}=setup({publishFails:true});assert.equal((await worker.runOnce()).state,'failed');
  assert.deepEqual(calls.map(c=>c.action),['heartbeat','claim','publish']);
});
test('overlapping runs share one collection and stopped runs do not contact the bridge',async()=>{
  const {worker,calls}=setup();await Promise.all([worker.runOnce(),worker.runOnce()]);assert.equal(calls.filter(c=>c.action==='publish').length,1);
  const stopped=new AbortController();stopped.abort();assert.equal((await worker.runOnce({signal:stopped.signal})).state,'stopped');assert.equal(calls.filter(c=>c.action==='publish').length,1);
});
test('missing prices remain null and malformed aggregate fields cannot be published',()=>{
  const data=aggregates();data.aggregates.new.sixMonths.average=null;assert.equal(owlPublishSummary(data).new.salesAverage6m,null);
  data.aggregates.new.asking.min=-1;assert.throws(()=>owlPublishSummary(data));
});