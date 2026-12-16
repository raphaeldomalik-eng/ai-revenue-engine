-- Read a known listing's line-up again (Prestige-Nexus#137). Replaces aire_discovery_record_event; the only
-- change is the repeat-evidence branch. Grants are unchanged by create or replace.
create or replace function public.aire_discovery_record_event(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text := 'service_role';
  v_keys text[] := coalesce(array(select jsonb_array_elements_text(p->'keys')), '{}');
  v_key text;
  v_fingerprint text := p->>'fingerprint';
  v_event_ids uuid[];
  v_event public.aire_discovery_event;
  v_existing_evidence public.aire_discovery_event_evidence;
  v_start timestamptz := nullif(p->>'startAt', '')::timestamptz;
  v_date date := (p->>'localDate')::date;
  v_status text := coalesce(nullif(p->>'status', ''), 'SCHEDULED');
  v_kind text := p->>'sourceKind';
  v_provider text := nullif(p->>'provider', '');
  v_conflicts jsonb := '[]'::jsonb;
  v_outcome text;
  v_lock_keys text[];
begin
  -- Evidence is recorded only by the service-role worker, never from a member session.
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if cardinality(v_keys) = 0 or cardinality(v_keys) > 8 or v_fingerprint is null or v_date is null or v_kind is null then
    raise exception 'AIRE_DISCOVERY_EVENT_INVALID';
  end if;
  -- Lock in a stable order so two workers holding overlapping keys cannot deadlock.
  v_lock_keys := array(select distinct k from unnest(v_keys) k order by k);
  foreach v_key in array v_lock_keys loop
    perform pg_advisory_xact_lock(hashtext('aire-discovery-event:' || v_key));
  end loop;

  select * into v_existing_evidence from public.aire_discovery_event_evidence where fingerprint = v_fingerprint;
  if found then
    update public.aire_discovery_event set last_observed_at = now() where id = v_existing_evidence.event_id
    returning * into v_event;
    -- The same listing read again with better act extraction. A first-party line-up that rests on this one
    -- piece of evidence is replaced; with more evidence only an empty line-up is filled. An empty read
    -- never removes acts.
    if v_kind = 'FIRST_PARTY' and v_existing_evidence.source_kind = 'FIRST_PARTY'
       and jsonb_array_length(coalesce(p->'performers', '[]'::jsonb)) > 0
       and (v_event.evidence_count = 1 or v_event.performers = '[]'::jsonb)
       and not (v_event.performers @> (p->'performers') and v_event.performers <@ (p->'performers')) then
      perform private.aire_pipeline_log(nullif(p->>'workItemId', '')::uuid, 'EVENT_LINEUP_REFRESHED', null, v_event.review_state,
        jsonb_build_object('eventId', v_event.id, 'previous', v_event.performers, 'performers', p->'performers'), v_actor);
      update public.aire_discovery_event
         set performers = (select jsonb_agg(distinct x) from jsonb_array_elements(p->'performers') x), updated_at = now()
       where id = v_event.id;
      return jsonb_build_object('outcome', 'LINEUP_REFRESHED', 'eventId', v_event.id);
    end if;
    return jsonb_build_object('outcome', 'EVIDENCE_REUSED', 'eventId', v_existing_evidence.event_id);
  end if;

  select array_agg(distinct k.event_id) into v_event_ids from public.aire_discovery_event_key k where k.key = any (v_keys);
  if v_event_ids is null then
    insert into public.aire_discovery_event (
      occurrence_key, title, local_date, start_at, timezone, status, venue_subject_key, venue_label, locality, market,
      latitude, longitude, scope_key, canonical_event_id, identity_authority, source_kinds, providers, performers, ticket_url,
      evidence_count, first_observed_at, last_observed_at)
    values (
      v_keys[1], p->>'title', v_date, v_start, nullif(p->>'timezone', ''), v_status, nullif(p->>'venueSubjectKey', ''),
      nullif(p->>'venueLabel', ''), nullif(p->>'locality', ''), p->>'market',
      nullif(p->>'latitude', '')::numeric, nullif(p->>'longitude', '')::numeric, nullif(p->>'scopeKey', ''),
      nullif(p->>'canonicalEventId', '')::uuid,
      case when nullif(p->>'canonicalEventId', '') is null then 'AIRE_PROPOSED' else 'NEXUS_CANONICAL' end,
      array[v_kind], case when v_provider is null then '{}' else array[v_provider] end,
      coalesce(p->'performers', '[]'::jsonb), nullif(p->>'ticketUrl', ''), 0, now(), now())
    returning * into v_event;
    v_outcome := 'CREATED';
  else
    select * into v_event from public.aire_discovery_event where id = any (v_event_ids) order by first_observed_at, id limit 1 for update;
    v_outcome := 'MATCHED';
    if cardinality(v_event_ids) > 1 then
      -- Two proposed occurrences claim this evidence: AIRE does not merge; Nexus or a reviewer decides.
      v_conflicts := v_conflicts || jsonb_build_object('code', 'KEY_COLLISION', 'eventIds', to_jsonb(v_event_ids));
    end if;
    if v_start is not null and v_event.start_at is not null and abs(extract(epoch from (v_start - v_event.start_at))) > 5400 then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'START_TIME_MISMATCH', 'existing', v_event.start_at, 'observed', v_start, 'sourceKind', v_kind);
    end if;
    if v_date <> v_event.local_date then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'DATE_MISMATCH', 'existing', v_event.local_date, 'observed', v_date, 'sourceKind', v_kind);
    end if;
    if v_status <> v_event.status and 'UNKNOWN' not in (v_status, v_event.status) then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'STATUS_MISMATCH', 'existing', v_event.status, 'observed', v_status, 'sourceKind', v_kind);
    end if;
    update public.aire_discovery_event e
       set start_at = coalesce(e.start_at, v_start),
           timezone = coalesce(e.timezone, nullif(p->>'timezone', '')),
           venue_subject_key = coalesce(e.venue_subject_key, nullif(p->>'venueSubjectKey', '')),
           venue_label = coalesce(e.venue_label, nullif(p->>'venueLabel', '')),
           locality = coalesce(e.locality, nullif(p->>'locality', '')),
           latitude = coalesce(e.latitude, nullif(p->>'latitude', '')::numeric),
           longitude = coalesce(e.longitude, nullif(p->>'longitude', '')::numeric),
           ticket_url = coalesce(e.ticket_url, nullif(p->>'ticketUrl', '')),
           scope_key = coalesce(e.scope_key, nullif(p->>'scopeKey', '')),
           source_kinds = (select array_agg(distinct s order by s) from unnest(e.source_kinds || array[v_kind]) s),
           providers = (select coalesce(array_agg(distinct s order by s), '{}') from unnest(e.providers || case when v_provider is null then '{}'::text[] else array[v_provider] end) s),
           performers = (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from jsonb_array_elements(e.performers || coalesce(p->'performers', '[]'::jsonb)) x),
           conflicts = case when jsonb_array_length(v_conflicts) > 0 then (e.conflicts || v_conflicts) else e.conflicts end,
           review_state = case when jsonb_array_length(v_conflicts) > 0 then 'CONFLICT' else e.review_state end,
           last_observed_at = now(), updated_at = now()
     where e.id = v_event.id
    returning * into v_event;
  end if;

  insert into public.aire_discovery_event_key (key, event_id)
  select k, v_event.id from unnest(v_keys) k
  on conflict (key) do nothing;

  insert into public.aire_discovery_event_evidence (
    event_id, fingerprint, source_kind, provider, external_id, source_url, evidence_ref, title, start_at, local_date, status, work_item_id, observed_at)
  values (
    v_event.id, v_fingerprint, v_kind, v_provider, nullif(p->>'externalId', ''), nullif(p->>'sourceUrl', ''), p->>'evidenceRef',
    p->>'title', v_start, v_date, v_status, nullif(p->>'workItemId', '')::uuid, coalesce((p->>'observedAt')::timestamptz, now()));
  update public.aire_discovery_event set evidence_count = evidence_count + 1 where id = v_event.id;

  perform private.aire_pipeline_log(nullif(p->>'workItemId', '')::uuid, 'EVENT_' || v_outcome, null, v_event.review_state,
    jsonb_build_object('eventId', v_event.id, 'sourceKind', v_kind, 'conflicts', jsonb_array_length(v_conflicts)), v_actor);
  return jsonb_build_object('outcome', v_outcome, 'eventId', v_event.id, 'reviewState', v_event.review_state,
                            'conflicts', v_conflicts);
end;
$$;
