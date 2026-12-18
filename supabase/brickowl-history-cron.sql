-- LEGO-only periodic history maintenance. Existing Kuji jobs are not modified.
-- Apply after brickowl-capacity.sql on the hosted project (pg_cron).
begin;
select cron.schedule('lego-owl-history-maintenance-v1','43 * * * *', $job$
  select lego_market.owl_maintain_history();
  delete from cron.job_run_details
    where jobid in (select jobid from cron.job where jobname in
      ('lego-owl-history-maintenance-v1','lego-market-refresh-v1'))
      and start_time < clock_timestamp() - interval '7 days';
$job$);
commit;