const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { refreshContent, errorCode, scheduledRunId } = require('../refresh-content.cjs');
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

const boundary = Date.parse('2026-12-18T07:32:00.000Z');
const at = time => new Date(time).toISOString();
const HOUR = 3600000;
const pair = source => ({ sources: { catalog: { ...source }, funding: { ...source } } });
const scheduledRow = time => ({
  state: 'succeeded', ...snapshot, lastSuccessAt: at(time), lastScheduledSuccessAt: at(time), lastScheduledRunId: '123',
});
test('only the first attempt of a schedule is identified as a natural trigger', () => {
  const env = { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '123' };
  assert.equal(scheduledRunId(env), '123');
  assert.equal(scheduledRunId({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }), null);
  assert.equal(scheduledRunId({ ...env, GITHUB_RUN_ATTEMPT: '2' }), null);
  assert.equal(scheduledRunId({}), null);
  assert.throws(() => scheduledRunId({ ...env, GITHUB_RUN_ID: '123/path' }));
});
test('first scheduled run collects both after manual success and a later manual run preserves the proof', async t => {
  const options = await fixture(t, pair({ state: 'succeeded', lastSuccessAt: at(boundary - 5000), ...snapshot }));
  const calls = [];
  const result = await refreshContent({ ...options, runId: '321', now: () => boundary, run: async name => calls.push(name) });
  assert.deepEqual(calls, ['catalog', 'funding']);
  const manual = await refreshContent({ ...options, force: true, now: () => boundary + HOUR, run: async () => {} });
  for (const key of ['catalog', 'funding']) {
    assert.equal(result.report.sources[key].lastScheduledSuccessAt, at(boundary));
    assert.equal(result.report.sources[key].lastScheduledRunId, '321');
    assert.equal(manual.report.sources[key].lastScheduledSuccessAt, at(boundary));
    assert.equal(manual.report.sources[key].lastScheduledRunId, '321');
    assert.equal(manual.report.sources[key].lastSuccessAt, at(boundary + HOUR));
  }
});
test('a delayed run yesterday does not push the next refresh back another six hours', async t => {
  const options = await fixture(t, pair(scheduledRow(boundary - 23 * HOUR)));
  const logs = [];
  for (const offset of [-12 * HOUR, -6 * HOUR, -1]) {
    const result = await refreshContent({ ...options, runId: '222', now: () => boundary + offset, log: row => logs.push(row),
      run: () => assert.fail('not due'), write: () => assert.fail('no empty publication') });
    assert.equal(result.changed, false);
  }
  assert.equal(logs.length, 6);
  assert.ok(logs.every(row => row.reason === 'scheduled-already-collected'));
  const due = await refreshContent({ ...options, runId: '456', now: () => boundary, run: async () => {} });
  assert.equal(due.report.sources.catalog.lastScheduledRunId, '456');
  assert.equal(due.report.sources.funding.lastScheduledRunId, '456');
});
test('a missed daily slot is caught up once and protected sources retain their own previous success', async t => {
  const old = pair(scheduledRow(boundary - 24 * HOUR));
  Object.assign(old.sources.funding, { state: 'failed', nextRetryAt: at(boundary + 8 * HOUR) });
  const options = await fixture(t, old);
  const calls = [];
  for (const [hours, id] of [[6, '301'], [12, '302'], [18, '303']]) {
    await refreshContent({ ...options, runId: id, now: () => boundary + hours * HOUR, run: async name => calls.push([name, id]) });
  }
  assert.deepEqual(calls, [['catalog', '301'], ['funding', '302']]);
});
test('a scheduled source failure must not be presented as a new scheduled success', async t => {
  const options = await fixture(t, pair(scheduledRow(boundary - 24 * HOUR)));
  const result = await refreshContent({ ...options, runId: '456', now: () => boundary,
    run: async name => { if (name === 'funding') throw new Error('failed'); } });
  assert.equal(result.failed, true);
  assert.equal(result.report.sources.catalog.lastScheduledRunId, '456');
  assert.equal(result.report.sources.funding.lastScheduledRunId, '123');
  assert.equal(result.report.sources.funding.lastScheduledSuccessAt, at(boundary - 24 * HOUR));
});
test('daily slot and six-hour recovery checks match the only workflow publishing the catalog', async () => {
  const workflows = path.resolve(__dirname, '../../.github/workflows');
  const refresh = await fs.readFile(path.join(workflows, 'refresh-content.yml'), 'utf8');
  assert.match(refresh, /cron: '32 1,7,13,19 \* \* \*'/);
  const weekly = await fs.readFile(path.join(workflows, 'auto-update-images.yml'), 'utf8');
  assert.doesNotMatch(weekly, /fetch-catalog|git add .*public\/data\/catalog/);
});
