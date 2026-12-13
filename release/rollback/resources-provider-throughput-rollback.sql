-- Rollback for 20261213090000_resources_provider_throughput_control.sql.
-- Fast path (no DDL): update public.nexus_directory_provider_throughput set enabled=false,updated_at=now();
-- That restores the fixed daily ceilings and the USD 10 / USD 5 internal ceilings immediately.
-- Full rollback below reverses the in-place patches, restores the previous allowance bounds and drops the control objects.
-- It refuses to run while any Serper allowance is configured above the previous USD 5 / 10,000 bounds: lower that
-- allowance first (never delete usage or receipts).
set local lock_timeout = '5s';
set local statement_timeout = '30s';
do $rollback$
declare definition text;fn text;
begin
 if exists(select 1 from public.nexus_directory_search_allowance where provider_id='serper-google-search' and (allocated_micro_usd>5000000 or max_requests>10000))
 then raise exception 'PROVIDER_THROUGHPUT_ROLLBACK_ALLOWANCE_ABOVE_PREVIOUS_BOUND';end if;
 select pg_get_functiondef('public.reserve_directory_search(jsonb)'::regprocedure) into definition;
 if position('directory_provider_throughput_allows' in definition)>0 then
  definition:=replace(definition,'if not public.directory_provider_throughput_allows(a.policy_id,a.provider_id,daily_count) and not public.directory_inventory_acceleration_allows(','if not public.directory_inventory_acceleration_allows(');
  definition:=replace(definition,'if not public.directory_provider_throughput_allows(a.policy_id,a.provider_id,daily_count) and daily_count>=(case','if daily_count>=(case');
  if position('directory_provider_throughput_allows' in definition)>0 then raise exception 'PROVIDER_THROUGHPUT_ROLLBACK_DRIFT';end if;
  execute definition;
 end if;
 select pg_get_functiondef('public.directory_provider_budget_state(text,timestamptz)'::regprocedure) into definition;
 if position('directory_provider_throughput_enabled' in definition)>0 then
  definition:=replace(definition,'denominator:=case when public.directory_provider_throughput_enabled(a.policy_id,a.provider_id) then least(a.allocated_micro_usd,a.max_requests::bigint*a.price_per_request_micro_usd) else least(','denominator:=least(');
  definition:=replace(definition,',10)*1000000)::bigint)) end;',',10)*1000000)::bigint));');
  definition:=replace(definition,',5)*1000000)::bigint)) end;',',5)*1000000)::bigint));');
  definition:=replace(definition,'''currentStage'',stage,''throughput'',public.directory_provider_throughput_report(a.policy_id,a.provider_id,p_at),','''currentStage'',stage,');
  if position('directory_provider_throughput' in definition)>0 then raise exception 'PROVIDER_THROUGHPUT_ROLLBACK_DRIFT';end if;
  execute definition;
 end if;
 foreach fn in array array['public.claim_directory_provider_alert(text,text,text,text,text,jsonb)','public.complete_directory_provider_alert(text,text,text,text,text,uuid)'] loop
  select pg_get_functiondef(fn::regprocedure) into definition;
  execute replace(definition,
   'if p_provider is null or p_provider not in (''brave-web-search'',''serper-google-search'') then return jsonb_build_object(''state'',''DENIED'',''reason'',''PROVIDER_NOT_ALERTABLE'');end if;',
   'if p_provider is distinct from ''brave-web-search'' then return jsonb_build_object(''state'',''DENIED'',''reason'',''PROVIDER_NOT_ALERTABLE'');end if;');
 end loop;
end $rollback$;
alter table public.nexus_directory_search_allowance drop constraint if exists nexus_directory_search_allowance_allocated_micro_usd_check;
alter table public.nexus_directory_search_allowance add constraint nexus_directory_search_allowance_allocated_micro_usd_check
 check (allocated_micro_usd between 1 and case when provider_id='brave-web-search' then 10000000 else 5000000 end);
alter table public.nexus_directory_search_allowance drop constraint if exists nexus_directory_search_allowance_max_requests_check;
alter table public.nexus_directory_search_allowance add constraint nexus_directory_search_allowance_max_requests_check
 check (max_requests between 1 and 10000);
drop function if exists public.directory_provider_throughput_report(text,text,timestamptz);
drop function if exists public.directory_provider_throughput_allows(text,text,bigint);
drop function if exists public.directory_provider_throughput_enabled(text,text);
drop table if exists public.nexus_directory_provider_throughput;
