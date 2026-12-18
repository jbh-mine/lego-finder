import { pathToFileURL } from 'node:url';

const WORKFLOW = 'collect-brickowl.yml';
const WORKFLOW_PATH = '.github/workflows/' + WORKFLOW;
const MAX_BYTES = 1024 * 1024;
const STATES = new Set(['idle', 'running', 'succeeded', 'retrying', 'failed', 'needs-action', 'stalled']);
const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'stale']);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const time = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(x) && Number.isFinite(Date.parse(x));
export class WatchdogError extends Error {
  constructor(code) { super('Cloud collection recovery could not complete.'); this.code = code; }
}
const fail = code => { throw new WatchdogError(code); };
async function json(response) {
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BYTES)) fail('RESPONSE_INVALID');
  const reader = response.body?.getReader(); if (!reader) fail('RESPONSE_INVALID');
  const parts = []; let size = 0;
  try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); fail('RESPONSE_INVALID'); } parts.push(value); } }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail('RESPONSE_INVALID'); }
}
function config(env) {
  const repository = env.GITHUB_REPOSITORY, branch = env.RECOVERY_BRANCH;
  if (repository !== 'jbh-mine/lego-finder' || typeof branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) ||
      branch.includes('..') || env.GITHUB_REF !== 'refs/heads/' + branch || typeof env.GITHUB_TOKEN !== 'string' ||
      !/^[\x21-\x7e]{16,1024}$/.test(env.GITHUB_TOKEN)) fail('INVALID_CONFIGURATION');
  let url; try { url = new URL(env.LEGO_SUPABASE_API_URL); } catch { fail('INVALID_CONFIGURATION'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail('INVALID_CONFIGURATION');
  return { repository, branch, token: env.GITHUB_TOKEN, apiUrl: url.href.replace(/\/$/, ''), paused: env.LEGO_RECOVERY_PAUSED === 'true' };
}

// A separate standard GitHub runner checks the collection workflow. It never
// receives the Brick Owl key or the database collector token.
export async function recoverCloudCollection({ env = process.env, transport = fetch, now = Date.now } = {}) {
  const cfg = config(env), clock = now();
  if (!Number.isFinite(clock)) fail('INVALID_CONFIGURATION');
  if (cfg.paused) return { state: 'paused' };
  const root = 'https://api.github.com/repos/' + cfg.repository;
  const api = async (path, method = 'GET', body) => {
    let response;
    try { response = await transport(root + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
    catch { fail('GITHUB_UNAVAILABLE'); }
    if (response.redirected || response.url && new URL(response.url).origin !== 'https://api.github.com') fail('GITHUB_UNAVAILABLE');
    if ([401, 403].includes(response.status)) fail('GITHUB_PERMISSION');
    if (!response.ok) fail(response.status === 429 ? 'GITHUB_RATE_LIMITED' : 'GITHUB_UNAVAILABLE');
    return response;
  };
  const workflow = await json(await api('/actions/workflows/' + WORKFLOW));
  if (!object(workflow) || !Number.isSafeInteger(workflow.id) || workflow.id <= 0 || workflow.path !== WORKFLOW_PATH ||
      !['active', 'disabled_inactivity', 'disabled_manually', 'disabled_fork'].includes(workflow.state)) fail('RESPONSE_INVALID');
  if (workflow.state === 'disabled_manually' || workflow.state === 'disabled_fork') return { state: 'manual-stop' };
  const list = await json(await api('/actions/workflows/' + WORKFLOW + '/runs?branch=' + encodeURIComponent(cfg.branch) + '&per_page=20'));
  if (!object(list) || !Array.isArray(list.workflow_runs) || list.workflow_runs.length > 20) fail('RESPONSE_INVALID');
  const runs = list.workflow_runs;
  for (const run of runs) {
    if (!object(run) || !Number.isSafeInteger(run.id) || run.id <= 0 || run.head_branch !== cfg.branch ||
        !time(run.created_at) || Date.parse(run.created_at) > clock + 60000 ||
        ![...ACTIVE, 'completed'].includes(run.status) ||
        !(run.run_started_at == null || time(run.run_started_at) && Date.parse(run.run_started_at) <= clock + 60000)) fail('RESPONSE_INVALID');
  }
  runs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  let operation = null;
  try {
    const response = await transport(cfg.apiUrl + '/v1/brickowl/health', { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20000), headers: { Accept: 'application/json' } });
    if (response.ok && !response.redirected && (!response.url || new URL(response.url).origin === new URL(cfg.apiUrl).origin)) {
      const health = await json(response), candidate = health?.operations?.collector;
      if (health?.schemaVersion === 1 && health.provider === 'brickowl' && health.ok === true && object(candidate) && STATES.has(candidate.state) &&
          (candidate.lastSuccessAt === null || time(candidate.lastSuccessAt) && Date.parse(candidate.lastSuccessAt) <= clock + 60000) &&
          (candidate.nextRetryAt === null || time(candidate.nextRetryAt))) operation = candidate;
    }
  } catch { /* GitHub run evidence remains usable when the database is unreachable. */ }
  if (operation?.state === 'needs-action') return { state: 'needs-action' };
  if (operation?.nextRetryAt && Date.parse(operation.nextRetryAt) > clock) return { state: 'waiting', nextRetryAt: operation.nextRetryAt };
  const active = runs.find(run => ACTIVE.has(run.status));
  if (active) {
    // Native job deadlines normally recover a hung process. Only an actual
    // in-progress collection older than 50 minutes is cancelled; queued or
    // approval-waiting jobs are never treated as permission bypasses.
    const age = clock - Date.parse(active.run_started_at || active.created_at);
    const collected = operation?.lastSuccessAt && Date.parse(operation.lastSuccessAt) >= Date.parse(active.run_started_at || active.created_at);
    if (active.status !== 'in_progress' || age <= 50 * 60000 || collected) return { state: 'already-running', runId: active.id };
    await api('/actions/runs/' + active.id + '/cancel', 'POST');
  }
  const latest = runs[0], started = latest && Date.parse(latest.run_started_at || latest.created_at);
  if (!active && workflow.state === 'active') {
    if (latest?.conclusion === 'action_required') return { state: 'needs-action' };
    const actualSuccess = operation?.state === 'succeeded' && operation.lastSuccessAt ? Date.parse(operation.lastSuccessAt) : null;
    const failedSinceSuccess = latest?.status === 'completed' && FAILED.has(latest.conclusion) && (actualSuccess === null || actualSuccess < started);
    const successfulRun = runs.find(run => run.status === 'completed' && run.conclusion === 'success');
    const lastSuccess = actualSuccess ?? (successfulRun ? Date.parse(successfulRun.created_at) : null);
    if (!failedSinceSuccess && lastSuccess !== null && clock - lastSuccess <= 90 * 60000) return { state: 'healthy' };
  }
  if (workflow.state === 'disabled_inactivity') await api('/actions/workflows/' + WORKFLOW + '/enable', 'PUT');
  // Dispatch is deliberately not retried after an ambiguous network result.
  // The next watchdog checks active runs before deciding whether to try again.
  await api('/actions/workflows/' + WORKFLOW + '/dispatches', 'POST', { ref: cfg.branch });
  return { state: 'dispatched', reason: workflow.state === 'disabled_inactivity' ? 'reactivated' : active ? 'stalled-run' : 'failed-or-missed-run' };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  recoverCloudCollection().then(result => console.log(JSON.stringify({ event: 'brickowl-watchdog', ...result })))
    .catch(error => { console.error(JSON.stringify({ event: 'brickowl-watchdog-failed', errorCode: error instanceof WatchdogError ? error.code : 'RECOVERY_FAILED' })); process.exitCode = 1; });
}