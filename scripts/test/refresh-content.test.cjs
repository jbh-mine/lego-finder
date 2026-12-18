const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { refreshContent, errorCode, scheduledRunId, recoveryRunId } = require('../refresh-content.cjs');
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

const recoveryTime = boundary + HOUR / 2;
const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '777', RECOVERY_SLOT: '2026-12-18' };
test('only first-attempt recovery dispatches for the current UTC slot after the grace period qualify', () => {
  assert.equal(recoveryRunId(dispatch, false, recoveryTime), '777');
  assert.equal(recoveryRunId(dispatch, false, boundary + 24 * HOUR - 1), '777');
  assert.equal(recoveryRunId({ ...dispatch, RECOVERY_SLOT: '' }, false, recoveryTime), null);
  assert.equal(recoveryRunId({}, false, recoveryTime), null);
  assert.throws(() => recoveryRunId(dispatch, true, recoveryTime));
  assert.throws(() => recoveryRunId(dispatch, false, recoveryTime - 1));
  assert.throws(() => recoveryRunId(dispatch, false, boundary + 24 * HOUR));
  for (const bad of [{ GITHUB_EVENT_NAME: 'schedule' }, { GITHUB_RUN_ID: '777/evil' }, { GITHUB_RUN_ATTEMPT: '2' },
    { RECOVERY_SLOT: '2026-12-19' }, { RECOVERY_SLOT: '2026-12-18\n' }, { RECOVERY_SLOT: '--force' }]) {
    assert.throws(() => recoveryRunId({ ...dispatch, ...bad }, false, recoveryTime));
  }
});
test('recovery after a manual collection is independent of native schedule and avoids duplicate work on late arrival', async t => {
  const options = await fixture(t, pair({ ...scheduledRow(boundary - 23 * HOUR), lastSuccessAt: at(boundary + 10000) }));
  const logs = [], calls = [];
  const result = await refreshContent({ ...options, now: () => recoveryTime, recoveryId: '777',
    run: async name => calls.push(name), log: row => logs.push(row) });
  assert.deepEqual(calls, ['catalog', 'funding']);
  assert.equal(logs.length, 2);
  assert.ok(logs.every(row => row.event === 'content-source-success' && row.recoveryRunId === '777' && row.scheduledRunId === null));
  for (const row of Object.values(result.report.sources)) {
    assert.equal(row.lastRecoverySuccessAt, at(recoveryTime));
    assert.equal(row.lastRecoveryRunId, '777');
    assert.equal(row.lastScheduledSuccessAt, at(boundary - 23 * HOUR));
    assert.equal(row.lastScheduledRunId, '123');
  }
  for (const ids of [{ runId: '888' }, { recoveryId: '889' }]) {
    const skipped = await refreshContent({ ...options, ...ids, now: () => boundary + 4 * HOUR,
      run: () => assert.fail('already collected'), write: () => assert.fail('no rewrite') });
    assert.equal(skipped.changed, false);
  }
  const manual = await refreshContent({ ...options, force: true, now: () => boundary + 5 * HOUR, run: async () => {} });
  assert.equal(manual.report.sources.catalog.lastRecoveryRunId, '777');
  assert.equal(manual.report.sources.catalog.lastScheduledRunId, '123');
  const tomorrow = await refreshContent({ ...options, runId: '999', now: () => boundary + 24 * HOUR, run: async () => {} });
  assert.equal(tomorrow.report.sources.funding.lastScheduledRunId, '999');
  assert.equal(tomorrow.report.sources.funding.lastRecoveryRunId, '777');
});
test('recovery skips the healthy scheduled source and never records a failed attempt as a success', async t => {
  const old = pair(scheduledRow(boundary));
  old.sources.funding = { state: 'failed', lastSuccessAt: at(boundary - HOUR), lastRecoverySuccessAt: at(boundary - HOUR), lastRecoveryRunId: '99' };
  const options = await fixture(t, old);
  const calls = [];
  const failed = await refreshContent({ ...options, now: () => recoveryTime, recoveryId: '777',
    run: async name => { calls.push(name); throw new Error('unavailable'); } });
  assert.deepEqual(calls, ['funding']);
  assert.equal(failed.failed, true);
  assert.equal(failed.report.sources.catalog.lastRecoveryRunId, null);
  assert.equal(failed.report.sources.funding.lastRecoveryRunId, '99');
  const recovered = await refreshContent({ ...options, now: () => recoveryTime + 6 * HOUR, recoveryId: '778',
    run: async name => calls.push(name) });
  assert.deepEqual(calls, ['funding', 'funding']);
  assert.equal(recovered.report.sources.funding.lastRecoveryRunId, '778');
  assert.equal(recovered.report.sources.funding.lastScheduledRunId, null);
});
test('recovery respects provider deadlines and manual holds and rejects conflicting triggers', async t => {
  const options = await fixture(t, { sources: {
    catalog: { state: 'failed', nextRetryAt: at(recoveryTime + HOUR) },
    funding: { state: 'needs-action', nextRetryAt: null },
  } });
  const guarded = { ...options, now: () => recoveryTime, recoveryId: '777', run: () => assert.fail('protected') };
  assert.equal((await refreshContent(guarded)).changed, false);
  await assert.rejects(refreshContent({ ...guarded, force: true }), /Invalid recovery/);
  await assert.rejects(refreshContent({ ...guarded, runId: '778' }), /Invalid recovery/);
});
test('recovery input is bound through the environment and skipped refreshes still verify the public site', async () => {
  const workflow = await fs.readFile(path.resolve(__dirname, '../../.github/workflows/refresh-content.yml'), 'utf8');
  const references = workflow.split(/\r?\n/).filter(line => line.includes('inputs.recovery_slot'));
  assert.deepEqual(references.map(line => line.trim()), ['RECOVERY_SLOT: $' + '{{ inputs.recovery_slot }}']);
  assert.match(workflow, /if: steps\.refresh\.outputs\.changed != ''/);
  assert.match(workflow, /if \[\[ "\$CHANGED" != true \]\] && node scripts\/verify-content-publication\.cjs/);
});

test('first invalid funding response gets one guarded recheck and preserves catalog proof', async t => {
  const options = await fixture(t);
  const log = [];
  const err = Object.assign(new Error(), {code:1,stderr:JSON.stringify({event:'content-source-error',errorCode:'SOURCE_INVALID',diagnostic:'MODEL_MISSING'})});
  const fail = async name => { if (name === 'funding') throw err; };
  const initial = await refreshContent({ ...options, now:()=>recoveryTime, recoveryId:'701', run:fail, log:x=>log.push(x) });
  assert.equal(initial.report.sources.funding.nextRetryAt, at(recoveryTime + 600000));
  assert.equal(initial.report.sources.funding.state, 'failed');
  assert.equal(log.find(r=>r.source==='funding').diagnostic,'MODEL_MISSING');
  const deferred = await refreshContent({ ...options, now:()=>recoveryTime+599999, recoveryId:'702', run:async()=>assert.fail('early') });
  assert.equal(deferred.changed, false);
  const next = await refreshContent({ ...options, now:()=>recoveryTime+600000, recoveryId:'703', run:fail });
  assert.equal(next.report.sources.funding.nextRetryAt,at(recoveryTime+600000+6*HOUR));
  assert.equal(next.report.sources.funding.state,'needs-action');
  assert.equal(next.report.sources.catalog.lastRecoveryRunId,'701');
});
test('a supplied retry interval or a blocked source never takes the short recheck path', async t => {
  for (const [errorCode,retryAfterSeconds] of [['SOURCE_INVALID',7200],['SOURCE_BLOCKED',0],['SOURCE_INVALID',86400]]) {
    const options=await fixture(t);
    const events=[];
    const res=await refreshContent({ ...options, now:()=>recoveryTime, recoveryId:'704', log:row=>events.push(row),run:async name=>{
      if(name==='funding') throw Object.assign(new Error(),{code:1,stderr:JSON.stringify({event:'content-source-error',errorCode,retryAfterSeconds,diagnostic:'unsafe response text'})});
    }});
    assert.equal(res.report.sources.funding.nextRetryAt,at(recoveryTime+Math.max(6*HOUR,retryAfterSeconds*1000)));
    assert.equal(JSON.stringify(events).includes('unsafe response text'),false);
  }
});
