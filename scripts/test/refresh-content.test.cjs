const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { refreshContent, errorCode } = require('../refresh-content.cjs');
const NOW = Date.parse('2026-12-18T07:00:00Z');
const snapshot = { dataUpdatedAt: '2026-12-17T07:00:00.000Z', itemCount: 25 };
async function fixture(t, old) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lego-content-'));
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('lego-content-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  if (old) { await fs.mkdir(path.join(root, 'public/data'), { recursive: true }); await fs.writeFile(path.join(root, 'public/data/content-updates.json'), JSON.stringify(old)); }
  return { root, now: () => NOW, log: () => {}, describe: async () => snapshot };
}
const transient = () => Object.assign(new Error('private arbitrary provider body'), { code: 75, stderr: JSON.stringify({ event: 'content-source-error', errorCode: 'SOURCE_UNAVAILABLE' }) });
test('transient errors retry only the failed source and record actual success', async t => {
  const options = await fixture(t); const calls = [], waits = []; let n = 0;
  const result = await refreshContent({ ...options, run: async source => { calls.push(source); if (source === 'catalog' && ++n < 3) throw transient(); }, wait: async ms => waits.push(ms) });
  assert.deepEqual(calls, ['catalog', 'catalog', 'catalog', 'funding']); assert.deepEqual(waits, [2000, 4000]);
  assert.equal(result.failed, false); assert.equal(result.report.sources.catalog.state, 'succeeded');
  assert.equal(result.report.sources.catalog.consecutiveFailures, 0); assert.equal(result.report.sources.catalog.lastErrorCode, 'SOURCE_UNAVAILABLE');
  assert.equal(result.report.sources.catalog.lastSuccessAt, new Date(NOW).toISOString());
  assert.equal(JSON.stringify(result.report).includes('private arbitrary'), false);
});
test('a blocked source retains the last good timestamp while the other source updates', async t => {
  const good = new Date(NOW - 2 * 86400000).toISOString();
  const options = await fixture(t, { sources: { catalog: { state: 'succeeded', lastSuccessAt: good, ...snapshot } } });
  const calls = []; const result = await refreshContent({ ...options, run: async name => { calls.push(name); if (name === 'catalog') throw Object.assign(new Error(), { code: 1, stderr: JSON.stringify({ event: 'content-source-error', errorCode: 'SOURCE_BLOCKED' }) }); } });
  assert.deepEqual(calls, ['catalog', 'funding']); assert.equal(result.failed, true);
  assert.equal(result.report.sources.catalog.state, 'needs-action'); assert.equal(result.report.sources.catalog.lastSuccessAt, good);
  assert.equal(result.report.sources.catalog.dataUpdatedAt, snapshot.dataUpdatedAt); assert.equal(result.report.sources.funding.state, 'succeeded');
});
test('healthy daily snapshots skip without a status rewrite or empty activity', async t => {
  const options = await fixture(t, { checkedAt: new Date(NOW - 3600000).toISOString(), sources: Object.fromEntries(['catalog', 'funding'].map(name => [name, { state: 'succeeded', lastSuccessAt: new Date(NOW - 3600000).toISOString() }])) });
  const result = await refreshContent({ ...options, run: () => assert.fail('not due'), write: () => assert.fail('no meaningless status rewrite') });
  assert.equal(result.changed, false); assert.equal(result.failed, false);
});
test('exhausted temporary errors are bounded and deferred six hours', async t => {
  const options = await fixture(t); let attempts = 0;
  const result = await refreshContent({ ...options, run: async name => { if (name === 'catalog') { attempts++; throw transient(); } }, wait: async () => {} });
  assert.equal(attempts, 3); assert.equal(result.report.sources.catalog.state, 'failed');
  assert.equal(Date.parse(result.report.sources.catalog.nextRetryAt), NOW + 6 * 3600000);
});
test('failure after a recent success retries when its backoff expires', async t => {
  const options = await fixture(t, { sources: { catalog: { state: 'failed', lastSuccessAt: new Date(NOW - 3600000).toISOString(), nextRetryAt: new Date(NOW - 1).toISOString() }, funding: { state: 'succeeded', lastSuccessAt: new Date(NOW).toISOString() } } });
  const calls = []; await refreshContent({ ...options, run: async name => calls.push(name) }); assert.deepEqual(calls, ['catalog']);
});
test('provider backoff survives scheduled and forced refreshes', async t => {
  const options = await fixture(t, { sources: { catalog: { state: 'failed', nextRetryAt: new Date(NOW + 3600000).toISOString() }, funding: { state: 'succeeded', lastSuccessAt: new Date(NOW).toISOString() } } });
  const skipped = await refreshContent({ ...options, run: () => assert.fail('backoff') }); assert.equal(skipped.changed, false);
  const calls = []; await refreshContent({ ...options, force: true, run: async name => calls.push(name) }); assert.deepEqual(calls, ['funding']);
});
test('exit zero without validated source output is a failure', async t => {
  const options = await fixture(t); const result = await refreshContent({ ...options, run: async () => {}, describe: async () => { throw new Error('no actual data'); } });
  assert.equal(result.failed, true); assert.equal(result.report.sources.catalog.lastSuccessAt, null);
});
test('only safe error enums reach the public status', () => {
  assert.equal(errorCode({ stderr: JSON.stringify({ event: 'content-source-error', errorCode: 'SECRET_TOKEN=private' }) }), 'UPDATE_FAILED');
  assert.equal(errorCode({ killed: true }), 'TIMEOUT');
});
test('Retry-After is honored and long provider backoff is deferred without extra requests', async t => {
  const options = await fixture(t); const waits = []; let attempts = 0;
  const result = await refreshContent({ ...options, run: async name => { if (name === 'catalog') { attempts++; throw Object.assign(new Error(), { code: 75, stderr: JSON.stringify({ event: 'content-source-error', errorCode: 'SOURCE_UNAVAILABLE', retryAfterSeconds: 86400 }) }); } }, wait: async ms => waits.push(ms) });
  assert.equal(attempts, 1); assert.deepEqual(waits, []); assert.equal(Date.parse(result.report.sources.catalog.nextRetryAt), NOW + 86400000);
});
