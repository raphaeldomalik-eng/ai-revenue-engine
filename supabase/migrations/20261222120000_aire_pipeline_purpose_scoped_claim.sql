-- Purpose-scoped claim for the scheduled Ticketmaster discovery route (AIRE UK music, PI-18).
-- Adds an optional `p_purpose text default null` after `p_acceptance_run`. When it is supplied, claiming and expired-lease
-- dead-lettering are restricted inside `FOR UPDATE SKIP LOCKED` to work items of exactly that purpose, so a scheduler that
-- asks for EVENT_PROVIDER_DISCOVERY can never claim crawl, website-resolution or source-discovery work. Callers that pass
-- three or four arguments keep their behaviour. Nothing else about claiming changes.
set local lock_timeout = '5s';

drop function if exists public.aire_pipeline_claim_work(text, integer, integer, text);

create or replace function public.aire_pipeline_claim_work(
  p_worker text,
  p_batch integer default 5,
  p_lease_seconds integer default 120,
  p_acceptance_run text default null,
  p_purpose text default null
)
returns setof public.aire_pipeline_work_item
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_control public.aire_pipeline_control;
  v_active integer;
  v_capacity integer;
  v_claimed integer := 0;
  v_origins text[] := '{}';
  v_row public.aire_pipeline_work_item;
  v_out public.aire_pipeline_work_item;
  v_budget public.aire_pipeline_expansion_budget;
  v_origin_busy integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if p_worker is null or length(p_worker) not between 3 and 128 or p_batch not between 1 and 25 or p_lease_seconds not between 10 and 600 then
    raise exception 'AIRE_PIPELINE_CLAIM_INVALID';
  end if;
  if p_acceptance_run is not null and p_acceptance_run !~ '^[a-z0-9][a-z0-9-]{2,63}$' then
    raise exception 'AIRE_PIPELINE_CLAIM_INVALID';
  end if;
  if p_purpose is not null and p_purpose !~ '^[A-Z][A-Z_]{2,63}$' then
    raise exception 'AIRE_PIPELINE_CLAIM_INVALID';
  end if;
  select * into v_control from public.aire_pipeline_control where singleton;
  if v_control.paused or v_control.kill_switch then
    return;
  end if;

  for v_row in
    update public.aire_pipeline_work_item w
       set state = 'DEAD', lease_owner = null, leased_at = null, lease_expires_at = null, updated_at = now(), completed_at = now(),
           last_error_code = 'LEASE_EXPIRED_ATTEMPTS_EXHAUSTED', last_error = 'The last lease expired and no attempts remain.'
     where w.state = 'LEASED' and w.lease_expires_at <= now() and w.attempt_count >= w.max_attempts
       and (p_purpose is null or w.purpose = p_purpose)
       and (
         p_acceptance_run is null
         or (
           w.originating_product = 'prestige_nexus'
           and (
             w.payload->>'acceptanceRun' = p_acceptance_run
             or (
               w.expansion_budget_id is not null
               and exists (
                 select 1
                   from public.aire_pipeline_work_item root_w
                  where root_w.expansion_budget_id = w.expansion_budget_id
                    and root_w.depth = 0
                    and root_w.originating_product = 'prestige_nexus'
                    and root_w.payload->>'acceptanceRun' = p_acceptance_run
               )
             )
           )
         )
       )
    returning *
  loop
    if v_row.expansion_budget_id is not null then
      update public.aire_pipeline_expansion_budget
         set requests_reserved = greatest(requests_reserved - v_row.request_budget, 0), updated_at = now()
       where id = v_row.expansion_budget_id;
    end if;
    perform private.aire_pipeline_log(v_row.id, 'DEAD_LETTERED', 'LEASED', 'DEAD', jsonb_build_object('code', v_row.last_error_code), 'service_role');
  end loop;

  select count(*) into v_active from public.aire_pipeline_work_item where state = 'LEASED' and lease_expires_at > now();
  v_capacity := least(p_batch, v_control.max_active_leases - v_active);
  if v_capacity <= 0 then
    return;
  end if;

  for v_row in
    select w.*
      from public.aire_pipeline_work_item w
     where (
             (w.state = 'QUEUED' and w.available_at <= now())
          or (w.state = 'LEASED' and w.lease_expires_at <= now() and w.attempt_count < w.max_attempts)
           )
       and (p_purpose is null or w.purpose = p_purpose)
       and (
             p_acceptance_run is null
             or (
               w.originating_product = 'prestige_nexus'
               and (
                 w.payload->>'acceptanceRun' = p_acceptance_run
                 or (
                   w.expansion_budget_id is not null
                   and exists (
                     select 1
                       from public.aire_pipeline_work_item root_w
                      where root_w.expansion_budget_id = w.expansion_budget_id
                        and root_w.depth = 0
                        and root_w.originating_product = 'prestige_nexus'
                        and root_w.payload->>'acceptanceRun' = p_acceptance_run
                   )
                 )
               )
             )
           )
     order by w.priority desc, w.available_at, w.created_at
     for update of w skip locked
  loop
    exit when v_claimed >= v_capacity;
    if v_row.origin_key is not null then
      select count(*) into v_origin_busy from public.aire_pipeline_work_item
       where state = 'LEASED' and lease_expires_at > now() and origin_key = v_row.origin_key and id <> v_row.id;
      v_origin_busy := v_origin_busy + coalesce(array_length(array_positions(v_origins, v_row.origin_key), 1), 0);
      continue when v_origin_busy >= v_control.per_origin_active_leases;
    end if;
    if v_row.expansion_budget_id is not null and v_row.state = 'QUEUED' then
      select * into v_budget from public.aire_pipeline_expansion_budget where id = v_row.expansion_budget_id for update;
      if v_budget.state <> 'OPEN' or v_budget.requests_reserved + v_budget.requests_used + v_row.request_budget > v_budget.max_requests then
        update public.aire_pipeline_work_item
           set state = 'STOPPED', stop_reason = case when v_budget.state <> 'OPEN' then 'EXPANSION_BUDGET_' || v_budget.state else 'EXPANSION_REQUEST_BUDGET_EXHAUSTED' end,
               completed_at = now(), updated_at = now()
         where id = v_row.id;
        perform private.aire_pipeline_log(v_row.id, 'STOPPED', 'QUEUED', 'STOPPED', jsonb_build_object('budgetId', v_budget.id), 'service_role');
        continue;
      end if;
      update public.aire_pipeline_expansion_budget
         set requests_reserved = requests_reserved + v_row.request_budget, updated_at = now()
       where id = v_budget.id;
    end if;
    update public.aire_pipeline_work_item
       set state = 'LEASED', lease_owner = p_worker, leased_at = now(),
           lease_expires_at = now() + make_interval(secs => p_lease_seconds),
           attempt_count = attempt_count + 1, updated_at = now()
     where id = v_row.id
    returning * into v_out;
    perform private.aire_pipeline_log(v_out.id, case when v_row.state = 'LEASED' then 'LEASE_RECLAIMED' else 'LEASED' end,
      v_row.state, 'LEASED', jsonb_build_object('attempt', v_out.attempt_count, 'previousOwner', v_row.lease_owner, 'acceptanceRun', p_acceptance_run, 'purpose', p_purpose), p_worker);
    if v_row.origin_key is not null then
      v_origins := v_origins || v_row.origin_key;
    end if;
    v_claimed := v_claimed + 1;
    return next v_out;
  end loop;
end;
$$;

revoke all on function public.aire_pipeline_claim_work(text, integer, integer, text, text) from public, anon, authenticated;
grant execute on function public.aire_pipeline_claim_work(text, integer, integer, text, text) to service_role;
