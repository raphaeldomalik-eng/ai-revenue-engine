-- AIRE: carry the venue's country from the page or provider through to the Nexus catalogue.
-- Additive. Nothing is deleted, no existing row is changed, and there is no backfill: a row with no stored country
-- stays NULL, which the catalogue reports as unknown. 'market' is unchanged and is not a venue country.
--   * aire_discovery_event.venue_country_code: nullable ISO-2.
--   * aire_discovery_record_event: stores p->>'venueCountryCode' (ignored unless two letters); on a matched event
--     keeps a stored value, fills a NULL, and records COUNTRY_MISMATCH (review_state CONFLICT) when two sources differ.
--   * aire_industry_nexus_catalogue (EVENTS): always returns 'venueCountryCode', ISO-2 or null.
-- Both functions are the definitions live in Production on 2026-12-23 plus only the lines above.
-- Code that sends venueCountryCode works before this is applied (the old function ignores the key); the catalogue
-- field simply does not exist until it is applied. Rollback: release/rollback/venue-country-code-rollback.sql.

alter table public.aire_discovery_event
  add column if not exists venue_country_code text check (venue_country_code is null or venue_country_code ~ '^[A-Z]{2}$');
CREATE OR REPLACE FUNCTION public.aire_discovery_record_event(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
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
  v_country text := case when upper(nullif(p->>'venueCountryCode', '')) ~ '^[A-Z]{2}$' then upper(p->>'venueCountryCode') end;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if cardinality(v_keys) = 0 or cardinality(v_keys) > 8 or v_fingerprint is null or v_date is null or v_kind is null then
    raise exception 'AIRE_DISCOVERY_EVENT_INVALID';
  end if;
  v_lock_keys := array(select distinct k from unnest(v_keys) k order by k);
  foreach v_key in array v_lock_keys loop
    perform pg_advisory_xact_lock(hashtext('aire-discovery-event:' || v_key));
  end loop;

  select * into v_existing_evidence from public.aire_discovery_event_evidence where fingerprint = v_fingerprint;
  if found then
    update public.aire_discovery_event e
       set last_observed_at = now(),
           updated_at = case when e.venue_country_code is null and v_country is not null then now() else e.updated_at end,
           venue_country_code = coalesce(e.venue_country_code, v_country)
     where e.id = v_existing_evidence.event_id
    returning * into v_event;
    if v_kind = 'FIRST_PARTY' and v_existing_evidence.source_kind = 'FIRST_PARTY'
       and jsonb_array_length(coalesce(p->'performers', '[]'::jsonb)) > 0
       and (v_event.evidence_count = 1 or v_event.performers = '[]'::jsonb)
       and not (v_event.performers @> (p->'performers') and v_event.performers <@ (p->'performers')) then
      perform private.aire_pipeline_log(nullif(p->>'workItemId', '')::uuid, 'EVENT_LINEUP_REFRESHED', null, v_event.review_state,
        jsonb_build_object('eventId', v_event.id, 'previous', v_event.performers, 'performers', p->'performers'), v_actor);
      update public.aire_discovery_event
         set performers = (select jsonb_agg(distinct x) from jsonb_array_elements(p->'performers') x),
             performer_details = coalesce(p->'performerDetails', '[]'::jsonb), updated_at = now()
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
      promoters, performer_details, coordinates_basis, venue_country_code, evidence_count, first_observed_at, last_observed_at)
    values (
      v_keys[1], p->>'title', v_date, v_start, nullif(p->>'timezone', ''), v_status, nullif(p->>'venueSubjectKey', ''),
      nullif(p->>'venueLabel', ''), nullif(p->>'locality', ''), p->>'market',
      nullif(p->>'latitude', '')::numeric, nullif(p->>'longitude', '')::numeric, nullif(p->>'scopeKey', ''),
      nullif(p->>'canonicalEventId', '')::uuid,
      case when nullif(p->>'canonicalEventId', '') is null then 'AIRE_PROPOSED' else 'NEXUS_CANONICAL' end,
      array[v_kind], case when v_provider is null then '{}' else array[v_provider] end,
      coalesce(p->'performers', '[]'::jsonb), nullif(p->>'ticketUrl', ''),
      coalesce(p->'promoters', '[]'::jsonb), coalesce(p->'performerDetails', '[]'::jsonb),
      case when nullif(p->>'latitude', '') is null then null else nullif(p->>'coordinatesBasis', '') end, v_country, 0, now(), now())
    returning * into v_event;
    v_outcome := 'CREATED';
  else
    select * into v_event from public.aire_discovery_event where id = any (v_event_ids) order by first_observed_at, id limit 1 for update;
    v_outcome := 'MATCHED';
    if cardinality(v_event_ids) > 1 then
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
    if v_country is not null and v_event.venue_country_code is not null and v_country <> v_event.venue_country_code then
      v_conflicts := v_conflicts || jsonb_build_object('code', 'COUNTRY_MISMATCH', 'existing', v_event.venue_country_code, 'observed', v_country, 'sourceKind', v_kind);
    end if;
    update public.aire_discovery_event e
       set start_at = coalesce(e.start_at, v_start),
           timezone = coalesce(e.timezone, nullif(p->>'timezone', '')),
           venue_subject_key = coalesce(e.venue_subject_key, nullif(p->>'venueSubjectKey', '')),
           venue_label = coalesce(e.venue_label, nullif(p->>'venueLabel', '')),
           locality = coalesce(e.locality, nullif(p->>'locality', '')),
           venue_country_code = coalesce(e.venue_country_code, v_country),
           latitude = coalesce(e.latitude, nullif(p->>'latitude', '')::numeric),
           longitude = coalesce(e.longitude, nullif(p->>'longitude', '')::numeric),
           ticket_url = coalesce(e.ticket_url, nullif(p->>'ticketUrl', '')),
           coordinates_basis = coalesce(e.coordinates_basis, case when nullif(p->>'latitude', '') is null then null else nullif(p->>'coordinatesBasis', '') end),
           promoters = (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from jsonb_array_elements(e.promoters || coalesce(p->'promoters', '[]'::jsonb)) x),
           performer_details = case when e.performer_details = '[]'::jsonb then coalesce(p->'performerDetails', '[]'::jsonb) else e.performer_details end,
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
$function$;

CREATE OR REPLACE FUNCTION public.aire_industry_nexus_catalogue(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  v_section text := upper(coalesce(p->>'section', ''));
  v_limit int := least(greatest(coalesce((p->>'limit')::int, 100), 1), 100);
  v_after uuid := nullif(p->>'after', '')::uuid;
  v_snapshot text;
  v_items jsonb;
  v_total int;
begin
  if v_section not in ('ENTITIES', 'RELATIONSHIPS', 'EVENTS') then
    raise exception 'AIRE_CATALOGUE_SECTION_INVALID';
  end if;

  if v_section = 'EVENTS' then
    with evs as (
      select e.id, e.updated_at
        from public.aire_discovery_event e
       where e.review_state in ('CANDIDATE', 'CONFLICT')
    )
    select md5(coalesce((select string_agg(id::text || ':' || updated_at::text, ',' order by id) from evs), '')),
           (select count(*)::int from evs)
      into v_snapshot, v_total;

    select coalesce(jsonb_agg(item order by id), '[]'::jsonb) into v_items from (
      select e.id, jsonb_build_object(
        'id', e.id,
        'occurrenceKey', e.occurrence_key,
        'title', e.title,
        'localDate', e.local_date,
        'startAt', e.start_at,
        'timezone', e.timezone,
        'status', e.status,
        'occurrenceStatus', 'ADVERTISED',
        'venueSubjectKey', e.venue_subject_key,
        'venueLabel', e.venue_label,
        'locality', e.locality,
        'market', e.market,
        'venueCountryCode', e.venue_country_code,
        'performers', e.performers,
        'performerDetails', e.performer_details,
        'promoters', e.promoters,
        'coordinates', case when e.latitude is null or e.longitude is null then null
          else jsonb_build_object('latitude', e.latitude, 'longitude', e.longitude, 'basis', coalesce(e.coordinates_basis, 'UNSPECIFIED')) end,
        'cancellation', (select jsonb_build_object('state', e.status,
            'observedAt', max(ev1.observed_at),
            'sources', coalesce(jsonb_agg(distinct ev1.source_kind), '[]'::jsonb),
            'evidenceStatuses', coalesce(jsonb_agg(distinct ev1.status), '[]'::jsonb))
          from public.aire_discovery_event_evidence ev1 where ev1.event_id = e.id),
        'ticketUrl', e.ticket_url,
        'sourceKinds', to_jsonb(e.source_kinds),
        'providers', to_jsonb(e.providers),
        'identity', jsonb_build_object(
          'authority', e.identity_authority,
          'canonicalEventId', e.canonical_event_id,
          'state', case when e.canonical_event_id is not null then 'NEXUS_CANONICAL' else 'UNVERIFIED_CANDIDATE' end
        ),
        'reviewState', e.review_state,
        'conflicts', e.conflicts,
        'evidenceCount', e.evidence_count,
        'firstObservedAt', e.first_observed_at,
        'lastObservedAt', e.last_observed_at,
        'evidence', (
          select coalesce(jsonb_agg(jsonb_build_object(
            'sourceKind', ev.source_kind,
            'provider', ev.provider,
            'externalId', ev.external_id,
            'sourceUrl', ev.source_url,
            'evidenceRef', ev.evidence_ref,
            'title', ev.title,
            'localDate', ev.local_date,
            'startAt', ev.start_at,
            'status', ev.status,
            'workItemId', ev.work_item_id,
            'observedAt', ev.observed_at
          ) order by ev.observed_at, ev.id), '[]'::jsonb)
          from (
            select * from public.aire_discovery_event_evidence ev0
             where ev0.event_id = e.id
             order by ev0.observed_at, ev0.id
             limit 10
          ) ev
        )
      ) as item
      from public.aire_discovery_event e
     where e.review_state in ('CANDIDATE', 'CONFLICT')
       and (v_after is null or e.id > v_after)
     order by e.id
     limit v_limit
    ) page;

    return jsonb_build_object(
      'section', v_section,
      'snapshot', v_snapshot,
      'total', v_total,
      'items', v_items,
      'nextAfter', case when jsonb_array_length(v_items) = v_limit then v_items->(v_limit - 1)->>'id' end
    );
  end if;

  with ents as (
    select e.id, e.updated_at from public.aire_industry_entity e where private.aire_industry_nexus_entity_eligible(e)
  ), rels as (
    select x.id, x.updated_at from public.aire_industry_relationship x
      join public.aire_industry_entity f on f.id = x.from_entity_id
      join public.aire_industry_entity t on t.id = x.to_entity_id
     where x.is_current and x.review_state = 'CANDIDATE'
       and x.verification_state in ('UNVERIFIED','CORROBORATED','OPERATOR_CONFIRMED','NEXUS_CONFIRMED')
       and x.confirmation is distinct from 'OPERATOR_REJECTED'
       and private.aire_industry_nexus_entity_eligible(f) and private.aire_industry_nexus_entity_eligible(t)
  )
  select md5(coalesce((select string_agg(id::text || ':' || updated_at::text, ',' order by id) from ents), '') || '|' ||
             coalesce((select string_agg(id::text || ':' || updated_at::text, ',' order by id) from rels), '')),
         case when v_section = 'ENTITIES' then (select count(*)::int from ents) else (select count(*)::int from rels) end
    into v_snapshot, v_total;

  if v_section = 'ENTITIES' then
    select coalesce(jsonb_agg(item order by id), '[]'::jsonb) into v_items from (
      select e.id, jsonb_build_object(
        'id', e.id, 'subjectKey', e.subject_key, 'kind', e.kind,
        'nexusSubjectType', case
          when e.kind = 'VENUE' then 'VENUE'
          when e.kind = 'CREATIVE_ENTITY' or exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role in ('ARTIST','BAND','PERFORMER','DJ')) then 'ARTIST'
          when exists (select 1 from public.aire_industry_role r where r.entity_id = e.id and r.role = 'PROMOTER') then 'PROMOTER'
          else 'ORGANISATION' end,
        'label', e.label, 'aliases', to_jsonb(e.aliases), 'locality', e.locality, 'market', e.market,
        'officialUrl', e.official_url, 'genres', to_jsonb(e.genres),
        'roles', (select coalesce(jsonb_agg(jsonb_build_object('role', r.role, 'strength', r.strength, 'evidenceRefs', r.evidence_refs,
                    'firstObservedAt', r.first_observed_at, 'lastObservedAt', r.last_observed_at) order by r.role), '[]'::jsonb)
                    from public.aire_industry_role r where r.entity_id = e.id),
        'identity', jsonb_build_object(
          'authority', e.identity_authority,
          'canonicalEntityId', e.canonical_entity_id,
          'state', case when e.canonical_entity_id is not null then 'NEXUS_CANONICAL' else 'UNVERIFIED_CANDIDATE' end),
        'evidenceCount', e.evidence_count, 'firstObservedAt', e.first_observed_at, 'lastObservedAt', e.last_observed_at,
        'contactPolicy', 'NO_CONTACT_VALUES_IN_CATALOGUE') as item
        from public.aire_industry_entity e
       where private.aire_industry_nexus_entity_eligible(e) and (v_after is null or e.id > v_after)
       order by e.id limit v_limit) page;
  else
    select coalesce(jsonb_agg(item order by id), '[]'::jsonb) into v_items from (
      select x.id, jsonb_build_object(
        'id', x.id, 'fromEntityId', x.from_entity_id, 'relation', x.relation, 'toEntityId', x.to_entity_id,
        'strength', x.strength, 'confidence', x.confidence,
        'verificationState', x.verification_state,
        'verified', x.verification_state in ('CORROBORATED','OPERATOR_CONFIRMED','NEXUS_CONFIRMED'),
        'isCurrent', x.is_current,
        'occurrence', case when x.relation in ('PERFORMS_AT','PROMOTES_AT') then 'ADVERTISED' else 'NOT_APPLICABLE' end,
        'validFrom', x.valid_from, 'validTo', x.valid_to, 'sourceDomains', x.source_domains,
        'firstObservedAt', x.first_observed_at, 'lastObservedAt', x.last_observed_at,
        'evidenceTotal', (select count(*)::int from public.aire_industry_relationship_evidence ev where ev.relationship_id = x.id),
        'evidence', (select coalesce(jsonb_agg(jsonb_build_object('sourceKind', ev.source_kind, 'sourceUrl', ev.source_url,
                       'sourceDomain', ev.source_domain, 'evidenceRef', ev.evidence_ref, 'excerpt', ev.excerpt, 'assertion', ev.assertion,
                       'strength', ev.strength, 'confidence', ev.confidence, 'observedAt', ev.observed_at,
                       'validFrom', ev.valid_from, 'validTo', ev.valid_to) order by ev.observed_at, ev.id), '[]'::jsonb)
                       from (select * from public.aire_industry_relationship_evidence ev0 where ev0.relationship_id = x.id
                              order by ev0.observed_at, ev0.id limit 20) ev)) as item
        from public.aire_industry_relationship x
        join public.aire_industry_entity f on f.id = x.from_entity_id
        join public.aire_industry_entity t on t.id = x.to_entity_id
       where x.is_current and x.review_state = 'CANDIDATE'
         and x.verification_state in ('UNVERIFIED','CORROBORATED','OPERATOR_CONFIRMED','NEXUS_CONFIRMED')
         and x.confirmation is distinct from 'OPERATOR_REJECTED'
         and private.aire_industry_nexus_entity_eligible(f) and private.aire_industry_nexus_entity_eligible(t)
         and (v_after is null or x.id > v_after)
       order by x.id limit v_limit) page;
  end if;

  return jsonb_build_object(
    'section', v_section,
    'snapshot', v_snapshot,
    'total', v_total,
    'items', v_items,
    'nextAfter', case when jsonb_array_length(v_items) = v_limit then v_items->(v_limit - 1)->>'id' end);
end;
$function$;
