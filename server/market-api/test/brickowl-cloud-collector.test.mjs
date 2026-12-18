import test from 'node:test';
import assert from 'node:assert/strict';
import { BrickOwlCloudCollector } from '../brickowl-cloud-collector.mjs';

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
