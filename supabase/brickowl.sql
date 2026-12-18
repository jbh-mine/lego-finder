-- Additive LEGO-only Brick Owl storage. Existing BrickLink and Kuji data stay separate.
-- Every searched product remains eligible for daily refresh. The cloud runner
-- reserves the official bulk API quota separately; leases are not API calls.
begin;
create table if not exists lego_market.owl_settings (
  singleton boolean primary key default true check(singleton),
  provider_configured boolean not null default false,
  worker_last_seen_at timestamptz,
  worker_mode text not null default 'pc' check(worker_mode in ('pc','github-actions')),
  last_cleanup_at timestamptz,
  last_success_at timestamptz,
  last_claim_at timestamptz,
  quota_day date,
  claims_today integer not null default 0 check(claims_today>=0)
);
insert into lego_market.owl_settings(singleton) values(true) on conflict do nothing;
create table if not exists lego_market.owl_watches (
  set_num text primary key check(set_num ~ '^[0-9]{1,12}-[0-9]{1,6}$'),
  boid text check(boid ~ '^[0-9]{1,12}$'),
  requested_at timestamptz not null,
  active boolean not null default true,
  summary jsonb,
  observed_at timestamptz,
  expires_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  error_code text,
  lease_id uuid unique,
  leased_until timestamptz
);
create index if not exists owl_watches_due on lego_market.owl_watches(next_attempt_at) where active;
create table if not exists lego_market.owl_observations (
  set_num text not null references lego_market.owl_watches(set_num) on delete cascade,
  condition text not null check(condition in ('new','used')),
  date date not null,
  observed_at timestamptz not null,
  value numeric not null check(value>0 and value<=9007199254740991),
  primary key(set_num,condition,date)
);
create index if not exists owl_observations_retention on lego_market.owl_observations(date);
alter table lego_market.owl_settings enable row level security;
alter table lego_market.owl_watches enable row level security;
alter table lego_market.owl_observations enable row level security;
revoke all on lego_market.owl_settings,lego_market.owl_watches,lego_market.owl_observations from public,anon,authenticated;
grant select,insert,update,delete on lego_market.owl_settings,lego_market.owl_watches,lego_market.owl_observations to service_role;

create or replace function lego_market.owl_error(p_code text,p_status integer default 503,p_retry integer default 30)
returns jsonb language sql immutable set search_path='' as $$
  select lego_market.result(p_status,jsonb_build_object('schemaVersion',1,'provider','brickowl',
    'error',jsonb_build_object('code',p_code,'message','Brick Owl collection could not complete.'),
    'retryAfterSeconds',greatest(0,p_retry)))
$$;

create or replace function lego_market.owl_valid_summary(p_summary jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare v jsonb; c text; k text; fields text[]:=array['salesAverage6m','salesMin6m','salesMax6m','salesAverage2y','salesMin2y','salesMax2y','askingAverage','askingMin','askingMax','askingLots','askingUnits'];
begin
  if jsonb_typeof(p_summary) is distinct from 'object' or not(p_summary ?& array['new','used'])
    or exists(select 1 from jsonb_object_keys(p_summary) x where x not in ('new','used')) then return false; end if;
  foreach c in array array['new','used'] loop
    v:=p_summary->c;
    if jsonb_typeof(v) is distinct from 'object' or not(v ?& fields)
      or exists(select 1 from jsonb_object_keys(v) x where not(x=any(fields))) then return false; end if;
    foreach k in array fields loop
      if v->k <> 'null'::jsonb then
        if jsonb_typeof(v->k)<>'number' then return false; end if;
        if k in ('askingLots','askingUnits') then
          if (v->>k)!~'^[0-9]+$' or (v->>k)::numeric>2147483647 then return false; end if;
        elsif (v->>k)::numeric<=0 or (v->>k)::numeric>9007199254740991 then return false;
        end if;
      end if;
    end loop;
    -- Provider averages have two decimals; extrema can have three. Preserve both
    -- and allow only the average's half-cent rounding error, never inverted extrema.
    if (v->>'salesMin6m')::numeric>(v->>'salesMax6m')::numeric
      or (v->>'salesAverage6m')::numeric<(v->>'salesMin6m')::numeric-0.005
      or (v->>'salesAverage6m')::numeric>(v->>'salesMax6m')::numeric+0.005
      or (v->>'salesMin2y')::numeric>(v->>'salesMax2y')::numeric
      or (v->>'salesAverage2y')::numeric<(v->>'salesMin2y')::numeric-0.005
      or (v->>'salesAverage2y')::numeric>(v->>'salesMax2y')::numeric+0.005
      or (v->>'askingMin')::numeric>(v->>'askingMax')::numeric
      or (v->>'askingAverage')::numeric<(v->>'askingMin')::numeric-0.005
      or (v->>'askingAverage')::numeric>(v->>'askingMax')::numeric+0.005 then return false; end if;
  end loop;
  return true;
exception when others then return false;
end $$;

create or replace function lego_market.owl_cleanup() returns void
language plpgsql set search_path='' as $$
begin
  delete from lego_market.owl_observations where date<(clock_timestamp() at time zone 'UTC')::date-1094;
  -- Watches persist independently of how recently a visitor last searched.
end $$;

create or replace function public.lego_brickowl_dispatch(p_action text,p_payload jsonb default '{}'::jsonb,p_worker_digest text default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  t timestamptz; cfg lego_market.owl_settings%rowtype; w lego_market.owl_watches%rowtype;
  token_hash text; set_id text; cond text; lease uuid; at_time timestamptz;
  v_summary jsonb; history jsonb; worker jsonb; err text; boid_id text; row jsonb;
  day_utc date; collection jsonb; jobs jsonb:='[]'::jsonb; results jsonb:='[]'::jsonb;
  response jsonb; item_action text; job_count integer:=0;
begin
  if p_action is null or p_action not in ('health','get','heartbeat','claim','claim_batch','publish','publish_batch','failure')
    or p_payload is null or jsonb_typeof(p_payload)<>'object' then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
  if octet_length(p_payload::text)>1048576 then return lego_market.owl_error('PAYLOAD_TOO_LARGE',413,0); end if;
  if p_action in ('health','get') then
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
  worker:=jsonb_build_object('online',cfg.worker_last_seen_at is not null and cfg.worker_last_seen_at>t-
      case when cfg.worker_mode='github-actions' then interval '2 hours' else interval '5 minutes' end,
    'configured',cfg.provider_configured,'mode',cfg.worker_mode,
    'lastSeenAt',lego_market.iso(cfg.worker_last_seen_at),'lastSuccessAt',lego_market.iso(cfg.last_success_at));
  if p_action='health' then
    if p_payload<>'{}'::jsonb then return lego_market.owl_error('INVALID_REQUEST',400,0); end if;
    select jsonb_build_object('trackedProducts',count(*),
      'dueProducts',count(*) filter(where active and next_attempt_at<=t and (leased_until is null or leased_until<=t)),
      'productLimit',null,'refreshHours',24,'scheduleMinutes',60) into collection from lego_market.owl_watches;
    return lego_market.result(200,jsonb_build_object('schemaVersion',1,'provider','brickowl','ok',true,
      'configured',cfg.provider_configured and (worker->>'online')::boolean,'storage','supabase','collector',worker,'collection',collection));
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
    insert into lego_market.owl_watches(set_num,requested_at,next_attempt_at) values(set_id,t,t)
      on conflict(set_num) do update set requested_at=excluded.requested_at,active=true;
    select * into w from lego_market.owl_watches where set_num=set_id;
    select coalesce(jsonb_agg(jsonb_build_object('date',to_char(o.date,'YYYY-MM-DD'),'observedAt',lego_market.iso(o.observed_at),
      'value',o.value,'basis','rolling-6m-sales-average','source','Brick Owl','currency','GBP','condition',o.condition) order by o.date),'[]'::jsonb)
      into history from lego_market.owl_observations o where o.set_num=set_id and o.condition=cond and o.date>=day_utc-1094;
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
      'current',w.summary->cond,'history',history,'collector',worker,'collection',collection,'errorCode',err));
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
    next_attempt_at=at_time+interval '24 hours',error_code=null,lease_id=null,leased_until=null where set_num=w.set_num;
  foreach cond in array array['new','used'] loop
    if v_summary#>>array[cond,'salesAverage6m'] is not null then
      insert into lego_market.owl_observations(set_num,condition,date,observed_at,value)
      values(w.set_num,cond,(at_time at time zone 'UTC')::date,at_time,(v_summary#>>array[cond,'salesAverage6m'])::numeric)
      on conflict(set_num,condition,date) do update set observed_at=excluded.observed_at,value=excluded.value
        where excluded.observed_at>=lego_market.owl_observations.observed_at;
    end if;
  end loop;
  update lego_market.owl_settings set last_success_at=greatest(last_success_at,at_time) where singleton;
  return lego_market.result(200,jsonb_build_object('ok',true));
exception when invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then return lego_market.owl_error('INVALID_REQUEST',400,0);
when others then return lego_market.owl_error('STORAGE_UNAVAILABLE',503,30);
end $$;
revoke all on function lego_market.owl_error(text,integer,integer),lego_market.owl_valid_summary(jsonb),lego_market.owl_cleanup() from public,anon,authenticated;
grant execute on function lego_market.owl_error(text,integer,integer),lego_market.owl_valid_summary(jsonb),lego_market.owl_cleanup() to service_role;
revoke all on function public.lego_brickowl_dispatch(text,jsonb,text) from public,anon,authenticated;
grant execute on function public.lego_brickowl_dispatch(text,jsonb,text) to service_role;
comment on table lego_market.owl_observations is 'Own UTC daily observations of Brick Owl rolling six-month sales-average guides, GBP. Not individual transaction history.';
commit;