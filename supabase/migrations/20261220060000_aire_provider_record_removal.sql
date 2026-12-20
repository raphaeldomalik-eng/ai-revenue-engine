-- AIRE provider content removal on request (UK-wide music intelligence slice).
--
-- Corrected 2026-12-20 on owner direction: there is NO automatic retention or expiry. An earlier draft of this
-- migration deleted provider events once their date passed and kept content-free monthly counts; that was based on
-- Last Train Home's own zero-day public-listing setting, which is not a Ticketmaster contract term. It was never
-- applied or deployed anywhere. The retention function and statistics table are removed.
--
-- Historical gig records, venue and artist relationships and touring patterns are intelligence assets and are kept.
-- The only destructive path left is a content removal request for one provider record (24 hour obligation):
--   * removes that provider's evidence, key and edges;
--   * an event with evidence from any other source stays, minus the provider tag and ticket link;
--   * an event with no evidence left is removed with its keys and edges.
-- Additive, service-role only, writes the existing pipeline audit trail without event content. Nothing is scheduled.
create or replace function public.aire_discovery_remove_provider_record(p_provider text, p_external_id text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_ids uuid[];
  v_removed integer := 0;
  v_ref text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if p_provider is distinct from 'TICKETMASTER' or coalesce(length(p_external_id), 0) < 1 or coalesce(length(p_reason), 0) < 8 then
    raise exception 'AIRE_PROVIDER_REMOVAL_INVALID';
  end if;
  v_ref := 'ext:ticketmaster:event:' || lower(p_external_id);
  select coalesce(array_agg(distinct ev.event_id), '{}') into v_ids
    from public.aire_discovery_event_evidence ev where ev.provider = p_provider and ev.external_id = p_external_id;
  if cardinality(v_ids) = 0 then
    return jsonb_build_object('removedEvidence', 0, 'removedEvents', 0);
  end if;
  delete from public.aire_discovery_event_evidence where provider = p_provider and external_id = p_external_id;
  v_removed := 1;
  -- An event with no evidence left is removed with its keys and edges; one with other evidence stays, minus the provider key.
  delete from public.aire_discovery_relationship r
   where r.from_type = 'PROVIDER_RECORD' and r.from_key = 'provider:ticketmaster:event:' || p_external_id;
  delete from public.aire_discovery_event_key where key = v_ref;
  with empty as (
    select e.id from public.aire_discovery_event e
     where e.id = any(v_ids) and not exists (select 1 from public.aire_discovery_event_evidence x where x.event_id = e.id)
  ), k as (
    select key from public.aire_discovery_event_key where event_id in (select id from empty)
  ), rel as (
    delete from public.aire_discovery_relationship r
     where (r.from_type = 'EVENT' and r.from_key in (select key from k)) or (r.to_type = 'EVENT' and r.to_key in (select key from k)) returning 1
  ), keys as (
    delete from public.aire_discovery_event_key where event_id in (select id from empty) returning 1
  ), ev as (
    delete from public.aire_discovery_event where id in (select id from empty) returning 1
  )
  select count(*)::int into v_removed from ev;
  update public.aire_discovery_event e
     set evidence_count = (select count(*) from public.aire_discovery_event_evidence x where x.event_id = e.id),
         providers = array_remove(e.providers, 'TICKETMASTER'), ticket_url = null, updated_at = now()
   where e.id = any(v_ids);
  perform private.aire_pipeline_log(null, 'PROVIDER_RECORD_REMOVED', null, null,
    jsonb_build_object('provider', p_provider, 'reason', left(p_reason, 200)), 'service_role');
  return jsonb_build_object('removedEvidence', 1, 'removedEvents', v_removed);
end;
$$;

revoke all on function public.aire_discovery_remove_provider_record(text, text, text) from public, anon, authenticated;
grant execute on function public.aire_discovery_remove_provider_record(text, text, text) to service_role;
