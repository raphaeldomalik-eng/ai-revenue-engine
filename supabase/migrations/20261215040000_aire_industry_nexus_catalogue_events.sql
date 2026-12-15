-- Extend signed read-only AIRE industry catalogue pull (`public.aire_industry_nexus_catalogue`)
-- with `section = 'EVENTS'` (Prestige-Nexus#137) so Prestige Nexus can pull governed event
-- occurrences (`public.aire_discovery_event` + `public.aire_discovery_event_evidence`) over the
-- exact same HMAC envelope, keyset pagination, and snapshot discipline without creating a new
-- endpoint or bypassing Nexus identity authority.
--
-- Backward compatibility:
--   * ENTITIES and RELATIONSHIPS keep their exact existing snapshot fingerprint and item shapes.
--   * EVENTS returns AIRE-proposed event occurrences with explicit `occurrenceStatus = 'ADVERTISED'`,
--     unresolved identities (`canonicalEventId` is only a Nexus-supplied ref), and up to 10 evidence
--     rows per event. Service role only.

create or replace function public.aire_industry_nexus_catalogue(p jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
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
        'performers', e.performers,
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
$$;

revoke all on function public.aire_industry_nexus_catalogue(jsonb) from public, anon, authenticated;
grant execute on function public.aire_industry_nexus_catalogue(jsonb) to service_role;
