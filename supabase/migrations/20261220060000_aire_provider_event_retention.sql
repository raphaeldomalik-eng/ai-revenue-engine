-- AIRE provider event retention and removal (UK-wide music intelligence slice).
--
-- Ticketmaster Event Content is held only for reasonable periods and must be removable within 24 hours. The
-- Last Train Home production policy (utils/last-train-home/event-source-policy.ts) encodes this as: zero days of
-- retention after the event, 24 hour removal. AIRE carries the same rule for provider evidence it acquires.
--
-- Additive. Nothing existing is rewritten, no provider is activated, and no scope is enabled by this migration.
--   * aire_discovery_event_stat: content-free monthly counts. No titles, venues, performers, URLs or provider ids.
--     A count of how many events a market had in a month is not Event Content. This retains the historical shape
--     of acquisition after the event rows themselves are gone.
--   * aire_discovery_apply_provider_retention: removes provider-only events once their date has passed, after
--     counting them. Events that also have first-party evidence keep that evidence; only the provider evidence,
--     provider tag and provider ticket link are removed.
--   * aire_discovery_remove_provider_record: removal of one provider record on request (24 hour SLA).
-- Both functions are service-role only and write the existing pipeline audit trail without event content.

create table if not exists public.aire_discovery_event_stat (
  period_month date not null check (period_month = date_trunc('month', period_month)::date),
  market text not null check (market ~ '^[A-Z]{2}$'),
  scope_key text not null default '',
  provider text not null check (provider in ('TICKETMASTER')),
  events integer not null check (events >= 0),
  cancelled integer not null default 0 check (cancelled >= 0 and cancelled <= events),
  updated_at timestamptz not null default now(),
  primary key (period_month, market, scope_key, provider)
);
alter table public.aire_discovery_event_stat enable row level security;
revoke all on table public.aire_discovery_event_stat from public, anon, authenticated;
grant select on table public.aire_discovery_event_stat to service_role;

create or replace function public.aire_discovery_apply_provider_retention(p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_today date := (p_now at time zone 'UTC')::date;
  v_removed integer := 0;
  v_stripped integer := 0;
  v_ids uuid[];
  v_keys text[];
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;

  -- Provider-only events whose date has passed (zero days of retention after the event).
  select coalesce(array_agg(e.id), '{}') into v_ids
    from public.aire_discovery_event e
   where e.local_date < v_today
     and e.providers = array['TICKETMASTER']::text[]
     and e.source_kinds = array['PROVIDER']::text[];

  if cardinality(v_ids) > 0 then
    -- Count first, content-free, so the historical shape survives.
    insert into public.aire_discovery_event_stat (period_month, market, scope_key, provider, events, cancelled)
    select date_trunc('month', e.local_date)::date, e.market, coalesce(e.scope_key, ''), 'TICKETMASTER', count(*)::int,
           count(*) filter (where e.status = 'CANCELLED')::int
      from public.aire_discovery_event e
     where e.id = any(v_ids)
     group by 1, 2, 3
    on conflict (period_month, market, scope_key, provider) do update
      set events = public.aire_discovery_event_stat.events + excluded.events,
          cancelled = public.aire_discovery_event_stat.cancelled + excluded.cancelled,
          updated_at = now();

    select coalesce(array_agg(k.key), '{}') into v_keys from public.aire_discovery_event_key k where k.event_id = any(v_ids);
    delete from public.aire_discovery_relationship r
     where (r.from_type = 'EVENT' and r.from_key = any(v_keys)) or (r.to_type = 'EVENT' and r.to_key = any(v_keys))
        or (r.from_type = 'PROVIDER_RECORD' and r.from_key like 'provider:ticketmaster:event:%' and r.to_key = any(v_keys));
    delete from public.aire_discovery_event_evidence where event_id = any(v_ids);
    delete from public.aire_discovery_event_key where event_id = any(v_ids);
    delete from public.aire_discovery_event where id = any(v_ids);
    get diagnostics v_removed = row_count;
  end if;

  -- Mixed events keep their first-party evidence; the passed provider evidence and provider-only fields go.
  with mixed as (
    select e.id from public.aire_discovery_event e
     where e.local_date < v_today and 'TICKETMASTER' = any(e.providers) and e.providers <> array['TICKETMASTER']::text[]
  ), gone as (
    delete from public.aire_discovery_event_evidence ev using mixed m
     where ev.event_id = m.id and ev.provider = 'TICKETMASTER' returning ev.event_id
  )
  update public.aire_discovery_event e
     set providers = array_remove(e.providers, 'TICKETMASTER'),
         ticket_url = null,
         evidence_count = greatest(0, e.evidence_count - (select count(*) from gone g where g.event_id = e.id)::int),
         updated_at = now()
   where e.id in (select id from mixed);
  get diagnostics v_stripped = row_count;

  perform private.aire_pipeline_log(null, 'PROVIDER_RETENTION_APPLIED', null, null,
    jsonb_build_object('provider', 'TICKETMASTER', 'removedEvents', v_removed, 'strippedMixedEvents', v_stripped), 'service_role');
  return jsonb_build_object('removedEvents', v_removed, 'strippedMixedEvents', v_stripped);
end;
$$;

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

revoke all on function public.aire_discovery_apply_provider_retention(timestamptz), public.aire_discovery_remove_provider_record(text, text, text) from public, anon, authenticated;
grant execute on function public.aire_discovery_apply_provider_retention(timestamptz), public.aire_discovery_remove_provider_record(text, text, text) to service_role;
