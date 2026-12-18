begin;
-- Hosted prerequisite. This project did not previously have the http extension.
-- Fail closed if another application has installed it elsewhere. Never move it.
create schema if not exists lego_content_http;
revoke all on schema lego_content_http from public, anon, authenticated, service_role;
create extension if not exists http with schema lego_content_http;
do $$
begin
  if not exists (select 1 from pg_extension where extname='http' and extnamespace='lego_content_http'::regnamespace) then
    raise exception 'Review existing http extension namespace before installation';
  end if;
end $$;
revoke all on all functions in schema lego_content_http from public, anon, authenticated, service_role;

-- Private, owner-invoked backup. No application RPC, public table or token copy.
create schema if not exists lego_content;
revoke all on schema lego_content from public, anon, authenticated, service_role;
create table if not exists lego_content.recovery (
  singleton boolean primary key default true check(singleton),
  paused boolean not null default false,
  slot timestamptz,
  checked_at timestamptz,
  state text not null default 'waiting',
  status_misses integer not null default 0,
  attempts integer not null default 0 check(attempts between 0 and 4),
  last_dispatch_at timestamptz,
  last_http_status integer,
  last_run_id text check(last_run_id ~ '^[1-9][0-9]{0,19}$'),
  next_dispatch_at timestamptz,
  last_fresh_at timestamptz,
  last_verified_recovery_at timestamptz,
  last_verified_run_id text
);
alter table lego_content.recovery enable row level security;
-- The cron job runs as the table owner. Reject application roles even if
-- another migration accidentally adds a permissive policy and grants.
do $$
begin
  if not exists (select 1 from pg_policy where polrelid='lego_content.recovery'::regclass and polname='owner_only') then
    create policy owner_only on lego_content.recovery as restrictive for all to public using (false) with check (false);
  end if;
end $$;
revoke all on lego_content.recovery from public, anon, authenticated, service_role;
insert into lego_content.recovery(singleton) values(true) on conflict do nothing;

-- Same 16:32 Korea-time boundary as scripts/refresh-content.cjs.
create or replace function lego_content.day_start(t timestamptz) returns timestamptz
language sql immutable strict set search_path='' as $$
  select date_bin(interval '24 hours', t, timestamptz '2000-01-01 07:32:00+00')
$$;

-- The current slot must have actual scheduled or recovery success, not just a
-- recent manual collection. Never override an upstream hold or manual stop.
create or replace function lego_content.source_state(s jsonb, slot_start timestamptz, t timestamptz)
returns text language plpgsql stable set search_path='' as $$
declare k text; ts timestamptz;
begin
  if coalesce(s->>'state','') not in ('idle','succeeded','failed','needs-action') then return 'missing'; end if;
  if s->>'nextRetryAt' is not null and (s->>'nextRetryAt')::timestamptz > t then return 'held'; end if;
  if s->>'state'='needs-action' and s->>'nextRetryAt' is null then return 'held'; end if;
  if s->>'state'='succeeded' and (s->>'itemCount')::int > 0 then
    foreach k in array array['lastScheduled','lastRecovery'] loop
      ts:=(s->>(k||'SuccessAt'))::timestamptz;
      if (s->>(k||'RunId')) ~ '^[1-9][0-9]{0,19}$' and ts between slot_start and t
        and ts <= (s->>'lastSuccessAt')::timestamptz then return 'fresh'; end if;
    end loop;
  end if;
  return 'due';
exception when others then return 'missing';
end $$;

-- All network destinations are constants. The bearer is loaded for the single
-- dispatch endpoint only, never passed to the Pages or GitHub read requests.
-- Use synchronous http so credentials are never persisted in a request queue.
create or replace function lego_content.public_status() returns jsonb
language plpgsql set search_path='' as $$
declare r record;
begin
  select * into r from lego_content_http.http_get(
    'https://jbh-mine.github.io/lego-finder/data/content-updates.json?check=' ||
    floor(extract(epoch from clock_timestamp()))::bigint::text);
  if r.status=200 and octet_length(r.content)<=65536 and r.content::jsonb->>'schemaVersion'='1'
    then return r.content::jsonb->'sources'; end if;
  return null;
exception when others then return null;
end $$;

create or replace function lego_content.recent_runs() returns jsonb
language plpgsql set search_path='' as $$
declare r record;
begin
  select * into r from lego_content_http.http(('GET',
    'https://api.github.com/repos/jbh-mine/lego-finder/actions/workflows/refresh-content.yml/runs?branch=main&per_page=8',
    array[lego_content_http.http_header('User-Agent','lego-finder-content-monitor'),
          lego_content_http.http_header('X-GitHub-Api-Version','2026-03-10')],null,null)::lego_content_http.http_request);
  if r.status=200 and octet_length(r.content)<524288 and jsonb_typeof(r.content::jsonb->'workflow_runs')='array'
    then return r.content::jsonb->'workflow_runs'; end if;
  return null;
exception when others then return null;
end $$;

create or replace function lego_content.dispatch(slot_start timestamptz) returns jsonb
language plpgsql set search_path='' as $$
declare r record; token text; run_id text; delay text;
begin
  select decrypted_secret into token from vault.decrypted_secrets where name='lego_content_dispatch_token';
  if token is null then return '{"state":"missing_token"}'::jsonb; end if;
  if token !~ '^github_pat_[A-Za-z0-9_]{40,240}$' then return '{"state":"invalid_token"}'::jsonb; end if;
  select * into r from lego_content_http.http(('POST',
    'https://api.github.com/repos/jbh-mine/lego-finder/actions/workflows/refresh-content.yml/dispatches',
    array[lego_content_http.http_header('User-Agent','lego-finder-content-monitor'),
          lego_content_http.http_header('Accept','application/vnd.github+json'),
          lego_content_http.http_header('X-GitHub-Api-Version','2026-03-10'),
          lego_content_http.http_header('Authorization','Bearer '||token)],
    'application/json',jsonb_build_object('ref','main','inputs',jsonb_build_object(
      'recovery_slot',to_char(slot_start at time zone 'UTC','YYYY-MM-DD')))::text)::lego_content_http.http_request);
  if r.status=200 then
    run_id:=r.content::jsonb->>'workflow_run_id';
    if run_id ~ '^[1-9][0-9]{0,19}$' then
      return jsonb_build_object('state','requested','status',200,'id',run_id);
    end if;
  end if;
  if r.status in (429,403,503) then
    select value into delay from unnest(r.headers) where lower(field)='retry-after' limit 1;
  end if;
  return jsonb_build_object('state',case
    when r.status=204 then 'accepted_without_id'
    when r.status=429 or delay is not null then 'rate_limited'
    when r.status in (401,403,404,422) then 'check_access_or_workflow'
    else 'request_failed' end, 'status',r.status,
    'retry_seconds',case when delay ~ '^[0-9]{1,8}$' then delay::int else 0 end);
exception when others then return '{"state":"request_failed"}'::jsonb;
end $$;

create or replace function lego_content.tick() returns text
language plpgsql set search_path='' as $$
declare
  t timestamptz:=clock_timestamp(); boundary timestamptz:=lego_content.day_start(t);
  w lego_content.recovery%rowtype; sources jsonb; catalog text; funding text; runs jsonb;
  reply jsonb; matched boolean; new_state text;
begin
  if not pg_try_advisory_xact_lock(729304843, 16032) then return 'busy'; end if;
  select * into strict w from lego_content.recovery where singleton for update;
  if w.paused then return 'paused'; end if;
  if w.slot is distinct from boundary then
    update lego_content.recovery set slot=boundary, attempts=0, status_misses=0,
      next_dispatch_at=case when next_dispatch_at>t then next_dispatch_at end, state='waiting' where singleton returning * into w;
  end if;
  if t < boundary+interval '30 minutes' then return 'grace'; end if;
  if w.state in ('fresh','verified_recovery') then return w.state; end if;
  sources:=lego_content.public_status();
  catalog:=lego_content.source_state(sources->'catalog',boundary,t);
  funding:=lego_content.source_state(sources->'funding',boundary,t);
  w.status_misses:=case when 'missing' in (catalog,funding) then w.status_misses+1 else 0 end;
  if catalog='fresh' and funding='fresh' then
    matched:=w.last_dispatch_at>=boundary and w.last_run_id in
      (sources#>>'{catalog,lastRecoveryRunId}',sources#>>'{funding,lastRecoveryRunId}');
    new_state:='fresh';
    if matched then
      runs:=lego_content.recent_runs();
      if exists(select 1 from jsonb_array_elements(runs) x where x->>'id'=w.last_run_id
        and x->>'event'='workflow_dispatch' and x->>'run_attempt'='1' and x->>'conclusion'='success') then
        new_state:='verified_recovery';
        update lego_content.recovery set last_verified_recovery_at=t,last_verified_run_id=w.last_run_id where singleton;
      elsif t < w.last_dispatch_at + interval '1 hour' then new_state:='confirming';
      end if;
    end if;
    update lego_content.recovery set last_fresh_at=t where singleton;
  elsif w.status_misses=1 then new_state:='recheck_site';
  elsif 'due' not in (catalog,funding) and w.status_misses=0 then new_state:='provider_hold';
  elsif w.attempts>=4 then new_state:='daily_limit';
  elsif t>=boundary+interval '23 hours 50 minutes' then new_state:='next_slot';
  else
    -- A confirmed partial publication can be repaired at the next cron tick.
    -- Never shorten a rate limit, a provider hold or an unconfirmed dispatch.
    if t<w.next_dispatch_at then
      if w.attempts=1 and w.last_http_status=200 and w.last_run_id is not null
        and w.next_dispatch_at=w.last_dispatch_at+interval '1 hour'
        and t>=w.last_dispatch_at+interval '10 minutes'
        and catalog='fresh' and funding='due'
        and sources#>>'{catalog,lastRecoveryRunId}'=w.last_run_id
        and sources#>>'{funding,lastErrorCode}'='SOURCE_INVALID'
        and sources#>>'{funding,consecutiveFailures}'='1'
        and (sources#>>'{funding,lastErrorAt}')::timestamptz>=w.last_dispatch_at then
        runs:=lego_content.recent_runs();
      end if;
      if not exists(select 1 from jsonb_array_elements(runs) x where x->>'id'=w.last_run_id
        and x->>'event'='workflow_dispatch' and x->>'run_attempt'='1'
        and x->>'status'='completed' and x->>'conclusion'='failure') then
        update lego_content.recovery set checked_at=t,status_misses=w.status_misses where singleton;
        return w.state;
      end if;
    else
      runs:=lego_content.recent_runs();
    end if;
    if exists(select 1 from jsonb_array_elements(runs) x where x->>'status'<>'completed'
      and (x->>'created_at')::timestamptz > t-interval '60 minutes') then
      new_state:='workflow_running';
    else
      reply:=lego_content.dispatch(boundary);
      new_state:=reply->>'state';
      if new_state not in ('missing_token','invalid_token') then
        update lego_content.recovery set attempts=attempts+1,last_dispatch_at=t,
          last_http_status=(reply->>'status')::int,last_run_id=reply->>'id',
          next_dispatch_at=t+greatest(interval '1 hour',make_interval(secs=>coalesce((reply->>'retry_seconds')::int,0)))
          where singleton;
      end if;
    end if;
  end if;
  update lego_content.recovery set state=new_state,checked_at=t,status_misses=w.status_misses where singleton;
  return new_state;
exception when others then
  update lego_content.recovery set state='check_failed',checked_at=t where singleton;
  return 'check_failed';
end $$;
revoke all on all functions in schema lego_content from public, anon, authenticated, service_role;

-- Only this job's run records are pruned. No changes to other projects' jobs.
select cron.schedule('lego-content-recovery-v1','2,17,32,47 * * * *',
  $job$set statement_timeout='40s';
  select lego_content.tick();
  delete from cron.job_run_details where jobid in
    (select jobid from cron.job where jobname='lego-content-recovery-v1' and username=current_user)
    and start_time<clock_timestamp()-interval '7 days';$job$);
commit;
