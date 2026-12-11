-- The scheduler (docs/adr/0002): every 10 seconds, run recovery and, if work is runnable, wake the worker.
-- A run never depends on a browser being open. The worker URL and secret live in Vault:
--   rh_worker_url     e.g. https://<project>.supabase.co/functions/v1/research-worker
--   rh_worker_secret  the same value as the worker's RH_WORKER_SECRET
-- Until both are set, the tick still runs recovery and simply wakes nobody.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

create or replace function public.rh_cron() returns jsonb
language plpgsql security definer set search_path = research, public as $$
declare t jsonb; url text; secret text;
begin
  t := public.rh_tick();
  if coalesce((t->>'runnable')::int, 0) > 0 then
    -- the wake-up is best effort: a missing secret or a failed request never undoes the tick's recovery
    begin
      select decrypted_secret into url from vault.decrypted_secrets where name = 'rh_worker_url' limit 1;
      select decrypted_secret into secret from vault.decrypted_secrets where name = 'rh_worker_secret' limit 1;
      if coalesce(url, '') <> '' and coalesce(secret, '') <> '' then
        perform net.http_post(
          url := url,
          body := jsonb_build_object('source', 'cron', 'runnable', t->'runnable'),
          headers := jsonb_build_object('content-type', 'application/json', 'x-worker-secret', secret),
          timeout_milliseconds := 5000);
        t := t || jsonb_build_object('woke', true);
      else
        t := t || jsonb_build_object('woke', false, 'warning', 'rh_worker_url or rh_worker_secret is not set in Vault');
      end if;
    exception when others then
      t := t || jsonb_build_object('woke', false, 'warning', sqlerrm);
    end;
  end if;
  return t;
end $$;

revoke all on function public.rh_cron() from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.rh_cron() from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.rh_cron() to service_role;
  end if;
end $$;

-- Idempotent: re-running this migration leaves exactly one rh-tick job.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'rh-tick') then
    perform cron.unschedule('rh-tick');
  end if;
  perform cron.schedule('rh-tick', '10 seconds', 'select public.rh_cron()');
end $$;
