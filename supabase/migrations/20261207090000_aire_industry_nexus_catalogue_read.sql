-- AIRE industry catalogue: signed, read-only page read for Prestige Nexus.
--
-- Nexus pulls AIRE's evidenced industry proposals and decides identity itself. This function is
-- the only data path behind /api/integrations/nexus/industry-catalogue, which verifies the
-- existing Nexus HMAC envelope before calling it with the service role.
--
-- What it returns, and what it never returns:
--   * entities a Nexus research fact can describe (organisations, creative entities, venues) that are
--     not in identity conflict; people are held until Nexus has a person contract;
--   * current relationships between those entities, minus anything rejected, disputed, ended or in
--     conflict, each with its source evidence, observation dates and verification state;
--   * identity stays explicit: AIRE_PROPOSED entities are unverified candidates; only a
--     Nexus-supplied canonical_entity_id marks a canonical identity;
--   * performance and promotion relationships are taken from event listings only, so they are
--     ADVERTISED appearances, never completed performances;
--   * nothing from leads, prospect candidates, referrals, members or work items, and no contact
--     values (the catalogue stores none).
--
-- Read only (STABLE), keyset pagination by id with at most 100 rows per page and 20 evidence rows per
-- relationship, and a snapshot fingerprint of the eligible set so a caller can tell whether the
-- catalogue changed between pages. Service role only: no grant to anon or authenticated.

create or replace function private.aire_industry_nexus_entity_eligible(p_entity public.aire_industry_entity)
returns boolean
language sql
immutable
set search_path = pg_catalog, public
as $$
  select p_entity.kind in ('ORGANISATION','CREATIVE_ENTITY','VENUE') and p_entity.review_state = 'CANDIDATE';
$$;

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
  if v_section not in ('ENTITIES', 'RELATIONSHIPS') then
    raise exception 'AIRE_CATALOGUE_SECTION_INVALID';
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
        -- Vocabulary of nexus.source-entity-classification subject types, to help Nexus staging.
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
        -- AIRE records performances and promotions only from event listings: advertised, never completed.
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

revoke all on function private.aire_industry_nexus_entity_eligible(public.aire_industry_entity) from public, anon, authenticated;
revoke all on function public.aire_industry_nexus_catalogue(jsonb) from public, anon, authenticated;
grant execute on function private.aire_industry_nexus_entity_eligible(public.aire_industry_entity) to service_role;
grant execute on function public.aire_industry_nexus_catalogue(jsonb) to service_role;
