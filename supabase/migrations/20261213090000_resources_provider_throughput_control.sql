-- Balance-bounded provider throughput (owner-authorised 2026-12-13: use all currently available prepaid Brave and Serper
-- credit for the existing venue enrichment programme and remove the artificial 50 Brave / 100 Serper daily ceilings; no
-- purchases, no auto top-up, no additional expenditure).
--
-- Before this migration the SQL admission path clamped every standing run with literals that no data change could lift:
--  * reserve_directory_search: a provider daily ceiling of least(50,..) Brave / least(100,..) Serper. The 2026-11-11
--    acceleration table lifts it only for the INITIAL_INVENTORY phase.
--  * directory_provider_budget_state: an internal ceiling of least(..,10000000,..) Brave (monthly) / least(..,5000000,..)
--    Serper (lifetime), also clamped by the standing policy's providerLimits, whose edit would change the policy hash
--    that queued Nexus work is bound to.
--
-- This migration changes neither the policy nor its hash, and no allowance, counter, receipt or balance. It adds a staged,
-- default-OFF control table with one row per (policy, provider). When, and only when, that row is enabled:
--  * the provider's daily ceiling, in every run phase, is the row's daily_limit (NULL = no internal daily ceiling);
--  * the provider's internal ceiling is the allowance's own journalled configuration (allocated_micro_usd and
--    max_requests x price; Brave per UTC month, Serper lifetime), instead of the hard-coded USD 10 / USD 5 literals and the
--    policy's providerLimits clamp.
-- Everything else is unchanged and still enforced: the authoritative provider balance observation, the projected balance
-- after ledger debt and expired grants (no negative balance), the Brave USD 0.50 account reserve, allowance enabled state,
-- verification and expiry, the lifetime credit/count constraints, the per-run provider request cap, the per-run search spend
-- cap, durable per-provider spacing (rate limit), the query cache and idempotent receipts, and provider fail-over.
-- Enabling, bounding and disabling are service-role data changes recorded with an authorisation reference.
-- Reporting: the budget state now carries a "throughput" object (mode, daily limit, requests today, and any credit added
-- between the last two balance observations beyond journalled spend, i.e. a detected replenishment). Serper exhaustion
-- can be alerted through the same claim/complete alert functions already used for Brave.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- The allowance table also hard-capped Serper at USD 5 / 10,000 requests. Widen Serper only to the total prepaid Serper
-- credit ever purchased (USD 50 = 50,000 credits, payment 3 Oct 2026; the recorded account credit basis), so an allowance
-- can cover the authorised remaining stock (journalled usage + observed balance) but can never authorise more than was
-- bought. Brave keeps USD 10 per UTC month (2,000 searches at USD 5/1000). Changing these bounds needs another reviewed
-- migration. No allowance value is changed here.
alter table public.nexus_directory_search_allowance drop constraint if exists nexus_directory_search_allowance_allocated_micro_usd_check;
alter table public.nexus_directory_search_allowance add constraint nexus_directory_search_allowance_allocated_micro_usd_check
 check (allocated_micro_usd between 1 and case when provider_id='brave-web-search' then 10000000 else 50000000 end);
alter table public.nexus_directory_search_allowance drop constraint if exists nexus_directory_search_allowance_max_requests_check;
alter table public.nexus_directory_search_allowance add constraint nexus_directory_search_allowance_max_requests_check
 check (max_requests between 1 and case when provider_id='brave-web-search' then 10000 else 50000 end);

create table if not exists public.nexus_directory_provider_throughput(
 policy_id text not null references public.nexus_directory_standing_policy(policy_id) on delete restrict,
 provider_id text not null check(provider_id in ('brave-web-search','serper-google-search')),
 enabled boolean not null default false,
 daily_limit integer check(daily_limit is null or daily_limit>0),
 authorisation_ref text,
 enabled_at timestamptz,
 updated_at timestamptz not null default now(),
 primary key(policy_id,provider_id),
 check(not enabled or (authorisation_ref is not null and length(authorisation_ref)>=10 and enabled_at is not null))
);
alter table public.nexus_directory_provider_throughput enable row level security;
revoke all on public.nexus_directory_provider_throughput from public,anon,authenticated;
grant select,insert,update on public.nexus_directory_provider_throughput to service_role;

create or replace function public.directory_provider_throughput_enabled(p_policy_id text,p_provider_id text)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
 select exists(select 1 from public.nexus_directory_provider_throughput t
  where t.policy_id=p_policy_id and t.provider_id=p_provider_id and t.enabled);
$$;

create or replace function public.directory_provider_throughput_allows(p_policy_id text,p_provider_id text,p_daily_count bigint)
returns boolean language sql stable security definer set search_path=pg_catalog,public as $$
 select exists(select 1 from public.nexus_directory_provider_throughput t
  where t.policy_id=p_policy_id and t.provider_id=p_provider_id and t.enabled
   and (t.daily_limit is null or p_daily_count<t.daily_limit));
$$;

create or replace function public.directory_provider_throughput_report(p_policy_id text,p_provider_id text,p_at timestamptz default clock_timestamp())
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare t public.nexus_directory_provider_throughput;policy jsonb;today bigint;h jsonb;n integer;cur jsonb;prev jsonb;added bigint;legacy integer;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'DIRECTORY_SERVICE_ROLE_REQUIRED';end if;
 select * into t from public.nexus_directory_provider_throughput where policy_id=p_policy_id and provider_id=p_provider_id;
 select sp.policy into policy from public.nexus_directory_standing_policy sp where sp.policy_id=p_policy_id;
 select count(*) into today from public.nexus_directory_search_receipt sr
  join public.nexus_directory_search_allowance own on own.allowance_id=sr.allowance_id
  where own.provider_id=p_provider_id and sr.reserved_at>=date_trunc('day',p_at at time zone 'UTC') at time zone 'UTC' and sr.reserved_at<=p_at;
 select a.provider_account_history into h from public.nexus_directory_search_allowance a
  where a.policy_id=p_policy_id and a.provider_id=p_provider_id order by a.enabled desc,a.allowance_id limit 1;
 n:=case when jsonb_typeof(h)='array' then jsonb_array_length(h) else 0 end;
 if n>=2 then
  cur:=h->(n-1);prev:=h->(n-2);
  -- Credit added between the last two authoritative observations beyond what the governed ledger spent in between.
  if coalesce(cur->>'availableMicroUsd','')~'^[0-9]+$' and coalesce(prev->>'availableMicroUsd','')~'^[0-9]+$'
   and coalesce(cur->>'ledgerReservedMicroUsd','')~'^[0-9]+$' and coalesce(prev->>'ledgerReservedMicroUsd','')~'^[0-9]+$' then
   added:=greatest(0,(cur->>'availableMicroUsd')::bigint-((prev->>'availableMicroUsd')::bigint
    -greatest(0,(cur->>'ledgerReservedMicroUsd')::bigint-(prev->>'ledgerReservedMicroUsd')::bigint)));
  end if;
 end if;
 legacy:=case when p_provider_id='brave-web-search'
  then least(50,coalesce((policy#>>'{providerLimits,brave,dailyRequests}')::integer,(policy->>'braveMaxRequestsPerDay')::integer,50))
  else least(100,coalesce((policy#>>'{providerLimits,serper,dailyRequests}')::integer,(policy->>'serperMaxRequestsPerDay')::integer,100)) end;
 return jsonb_build_object(
  'mode',case when coalesce(t.enabled,false) then 'BALANCE_BOUNDED' else 'FIXED_DAILY_CEILING' end,
  'dailyLimit',case when coalesce(t.enabled,false) then to_jsonb(t.daily_limit) else to_jsonb(legacy) end,
  'todayRequestCount',today,
  'replenishedMicroUsd',coalesce(added,0),
  'replenishmentObservedAt',case when coalesce(added,0)>0 then cur->'verifiedAt' else null end,
  'authorisationRef',case when coalesce(t.enabled,false) then t.authorisation_ref else null end,
  'enabledAt',case when coalesce(t.enabled,false) then to_jsonb(t.enabled_at) else null end);
exception when invalid_text_representation or numeric_value_out_of_range then
 return jsonb_build_object('mode',case when coalesce(t.enabled,false) then 'BALANCE_BOUNDED' else 'FIXED_DAILY_CEILING' end,'reportError','OBSERVATION_UNREADABLE');
end;$$;

revoke all on function public.directory_provider_throughput_enabled(text,text) from public,anon,authenticated;
grant execute on function public.directory_provider_throughput_enabled(text,text) to service_role;
revoke all on function public.directory_provider_throughput_allows(text,text,bigint) from public,anon,authenticated;
grant execute on function public.directory_provider_throughput_allows(text,text,bigint) to service_role;
revoke all on function public.directory_provider_throughput_report(text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.directory_provider_throughput_report(text,text,timestamptz) to service_role;

-- Patch the live definitions in place (as 20261111100000 did) so that no other reviewed behaviour can drift. Each target
-- must occur exactly once; a repeated run is a no-op.
do $migration$
declare definition text;patched text;
 procedure_sig constant text:='public.reserve_directory_search(jsonb)';
 gate constant text:='public.directory_provider_throughput_allows(a.policy_id,a.provider_id,daily_count)';
 accel_target constant text:='if not public.directory_inventory_acceleration_allows(';
 legacy_target constant text:='if daily_count>=(case when a.provider_id=''brave-web-search''';
 brave_target constant text:='denominator:=least(a.allocated_micro_usd,10000000,';
 brave_end constant text:=',10)*1000000)::bigint));';
 serper_target constant text:='denominator:=least(a.allocated_micro_usd,5000000,';
 serper_end constant text:=',5)*1000000)::bigint));';
 owned constant text:='least(a.allocated_micro_usd,a.max_requests::bigint*a.price_per_request_micro_usd)';
 report_target constant text:='''currentStage'',stage,';
 alert_target constant text:='if p_provider is distinct from ''brave-web-search'' then return jsonb_build_object(''state'',''DENIED'',''reason'',''PROVIDER_NOT_ALERTABLE'');end if;';
 alert_replacement constant text:='if p_provider is null or p_provider not in (''brave-web-search'',''serper-google-search'') then return jsonb_build_object(''state'',''DENIED'',''reason'',''PROVIDER_NOT_ALERTABLE'');end if;';
 fn text;
 occurrences constant text:='select (length($1)-length(replace($1,$2,'''')))/length($2)';
 k integer;
begin
 -- 1. Daily provider ceiling in reserve_directory_search.
 select pg_get_functiondef(procedure_sig::regprocedure) into definition;
 if position('directory_provider_throughput_allows' in definition)=0 then
  if position('PROVIDER_DAILY_BUDGET' in definition)=0 or position('DIRECTORY_SEARCH_SERVICE_ROLE_REQUIRED' in definition)=0
   or position('RUN_PROVIDER_BUDGET' in definition)=0 or position('RUN_SEARCH_SPEND_BUDGET' in definition)=0
   or position('PROVIDER_RATE_LIMIT' in definition)=0 then raise exception 'PROVIDER_THROUGHPUT_SOURCE_DRIFT';end if;
  execute occurrences into k using definition,accel_target;
  if k=1 then
   patched:=replace(definition,accel_target,'if not '||gate||' and not public.directory_inventory_acceleration_allows(');
  else
   execute occurrences into k using definition,legacy_target;
   if k<>1 then raise exception 'PROVIDER_THROUGHPUT_TARGET_DRIFT';end if;
   patched:=replace(definition,legacy_target,'if not '||gate||' and daily_count>=(case when a.provider_id=''brave-web-search''');
  end if;
  execute patched;
 end if;

 -- 2. Internal ceiling and usage report in directory_provider_budget_state.
 select pg_get_functiondef('public.directory_provider_budget_state(text,timestamptz)'::regprocedure) into definition;
 if position('directory_provider_throughput_enabled' in definition)=0 then
  if position('pre_expiry_debt' in definition)=0 or position('PROVIDER_ACCOUNT_RESERVE' in definition)=0
   or position('PROVIDER_BALANCE_UNVERIFIED' in definition)=0 then raise exception 'PROVIDER_THROUGHPUT_SOURCE_DRIFT';end if;
  foreach fn in array array[brave_target,brave_end,serper_target,serper_end,report_target] loop
   execute occurrences into k using definition,fn;
   if k<>1 then raise exception 'PROVIDER_THROUGHPUT_TARGET_DRIFT: %',fn;end if;
  end loop;
  patched:=replace(definition,brave_target,'denominator:=case when public.directory_provider_throughput_enabled(a.policy_id,a.provider_id) then '||owned||' else least(a.allocated_micro_usd,10000000,');
  patched:=replace(patched,brave_end,',10)*1000000)::bigint)) end;');
  patched:=replace(patched,serper_target,'denominator:=case when public.directory_provider_throughput_enabled(a.policy_id,a.provider_id) then '||owned||' else least(a.allocated_micro_usd,5000000,');
  patched:=replace(patched,serper_end,',5)*1000000)::bigint)) end;');
  patched:=replace(patched,report_target,'''currentStage'',stage,''throughput'',public.directory_provider_throughput_report(a.policy_id,a.provider_id,p_at),');
  execute patched;
 end if;

 -- 3. Serper may use the existing once-per-stage-per-month alert claim.
 foreach fn in array array['public.claim_directory_provider_alert(text,text,text,text,text,jsonb)','public.complete_directory_provider_alert(text,text,text,text,text,uuid)'] loop
  select pg_get_functiondef(fn::regprocedure) into definition;
  if position('serper-google-search' in definition)=0 then
   execute occurrences into k using definition,alert_target;
   if k<>1 then raise exception 'PROVIDER_THROUGHPUT_TARGET_DRIFT: %',fn;end if;
   execute replace(definition,alert_target,alert_replacement);
  end if;
 end loop;
end $migration$;
