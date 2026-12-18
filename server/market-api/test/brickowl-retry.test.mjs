import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudRetryAfter, retryCloudOperation } from '../brickowl-retry.mjs';

const start = Date.parse('2026-12-18T05:00:00Z');
test('transient operations back off at bounded increasing delays and recover', async () => {
 let clock=start,calls=0;const waits=[],events=[];
 const result=await retryCloudOperation(async()=>{if(++calls<3)throw Object.assign(new Error('private source text'),{code:'UPSTREAM_UNAVAILABLE'});return'valid';},
 {now:()=>clock,wait:async ms=>{waits.push(ms);clock+=ms;},onRetry:e=>events.push({attempt:e.attempt,nextRetryAt:e.nextRetryAt})});
 assert.equal(result,'valid');assert.equal(calls,3);assert.deepEqual(waits,[2000,4000]);assert.deepEqual(events.map(x=>x.attempt),[2,3]);
});
test('Retry-After is honored and never shortened to fit a deadline', async()=>{
 let clock=start,calls=0;const waits=[];const failure=Object.assign(new Error('safe'),{code:'RATE_LIMITED',retryAfterMs:5000});
 assert.equal(await retryCloudOperation(async()=>{if(++calls===1)throw failure;return'ok';},{now:()=>clock,wait:async ms=>{waits.push(ms);clock+=ms;}}),'ok');assert.deepEqual(waits,[5000]);
 calls=0;await assert.rejects(retryCloudOperation(async()=>{calls++;throw failure;},{now:()=>start,deadline:start+4000,wait:()=>{throw Error('must not wait')}}),e=>e===failure);assert.equal(calls,1);
 assert.equal(cloudRetryAfter('8',start),8000);assert.equal(cloudRetryAfter('Fri, 18 Dec 2026 05:00:05 GMT',start),5000);assert.equal(cloudRetryAfter('secret',start),0);
});
test('authentication, configuration and schema failures are not retried',async()=>{
 for(const code of['PROVIDER_AUTH','UNAUTHORIZED','NOT_CONFIGURED','INVALID_CONFIGURATION','UPSTREAM_INVALID','BRIDGE_INVALID']){let calls=0;await assert.rejects(retryCloudOperation(async()=>{calls++;throw Object.assign(new Error('safe'),{code});}),e=>e.code===code);assert.equal(calls,1);}
});
test('abort during backoff stops before another request',async()=>{
 const controller=new AbortController();let calls=0;
 await assert.rejects(retryCloudOperation(async()=>{calls++;throw Object.assign(new Error('safe'),{code:'UPSTREAM_UNAVAILABLE'});},{signal:controller.signal,wait:async()=>{controller.abort();throw Error('private abort')}}),e=>e.code==='COLLECTION_STOPPED');assert.equal(calls,1);
});

test('an already elapsed global budget performs no request',async()=>{
 let calls=0;await assert.rejects(retryCloudOperation(async()=>{calls++;},{now:()=>start,deadline:start}),e=>e.code==='COLLECTION_STOPPED');assert.equal(calls,0);
});


test('Retry-After accepts up to twenty-six hours and rejects longer or overflowing values',()=>{
 assert.equal(cloudRetryAfter(String(26*3600),start),26*3600000);assert.equal(cloudRetryAfter(new Date(start+26*3600000).toUTCString(),start),26*3600000);
 for(const value of[String(26*3600+1),'9'.repeat(128),'9'.repeat(129),new Date(start+27*3600000).toUTCString()])assert.throws(()=>cloudRetryAfter(value,start),e=>e.code==='UPSTREAM_INVALID'&&!e.message.includes(value));
});
