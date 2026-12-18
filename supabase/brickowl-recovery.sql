-- LEGO-only recovery, durable operation status, and acknowledgement receipts.
-- Price data, Kuji data, credentials, and the collector digest are preserved.
begin;
alter table lego_market.owl_settings add column if not exists maintenance_paused boolean not null default false;
alter table lego_market.owl_watches add column if not exists last_completed_lease_id uuid;
alter table lego_market.owl_watches add column if not exists last_completed_error_code text;
create table if not exists lego_market.owl_operations (
  name text primary key check(name in ('collector','maintenance')),
  state text not null default 'idle' check(state in ('idle','running','succeeded','retrying','failed','needs-action','stalled')),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error_at timestamptz,
  last_error_code text check(last_error_code is null or last_error_code ~ '^[A-Z_]{1,64}$'),
  consecutive_failures integer not null default 0 check(consecutive_failures>=0),
  next_retry_at timestamptz,
  run_id text,
  attempt smallint not null default 0 check(attempt between 0 and 3),
  retired_run_ids text[] not null default '{}'::text[] check(cardinality(retired_run_ids)<=32)
);
alter table lego_market.owl_operations enable row level security;
revoke all on lego_market.owl_operations from public,anon,authenticated;
grant select,insert,update,delete on lego_market.owl_operations to service_role;
insert into lego_market.owl_operations(name) values('collector') on conflict do nothing;
insert into lego_market.owl_operations(name,state,last_attempt_at,last_success_at)
  select 'maintenance',case when last_maintenance_at is null then 'idle' else 'succeeded' end,last_maintenance_at,last_maintenance_at
  from lego_market.owl_settings where singleton on conflict do nothing;

create or replace function lego_market.owl_operations_status() returns jsonb
language sql stable set search_path='' as $$
  select jsonb_object_agg(o.name,jsonb_build_object(
    'state',case when o.name='maintenance' and (select maintenance_paused from lego_market.owl_settings where singleton) then 'idle'
      when o.state='running' and o.last_attempt_at<clock_timestamp()-interval '25 minutes' then 'stalled'
      when o.state='succeeded' and o.last_success_at<clock_timestamp()-interval '2 hours' then 'stalled'
      else o.state end,
    'lastAttemptAt',lego_market.iso(o.last_attempt_at),'lastSuccessAt',lego_market.iso(o.last_success_at),
    'lastErrorAt',lego_market.iso(o.last_error_at),'lastErrorCode',o.last_error_code,
    'consecutiveFailures',o.consecutive_failures,
    'nextRetryAt',case when o.name='maintenance' and (select maintenance_paused from lego_market.owl_settings where singleton) then null else lego_market.iso(o.next_retry_at) end))
  from lego_market.owl_operations o
$$;
create or replace function lego_market.owl_report_operation(p_payload jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare o lego_market.owl_operations%rowtype; t timestamptz:=clock_timestamp(); event text; run text; n integer; code text; retry_at timestamptz;
  safe_codes text[]:=array['NOT_FOUND','AMBIGUOUS_SET','PROVIDER_AUTH','UPSTREAM_INVALID','UPSTREAM_UNAVAILABLE',
    'UPSTREAM_RATE_LIMITED','UPSTREAM_SCOPE_MISMATCH','COLLECTION_STOPPED','CACHE_INVALID','NOT_CONFIGURED',
    'INVALID_CONFIGURATION','BRIDGE_UNAVAILABLE','BRIDGE_INVALID','UNAUTHORIZED','LEASE_EXPIRED','QUOTA_EXCEEDED',
    'RATE_LIMITED','RETRY_EXHAUSTED','DB_TRANSIENT','DB_TIMEOUT','DB_PERMISSION','DB_CAPACITY','DB_ERROR','MAINTENANCE_FAILED'];
begin
  if jsonb_typeof(p_payload) is distinct from 'object' or not(p_payload ?& array['name','event','runId','attempt'])
    or p_payload->>'name'<>'collector' or jsonb_typeof(p_payload->'name')<>'string'
    or jsonb_typeof(p_payload->'event')<>'string' or p_payload->>'event' not in ('start','success','failure')
    or jsonb_typeof(p_payload->'runId')<>'string' or (p_payload->>'runId')!~'^[A-Za-z0-9._-]{1,80}$'
    or jsonb_typeof(p_payload->'attempt')<>'number' or (p_payload->>'attempt')!~'^[1-3]$' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
  event:=p_payload->>'event';run:=p_payload->>'runId';n:=(p_payload->>'attempt')::integer;
  if event='failure' then
    if not(p_payload ?& array['errorCode','retryAt'])
      or exists(select 1 from jsonb_object_keys(p_payload) x where x not in ('name','event','runId','attempt','errorCode','retryAt'))
      or jsonb_typeof(p_payload->'errorCode')<>'string' or not((p_payload->>'errorCode')=any(safe_codes)) then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    code:=p_payload->>'errorCode';
    if p_payload->'retryAt'<>'null'::jsonb then
      if jsonb_typeof(p_payload->'retryAt')<>'string' or (p_payload->>'retryAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
      retry_at:=(p_payload->>'retryAt')::timestamptz;
      if retry_at<t-interval '60 seconds' or retry_at>t+interval '26 hours' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    end if;
  elsif exists(select 1 from jsonb_object_keys(p_payload) x where x not in ('name','event','runId','attempt')) then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
  select * into o from lego_market.owl_operations where name='collector' for update;
  if event='start' then
    if run=any(o.retired_run_ids) then return lego_market.result(200,jsonb_build_object('ok',true)); end if;
    if o.state='running' and o.last_attempt_at>t-interval '25 minutes' and o.run_id is distinct from run then return lego_market.owl_error('OPERATION_BUSY',409,30); end if;
    if o.run_id=run and n<=o.attempt then return lego_market.result(200,jsonb_build_object('ok',true)); end if;
    update lego_market.owl_operations set state='running',last_attempt_at=t,next_retry_at=null,
      retired_run_ids=case when o.run_id is not null and o.run_id<>run then (array[o.run_id]||o.retired_run_ids)[1:32] else o.retired_run_ids end,
      run_id=run,attempt=n where name='collector';
  else
    -- Old run outcomes and an already completed attempt are inert acknowledgements.
    if o.run_id is distinct from run or o.attempt<>n or o.state<>'running' then return lego_market.result(200,jsonb_build_object('ok',true)); end if;
    if event='success' then
      update lego_market.owl_operations set state='succeeded',last_success_at=t,consecutive_failures=0,next_retry_at=null where name='collector';
    else
      update lego_market.owl_operations set state=case when code in ('PROVIDER_AUTH','UNAUTHORIZED','NOT_CONFIGURED','INVALID_CONFIGURATION','BRIDGE_INVALID','UPSTREAM_INVALID','UPSTREAM_SCOPE_MISMATCH') then 'needs-action'
          when retry_at is not null then 'retrying' else 'failed' end,
        last_error_at=t,last_error_code=code,consecutive_failures=least(consecutive_failures,2147483646)+1,
        next_retry_at=case when code in ('PROVIDER_AUTH','UNAUTHORIZED','NOT_CONFIGURED','INVALID_CONFIGURATION','BRIDGE_INVALID','UPSTREAM_INVALID','UPSTREAM_SCOPE_MISMATCH') then null else retry_at end where name='collector';
    end if;
  end if;
  return lego_market.result(200,jsonb_build_object('ok',true));
exception when invalid_text_representation or datetime_field_overflow then return lego_market.owl_error('INVALID_REQUEST',400,0);
end $$;

create or replace function lego_market.owl_run_maintenance(p_force boolean default false) returns jsonb
language plpgsql set search_path='' as $$
declare o lego_market.owl_operations%rowtype; t timestamptz:=clock_timestamp(); n integer; code text; raw_code text; retryable boolean; old_lock_timeout text;
begin
  if (select maintenance_paused from lego_market.owl_settings where singleton) then
    return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
  end if;
  -- One transaction owns maintenance. A concurrent worker only observes it.
  if not pg_try_advisory_xact_lock(hashtextextended('lego_market.owl_run_maintenance',0)) then
    return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
  end if;
  select * into o from lego_market.owl_operations where name='maintenance' for update;
  if not p_force and (o.state='needs-action' or (o.state='retrying' and o.next_retry_at>t)
    or (o.state='succeeded' and o.last_success_at>t-interval '75 minutes')) then
    return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
  end if;
  old_lock_timeout:=current_setting('lock_timeout');
  perform set_config('lock_timeout','2s',true);
  for n in 1..3 loop
    update lego_market.owl_operations set state='running',last_attempt_at=clock_timestamp(),next_retry_at=null,attempt=n where name='maintenance';
    begin
      perform lego_market.owl_maintain_history();
      update lego_market.owl_operations set state='succeeded',last_success_at=clock_timestamp(),consecutive_failures=0,next_retry_at=null where name='maintenance';
      perform set_config('lock_timeout',old_lock_timeout,true);
      return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
    exception when query_canceled or others then
      raw_code:=sqlstate;
      retryable:=raw_code in ('40001','40P01','55P03');
      code:=case when retryable then 'DB_TRANSIENT' when raw_code='57014' then 'DB_TIMEOUT'
        when raw_code='42501' then 'DB_PERMISSION' when raw_code in ('53100','53200','53400','25006') then 'DB_CAPACITY' else 'DB_ERROR' end;
      update lego_market.owl_operations set state=case when code='DB_PERMISSION' then 'needs-action' else 'retrying' end,
        last_error_at=clock_timestamp(),last_error_code=code,consecutive_failures=least(consecutive_failures,2147483646)+1,
        next_retry_at=case when code='DB_PERMISSION' then null else clock_timestamp()+interval '15 minutes' end where name='maintenance';
      if not retryable or n=3 then exit; end if;
    end;
    perform pg_sleep(case when n=1 then 0.05 else 0.1 end);
  end loop;
  perform set_config('lock_timeout',old_lock_timeout,true);
  return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
end $$;
-- Daily collector cleanup uses the safe wrapper, so a maintenance failure does
-- not roll back an otherwise valid heartbeat or stop price collection.
create or replace function lego_market.owl_cleanup() returns void
language plpgsql set search_path='' as $$ begin perform lego_market.owl_run_maintenance(true); end $$;

create or replace function public.lego_brickowl_dispatch(p_action text,p_payload jsonb default '{}'::jsonb,p_worker_digest text default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  t timestamptz; cfg lego_market.owl_settings%rowtype; w lego_market.owl_watches%rowtype;
  token_hash text; set_id text; cond text; lease uuid; at_time timestamptz;
  v_summary jsonb; history jsonb; monthly_history jsonb; worker jsonb; err text; boid_id text; row jsonb;
  day_utc date; collection jsonb; jobs jsonb:='[]'::jsonb; results jsonb:='[]'::jsonb;
  response jsonb; item_action text; job_count integer:=0;
begin
  if p_action is null or p_action not in ('health','get','heartbeat','claim','claim_batch','publish','publish_batch','failure','operation','maintain')
    or p_payload is null or jsonb_typeof(p_payload)<>'object' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
  if octet_length(p_payload::text)>1048576 then return lego_market.owl_error('PAYLOAD_TOO_LARGE',413,0); end if;
  if p_action in ('health','get','maintain','operation') then
    select * into cfg from lego_market.owl_settings where singleton;
  else
    select * into cfg from lego_market.owl_settings where singleton for update;
  end if;
  t:=clock_timestamp(); day_utc:=(t at time zone 'UTC')::date;
  if p_action not in ('health','get') then
    select collector_token_hash into token_hash from lego_market.settings where singleton;
    if token_hash is null or p_worker_digest is null or p_worker_digest !~ '^[0-9a-f]{64}$' or p_worker_digest<>token_hash then
      return lego_market.owl_error('UNAUTHORIZED',401,0); end if;
  end if;
  if p_action='operation' then
    return lego_market.owl_report_operation(p_payload);
  end if;
  if p_action='maintain' then
    if p_payload<>'{}'::jsonb then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    return lego_market.result(200,lego_market.owl_run_maintenance(false));
  end if;
  worker:=jsonb_build_object('online',cfg.worker_last_seen_at is not null and cfg.worker_last_seen_at>t-
      case when cfg.worker_mode='github-actions' then interval '2 hours' else interval '5 minutes' end,
    'configured',cfg.provider_configured,'mode',cfg.worker_mode,
    'lastSeenAt',lego_market.iso(cfg.worker_last_seen_at),'lastSuccessAt',lego_market.iso(cfg.last_success_at));
  if p_action='health' then
    perform lego_market.owl_refresh_capacity(false);
    if p_payload<>'{}'::jsonb then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    select jsonb_build_object('trackedProducts',count(*),
      'dueProducts',count(*) filter(where active and next_attempt_at<=t and (leased_until is null or leased_until<=t)),
      'productLimit',null,'refreshHours',24,'scheduleMinutes',60) into collection from lego_market.owl_watches;
    return lego_market.result(200,jsonb_build_object('schemaVersion',1,'provider','brickowl','ok',true,
      'configured',cfg.provider_configured and (worker->>'online')::boolean,'storage','supabase','collector',worker,'collection',collection,'capacity',lego_market.owl_capacity(),'operations',lego_market.owl_operations_status()));
  end if;
  if p_action='heartbeat' then
    if not(p_payload?'providerConfigured') or jsonb_typeof(p_payload->'providerConfigured')<>'boolean'
      or (p_payload?'mode' and (jsonb_typeof(p_payload->'mode')<>'string' or p_payload->>'mode' not in ('pc','github-actions')))
      or exists(select 1 from jsonb_object_keys(p_payload) x where x not in ('providerConfigured','mode')) then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    update lego_market.owl_settings set worker_last_seen_at=t,provider_configured=(p_payload->>'providerConfigured')::boolean,
      worker_mode=coalesce(p_payload->>'mode','pc') where singleton;
    if cfg.last_cleanup_at is null or cfg.last_cleanup_at<(day_utc::timestamp at time zone 'UTC') then
      perform lego_market.owl_cleanup();
      update lego_market.owl_settings set last_cleanup_at=t where singleton;
    end if;
    return lego_market.result(200,jsonb_build_object('ok',true));
  end if;
  if p_action='get' then
    if not(p_payload?'setNum') or jsonb_typeof(p_payload->'setNum')<>'string' or (p_payload->>'setNum')!~'^[0-9]{1,12}-[0-9]{1,6}$'
      or (p_payload?'condition' and (jsonb_typeof(p_payload->'condition')<>'string' or p_payload->>'condition' not in ('new','used')))
      or exists(select 1 from jsonb_object_keys(p_payload) x where x not in ('setNum','condition')) then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    set_id:=p_payload->>'setNum'; cond:=coalesce(p_payload->>'condition','new');
    if not exists(select 1 from lego_market.owl_watches where set_num=set_id) then
      perform lego_market.owl_refresh_capacity(true);
      if (select history_mode='latest-only' from lego_market.owl_settings where singleton) then
        return lego_market.owl_error('STORAGE_CAPACITY',503,300);
      end if;
    end if;
    insert into lego_market.owl_watches(set_num,requested_at,next_attempt_at) values(set_id,t,t)
      on conflict(set_num) do update set requested_at=excluded.requested_at,active=true;
    select * into w from lego_market.owl_watches where set_num=set_id;
    select coalesce(jsonb_agg(jsonb_build_object('date',to_char(o.date,'YYYY-MM-DD'),'observedAt',lego_market.iso(o.observed_at),
      'value',o.value,'basis','rolling-6m-sales-average','source','Brick Owl','currency','GBP','condition',o.condition) order by o.date),'[]'::jsonb)
      into history from lego_market.owl_observations o where o.set_num=set_id and o.condition=cond and o.date>=day_utc-44;
    select coalesce(jsonb_agg(jsonb_build_object('month',to_char(m.month,'YYYY-MM'),'value',m.value,
      'observedDays',m.observed_days,'firstObservedAt',lego_market.iso(m.first_observed_at),'lastObservedAt',lego_market.iso(m.last_observed_at),
      'basis','monthly-median-of-rolling-6m-sales-average','source','Brick Owl','currency','GBP','condition',m.condition) order by m.month),'[]'::jsonb)
      into monthly_history from lego_market.owl_monthly_observations m where m.set_num=set_id and m.condition=cond
        and m.month>=(date_trunc('month',t at time zone 'UTC')-interval '35 months')::date;
    perform lego_market.owl_refresh_capacity(false);
    err:=case when w.error_code is not null then w.error_code when not cfg.provider_configured then 'NOT_CONFIGURED'
      when not(worker->>'online')::boolean then 'COLLECTOR_OFFLINE' when w.summary is null then 'COLLECTION_PENDING' else null end;
    select jsonb_build_object('trackedProducts',count(*),
      'dueProducts',count(*) filter(where active and next_attempt_at<=t and (leased_until is null or leased_until<=t)),
      'productLimit',null,'refreshHours',24,'scheduleMinutes',60) into collection from lego_market.owl_watches;
    return lego_market.result(200,jsonb_build_object('schemaVersion',1,'provider','brickowl',
      'query',jsonb_build_object('setNum',set_id,'condition',cond,'currency','GBP'),
      'status',case when w.summary is null then 'pending' when w.expires_at<=t or w.error_code is not null then 'stale'
        when w.summary#>>array[cond,'salesAverage6m'] is null then 'no-sales' else 'fresh' end,
      'sourceUrl',case when w.boid is not null then 'https://www.brickowl.com/boid/'||w.boid else null end,
      'observedAt',lego_market.iso(w.observed_at),'expiresAt',lego_market.iso(w.expires_at),
      'current',w.summary->cond,'history',history,'monthlyHistory',monthly_history,'collector',worker,'collection',collection,'capacity',lego_market.owl_capacity(),'operations',lego_market.owl_operations_status(),'errorCode',err));
  end if;
  if p_action='claim' then
    if p_payload<>'{}'::jsonb then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    if not cfg.provider_configured or not(worker->>'online')::boolean or exists(select 1 from lego_market.owl_watches where leased_until>t)
      or cfg.last_claim_at>t-interval '1 second' then return lego_market.result(200,jsonb_build_object('job',null)); end if;
    select * into w from lego_market.owl_watches where active and next_attempt_at<=t and (leased_until is null or leased_until<=t)
      order by next_attempt_at,requested_at desc,set_num limit 1 for update skip locked;
    if not found then return lego_market.result(200,jsonb_build_object('job',null)); end if;
    lease:=gen_random_uuid();
    update lego_market.owl_watches set lease_id=lease,leased_until=t+interval '115 seconds',
      next_attempt_at=t+interval '115 seconds' where set_num=w.set_num;
    update lego_market.owl_settings set last_claim_at=t,quota_day=day_utc,
      claims_today=case when quota_day=day_utc then claims_today+1 else 1 end where singleton;
    return lego_market.result(200,jsonb_build_object('job',jsonb_build_object('leaseId',lease,'setNum',w.set_num,'boid',w.boid)));
  end if;
  if p_action='claim_batch' then
    if p_payload<>'{}'::jsonb then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    if not cfg.provider_configured or not(worker->>'online')::boolean then
      return lego_market.result(200,jsonb_build_object('jobs',jobs)); end if;
    perform lego_market.owl_refresh_capacity(false);
    -- 100 is a bounded transport batch, never a limit on registered products.
    for w in select * from lego_market.owl_watches where active and next_attempt_at<=t and (leased_until is null or leased_until<=t)
      order by next_attempt_at,requested_at desc,set_num limit 100 for update skip locked loop
      lease:=gen_random_uuid();
      update lego_market.owl_watches set lease_id=lease,leased_until=t+interval '115 seconds',
        next_attempt_at=t+interval '115 seconds' where set_num=w.set_num;
      jobs:=jobs||jsonb_build_array(jsonb_build_object('leaseId',lease,'setNum',w.set_num,'boid',w.boid));
      job_count:=job_count+1;
    end loop;
    if job_count>0 then
      update lego_market.owl_settings set last_claim_at=t,quota_day=day_utc,
        claims_today=case when quota_day=day_utc then claims_today+job_count else job_count end where singleton;
    end if;
    return lego_market.result(200,jsonb_build_object('jobs',jobs));
  end if;
  if p_action='publish_batch' then
    if not(p_payload?'items') or jsonb_typeof(p_payload->'items') is distinct from 'array'
      or exists(select 1 from jsonb_object_keys(p_payload) x where x<>'items') then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    if jsonb_array_length(p_payload->'items') not between 1 and 100 then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    -- Validate the whole batch before writing. Lease errors remain per-item.
    for row in select value from jsonb_array_elements(p_payload->'items') loop
      if jsonb_typeof(row) is distinct from 'object' or not(row ?& array['leaseId','setNum'])
        or jsonb_typeof(row->'leaseId')<>'string' or (row->>'leaseId')!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        or jsonb_typeof(row->'setNum')<>'string' or (row->>'setNum')!~'^[0-9]{1,12}-[0-9]{1,6}$' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
      if row?'errorCode' then
        if jsonb_typeof(row->'errorCode')<>'string' or row->>'errorCode' not in
          ('NOT_FOUND','PROVIDER_AUTH','UPSTREAM_UNAVAILABLE','UPSTREAM_RATE_LIMITED','UPSTREAM_INVALID','UPSTREAM_SCOPE_MISMATCH','UPSTREAM_FAILED','QUOTA_EXCEEDED','PAYLOAD_TOO_LARGE','AMBIGUOUS_SET')
          or exists(select 1 from jsonb_object_keys(row) x where x not in ('leaseId','setNum','errorCode')) then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
      else
        if not(row ?& array['boid','observedAt','summary'])
          or exists(select 1 from jsonb_object_keys(row) x where x not in ('leaseId','setNum','boid','observedAt','summary'))
          or jsonb_typeof(row->'boid')<>'string' or (row->>'boid')!~'^[0-9]{1,12}$'
          or jsonb_typeof(row->'observedAt')<>'string'
          or (row->>'observedAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
          or not lego_market.owl_valid_summary(row->'summary') then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
        at_time:=(row->>'observedAt')::timestamptz;
        if at_time>t+interval '60 seconds' or at_time<t-interval '5 minutes' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
      end if;
    end loop;
    if (select count(distinct value->>'setNum') from jsonb_array_elements(p_payload->'items'))<>jsonb_array_length(p_payload->'items')
      or (select count(distinct lower(value->>'leaseId')) from jsonb_array_elements(p_payload->'items'))<>jsonb_array_length(p_payload->'items') then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    for row in select value from jsonb_array_elements(p_payload->'items') loop
      item_action:=case when row?'errorCode' then 'failure' else 'publish' end;
      response:=public.lego_brickowl_dispatch(item_action,row,p_worker_digest);
      if response->>'httpStatus'='200' and response#>>'{body,ok}'='true' then
        results:=results||jsonb_build_array(jsonb_build_object('setNum',row->>'setNum','ok',true));
      else
        results:=results||jsonb_build_array(jsonb_build_object('setNum',row->>'setNum','ok',false,
          'errorCode',coalesce(response#>>'{body,error,code}','STORAGE_UNAVAILABLE')));
      end if;
    end loop;
    return lego_market.result(200,jsonb_build_object('ok',true,'results',results));
  end if;
  if not(p_payload ?& array['leaseId','setNum']) or jsonb_typeof(p_payload->'leaseId')<>'string'
    or (p_payload->>'leaseId')!~'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or jsonb_typeof(p_payload->'setNum')<>'string' or (p_payload->>'setNum')!~'^[0-9]{1,12}-[0-9]{1,6}$' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
  -- A lost HTTP acknowledgement can be replayed, including mixed batches.
  -- Only an exact completed lease and payload is acknowledged; no price, date,
  -- counters or retry deadline is changed by a receipt replay.
  select * into w from lego_market.owl_watches where set_num=p_payload->>'setNum' for update;
  if found and w.last_completed_lease_id=(p_payload->>'leaseId')::uuid then
    if p_action='failure' and w.last_completed_error_code is not null
      and p_payload=jsonb_build_object('leaseId',p_payload->>'leaseId','setNum',w.set_num,'errorCode',w.last_completed_error_code) then
      return lego_market.result(200,jsonb_build_object('ok',true));
    elsif p_action='publish' and w.last_completed_error_code is null
      and p_payload=jsonb_build_object('leaseId',p_payload->>'leaseId','setNum',w.set_num,'boid',w.boid,
        'observedAt',p_payload->>'observedAt','summary',w.summary)
      and jsonb_typeof(p_payload->'observedAt')='string'
      and (p_payload->>'observedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
      and (p_payload->>'observedAt')::timestamptz=w.observed_at then
      return lego_market.result(200,jsonb_build_object('ok',true));
    else return lego_market.owl_error('INVALID_SNAPSHOT',400,0); end if;
  end if;
  select * into w from lego_market.owl_watches where lease_id=(p_payload->>'leaseId')::uuid and leased_until>t for update;
  if not found then return lego_market.owl_error('LEASE_EXPIRED',409,0); end if;
  if w.set_num<>p_payload->>'setNum' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
  if p_action='failure' then
    if not(p_payload?'errorCode') or jsonb_typeof(p_payload->'errorCode')<>'string'
      or exists(select 1 from jsonb_object_keys(p_payload) x where x not in ('leaseId','setNum','errorCode')) then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    err:=p_payload->>'errorCode';
    if err not in ('NOT_FOUND','PROVIDER_AUTH','UPSTREAM_UNAVAILABLE','UPSTREAM_RATE_LIMITED','UPSTREAM_INVALID',
      'UPSTREAM_SCOPE_MISMATCH','UPSTREAM_FAILED','QUOTA_EXCEEDED','PAYLOAD_TOO_LARGE','AMBIGUOUS_SET') then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    update lego_market.owl_watches set error_code=err,lease_id=null,leased_until=null,
      last_completed_lease_id=(p_payload->>'leaseId')::uuid,last_completed_error_code=err,
      next_attempt_at=case when err in ('NOT_FOUND','AMBIGUOUS_SET') then t+interval '7 days'
      when err='QUOTA_EXCEEDED' then greatest(t+interval '15 minutes',(day_utc+1)::timestamp at time zone 'UTC')
      else t+interval '15 minutes' end where set_num=w.set_num;
    return lego_market.result(200,jsonb_build_object('ok',true));
  end if;
  if not(p_payload ?& array['boid','observedAt','summary'])
    or exists(select 1 from jsonb_object_keys(p_payload) x where x not in ('leaseId','setNum','boid','observedAt','summary'))
    or jsonb_typeof(p_payload->'boid')<>'string' or (p_payload->>'boid')!~'^[0-9]{1,12}$'
    or jsonb_typeof(p_payload->'observedAt')<>'string'
    or (p_payload->>'observedAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
    or not lego_market.owl_valid_summary(p_payload->'summary') then return lego_market.owl_error('INVALID_SNAPSHOT',400,0); end if;
  at_time:=(p_payload->>'observedAt')::timestamptz; boid_id:=p_payload->>'boid'; v_summary:=p_payload->'summary';
  if at_time>t+interval '60 seconds' or at_time<t-interval '5 minutes' or at_time<w.observed_at
    or (w.boid is not null and w.boid<>boid_id) then return lego_market.owl_error('INVALID_SNAPSHOT',400,0); end if;
  update lego_market.owl_watches set boid=boid_id,summary=v_summary,observed_at=at_time,expires_at=at_time+interval '24 hours',
    next_attempt_at=at_time+interval '24 hours',error_code=null,lease_id=null,leased_until=null,
    last_completed_lease_id=(p_payload->>'leaseId')::uuid,last_completed_error_code=null where set_num=w.set_num;
  foreach cond in array array['new','used'] loop
    if v_summary#>>array[cond,'salesAverage6m'] is not null then
      perform lego_market.owl_record_observation(w.set_num,cond,(at_time at time zone 'UTC')::date,at_time,
        (v_summary#>>array[cond,'salesAverage6m'])::numeric);
    end if;
  end loop;
  update lego_market.owl_settings set last_success_at=greatest(last_success_at,at_time) where singleton;
  return lego_market.result(200,jsonb_build_object('ok',true));
exception when invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then return lego_market.owl_error('INVALID_REQUEST',400,0);
when others then return lego_market.owl_error('STORAGE_UNAVAILABLE',503,30);
end $$;


revoke all on function lego_market.owl_operations_status(),lego_market.owl_report_operation(jsonb),lego_market.owl_run_maintenance(boolean) from public,anon,authenticated;
grant execute on function lego_market.owl_operations_status(),lego_market.owl_report_operation(jsonb),lego_market.owl_run_maintenance(boolean) to service_role;
commit;
