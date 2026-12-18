#!/usr/bin/env node
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const STATUS_PATH = 'public/data/content-updates.json';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const CHECK_MS = 6 * 60 * 60 * 1000;
// 07:32 UTC = 16:32 KST. Use a fixed daily boundary so queue delays do
// not push the next day's collection into the following six-hour slot.
const DAILY_OFFSET_MS = (7 * 60 + 32) * 60000;
const validRunId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
function scheduledRunId(env) {
  if (env.GITHUB_EVENT_NAME !== 'schedule' || env.GITHUB_RUN_ATTEMPT !== '1') return null;
  if (!validRunId(env.GITHUB_RUN_ID)) throw new Error('Missing scheduled run ID');
  return env.GITHUB_RUN_ID;
}
function dailyBoundary(time) {
  return Math.floor((time - DAILY_OFFSET_MS) / REFRESH_MS) * REFRESH_MS + DAILY_OFFSET_MS;
}
// Never let a queued dispatch carry over into the next daily window.
function recoveryRunId(env, force, time) {
  const slot = env.RECOVERY_SLOT;
  if (slot == null || slot === '') return null;
  const boundary = dailyBoundary(time);
  if (force || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      !validRunId(env.GITHUB_RUN_ID) || slot !== new Date(boundary).toISOString().slice(0, 10) ||
      time < boundary + 30 * 60000) throw new Error('Invalid recovery request');
  return env.GITHUB_RUN_ID;
}
function skipReason(source, time, force, automated) {
  if (source.nextRetryAt && Date.parse(source.nextRetryAt) > time) return 'retry-wait';
  if (!force && source.state === 'needs-action' && !source.nextRetryAt) return 'needs-action';
  if (force || source.state !== 'succeeded' || !source.lastSuccessAt) return null;
  if (automated) {
    const boundary = dailyBoundary(time);
    const current = value => Date.parse(value) >= boundary && Date.parse(value) <= time;
    if (current(source.lastScheduledSuccessAt)) return 'scheduled-already-collected';
    if (current(source.lastRecoverySuccessAt)) return 'recovery-already-collected';
    return null;
  }
  return time - Date.parse(source.lastSuccessAt) < REFRESH_MS ? 'recent-success' : null;
}
const SAFE_CODES = new Set(['SOURCE_UNAVAILABLE', 'SOURCE_BLOCKED', 'SOURCE_INVALID', 'TIMEOUT', 'UPDATE_FAILED']);
const SOURCES = { catalog: ['scripts/fetch-catalog.js'], funding: ['scripts/fetch-funding.js', '--apply'] };
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
async function readJson(filename) { try { return JSON.parse(await fs.readFile(filename, 'utf8')); } catch { return null; } }
function previousSource(value) {
  const result = { state: 'idle', lastAttemptAt: null, lastSuccessAt: null, lastScheduledSuccessAt: null, lastScheduledRunId: null, lastRecoverySuccessAt: null, lastRecoveryRunId: null, lastErrorAt: null, lastErrorCode: null, consecutiveFailures: 0, nextRetryAt: null, dataUpdatedAt: null, itemCount: null };
  if (!object(value)) return result;
  if (['idle', 'succeeded', 'failed', 'needs-action'].includes(value.state)) result.state = value.state;
  for (const name of ['lastAttemptAt', 'lastSuccessAt', 'lastErrorAt', 'nextRetryAt', 'dataUpdatedAt']) if (timestamp(value[name])) result[name] = value[name];
  if (timestamp(value.lastScheduledSuccessAt) && validRunId(value.lastScheduledRunId) &&
      Date.parse(value.lastScheduledSuccessAt) <= Date.parse(result.lastSuccessAt)) {
    result.lastScheduledSuccessAt = value.lastScheduledSuccessAt;
    result.lastScheduledRunId = value.lastScheduledRunId;
  }
  if (timestamp(value.lastRecoverySuccessAt) && validRunId(value.lastRecoveryRunId) &&
      Date.parse(value.lastRecoverySuccessAt) <= Date.parse(result.lastSuccessAt)) {
    result.lastRecoverySuccessAt = value.lastRecoverySuccessAt;
    result.lastRecoveryRunId = value.lastRecoveryRunId;
  }
  if (SAFE_CODES.has(value.lastErrorCode)) result.lastErrorCode = value.lastErrorCode;
  if (Number.isSafeInteger(value.consecutiveFailures) && value.consecutiveFailures >= 0) result.consecutiveFailures = Math.min(value.consecutiveFailures, 1000000);
  if (Number.isSafeInteger(value.itemCount) && value.itemCount >= 0) result.itemCount = value.itemCount;
  return result;
}

// Only recheck the first validation error promptly. An explicit provider
// deadline (including an unrepresentable one) takes priority over this policy.
function validationRecheck(name, source, delay) {
  return name === 'funding' && source.lastErrorCode === 'SOURCE_INVALID' &&
    source.consecutiveFailures === 1 && delay === 0;
}
function sourceDiagnostic(error) {
  for (const line of String(error?.stderr || '').split('\n')) {
    try {
      const row = JSON.parse(line);
      if (row.event === 'content-source-error' && typeof row.diagnostic === 'string' &&
          /^[A-Z][A-Z0-9_]{1,39}$/.test(row.diagnostic)) return row.diagnostic;
    } catch {}
  }
  return undefined;
}
function errorCode(error) {
  if (error?.killed || error?.code === 'ETIMEDOUT') return 'TIMEOUT';
  for (const line of String(error?.stderr || '').split('\n')) {
    try { const row = JSON.parse(line); if (row.event === 'content-source-error' && SAFE_CODES.has(row.errorCode)) return row.errorCode; } catch {}
  }
  return 'UPDATE_FAILED';
}
function retryAfterMs(error) {
  for (const line of String(error?.stderr || '').split('\n')) {
    try { const row = JSON.parse(line); if (row.event === 'content-source-error' && row.retryAfterSeconds > 0) { const delay = row.retryAfterSeconds * 1000; return Number.isSafeInteger(delay) && delay <= 253402300799999 - Date.now() ? delay : null; } } catch {}
  }
  return 0;
}
async function executeSource(name, { root, signal } = {}) {
  return execute(process.execPath, SOURCES[name], { cwd: root, timeout: 5 * 60 * 1000, killSignal: 'SIGTERM', maxBuffer: 2 * 1024 * 1024, signal, windowsHide: true });
}
async function describeSource(name, root) {
  const value = await readJson(path.join(root, name === 'catalog' ? 'public/data/catalog/manifest.json' : 'src/data/bdpUpcoming.json'));
  const date = name === 'catalog' ? value?.generatedAt : value?.meta?.checkedAt || value?.meta?.retrievedAt;
  const count = name === 'catalog' ? value?.counts?.sets : value?.upcoming?.length;
  if (!timestamp(date) || !Number.isSafeInteger(count) || count < (name === 'catalog' ? 1 : 0)) throw new Error('Source did not produce a valid snapshot');
  return { dataUpdatedAt: date, itemCount: count };
}
async function atomicWrite(filename, value) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + process.pid + '.tmp';
  try { await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n'); await fs.rename(temporary, filename); }
  finally { await fs.rm(temporary, { force: true }); }
}
async function refreshContent({ root = ROOT, force = false, runId = null, recoveryId = null, now = Date.now, run = executeSource, describe = describeSource,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), write = atomicWrite, signal, log = row => console.log(JSON.stringify(row)) } = {}) {
  if (runId !== null && !validRunId(runId)) throw new Error('Invalid scheduled run ID');
  if (recoveryId !== null && (force || runId !== null || !validRunId(recoveryId))) throw new Error('Invalid recovery run ID');
  const trigger = { scheduledRunId: runId, recoveryRunId: recoveryId };
  const filename = path.join(root, STATUS_PATH), old = await readJson(filename);
  const report = { schemaVersion: 1, checkedAt: timestamp(old?.checkedAt) ? old.checkedAt : null, refreshHours: 24, checkHours: 6,
    workflowUrl: 'https://github.com/jbh-mine/lego-finder/actions/workflows/refresh-content.yml', sources: {} };
  let changed = false, failed = false;
  for (const name of Object.keys(SOURCES)) {
    const source = previousSource(old?.sources?.[name]); report.sources[name] = source;
    const time = now();
    const reason = skipReason(source, time, force, runId !== null || recoveryId !== null);
    if (reason) {
      log({ event: 'content-source-skipped', source: name, reason, ...trigger });
      continue;
    }
    changed = true; source.lastAttemptAt = new Date(time).toISOString();
    let succeeded = false, providerDelay = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (signal?.aborted) throw Object.assign(new Error('Stopped'), { code: 'ETIMEDOUT' });
        await run(name, { root, signal });
        const description = await describe(name, root);
        Object.assign(source, description, { state: 'succeeded', lastSuccessAt: new Date(now()).toISOString(), consecutiveFailures: 0, nextRetryAt: null });
        if (runId) {
          source.lastScheduledSuccessAt = source.lastSuccessAt;
          source.lastScheduledRunId = runId;
        } else if (recoveryId) {
          source.lastRecoverySuccessAt = source.lastSuccessAt;
          source.lastRecoveryRunId = recoveryId;
        }
        log({ event: 'content-source-success', source: name, attempt, itemCount: source.itemCount, ...trigger });
        succeeded = true; break;
      } catch (error) {
        source.lastErrorAt = new Date(now()).toISOString(); source.lastErrorCode = errorCode(error);
        source.consecutiveFailures = Math.min(1000000, source.consecutiveFailures + 1);
        log({ event: 'content-source-failed', source: name, attempt, errorCode: source.lastErrorCode, diagnostic: sourceDiagnostic(error), ...trigger });
        providerDelay = retryAfterMs(error);
        if (providerDelay === null) { source.lastErrorCode = 'SOURCE_INVALID'; break; }
        const retryable = error?.code === 75 || error?.killed || error?.code === 'ETIMEDOUT';
        if (attempt >= 3 || !retryable || signal?.aborted || providerDelay > 60000) break;
        await wait(Math.max(2000 * 2 ** (attempt - 1), providerDelay));
      }
    }
    if (!succeeded) {
      failed = true;
      const recheck = validationRecheck(name, source, providerDelay);
      source.state = !recheck && ['SOURCE_BLOCKED', 'SOURCE_INVALID'].includes(source.lastErrorCode) ? 'needs-action' : 'failed';
      const delay = recheck ? 10 * 60000 : Math.max(CHECK_MS, providerDelay);
      source.nextRetryAt = providerDelay === null ? null : new Date(now() + delay).toISOString();
    }
  }
  if (changed) { report.checkedAt = new Date(now()).toISOString(); await write(filename, report); }
  return { changed, failed, report };
}
async function main() {
  const args = process.argv.slice(2);
  if (args.some(value => value !== '--force')) { console.error('Usage: node scripts/refresh-content.cjs [--force]'); process.exitCode = 1; }
  else {
    const force = args.includes('--force');
    const result = await refreshContent({ force, runId: scheduledRunId(process.env),
      recoveryId: recoveryRunId(process.env, force, Date.now()) });
    console.log(JSON.stringify({ event: 'content-refresh-complete', changed: result.changed, failed: result.failed }));
    if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, 'changed=' + result.changed + '\n');
    if (result.failed) process.exitCode = 1;
  }
}
if (require.main === module) main().catch(() => {
  console.error(JSON.stringify({ event: 'content-refresh-failed', errorCode: 'UPDATE_FAILED' }));
  process.exitCode = 1;
});
module.exports = { scheduledRunId, recoveryRunId, refreshContent, errorCode, previousSource, describeSource };
