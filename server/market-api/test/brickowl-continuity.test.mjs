import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTINUITY_REPORT_PATH, continuityWeek, needsContinuityReport, publicCollectorHealth, recordWeeklyCollectorStatus } from '../brickowl-continuity.mjs';

const now = Date.parse('2026-12-18T05:00:00Z');
const secret = 'github-test-credential-not-real-000000';
const env = { GITHUB_REPOSITORY: 'jbh-mine/lego-finder', REPORT_BRANCH: 'main', GITHUB_REF: 'refs/heads/main', GITHUB_TOKEN: secret,
  GITHUB_RUN_ID: '123456', GITHUB_SHA: 'a'.repeat(40), COLLECTION_RESULT: 'success', LEGO_SUPABASE_API_URL: 'https://project.supabase.co/functions/v1/lego-market-api',
  BRICKOWL_API_KEY: 'must-never-be-read-or-published', LEGO_COLLECTOR_TOKEN: 'must-never-be-read-or-published-either' };
const health = () => ({ schemaVersion: 1, provider: 'brickowl', ok: true, configured: true, storage: 'supabase',
  collector: { mode: 'github-actions', online: true, configured: true, lastSeenAt: '2026-12-18T04:59:00Z', lastSuccessAt: '2026-12-18T04:58:00Z' },
  collection: { trackedProducts: 123, dueProducts: 4, productLimit: null, refreshHours: 24, scheduleMinutes: 60 } });
const reportAt = date => ({ schemaVersion: 1, weekStarting: continuityWeek(Date.parse(date)), checkedAt: date });
const file = (report, sha = 'b'.repeat(40)) => ({ type: 'file', path: CONTINUITY_REPORT_PATH, encoding: 'base64', sha,
  content: Buffer.from(JSON.stringify(report)).toString('base64') });
const hasCode = code => error => error.code === code && !error.message.includes(secret);
function setup({ previous, healthBody = health(), readStatuses = [], writeStatuses = [] } = {}) {
  const calls = [], reports = [];
  const transport = async (url, options) => {
    const u = new URL(url); calls.push({ url: u, options });
    if (u.origin !== 'https://api.github.com') return Response.json(healthBody);
    if (options.method === 'GET') {
      const status = readStatuses.shift();
      if (status) return Response.json({ unsafeMessage: secret }, { status });
      return previous ? Response.json(file(previous)) : Response.json({ message: 'Not found' }, { status: 404 });
    }
    const request = JSON.parse(options.body), report = JSON.parse(Buffer.from(request.content, 'base64').toString('utf8'));
    reports.push({ request, report });
    const status = writeStatuses.shift() || 201;
    return Response.json([200, 201].includes(status) ? { commit: { sha: 'c'.repeat(40) } } : { message: secret }, { status });
  };
  return { calls, reports, run: () => recordWeeklyCollectorStatus({ env, transport, now: () => now }) };
}

test('weekly report cadence uses UTC calendar weeks and a future/corrupt file cannot suppress updates', () => {
  assert.equal(continuityWeek(Date.parse('2026-12-20T23:59:59Z')), '2026-12-14');
  assert.equal(continuityWeek(Date.parse('2026-12-21T00:00:00Z')), '2026-12-21');
  assert.equal(needsContinuityReport(reportAt('2026-12-14T00:00:00Z'), now), false);
  assert.equal(needsContinuityReport(reportAt('2026-12-13T23:59:59Z'), now), true);
  assert.equal(needsContinuityReport(reportAt('2099-12-14T00:00:00Z'), now), true);
  assert.equal(needsContinuityReport({ ...reportAt('2026-12-14T00:00:00Z'), weekStarting: 'wrong' }, now), true);
  assert.equal(needsContinuityReport(null, now), true);
});

test('new weekly report records genuine status while publishing only whitelisted public fields', async () => {
  const raw = health(); raw.apiKey = secret; raw.collector.privateToken = env.LEGO_COLLECTOR_TOKEN; raw.collection.user = 'do not copy';
  const { calls, reports, run } = setup({ healthBody: raw });
  const result = await run(); assert.equal(result.state, 'recorded'); assert.equal(reports.length, 1);
  const { report, request } = reports[0];
  assert.equal(report.checkedAt, new Date(now).toISOString()); assert.equal(report.weekStarting, '2026-12-14');
  assert.equal(report.workflowRun, 'https://github.com/jbh-mine/lego-finder/actions/runs/123456');
  assert.equal(report.collectionResult, 'success'); assert.equal(report.health.collection.trackedProducts, 123);
  assert.equal(report.health.collector.lastSuccessAt, raw.collector.lastSuccessAt);
  assert.deepEqual(Object.keys(request).sort(), ['branch', 'content', 'message']);
  assert.match(request.message, /\[skip ci\]/); assert.equal(request.branch, 'main');
  const serialized = JSON.stringify(report);
  for (const value of [secret, env.BRICKOWL_API_KEY, env.LEGO_COLLECTOR_TOKEN, 'do not copy']) assert.equal(serialized.includes(value), false);
  for (const call of calls) {
    if (call.url.origin === 'https://api.github.com') {
      assert.equal(call.url.pathname, '/repos/jbh-mine/lego-finder/contents/' + CONTINUITY_REPORT_PATH);
      assert.equal(call.options.headers.Authorization, 'Bearer ' + secret);
      if (call.options.method === 'GET') assert.equal(call.url.searchParams.get('ref'), 'main');
    } else assert.equal(Object.hasOwn(call.options.headers, 'Authorization'), false);
    assert.equal(call.options.redirect, 'error');
  }
});

test('an already recorded week makes no public health request and no new commit', async () => {
  const { calls, reports, run } = setup({ previous: reportAt('2026-12-14T00:00:00Z') });
  assert.equal((await run()).state, 'current'); assert.equal(calls.length, 1); assert.equal(reports.length, 0);
});

test('the next week updates only the known report using its current blob SHA', async () => {
  const { calls, reports, run } = setup({ previous: reportAt('2026-12-07T00:00:00Z') });
  await run(); assert.equal(reports[0].request.sha, 'b'.repeat(40));
  const mutations = calls.filter(call => call.options.method !== 'GET'); assert.equal(mutations.length, 1);
  assert.equal(mutations[0].url.pathname, '/repos/jbh-mine/lego-finder/contents/.github/collection-status.json');
  assert.equal(mutations[0].options.method, 'PUT');
  assert.equal(Object.hasOwn(reports[0].request, 'force'), false);
});

test('a concurrent status update is refetched and never overwritten or force-pushed', async () => {
  const calls = []; let reads = 0, writes = 0;
  const transport = async (url, options) => {
    const u = new URL(url); calls.push({ u, options });
    if (u.origin !== 'https://api.github.com') return Response.json(health());
    if (options.method === 'GET') return Response.json(file(reportAt(++reads === 1 ? '2026-12-07T00:00:00Z' : '2026-12-18T04:00:00Z'), (reads === 1 ? 'b' : 'd').repeat(40)));
    writes++; return Response.json({ message: secret }, { status: 409 });
  };
  assert.equal((await recordWeeklyCollectorStatus({ env, transport, now: () => now })).state, 'current');
  assert.equal(reads, 2); assert.equal(writes, 1);
});

test('bounded conflict retries refresh the report SHA without staging any other repository files', async () => {
  let reads = 0, writes = 0; const shaValues = [];
  const transport = async (url, options) => {
    if (!url.startsWith('https://api.github.com')) return Response.json(health());
    assert.equal(new URL(url).pathname, '/repos/jbh-mine/lego-finder/contents/' + CONTINUITY_REPORT_PATH);
    if (options.method === 'GET') return Response.json(file(reportAt('2026-12-07T00:00:00Z'), String(++reads).repeat(40)));
    shaValues.push(JSON.parse(options.body).sha); writes++;
    return Response.json(writes === 1 ? {} : { commit: { sha: 'c'.repeat(40) } }, { status: writes === 1 ? 409 : 200 });
  };
  assert.equal((await recordWeeklyCollectorStatus({ env, transport, now: () => now })).state, 'recorded');
  assert.deepEqual(shaValues, ['1'.repeat(40), '2'.repeat(40)]);
  const failing = setup({ writeStatuses: [409, 409, 409] });
  await assert.rejects(failing.run(), hasCode('GITHUB_CONFLICT')); assert.equal(failing.reports.length, 3);
});

test('a health failure is recorded honestly with a safe code and cannot copy source errors into Git', async () => {
  const invalid = health(); invalid.collection.trackedProducts = -1; invalid.message = secret;
  const { reports, run } = setup({ healthBody: invalid }); await assert.rejects(run(), hasCode('HEALTH_INVALID'));
  assert.deepEqual(reports[0].report.health, { reachable: false, errorCode: 'HEALTH_INVALID' });
  const calls = []; const transport = async (url, options) => {
    if (!url.startsWith('https://api.github.com')) throw new Error(secret);
    if (options.method === 'GET') return Response.json({}, { status: 404 });
    calls.push(JSON.parse(Buffer.from(JSON.parse(options.body).content, 'base64').toString('utf8')));
    return Response.json({ commit: { sha: 'c'.repeat(40) } }, { status: 201 });
  };
  await assert.rejects(recordWeeklyCollectorStatus({ env: { ...env, COLLECTION_RESULT: 'failure' }, transport, now: () => now }), hasCode('HEALTH_UNAVAILABLE'));
  assert.equal(calls[0].collectionResult, 'failure'); assert.deepEqual(calls[0].health, { reachable: false, errorCode: 'HEALTH_UNAVAILABLE' });
  assert.equal(JSON.stringify(calls).includes(secret), false);
});

test('invalid public metadata, unsafe configuration and permission errors fail without exposing credentials', async () => {
  for (const change of [{ GITHUB_REF: 'refs/heads/untrusted' }, { REPORT_BRANCH: '../main' }, { GITHUB_REPOSITORY: 'owner/repo/contents/secret' },
    { GITHUB_TOKEN: '' }, { COLLECTION_RESULT: 'raw private error' }, { LEGO_SUPABASE_API_URL: 'https://user:password@example.com' }]) {
    let called = false;
    await assert.rejects(recordWeeklyCollectorStatus({ env: { ...env, ...change }, transport: () => { called = true; }, now: () => now }), hasCode('INVALID_CONFIGURATION'));
    assert.equal(called, false);
  }
  const denied = setup({ readStatuses: [403] }); await assert.rejects(denied.run(), hasCode('GITHUB_PERMISSION')); assert.equal(denied.reports.length, 0);
  for (const mutate of [h => { h.collector.lastSeenAt = '2099-12-18T00:00:00Z'; }, h => { h.collection.dueProducts = 999; }, h => { h.collector.mode = secret; }]) {
    const h = health(); mutate(h); assert.throws(() => publicCollectorHealth(h, now), hasCode('HEALTH_INVALID'));
  }
});
test('public capacity reporting includes only bounded measured numbers and an actual pause flag', () => {
  const raw = health(); raw.capacity = { mode: 'normal', databaseBytes: 14000000, legoBytes: 350000, dailyRows: 7, monthlyRows: 2,
    historyWritesPaused: false, secretKey: secret, otherData: env.BRICKOWL_API_KEY };
  assert.deepEqual(publicCollectorHealth(raw, now).capacity, { mode: 'normal', databaseBytes: 14000000, legoBytes: 350000, dailyRows: 7, monthlyRows: 2, historyWritesPaused: false });
  for (const bad of [{ mode: secret }, { databaseBytes: -1 }, { legoBytes: secret }, { dailyRows: 1.1 }, { monthlyRows: Infinity }, { historyWritesPaused: 'false' }]) {
    assert.throws(() => publicCollectorHealth({ ...raw, capacity: bad }, now), hasCode('HEALTH_INVALID'));
  }
});
