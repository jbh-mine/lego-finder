import { pathToFileURL } from 'node:url';

// A real weekly service report provides repository activity without empty
// commits, a personal token, or publishing application credentials.
export const CONTINUITY_REPORT_PATH = '.github/collection-status.json';
const GITHUB_ORIGIN = 'https://api.github.com';
const MAX_RESPONSE_BYTES = 128 * 1024;
const outcomes = new Set(['success', 'failure', 'cancelled', 'skipped']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const isoTime = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
export class ContinuityError extends Error {
  constructor(code) { super('The weekly collection status report could not be recorded.'); this.code = code; }
}
const bad = code => { throw new ContinuityError(code); };

export function continuityWeek(now = Date.now()) {
  if (!Number.isFinite(now)) bad('INVALID_CONFIGURATION');
  const date = new Date(now);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}
export function needsContinuityReport(previous, now = Date.now()) {
  if (!object(previous) || previous.schemaVersion !== 1 || !isoTime(previous.checkedAt) ||
      typeof previous.weekStarting !== 'string' || previous.weekStarting !== continuityWeek(Date.parse(previous.checkedAt))) return true;
  // Never let a corrupt future report suppress activity indefinitely.
  if (Date.parse(previous.checkedAt) > now + 60000) return true;
  return previous.weekStarting !== continuityWeek(now);
}

export function publicCollectorHealth(payload, now = Date.now()) {
  if (!object(payload) || payload.schemaVersion !== 1 || payload.provider !== 'brickowl' || payload.ok !== true ||
      typeof payload.configured !== 'boolean' || !object(payload.collector) || !object(payload.collection)) bad('HEALTH_INVALID');
  const worker = payload.collector, collection = payload.collection;
  if (!['pc', 'github-actions'].includes(worker.mode) || typeof worker.online !== 'boolean' || typeof worker.configured !== 'boolean' ||
      ![worker.lastSeenAt, worker.lastSuccessAt].every(value => value === null || isoTime(value) && Date.parse(value) <= now + 60000) ||
      !count(collection.trackedProducts) || !count(collection.dueProducts) || collection.dueProducts > collection.trackedProducts ||
      collection.productLimit !== null || collection.refreshHours !== 24 || collection.scheduleMinutes !== 60) bad('HEALTH_INVALID');
  // Deliberately whitelist values. Unknown source fields can never enter Git.
  const result = { reachable: true, provider: 'brickowl', configured: payload.configured,
    collector: { mode: worker.mode, online: worker.online, configured: worker.configured,
      lastSeenAt: worker.lastSeenAt, lastSuccessAt: worker.lastSuccessAt },
    collection: { trackedProducts: collection.trackedProducts, dueProducts: collection.dueProducts,
      productLimit: null, refreshHours: 24, scheduleMinutes: 60 } };
  if (payload.capacity !== undefined) {
    if (!object(payload.capacity)) bad('HEALTH_INVALID');
    const capacity = {};
    if (Object.hasOwn(payload.capacity, 'mode')) {
      if (!['normal', 'compact', 'latest-only'].includes(payload.capacity.mode)) bad('HEALTH_INVALID');
      capacity.mode = payload.capacity.mode;
    }
    for (const key of ['databaseBytes', 'legoBytes', 'dailyRows', 'monthlyRows']) {
      if (Object.hasOwn(payload.capacity, key)) {
        if (!count(payload.capacity[key])) bad('HEALTH_INVALID');
        capacity[key] = payload.capacity[key];
      }
    }
    if (Object.hasOwn(payload.capacity, 'historyWritesPaused')) {
      if (typeof payload.capacity.historyWritesPaused !== 'boolean') bad('HEALTH_INVALID');
      capacity.historyWritesPaused = payload.capacity.historyWritesPaused;
    }
    result.capacity = capacity;
  }
  return result;
}

async function boundedJson(response) {
  const declared = response.headers?.get('content-length');
  if (declared !== null && declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES)) bad('RESPONSE_INVALID');
  const reader = response.body?.getReader(); if (!reader) bad('RESPONSE_INVALID');
  const chunks = []; let bytes = 0;
  try { while (true) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => {}); bad('RESPONSE_INVALID'); } chunks.push(value); } }
  finally { reader.releaseLock(); }
  const body = new Uint8Array(bytes); let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { bad('RESPONSE_INVALID'); }
}
function configuration(env) {
  const repository = env.GITHUB_REPOSITORY, branch = env.REPORT_BRANCH;
  if (typeof repository !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(repository) ||
      typeof branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes('..') ||
      env.GITHUB_REF !== 'refs/heads/' + branch || typeof env.GITHUB_TOKEN !== 'string' || !/^[\x21-\x7e]{16,1024}$/.test(env.GITHUB_TOKEN) ||
      !/^\d{1,20}$/.test(env.GITHUB_RUN_ID || '') || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA || '') || !outcomes.has(env.COLLECTION_RESULT)) bad('INVALID_CONFIGURATION');
  let apiUrl;
  try { apiUrl = new URL(env.LEGO_SUPABASE_API_URL); } catch { bad('INVALID_CONFIGURATION'); }
  if (apiUrl.protocol !== 'https:' || apiUrl.username || apiUrl.password || apiUrl.search || apiUrl.hash) bad('INVALID_CONFIGURATION');
  return { repository, branch, token: env.GITHUB_TOKEN, apiUrl: apiUrl.href.replace(/\/$/, ''),
    runId: env.GITHUB_RUN_ID, commit: env.GITHUB_SHA, outcome: env.COLLECTION_RESULT };
}

export async function recordWeeklyCollectorStatus({ env = process.env, transport = fetch, now = Date.now } = {}) {
  const cfg = configuration(env), checkedAt = new Date(now()).toISOString();
  const contents = new URL(GITHUB_ORIGIN + '/repos/' + cfg.repository + '/contents/' + CONTINUITY_REPORT_PATH);
  const headers = { Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const github = async (method, body) => {
    const url = new URL(contents);
    if (method === 'GET') url.searchParams.set('ref', cfg.branch);
    let response;
    try { response = await transport(url.href, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
    catch { bad('GITHUB_UNAVAILABLE'); }
    if (response.redirected || response.url && new URL(response.url).origin !== GITHUB_ORIGIN) bad('GITHUB_UNAVAILABLE');
    return response;
  };
  let health;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await github('GET'); let sha, previous;
    if (current.status === 200) {
      const file = await boundedJson(current);
      if (!object(file) || file.type !== 'file' || file.path !== CONTINUITY_REPORT_PATH || file.encoding !== 'base64' ||
          !/^[0-9a-f]{40}$/.test(file.sha || '') || typeof file.content !== 'string' || file.content.length > 32768 ||
          !/^[A-Za-z0-9+/=\s]*$/.test(file.content)) bad('REPORT_FILE_INVALID');
      sha = file.sha;
      try { previous = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')); } catch { previous = null; }
      if (!needsContinuityReport(previous, now())) return { state: 'current', weekStarting: continuityWeek(now()) };
    } else if (current.status !== 404) bad([401, 403].includes(current.status) ? 'GITHUB_PERMISSION' : 'GITHUB_UNAVAILABLE');
    if (!health) {
      try {
        const response = await transport(cfg.apiUrl + '/v1/brickowl/health', { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { Accept: 'application/json' } });
        if (!response.ok || response.redirected || response.url && new URL(response.url).origin !== new URL(cfg.apiUrl).origin) bad('HEALTH_UNAVAILABLE');
        health = publicCollectorHealth(await boundedJson(response), now());
      } catch (error) { health = { reachable: false, errorCode: error instanceof ContinuityError && error.code === 'HEALTH_INVALID' ? 'HEALTH_INVALID' : 'HEALTH_UNAVAILABLE' }; }
    }
    const report = { schemaVersion: 1, weekStarting: continuityWeek(Date.parse(checkedAt)), checkedAt,
      sourceCommit: cfg.commit, workflowRun: 'https://github.com/' + cfg.repository + '/actions/runs/' + cfg.runId,
      collectionResult: cfg.outcome, health };
    const updated = await github('PUT', { message: 'Record weekly LEGO collection health [skip ci]',
      content: Buffer.from(JSON.stringify(report, null, 2) + '\n').toString('base64'), branch: cfg.branch, ...(sha ? { sha } : {}) });
    if ([200, 201].includes(updated.status)) {
      const result = await boundedJson(updated);
      if (!object(result) || !/^[0-9a-f]{40}$/.test(result.commit?.sha || '')) bad('RESPONSE_INVALID');
      // The failure is itself a real public status observation, but must still
      // fail this job so a bad health response cannot masquerade as success.
      if (!health.reachable) bad(health.errorCode);
      return { state: 'recorded', weekStarting: report.weekStarting, commit: result.commit.sha };
    }
    // A concurrent file update is retried using the current blob SHA. The API
    // creates only this file's commit on the latest branch, never a force push.
    if (updated.status !== 409 && updated.status !== 422) bad([401, 403].includes(updated.status) ? 'GITHUB_PERMISSION' : 'GITHUB_UNAVAILABLE');
  }
  bad('GITHUB_CONFLICT');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  recordWeeklyCollectorStatus().then(result => console.log(JSON.stringify({ event: 'brickowl-weekly-status', ...result })))
    .catch(error => { console.error(JSON.stringify({ event: 'brickowl-weekly-status-failed', errorCode: error instanceof ContinuityError ? error.code : 'REPORT_FAILED' })); process.exitCode = 1; });
}
