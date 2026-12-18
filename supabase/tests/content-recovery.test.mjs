// In-memory SQL only. No HTTP extension, Vault credentials or hosted cron jobs.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
let pg, db;
try { pg = await import('@electric-sql/pglite'); }
catch (error) {
  if (!process.env.PGLITE_MODULE_PATH) throw error;
  pg = await import(pathToFileURL(process.env.PGLITE_MODULE_PATH).href);
}

const boundary = Date.parse('2026-12-18T07:32:00Z');
const at = minutes => new Date(boundary + minutes * 60000).toISOString();
const manual = { state: 'succeeded', itemCount: 12, lastSuccessAt: at(1) };
const native = { ...manual, lastScheduledSuccessAt: at(1), lastScheduledRunId: '123' };
const recovered = { ...manual, lastSuccessAt: at(34), lastRecoverySuccessAt: at(34), lastRecoveryRunId: '456' };
const completed = { id: 456, event: 'workflow_dispatch', run_attempt: 1, status: 'completed', conclusion: 'success' };
const row = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const state = () => row('select r.*, m.calls from lego_content.recovery r cross join public.mock m');
async function feed(catalog, funding, runs = [], response = { state: 'requested', status: 200, id: '456' }) {
  await db.query('update public.mock set sources=$1::jsonb, runs=$2::jsonb, response=$3::jsonb',
    [JSON.stringify({ catalog, funding }), JSON.stringify(runs), JSON.stringify(response)]);
}
async function tick(minutes, expected) {
  await db.query("select set_config('fixture.instant', $1, true)", [at(minutes)]);
  const { result } = await row('select lego_content.tick() result');
  assert.equal(result, expected, 'tick at ' + at(minutes) + ' returned ' + result + ', expected ' + expected);
}

before(async () => {
  db = await pg.PGlite.create();
  await db.exec(await readFile(new URL('./bootstrap.sql', import.meta.url), 'utf8'));
  const sql = await readFile(new URL('../content-recovery.sql', import.meta.url), 'utf8');
  const start = sql.indexOf('create schema if not exists lego_content;');
  const revoke = 'revoke all on all functions in schema lego_content from public, anon, authenticated, service_role;';
  const end = sql.indexOf(revoke);
  assert.ok(start >= 0 && end > start);
  let body = sql.slice(start, end + revoke.length);
  const mocks = {
    public_status: 'return (select sources from public.mock);',
    recent_runs: 'return (select runs from public.mock);',
    dispatch: 'update public.mock set calls=calls+1, requested_slot=slot_start; return (select response from public.mock);',
  };
  for (const [name, replacement] of Object.entries(mocks)) {
    const open = body.indexOf('create or replace function lego_content.' + name + '(');
    const begin = body.indexOf('as $$', open), stop = body.indexOf('end $$;', begin);
    assert.ok(open >= 0 && begin > open && stop > begin);
    body = body.slice(0, begin) + 'as $$ begin ' + replacement + ' ' + body.slice(stop);
  }
  assert.doesNotMatch(body, /lego_content_http\.|vault\.|cron\.schedule/);
  body = body.replaceAll('clock_timestamp()', "(current_setting('fixture.instant')::timestamptz)");
  await db.exec('create table public.mock(sources jsonb,runs jsonb,response jsonb,calls int default 0,requested_slot timestamptz); insert into public.mock default values;');
  await db.exec(body);
});
after(async () => { if (db) await db.close(); });
beforeEach(async () => { await db.exec('begin'); });
afterEach(async () => { await db.exec('rollback'); });

test('only the owner can read or trigger recovery; unrelated grants survive', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    const grants = await row(`select has_schema_privilege($1::name,'lego_content','usage') as access,
      has_table_privilege($1::name,'lego_content.recovery','select,update,insert,delete') as data,
      exists(select 1 from pg_proc where pronamespace='lego_content'::regnamespace
       and has_function_privilege($1::name,oid,'execute')) as execute`, [role]);
    assert.deepEqual(grants, { access: false, data: false, execute: false });
  }
  assert.equal((await row("select relrowsecurity from pg_class where oid='lego_content.recovery'::regclass")).relrowsecurity, true);
  assert.equal((await row("select has_table_privilege('authenticated','public.kuji_probe','select') ok")).ok, true);
});
test('native completion in the current daily slot suppresses backup, then rolls over', async () => {
  await feed(native, native);
  await tick(30, 'fresh');
  await tick(1440 + 29, 'grace');
  assert.equal((await state()).calls, 0);
  await tick(1440 + 30, 'requested');
  assert.equal((await row('select requested_slot from public.mock')).requested_slot.toISOString(), at(1440));
});
test('manual success is not scheduled; grace and running jobs defer dispatch until stale', async () => {
  await feed(manual, manual, [{ status: 'in_progress', created_at: at(8) }]);
  await tick(29, 'grace');
  await tick(30, 'workflow_running');
  assert.equal((await state()).calls, 0);
  await tick(69, 'requested');
  assert.equal((await state()).calls, 1);
  await tick(127, 'requested');
  assert.equal((await state()).attempts, 1);
  await tick(129, 'requested');
  assert.equal((await state()).calls, 2);
});
test('provider and operator holds are respected while an independent source may recover', async () => {
  await feed({ state: 'needs-action' }, { state: 'failed', nextRetryAt: at(120) });
  await tick(30, 'provider_hold');
  await tick(119, 'provider_hold');
  assert.equal((await state()).calls, 0);
  await tick(120, 'requested');
  assert.equal((await state()).calls, 1);
});
test('missing status is checked twice, and a missing credential does not burn a dispatch', async () => {
  await feed(null, null, [], { state: 'missing_token' });
  await tick(30, 'recheck_site');
  assert.equal((await state()).calls, 0);
  await tick(45, 'missing_token');
  assert.equal((await state()).attempts, 0);
  await db.exec('update lego_content.recovery set paused=true');
  await tick(60, 'paused');
  assert.equal((await state()).calls, 1);
});
test('dispatch honours Retry-After, caps attempts at four and stops before rollover', async () => {
  await feed(manual, manual, [], { state: 'rate_limited', status: 429, retry_seconds: 7200 });
  await tick(30, 'rate_limited');
  await tick(149, 'rate_limited');
  assert.equal((await state()).calls, 1);
  await feed(manual, manual);
  for (const offset of [150, 210, 270]) await tick(offset, 'requested');
  await tick(330, 'daily_limit');
  assert.equal((await state()).calls, 4);
  await tick(1440 + 1430, 'next_slot');
  assert.equal((await state()).calls, 4);
});
test('published recovery requires matching dispatch ID, event, first attempt and success', async () => {
  await feed(native, manual);
  await tick(30, 'requested');
  for (const wrong of [{ id: 111 }, { event: 'schedule' }, { run_attempt: 2 }, { conclusion: 'failure' }]) {
    await feed(native, recovered, [{ ...completed, ...wrong }]);
    await tick(45, 'confirming');
    assert.equal((await state()).last_verified_run_id, null);
  }
  await feed(native, recovered, [completed]);
  await tick(60, 'verified_recovery');
  await tick(120, 'verified_recovery');
  const record = await state();
  assert.equal(record.last_verified_run_id, '456');
  assert.equal(record.last_verified_recovery_at.toISOString(), at(60));
  assert.equal(record.calls, 1);
});
test('a different run published to Pages cannot verify this dispatch', async () => {
  await feed(manual, native);
  await tick(30, 'requested');
  await feed({ ...recovered, lastRecoveryRunId: '999' }, native, [completed]);
  await tick(45, 'fresh');
  assert.equal((await state()).last_verified_run_id, null);
});
test('future timestamps, outdated proof and zero records cannot hide a missed update', async () => {
  for (const source of [
    { ...native, lastScheduledSuccessAt: at(-1) },
    { ...native, lastScheduledSuccessAt: at(2) },
    { ...native, lastScheduledRunId: 'not-a-run-id' },
    { ...native, lastScheduledSuccessAt: at(55), lastSuccessAt: at(55) },
    { ...native, itemCount: 0 },
  ]) {
    const result = await row('select lego_content.source_state($1::jsonb,$2::timestamptz,$3::timestamptz) as status',
      [JSON.stringify(source), at(0), at(30)]);
    assert.equal(result.status, 'due');
  }
});

test('a long GitHub retry delay survives the daily boundary', async () => {
  await feed(manual, manual, [], { state: 'rate_limited', status: 429, retry_seconds: 7200 });
  await tick(1425, 'rate_limited');
  await tick(1470, 'waiting');
  assert.equal((await state()).calls, 1);
  await feed(manual, manual);
  await tick(1545, 'requested');
  assert.equal((await state()).calls, 2);
});

test('dispatch uses only the fixed endpoint, UTC slot and Actions credential; never records a raw reply', async () => {
  // A local HTTP stub checks the exact request. No network access or credentials.
  const sql = await readFile(new URL('../content-recovery.sql', import.meta.url), 'utf8');
  const start = sql.indexOf('create or replace function lego_content.dispatch(');
  const end = sql.indexOf('create or replace function lego_content.tick()');
  assert.ok(start > 0 && end > start);
  await db.exec(`
    create schema vault;
    create table vault.decrypted_secrets(name text, decrypted_secret text);
    create schema lego_content_http;
    create type lego_content_http.http_header as (field text, value text);
    create type lego_content_http.http_request as (method text,uri text,headers lego_content_http.http_header[],content_type text,content text);
    create function lego_content_http.http_header(text,text) returns lego_content_http.http_header language sql as $$ select row($1,$2)::lego_content_http.http_header $$;
    create function lego_content_http.http(req lego_content_http.http_request)
    returns table(status integer,headers lego_content_http.http_header[],content text) language plpgsql as $$
    begin
      if req.method <> 'POST' or req.uri <> 'https://api.github.com/repos/jbh-mine/lego-finder/actions/workflows/refresh-content.yml/dispatches'
        or req.content_type <> 'application/json' or req.content::jsonb <> '{"ref":"main","inputs":{"recovery_slot":"2026-12-18"}}'::jsonb
        or not exists(select 1 from unnest(req.headers) where field='Authorization' and value='Bearer github_pat_'||repeat('x',50))
        or not exists(select 1 from unnest(req.headers) where field='X-GitHub-Api-Version' and value='2026-03-10')
      then raise exception 'unexpected request'; end if;
      update public.mock set calls=calls+1;
      return query select (response->>'status')::int,
        array[lego_content_http.http_header('Retry-After','7200')],response::text from public.mock;
    end $$;
  `);
  await db.exec(sql.slice(start, end));
  const dispatch = async () => (await row('select lego_content.dispatch($1::timestamptz) result', [at(0)])).result;
  assert.deepEqual(await dispatch(), { state: 'missing_token' });
  await db.exec("insert into vault.decrypted_secrets values('lego_content_dispatch_token','bad')");
  assert.deepEqual(await dispatch(), { state: 'invalid_token' });
  assert.equal((await state()).calls, 0);
  await db.exec("update vault.decrypted_secrets set decrypted_secret='github_pat_'||repeat('x',50)");
  await feed(manual, manual, [], { status: 200, workflow_run_id: 123456789012, raw: 'do not store' });
  assert.deepEqual(await dispatch(), { state: 'requested', status: 200, id: '123456789012' });
  await feed(manual, manual, [], { status: 429, raw: 'private' });
  assert.deepEqual(await dispatch(), { state: 'rate_limited', status: 429, retry_seconds: 7200 });
  assert.equal((await state()).calls, 2);
});

test('only a confirmed first partial validation failure may retry before the dispatch cooldown', async () => {
  await feed(manual, manual);
  await tick(30, 'requested');
  const status = { state: 'failed', lastErrorCode: 'SOURCE_INVALID', consecutiveFailures: 1, lastErrorAt: at(31), nextRetryAt: at(41) };
  const failed = { ...completed, conclusion: 'failure' };
  await feed(recovered, status, [failed]);
  await tick(40, 'provider_hold');
  for (const runs of [[], [{ ...failed, id: 123 }], [completed], [{ ...failed, run_attempt: 2 }]]) {
    await feed(recovered, status, runs);
    await tick(45, 'provider_hold');
    assert.equal((await state()).calls, 1);
  }
  await feed(recovered, status, [failed], { state: 'requested', status: 200, id: '789' });
  await tick(46, 'requested');
  assert.equal((await state()).calls, 2);
  await tick(61, 'requested');
  assert.equal((await state()).calls, 2);
  await feed(recovered, { ...recovered, lastSuccessAt: at(50), lastRecoverySuccessAt: at(50), lastRecoveryRunId: '789' }, [{ ...completed, id: 789 }]);
  await tick(76, 'verified_recovery');
  assert.equal((await state()).last_verified_run_id, '789');
});
