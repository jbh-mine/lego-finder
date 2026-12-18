import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCloudSnapshot, parsePriceCsv, reverseIdList, requireCloudDownloadQuota, fetchCloudText, loadDailyCloudSnapshot } from '../brickowl-cloud-provider.mjs';

const apiKey = 'test-cloud-key-never-a-real-key';
const day = Date.parse('2026-12-18T05:00:00Z');
const quota = () => ({ reset_time: 1797638400, methods: [{ method: 'catalog/price_history_bulk', usage: 1, quota: 6 }, { method: 'catalog/id_list', usage: 4, quota: 100 }] });
function price(boid = '925240') {
  const row = { boid };
  for (const condition of ['new', 'used']) {
    for (const prefix of ['6months', '2year', 'current']) for (const metric of ['average', 'min', 'max']) row[prefix + '_' + metric + '_' + condition] = '659.762';
    row['6months_average_' + condition] = '659.76'; row['current_total_lots_' + condition] = '15'; row['current_total_amount_' + condition] = '17';
  }
  return row;
}
function csv(rows = [price()], { extra = false, reverse = false } = {}) {
  const header = Object.keys(rows[0]); if (extra) header.push('note'); if (reverse) header.reverse();
  const encode = value => '"' + String(value).replaceAll('"', '""') + '"';
  return header.map(encode).join(',') + '\r\n' + rows.map(row => header.map(name => encode(name === 'note' ? 'comma, quote " and\nnewline' : row[name])).join(',')).join('\r\n') + '\r\n';
}
const mapping = () => ({ boids: { '925240': ['10294-1'] } });
const has = code => error => error.code === code && !error.message.includes(apiKey);

test('bulk CSV is parsed by named headers with quotes, CRLF and reordered future columns', () => {
  const parsed = parsePriceCsv('\ufeff' + csv([price()], { extra: true, reverse: true }));
  assert.equal(parsed.size, 1); assert.equal(parsed.get('925240').boid, '925240');
  assert.equal(parsed.get('925240').note, 'comma, quote " and\nnewline');
  const snapshot = buildCloudSnapshot({ csv: csv(), rebrickable: { boids: {} }, setNumbers: mapping(), fetchedAt: new Date(day).toISOString() });
  assert.equal(snapshot.getPriceHistory('925240').aggregates.new.sixMonths.average, 659.76);
  assert.equal(snapshot.getPriceHistory('925240').aggregates.new.sixMonths.min, 659.762);
  assert.deepEqual(snapshot.getPriceHistory('925240').trades, []);
});
test('bulk CSV rejects missing/duplicate headers, truncation, malformed quoting and duplicate BOIDs', () => {
  for (const text of ['', 'boid\n925240', csv().replace('boid', 'wrong_id'), csv().replace('boid', '6months_average_new'), csv().replace('"925240",', '"925240"broken,'), csv().replace(/,"17"\r\n$/, '\r\n'), csv([price(), price()])]) {
    assert.throws(() => parsePriceCsv(text), has('UPSTREAM_INVALID'));
  }
});
test('whole ID lists preserve exact variants and prefer primary mapping without ambiguity fallback', () => {
  const fallback = { boids: { '925240': ['10294-1', '10294-2'], '849212': ['75192-1', 'unsupported'] } };
  assert.equal(reverseIdList(fallback).get('10294-2').has('925240'), true);
  const s = buildCloudSnapshot({ csv: csv([price(), price('849212')]), rebrickable: { boids: {} }, setNumbers: fallback, fetchedAt: new Date(day).toISOString() });
  assert.deepEqual(s.resolveSet('10294-2'), { setNum: '10294-2', boid: '925240' });
  assert.throws(() => s.resolveSet('10294-3'), has('NOT_FOUND')); assert.throws(() => s.resolveSet('10294'), has('INVALID_SET'));
  const primary = buildCloudSnapshot({ csv: csv(), rebrickable: { boids: { '925240': ['10294-1'], '849212': ['10294-1'] } }, setNumbers: mapping(), fetchedAt: new Date(day).toISOString() });
  assert.throws(() => primary.resolveSet('10294-1'), has('AMBIGUOUS_SET'));
  assert.throws(() => reverseIdList({ boids: [] }), has('UPSTREAM_INVALID')); assert.throws(() => reverseIdList({ boids: { '925240': '10294-1' } }), has('UPSTREAM_INVALID'));
});
test('quota guard requires real remaining capacity for one bulk and both mappings', () => {
  assert.equal(requireCloudDownloadQuota(quota(),undefined,day).resetTime, 1797638400);
  const full = quota(); full.methods[0].usage = 6; assert.throws(() => requireCloudDownloadQuota(full,undefined,day), has('UPSTREAM_RATE_LIMITED'));
  const oneMapping = quota(); oneMapping.methods[1].usage = 99; assert.throws(() => requireCloudDownloadQuota(oneMapping,undefined,day), has('UPSTREAM_RATE_LIMITED'));
  for (const bad of [{}, { reset_time: 1, methods: [] }, { reset_time: 1, methods: [...quota().methods, quota().methods[0]] }]) assert.throws(() => requireCloudDownloadQuota(bad,undefined,day), has('UPSTREAM_INVALID'));
});
test('fixed-origin bulk fetch authenticates only in headers and bounds HTTP errors and bytes', async () => {
  const calls = [];
  const text = await fetchCloudText('/catalog/price_history_bulk', { type: 'set' }, { apiKey, transport: async (url, options) => { calls.push({ url, options }); return new Response('abc'); } });
  assert.equal(text, 'abc'); assert.equal(new URL(calls[0].url).origin, 'https://api.brickowl.com');
  assert.equal(calls[0].url.includes(apiKey), false); assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + apiKey); assert.equal(calls[0].options.redirect, 'error');
  for (const status of [401, 403, 429, 500]) await assert.rejects(fetchCloudText('/catalog/price_history_bulk', { type: 'set' }, { apiKey, transport: async () => new Response(apiKey, { status }) }), has(status === 429 ? 'UPSTREAM_RATE_LIMITED' : status === 500 ? 'UPSTREAM_UNAVAILABLE' : 'PROVIDER_AUTH'));
  await assert.rejects(fetchCloudText('/catalog/price_history_bulk', {}, { apiKey, maxBytes: 2, transport: async () => new Response('abc') }), has('UPSTREAM_INVALID'));
  await assert.rejects(fetchCloudText('/catalog/id_list', {}, { apiKey, transport: async () => Response.json({ error: 'API key ' + apiKey + ' invalid' }) }), has('PROVIDER_AUTH'));
});
test('deadline interrupts a stalled transport/body and aborted loads do not call provider', async () => {
  await assert.rejects(fetchCloudText('/catalog/id_list', {}, { apiKey, timeoutMs: 10, transport: async () => new Promise(() => {}) }), has('UPSTREAM_UNAVAILABLE'));
  await assert.rejects(fetchCloudText('/catalog/id_list', {}, { apiKey, timeoutMs: 10, transport: async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })) }), has('UPSTREAM_UNAVAILABLE'));
  const stopped = new AbortController(); stopped.abort(); let called = false;
  await assert.rejects(fetchCloudText('/catalog/id_list', {}, { apiKey, signal: stopped.signal, transport: async () => { called = true; } }), has('COLLECTION_STOPPED')); assert.equal(called, false);
});
test('daily public cache fetches one bulk plus two ID lists, then makes zero provider calls', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'lego-owl-cloud-'));
  const calls = [];
  const transport = async url => { const u = new URL(url); calls.push(u.pathname + u.search);
    return u.pathname.endsWith('/quota') ? Response.json(quota()) : u.pathname.endsWith('/price_history_bulk') ? new Response(csv()) : Response.json(u.searchParams.get('id_type') === 'set_number' ? mapping() : { boids: {} }); };
  try {
    const first = await loadDailyCloudSnapshot({ apiKey, cacheDir, transport, now: () => day });
    assert.equal(first.cacheHit, false); assert.equal(calls.length, 7); assert.equal(first.snapshot.rowCount, 1);
    const second = await loadDailyCloudSnapshot({ apiKey, cacheDir, transport: async () => { throw new Error('must not call'); }, now: () => day + 3600000 });
    assert.equal(second.cacheHit, true); assert.equal(second.snapshot.fetchedAt, first.snapshot.fetchedAt);
    const metadata=JSON.parse(await readFile(join(cacheDir,'2026-12-18','metadata.json'),'utf8'));
    await writeFile(join(cacheDir, '2026-12-18', metadata.generation, 'ids-set-number.json'), '{}');
    const repaired=await loadDailyCloudSnapshot({apiKey,cacheDir,transport,now:()=>day});assert.equal(repaired.cacheHit,false);assert.equal(repaired.cacheRecovered,true);assert.equal(calls.length,14);
    assert.notEqual(JSON.parse(await readFile(join(cacheDir,'2026-12-18','metadata.json'),'utf8')).generation,metadata.generation);
    const healthy=await loadDailyCloudSnapshot({apiKey,cacheDir,transport:()=>{throw Error('No new request');},now:()=>day});assert.equal(healthy.cacheHit,true);
  } finally { await rm(cacheDir, { recursive: true, force: true }); }
});
test('exhausted provider quota prevents all catalog download calls', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'lego-owl-no-quota-')); const calls = [];
  try {
    await assert.rejects(loadDailyCloudSnapshot({ apiKey, cacheDir, now: () => day, transport: async url => { calls.push(url); const data = quota(); data.methods[0].usage = 6; return Response.json(data); } }), has('UPSTREAM_RATE_LIMITED'));
    assert.equal(calls.length, 1);
  } finally { await rm(cacheDir, { recursive: true, force: true }); }
});

test('bulk retries recheck official quota and stop before consuming an exhausted daily allowance',async()=>{
 const cacheDir=await mkdtemp(join(tmpdir(),'lego-owl-quota-retry-'));let clock=day,used=5,bulkCalls=0;
 try{await assert.rejects(loadDailyCloudSnapshot({apiKey,cacheDir,now:()=>clock,wait:async ms=>{clock+=ms;},transport:async url=>{const u=new URL(url);if(u.pathname.endsWith('/quota')){const q=quota();q.methods[0].usage=used;return Response.json(q);}if(u.pathname.endsWith('/price_history_bulk')){bulkCalls++;used++;return new Response('private',{status:503});}throw Error('Mapping must not be called');}}),has('UPSTREAM_RATE_LIMITED'));assert.equal(bulkCalls,1);assert.equal(used,6);}finally{await rm(cacheDir,{recursive:true,force:true});}
});
test('transient catalog failures recover without re-downloading completed catalog resources',async()=>{
 const cacheDir=await mkdtemp(join(tmpdir(),'lego-owl-upstream-retry-'));let clock=day,bulkCalls=0;const waits=[];
 try{const result=await loadDailyCloudSnapshot({apiKey,cacheDir,now:()=>clock,wait:async ms=>{waits.push(ms);clock+=ms;},transport:async url=>{const u=new URL(url);if(u.pathname.endsWith('/quota'))return Response.json(quota());if(u.pathname.endsWith('/price_history_bulk'))return ++bulkCalls===1?new Response('private',{status:429,headers:{'retry-after':'3'}}):new Response(csv());return Response.json(u.searchParams.get('id_type')==='set_number'?mapping():{boids:{}});}});assert.equal(result.snapshot.rowCount,1);assert.equal(bulkCalls,2);assert.deepEqual(waits,[3000]);}finally{await rm(cacheDir,{recursive:true,force:true});}
});
test('partial network body errors are safe transient failures',async()=>{
 await assert.rejects(fetchCloudText('/catalog/id_list',{}, {apiKey,transport:async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('partial'));c.error(new Error(apiKey));}}))}),has('UPSTREAM_UNAVAILABLE'));
});

test('quota reset times cannot create out-of-range dates or unbounded retry timestamps',()=>{
 for(const reset of [Number.MAX_SAFE_INTEGER,Math.floor((day+27*3600000)/1000),Math.floor((day-3600000)/1000)]){const q=quota();q.reset_time=reset;assert.throws(()=>requireCloudDownloadQuota(q,undefined,day),has('UPSTREAM_INVALID'));}
 const limit=quota();limit.reset_time=Math.floor((day+26*3600000)/1000);limit.methods[0].usage=6;assert.throws(()=>requireCloudDownloadQuota(limit,undefined,day),e=>e.code==='UPSTREAM_RATE_LIMITED'&&e.retryAfterMs===26*3600000);
});


test('an invalid upstream Retry-After fails closed without a transient retry code',async()=>{
 await assert.rejects(fetchCloudText('/catalog/id_list',{}, {apiKey,transport:async()=>new Response('private',{status:429,headers:{'retry-after':'999999999999999999999'}})}),has('UPSTREAM_INVALID'));
});
