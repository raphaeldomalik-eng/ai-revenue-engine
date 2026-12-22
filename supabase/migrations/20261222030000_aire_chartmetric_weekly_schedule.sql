-- Remaining MI-16 pilot (Prestige-Nexus#137, owner revision of 18 December 2026): 19 credits on 25 December, 40 on 1 January
-- and 19 on 8 January. These functions open and close one dedicated allowance per approved date. Any other date opens
-- nothing, a finished run is never reopened, and unspent credits do not carry over. No allowance is created here.
set local lock_timeout = '5s';

create or replace function public.aire_chartmetric_open_weekly_run(p_run_date date)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_max integer := case p_run_date
    when date '2026-12-25' then 19
    when date '2027-01-01' then 40
    when date '2027-01-08' then 19
  end;
  v_id text := 'music-discovery-mi16-run-' || to_char(p_run_date, 'YYYY-MM-DD');
  v_row public.aire_chartmetric_allowance;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  if v_max is null or p_run_date is distinct from (now() at time zone 'UTC')::date then
    return null;
  end if;
  perform pg_advisory_xact_lock(hashtext('aire-chartmetric-weekly-run'));

  select * into v_row from public.aire_chartmetric_allowance where allowance_id = v_id;
  if not found then
    -- Another enabled Music Discovery allowance is someone else's approval: leave it alone and do not run.
    if exists (select 1 from public.aire_chartmetric_allowance where enabled and programme = 'MUSIC_DISCOVERY') then
      return null;
    end if;
    insert into public.aire_chartmetric_allowance (allowance_id, programme, enabled, max_credits, valid_from, valid_until, updated_by)
    values (v_id, 'MUSIC_DISCOVERY', true, v_max, now(), (p_run_date + 1)::timestamp at time zone 'UTC', 'MI-16 scheduled run ' || p_run_date)
    returning * into v_row;
  end if;
  return jsonb_build_object('allowanceId', v_row.allowance_id, 'enabled', v_row.enabled, 'maxCredits', v_row.max_credits,
    'creditsConsumed', v_row.credits_consumed, 'creditsReserved', v_row.credits_reserved);
end;
$$;

create or replace function public.aire_chartmetric_close_weekly_run(p_allowance_id text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;
  update public.aire_chartmetric_allowance
     set enabled = false, updated_at = now(), updated_by = 'MI-16 scheduled run ended; disabled'
   where allowance_id = p_allowance_id and allowance_id like 'music-discovery-mi16-run-%' and enabled;
end;
$$;

revoke all on function public.aire_chartmetric_open_weekly_run(date) from public, anon, authenticated;
revoke all on function public.aire_chartmetric_close_weekly_run(text) from public, anon, authenticated;
grant execute on function public.aire_chartmetric_open_weekly_run(date) to service_role;
grant execute on function public.aire_chartmetric_close_weekly_run(text) to service_role;