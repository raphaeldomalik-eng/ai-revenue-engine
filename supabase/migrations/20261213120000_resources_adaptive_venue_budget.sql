-- Adaptive venue crawl budget in the standing directory path (owner decision 2026-12-13: run the improved engine,
-- including its adaptive crawl budget, through the existing authorised production path).
--
-- reserve_nexus_directory_run_work refuses any venue reservation above least(14, policy.maxRequestsPerVenue). An
-- adaptive venue crawl (crawlBudget.adaptiveExtension: at most 26 more requests, hire/room/capacity/facility pages
-- only, 120 s, 20 MB) must reserve its extension in full, because complete_nexus_directory_work quarantines the
-- venue and disables the policy when actual requests exceed the reservation.
--
-- This migration changes neither the policy nor its hash, nor any receipt, run or counter. It adds a staged,
-- default-OFF control with one row per policy. When, and only when, that row is enabled the per-venue reservation
-- ceiling becomes least(14, maxRequestsPerVenue) + max_extra_requests (at most 26). Everything else is unchanged:
-- run venue/request budgets, daily budgets, host cooldown, attempts, quarantine, replay and lease rules.
-- These are requests to the venue's own website; they consume no paid search credit.
-- Rollback: update public.nexus_directory_adaptive_budget set enabled=false (immediate), or drop the gate by
-- re-running the previous function definition.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.nexus_directory_adaptive_budget(
 policy_id text primary key references public.nexus_directory_standing_policy(policy_id) on delete restrict,
 enabled boolean not null default false,
 max_extra_requests integer not null default 26 check(max_extra_requests between 1 and 26),
 authorisation_ref text,
 enabled_at timestamptz,
 updated_at timestamptz not null default now(),
 check(not enabled or (authorisation_ref is not null and length(authorisation_ref)>=10 and enabled_at is not null))
);
alter table public.nexus_directory_adaptive_budget enable row level security;
revoke all on public.nexus_directory_adaptive_budget from public,anon,authenticated;
grant select,insert,update on public.nexus_directory_adaptive_budget to service_role;

create or replace function public.directory_adaptive_extra_requests(p_policy_id text)
returns integer language sql stable security definer set search_path=pg_catalog,public as $$
 select coalesce((select t.max_extra_requests from public.nexus_directory_adaptive_budget t
  where t.policy_id=p_policy_id and t.enabled),0);
$$;
revoke all on function public.directory_adaptive_extra_requests(text) from public,anon,authenticated;
grant execute on function public.directory_adaptive_extra_requests(text) to service_role;

-- Patch the live reservation in place so that no other reviewed behaviour can drift. The target must occur exactly
-- once; a repeated run is a no-op.
do $migration$
declare definition text;
 target constant text:='req>least(14,(p.policy->>''maxRequestsPerVenue'')::integer)';
 replacement constant text:='req>least(14,(p.policy->>''maxRequestsPerVenue'')::integer)+public.directory_adaptive_extra_requests(p.policy_id)';
 k integer;
begin
 select pg_get_functiondef('public.reserve_nexus_directory_run_work(jsonb)'::regprocedure) into definition;
 if position('directory_adaptive_extra_requests' in definition)>0 then return;end if;
 if position('RESERVATION_SCOPE' in definition)=0 or position('RUN_BUDGET' in definition)=0
  or position('HOST_ACTIVE_OR_COOLDOWN' in definition)=0 then raise exception 'ADAPTIVE_BUDGET_SOURCE_DRIFT';end if;
 k:=(length(definition)-length(replace(definition,target,'')))/length(target);
 if k<>1 then raise exception 'ADAPTIVE_BUDGET_TARGET_DRIFT';end if;
 execute replace(definition,target,replacement);
end $migration$;
