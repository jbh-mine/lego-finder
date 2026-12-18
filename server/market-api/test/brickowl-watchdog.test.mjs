import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverCloudCollection } from '../brickowl-watchdog.mjs';
const clock = Date.parse('2026-12-18T07:47:00Z');
const secret = 'watchdog-test-token-not-real-000000';
const env = { GITHUB_REPOSITORY: 'jbh-mine/lego-finder', RECOVERY_BRANCH: 'main', GITHUB_REF: 'refs/heads/main', GITHUB_TOKEN: secret,
  LEGO_SUPABASE_API_URL: 'https://project.supabase.co/functions/v1/lego-market-api' };
const at = minutes => new Date(clock - minutes * 60000).toISOString();
const run = (overrides = {}) => ({ id: 1234, head_branch: 'main', created_at: at(30), run_started_at: at(29), status: 'completed', conclusion: 'success', ...overrides });
const op = (overrides = {}) => ({ state: 'succeeded', lastSuccessAt: at(28), nextRetryAt: null, ...overrides });
function setup({ state = 'active', runs = [run()], operation = op(), workflowPatch = {}, apiStatus = null, dispatchLost = false, healthUnavailable = false } = {}) {
  const calls = [];
  const transport = async (url, options) => {
    const u = new URL(url); calls.push({ url: u, options });
    if (u.origin !== 'https://api.github.com') {
      if (healthUnavailable) throw new Error(secret);
      return Response.json({ schemaVersion: 1, provider: 'brickowl', ok: true, operations: operation ? { collector: operation } : undefined });
    }
    if (apiStatus) return Response.json({ message: secret }, { status: apiStatus });
    if (u.pathname.endsWith('/dispatches')) { if (dispatchLost) throw new Error(secret); return new Response(null, { status: 204 }); }
    if (u.pathname.endsWith('/enable')) return new Response(null, { status: 204 });
    if (u.pathname.endsWith('/cancel')) return new Response(null, { status: 202 });
    if (u.pathname.endsWith('/runs')) return Response.json({ workflow_runs: runs });
    return Response.json({ id: 55, path: '.github/workflows/collect-brickowl.yml', state, ...workflowPatch });
  };
  return { calls, execute: (overrides = {}) => recoverCloudCollection({ env: { ...env, ...overrides }, transport, now: () => clock }) };
}
const mutations = calls => calls.filter(c => c.options.method !== 'GET');

test('healthy collection requires no mutation and the GitHub token never reaches the public API', async () => {
  const s = setup(); assert.equal((await s.execute()).state, 'healthy'); assert.equal(mutations(s.calls).length, 0);
  for (const c of s.calls) {
    if (c.url.origin === 'https://api.github.com') assert.equal(c.options.headers.Authorization, 'Bearer ' + secret);
    else assert.equal(Object.hasOwn(c.options.headers, 'Authorization'), false);
    assert.equal(c.url.href.includes(secret), false); assert.equal(c.options.redirect, 'error');
  }
});

test('a failed collection is dispatched once on the default branch', async () => {
  const s = setup({ runs: [run({ conclusion: 'failure' })], operation: op({ state: 'failed', lastSuccessAt: at(100) }) });
  assert.deepEqual(await s.execute(), { state: 'dispatched', reason: 'failed-or-missed-run' });
  const writes = mutations(s.calls); assert.equal(writes.length, 1);
  assert.equal(writes[0].url.pathname, '/repos/jbh-mine/lego-finder/actions/workflows/collect-brickowl.yml/dispatches');
  assert.deepEqual(JSON.parse(writes[0].options.body), { ref: 'main' });
});

test('authentication intervention, explicit pauses and future retry times are respected', async () => {
  for (const [operation, expected] of [[op({ state: 'needs-action' }), 'needs-action'], [op({ state: 'retrying', nextRetryAt: new Date(clock + 60000).toISOString() }), 'waiting']]) {
    const s = setup({ operation, runs: [run({ conclusion: 'failure' })] }); assert.equal((await s.execute()).state, expected); assert.equal(mutations(s.calls).length, 0);
  }
  for (const state of ['disabled_manually', 'disabled_fork']) {
    const s = setup({ state }); assert.equal((await s.execute()).state, 'manual-stop'); assert.equal(mutations(s.calls).length, 0);
  }
  const paused = setup(); assert.equal((await paused.execute({ LEGO_RECOVERY_PAUSED: 'true' })).state, 'paused'); assert.equal(paused.calls.length, 0);
});

test('an existing queued, waiting or recent running job is not duplicated', async () => {
  for (const status of ['queued', 'waiting', 'pending', 'in_progress']) {
    const s = setup({ runs: [run({ status, conclusion: null })], operation: op({ state: 'running', lastSuccessAt: at(180) }) });
    assert.equal((await s.execute()).state, 'already-running'); assert.equal(mutations(s.calls).length, 0);
  }
});

test('an expired in-progress collection can be cancelled and recovered without touching other runs', async () => {
  const s = setup({ runs: [run({ status: 'in_progress', conclusion: null, created_at: at(65), run_started_at: at(60) })], operation: op({ state: 'stalled', lastSuccessAt: at(180) }) });
  assert.equal((await s.execute()).reason, 'stalled-run');
  const writes = mutations(s.calls); assert.equal(writes.length, 2);
  assert.equal(writes[0].url.pathname, '/repos/jbh-mine/lego-finder/actions/runs/1234/cancel');
  assert.ok(writes[1].url.pathname.endsWith('/collect-brickowl.yml/dispatches'));
  // A successful collection waiting only for another job is not cancelled.
  const collected = setup({ runs: [run({ status: 'in_progress', conclusion: null, created_at: at(65), run_started_at: at(60) })], operation: op({ lastSuccessAt: at(55) }) });
  assert.equal((await collected.execute()).state, 'already-running'); assert.equal(mutations(collected.calls).length, 0);
});

test('automatic inactivity disablement is re-enabled but intentional stops are preserved', async () => {
  const s = setup({ state: 'disabled_inactivity', runs: [], operation: null });
  assert.deepEqual(await s.execute(), { state: 'dispatched', reason: 'reactivated' });
  const writes = mutations(s.calls); assert.equal(writes.length, 2);
  assert.ok(writes[0].url.pathname.endsWith('/collect-brickowl.yml/enable')); assert.equal(writes[0].options.method, 'PUT');
});

test('missing or old successful runs recover when database health cannot be reached', async () => {
  for (const runs of [[], [run({ created_at: at(180), run_started_at: at(179) })]]) {
    const s = setup({ runs, healthUnavailable: true }); assert.equal((await s.execute()).state, 'dispatched'); assert.equal(mutations(s.calls).length, 1);
  }
});

test('a workflow failure after successful collection does not repeatedly rerun healthy price work', async () => {
  const s = setup({ runs: [run({ conclusion: 'failure' })], operation: op({ lastSuccessAt: at(28) }) });
  assert.equal((await s.execute()).state, 'healthy'); assert.equal(mutations(s.calls).length, 0);
  const approval = setup({ runs: [run({ conclusion: 'action_required' })], operation: null });
  assert.equal((await approval.execute()).state, 'needs-action'); assert.equal(mutations(approval.calls).length, 0);
});

test('ambiguous dispatch failures are not blindly retried and raw errors are hidden', async () => {
  const s = setup({ runs: [], operation: null, dispatchLost: true });
  await assert.rejects(s.execute(), e => e.code === 'GITHUB_UNAVAILABLE' && !e.message.includes(secret));
  assert.equal(mutations(s.calls).length, 1);
  const denied = setup({ apiStatus: 403 }); await assert.rejects(denied.execute(), e => e.code === 'GITHUB_PERMISSION' && !e.message.includes(secret));
});

test('unexpected workflows, branches and malformed run evidence cannot trigger changes', async () => {
  for (const s of [setup({ workflowPatch: { path: '.github/workflows/other.yml' } }), setup({ runs: [run({ head_branch: 'other' })] }), setup({ runs: [run({ created_at: new Date(clock + 600000).toISOString() })] })]) {
    await assert.rejects(s.execute(), e => e.code === 'RESPONSE_INVALID'); assert.equal(mutations(s.calls).length, 0);
  }
  const invalid = setup(); await assert.rejects(invalid.execute({ GITHUB_REPOSITORY: 'someone/other' }), e => e.code === 'INVALID_CONFIGURATION'); assert.equal(invalid.calls.length, 0);
});