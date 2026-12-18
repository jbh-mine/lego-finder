-- LEGO-only scheduled maintenance and bounded recovery. Other jobs are untouched.
-- Apply after brickowl-recovery.sql on the hosted project (pg_cron).
begin;
create or replace function lego_market.owl_maintenance_command() returns text
language sql immutable set search_path='' as $body$
  select $job$set statement_timeout='60s';
  select lego_market.owl_run_maintenance(true);
  delete from cron.job_run_details
    where jobid in (select jobid from cron.job where jobname in
      ('lego-owl-history-maintenance-v1','lego-owl-recovery-watchdog-v1','lego-market-refresh-v1'))
      and start_time < clock_timestamp() - interval '7 days';$job$
$body$;
create or replace function lego_market.owl_recovery_watchdog() returns jsonb
language plpgsql set search_path='' as $$
declare j record; repaired bigint; o lego_market.owl_operations%rowtype; t timestamptz:=clock_timestamp();
begin
  if (select maintenance_paused from lego_market.owl_settings where singleton) then
    return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
  end if;
  -- Owner-only invoker: no application credential can edit arbitrary cron jobs.
  -- A missing/disabled/changed primary is repaired only to this fixed definition.
  if to_regclass('cron.job') is not null then
    select jobid,active,schedule,command into j from cron.job
      where jobname='lego-owl-history-maintenance-v1' and username=current_user;
    if not found or not j.active or j.schedule<>'43 * * * *' or j.command<>lego_market.owl_maintenance_command() then
      repaired:=cron.schedule('lego-owl-history-maintenance-v1','43 * * * *',lego_market.owl_maintenance_command());
      perform cron.alter_job(repaired,active:=true);
    end if;
  end if;
  select * into o from lego_market.owl_operations where name='maintenance';
  if o.last_success_at is null or o.last_success_at<t-interval '75 minutes'
    or (o.state='retrying' and (o.next_retry_at is null or o.next_retry_at<=t))
    or (o.state='running' and o.last_attempt_at<t-interval '25 minutes') then
    return lego_market.owl_run_maintenance(false);
  end if;
  return jsonb_build_object('ok',true,'operations',lego_market.owl_operations_status());
end $$;
revoke all on function lego_market.owl_maintenance_command(),lego_market.owl_recovery_watchdog() from public,anon,authenticated,service_role;
select cron.schedule('lego-owl-history-maintenance-v1','43 * * * *',lego_market.owl_maintenance_command());
select cron.schedule('lego-owl-recovery-watchdog-v1','13,28,43,58 * * * *',
  $job$set statement_timeout='60s'; select lego_market.owl_recovery_watchdog();$job$);
commit;
