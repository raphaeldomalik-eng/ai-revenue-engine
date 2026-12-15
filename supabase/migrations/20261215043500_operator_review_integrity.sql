-- S9 OW-03 through OW-06 and OW-08. Replace existing invoker functions in place.
-- Preserve RLS, ownership and ACL. Release together with versioned review client.
CREATE OR REPLACE FUNCTION public.record_ai_prospect_review(p_candidate_id uuid, p_resolution_status text, p_canonical_organisation_id uuid DEFAULT NULL::uuid, p_relationship_type text DEFAULT NULL::text, p_evidence_refs jsonb DEFAULT '[]'::jsonb, p_operator_note text DEFAULT NULL::text, p_new_organisation jsonb DEFAULT NULL::jsonb, p_next_action text DEFAULT NULL::text, p_outcome text DEFAULT NULL::text, p_reason_code text DEFAULT NULL::text, p_other_explanation text DEFAULT NULL::text, p_review_note text DEFAULT NULL::text, p_idempotency_key text DEFAULT NULL::text, p_reviewer_id uuid DEFAULT auth.uid())
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_catalog'
AS $function$
declare
  candidate public.ai_prospect_candidates;
  existing_response jsonb;
  fingerprint text := md5(jsonb_build_array(p_candidate_id,p_resolution_status,p_canonical_organisation_id,
    p_relationship_type,p_evidence_refs,p_operator_note,p_new_organisation,p_next_action,p_outcome,
    p_reason_code,p_other_explanation,p_review_note,p_reviewer_id)::text);
  saved_decision public.ai_prospect_review_decisions;
  organisation public.ai_prospect_organisations;
  resolution_status_value text := upper(trim(coalesce(p_resolution_status, '')));
  relationship_value text := upper(trim(coalesce(p_relationship_type, '')));
  outcome_value text := upper(trim(coalesce(p_outcome, '')));
  reason_value text := upper(trim(coalesce(p_reason_code, '')));
  organisation_name_value text;
  organisation_website_value text;
  organisation_sources jsonb;
  canonical_organisation_id_value uuid := p_canonical_organisation_id;
  decision_value text := 'REVIEW_SAVED';
  response_value jsonb;
begin
  if p_reviewer_id is null or p_reviewer_id is distinct from (select auth.uid())
    or coalesce(private.current_revenue_member_role(),'') not in ('operator', 'admin') then
    raise exception 'PROSPECT_REVIEW_OPERATOR_REQUIRED';
  end if;
  if p_candidate_id is null then raise exception 'PROSPECT_ID_REQUIRED'; end if;
  if nullif(trim(p_idempotency_key), '') is null or char_length(trim(p_idempotency_key)) > 200 then
    raise exception 'PROSPECT_REVIEW_IDEMPOTENCY_REQUIRED';
  end if;
  if p_review_note is not null and char_length(p_review_note) > 1000 then raise exception 'PROSPECT_BLOCK_NOTE_TOO_LONG'; end if;
  if p_operator_note is not null and char_length(p_operator_note) > 1000 then raise exception 'PROSPECT_IDENTITY_NOTE_TOO_LONG'; end if;
  if p_next_action is not null and char_length(trim(p_next_action)) > 500 then raise exception 'PROSPECT_NEXT_ACTION_INVALID'; end if;
  if jsonb_typeof(coalesce(p_evidence_refs, '[]'::jsonb)) <> 'array' then raise exception 'PROSPECT_EVIDENCE_REFS_INVALID'; end if;
  if not (resolution_status_value='KEEP' and outcome_value='BLOCK') and resolution_status_value not in ('UNRESOLVED', 'RESOLVED', 'CONFLICTING_EVIDENCE', 'NOT_APPLICABLE') then raise exception 'PROSPECT_IDENTITY_STATUS_INVALID'; end if;
  if relationship_value not in ('ORGANISES', 'OPERATES', 'PROMOTES', 'OWNS', 'NOT_APPLICABLE') then raise exception 'PROSPECT_RELATIONSHIP_INVALID'; end if;
  if outcome_value not in ('', 'QUALIFY', 'REJECT', 'BLOCK', 'DUPLICATE') then raise exception 'PROSPECT_REVIEW_OUTCOME_INVALID'; end if;

  -- Serialize before looking up the receipt. An exact retry precedes the version gate.
  select * into candidate from public.ai_prospect_candidates where id=p_candidate_id for update;
  if not found then raise exception 'PROSPECT_NOT_FOUND'; end if;
  select response into existing_response from public.ai_prospect_review_operations
    where candidate_id=p_candidate_id and idempotency_key=trim(p_idempotency_key);
  if found then
    if existing_response->>'fingerprint' is distinct from fingerprint then
      raise exception 'PROSPECT_REVIEW_KEY_CONFLICT';
    end if;
    return existing_response;
  end if;
  if split_part(p_idempotency_key,'|',1)<>'s9' or nullif(split_part(p_idempotency_key,'|',3),'') is null
    or split_part(p_idempotency_key,'|',2)::timestamptz is distinct from candidate.updated_at
    or exists(select 1 from public.ai_prospect_candidates newer where newer.canonical_key=candidate.canonical_key
      and (newer.last_seen_at,newer.created_at,newer.id)>(candidate.last_seen_at,candidate.created_at,candidate.id))
  then raise exception 'PROSPECT_REVIEW_STALE'; end if;

  if resolution_status_value <> 'KEEP' then
  if candidate.origin='EVENT_FIRST' and relationship_value='NOT_APPLICABLE' then
    raise exception 'PROSPECT_EVENT_IDENTITY_REQUIRED';
  end if;
  if resolution_status_value='RESOLVED' or outcome_value='QUALIFY' then
    if not exists (
      select 1 from jsonb_array_elements_text(p_evidence_refs) ref(url)
      where ref.url ~* '^https?://[^[:space:]]+$' and (
        candidate.source_urls ? ref.url or candidate.source_urls ? rtrim(ref.url,'/') or
        exists(select 1 from jsonb_array_elements(candidate.facts) fact where fact->>'sourceUrl' in (ref.url,rtrim(ref.url,'/')))
      )
    ) then raise exception 'PROSPECT_IDENTITY_EVIDENCE_REQUIRED'; end if;
  end if;
  if candidate.origin = 'EVENT_FIRST' and resolution_status_value = 'NOT_APPLICABLE' then
    raise exception 'PROSPECT_EVENT_IDENTITY_REQUIRED';
  end if;

  if p_new_organisation is not null then
    if canonical_organisation_id_value is not null or jsonb_typeof(p_new_organisation) <> 'object' then
      raise exception 'PROSPECT_ORGANISATION_INPUT_INVALID';
    end if;
    organisation_name_value := nullif(trim(p_new_organisation ->> 'name'), '');
    organisation_website_value := nullif(trim(p_new_organisation ->> 'website'), '');
    organisation_sources := coalesce(p_new_organisation -> 'sourceRefs', p_evidence_refs, '[]'::jsonb);
    if organisation_name_value is null or char_length(organisation_name_value) > 300 then raise exception 'PROSPECT_ORGANISATION_NAME_REQUIRED'; end if;
    if jsonb_typeof(organisation_sources) <> 'array' or jsonb_array_length(organisation_sources) = 0 then raise exception 'PROSPECT_ORGANISATION_SOURCE_REQUIRED'; end if;
    insert into public.ai_prospect_organisations (name, website, territory_code, source_refs, created_by)
    values (organisation_name_value, organisation_website_value, candidate.territory_code, organisation_sources, p_reviewer_id)
    returning * into organisation;
    canonical_organisation_id_value := organisation.id;
  end if;
  if resolution_status_value = 'RESOLVED' and canonical_organisation_id_value is null then raise exception 'PROSPECT_CANONICAL_ORGANISATION_REQUIRED'; end if;
  if resolution_status_value = 'RESOLVED' and jsonb_array_length(p_evidence_refs) = 0 then raise exception 'PROSPECT_IDENTITY_EVIDENCE_REQUIRED'; end if;
  if resolution_status_value in ('UNRESOLVED', 'CONFLICTING_EVIDENCE', 'NOT_APPLICABLE') and canonical_organisation_id_value is not null then raise exception 'PROSPECT_ORGANISATION_INPUT_INVALID'; end if;

  if p_next_action is not null or p_operator_note is not null or resolution_status_value is not null then
    insert into public.ai_prospect_identity_resolutions (event_prospect_id, canonical_organisation_id, relationship_type, resolution_status, evidence_refs, operator_note, actor_id, resolved_at, idempotency_key)
    values (p_candidate_id, canonical_organisation_id_value, relationship_value, resolution_status_value, p_evidence_refs, nullif(trim(p_operator_note), ''), p_reviewer_id, case when resolution_status_value = 'RESOLVED' then now() else null end, trim(p_idempotency_key));
    update public.ai_prospect_candidates
      set prospect_intelligence = jsonb_set(
        coalesce(prospect_intelligence, '{}'::jsonb),
        '{organisationResolution}',
        (coalesce(prospect_intelligence -> 'organisationResolution', '{}'::jsonb) - 'canonicalOrganisationId' - 'resolvedAt' - 'operatorNote') || jsonb_strip_nulls(jsonb_build_object(
          'status', resolution_status_value,
          'canonicalOrganisationId', canonical_organisation_id_value,
          'relationshipType', relationship_value,
          'evidenceRefs', p_evidence_refs,
          'operatorNote', nullif(trim(p_operator_note), ''),
          'resolvedAt', case when resolution_status_value = 'RESOLVED' then now() else null end
        )),
        true
      )
    where id = p_candidate_id;
  end if;

  if nullif(trim(p_next_action),'') is not null then
    update public.ai_prospect_candidates set prospect_intelligence=jsonb_set(prospect_intelligence,
      '{recommendedNextAction}',to_jsonb(trim(p_next_action)),true) where id=p_candidate_id;
  end if;
  end if; -- KEEP is fast block only. Leave identity and next action untouched.

  if outcome_value = 'QUALIFY' then
    if candidate.status in ('REJECTED', 'BLOCKED', 'DUPLICATE') then raise exception 'PROSPECT_RESTORE_REQUIRED'; end if;
    if resolution_status_value in ('UNRESOLVED', 'CONFLICTING_EVIDENCE') then raise exception 'PROSPECT_IDENTITY_GATE_FAILED'; end if;
    if candidate.origin in ('EVENT_FIRST', 'ORGANISATION_FIRST') and canonical_organisation_id_value is null then raise exception 'PROSPECT_IDENTITY_GATE_FAILED'; end if;
    if jsonb_array_length(p_evidence_refs) = 0 then raise exception 'PROSPECT_EVIDENCE_GATE_FAILED'; end if;
    update public.ai_prospect_candidates set status = 'QUALIFIED' where id = p_candidate_id;
    decision_value := 'QUALIFIED';
  elsif outcome_value in ('REJECT', 'BLOCK', 'DUPLICATE') then
    if reason_value not in ('NOT_RELEVANT', 'WRONG_IDENTITY', 'DUPLICATE', 'COMPETITOR_PROVIDER', 'NO_EVENT_ACTIVITY', 'CONTACT_NOT_USEFUL', 'TOO_LARGE', 'OTHER') then raise exception 'PROSPECT_BLOCK_REASON_INVALID'; end if;
    if reason_value = 'OTHER' and char_length(trim(coalesce(p_other_explanation, ''))) not between 3 and 500 then raise exception 'PROSPECT_BLOCK_OTHER_EXPLANATION_REQUIRED'; end if;
    if reason_value <> 'OTHER' and p_other_explanation is not null then raise exception 'PROSPECT_BLOCK_OTHER_EXPLANATION_INVALID'; end if;
    if outcome_value = 'REJECT' then update public.ai_prospect_candidates set status = 'REJECTED' where id = p_candidate_id; decision_value := 'REJECTED';
    elsif outcome_value = 'BLOCK' then update public.ai_prospect_candidates set status = 'BLOCKED' where id = p_candidate_id; decision_value := 'BLOCKED';
    else update public.ai_prospect_candidates set status = 'DUPLICATE' where id = p_candidate_id; decision_value := 'DUPLICATED'; end if;
  end if;

  insert into public.ai_prospect_review_decisions (candidate_id, decision, reason_code, other_explanation, note, previous_status, reviewer_id)
  values (p_candidate_id, decision_value, case when outcome_value in ('REJECT', 'BLOCK', 'DUPLICATE') then reason_value else null end, case when reason_value = 'OTHER' then nullif(trim(p_other_explanation), '') else null end, nullif(trim(p_review_note), ''), candidate.status, p_reviewer_id)
  returning * into saved_decision;

  response_value := jsonb_build_object(
    'candidateId', p_candidate_id, 'fingerprint', fingerprint, 'actionKey', p_idempotency_key,
    'evidenceRefs', p_evidence_refs, 'nextAction', p_next_action,
    'status', (select status from public.ai_prospect_candidates where id = p_candidate_id),
    'resolutionStatus', resolution_status_value,
    'canonicalOrganisationId', canonical_organisation_id_value,
    'relationshipType', relationship_value,
    'outcome', nullif(outcome_value, ''),
    'decision', saved_decision,
    'savedAt', now()
  );
  insert into public.ai_prospect_review_operations (candidate_id, idempotency_key, response)
  values (p_candidate_id, trim(p_idempotency_key), response_value);
  return response_value;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.list_ai_prospect_inventory(p_saved text DEFAULT 'NEEDS_REVIEW'::text, p_search text DEFAULT ''::text, p_status text DEFAULT 'ALL'::text, p_lane text DEFAULT 'ALL'::text, p_run uuid DEFAULT NULL::uuid, p_quality text DEFAULT 'ALL'::text, p_page integer DEFAULT 1, p_page_size integer DEFAULT 25)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO 'public', 'pg_catalog'
AS $function$
with ranked as (
  select c.*, min(c.first_seen_at) over(partition by c.canonical_key) as earliest_seen, row_number() over (partition by c.canonical_key order by c.last_seen_at desc, c.created_at desc, c.id desc) as canonical_rank from public.ai_prospect_candidates c
), canonical as (
  select c.*, coalesce(contact_data.contacts, '[]'::jsonb) as contacts_json, (coalesce(contact_data.is_contactable, false) or upper(coalesce(c.contact_research->>'status','')) in ('VERIFIED','VALID','CONTACTABLE')) as is_contactable, coalesce(appearance_data.appearance_count, 1) as appearance_count, coalesce(appearance_data.run_appearances, '[]'::jsonb) as run_appearances, account_data.account_json,
    case when c.status = 'DUPLICATE' then 'DUPLICATES' when c.status = 'BLOCKED' then 'BLOCKED' when c.status = 'REJECTED' then 'REJECTED' when c.status = 'QUALIFIED' then 'QUALIFIED' when c.status = 'REVIEW_REQUIRED' then 'NEEDS_REVIEW' else 'ACTIVE' end as inventory_state,
    case when jsonb_typeof(c.source_urls) <> 'array' or jsonb_array_length(c.source_urls) = 0 then 'MISSING_SOURCE' when jsonb_typeof(c.facts) <> 'array' or jsonb_array_length(c.facts) = 0 then 'NEEDS_EVIDENCE' when (jsonb_typeof(c.unknowns) = 'array' and jsonb_array_length(c.unknowns) > 0) or upper(coalesce(c.prospect_intelligence #>> '{organisationResolution,status}', '')) in ('UNRESOLVED','CONFLICTING_EVIDENCE') then 'UNRESOLVED' else 'READY' end as inventory_quality
  from ranked c
  left join lateral (select jsonb_build_object('id', a.id, 'name', a.name, 'website', a.website) as account_json from public.accounts a where a.id = c.account_id) account_data on true
  left join lateral (select jsonb_agg(to_jsonb(ct)) as contacts, bool_or(upper(coalesce(ct.verification_status, '')) in ('VERIFIED', 'VALID')) as is_contactable from public.contacts ct where ct.account_id = c.account_id) contact_data on true
  left join lateral (select count(*)::integer as appearance_count, jsonb_agg(jsonb_build_object('id', a.id, 'discovery_run_id', a.discovery_run_id, 'status', a.status, 'created_at', a.created_at, 'territory_code', a.territory_code, 'origin', a.origin, 'reason', coalesce(a.prospect_intelligence #>> '{runResult,dispositionReason}', 'Not recorded')) order by a.last_seen_at desc, a.created_at desc, a.id desc) as run_appearances from public.ai_prospect_candidates a where a.canonical_key = c.canonical_key) appearance_data on true
  where c.canonical_rank = 1
), scoped as (
  select * from canonical c where (p_status = 'ALL' or c.status = p_status) and (p_lane = 'ALL' or c.origin = p_lane) and (p_run is null or exists (select 1 from public.ai_prospect_candidates a where a.canonical_key = c.canonical_key and a.discovery_run_id = p_run)) and (p_quality = 'ALL' or c.inventory_quality = p_quality) and (nullif(trim(p_search), '') is null or concat_ws(' ', c.candidate_name, c.organiser_name, c.website, c.canonical_key, c.account_json ->> 'name') ilike '%' || trim(p_search) || '%')
), filtered as (
  select * from scoped c where (p_saved = 'ALL' or (p_saved = 'CONTACTABLE' and c.is_contactable) or (p_saved = 'HISTORICAL' and c.last_seen_at < now() - interval '30 days') or (p_saved not in ('ALL', 'CONTACTABLE', 'HISTORICAL') and c.inventory_state = p_saved))
), page_data as (
  select * from filtered order by last_seen_at desc, created_at desc, id desc offset least(greatest(0,p_page-1),greatest(0,((select count(*) from filtered)-1)/greatest(10,least(100,p_page_size)))) * greatest(10, least(100, p_page_size)) limit greatest(10, least(100, p_page_size))
), counts as (
  select jsonb_build_object('ALL', count(*), 'NEEDS_REVIEW', count(*) filter (where inventory_state = 'NEEDS_REVIEW'), 'QUALIFIED', count(*) filter (where inventory_state = 'QUALIFIED'), 'CONTACTABLE', count(*) filter (where is_contactable), 'ACTIVE', count(*) filter (where inventory_state = 'ACTIVE'), 'REJECTED', count(*) filter (where inventory_state = 'REJECTED'), 'BLOCKED', count(*) filter (where inventory_state = 'BLOCKED'), 'DUPLICATES', count(*) filter (where inventory_state = 'DUPLICATES'), 'HISTORICAL', count(*) filter (where last_seen_at < now() - interval '30 days')) as value from scoped
), total_data as (select count(*)::integer as total from filtered)
select jsonb_build_object('total', total_data.total, 'page', least(greatest(1, p_page), greatest(1, ceil(total_data.total::numeric / greatest(10, least(100, p_page_size)))::integer)), 'pageCount', greatest(1, ceil(total_data.total::numeric / greatest(10, least(100, p_page_size)))::integer), 'inventoryCounts', counts.value, 'candidates', coalesce((select jsonb_agg((to_jsonb(page_data) - 'canonical_rank' - 'contacts_json' - 'is_contactable' - 'account_json' - 'inventory_state' - 'inventory_quality') || jsonb_build_object('first_seen_at', page_data.earliest_seen, 'account', page_data.account_json, 'contacts', page_data.contacts_json, 'appearance_count', page_data.appearance_count, 'run_appearances', page_data.run_appearances) order by page_data.last_seen_at desc, page_data.created_at desc, page_data.id desc) from page_data), '[]'::jsonb)) from total_data cross join counts;
$function$
;

CREATE OR REPLACE FUNCTION public.list_ai_prospect_run_history(p_limit integer DEFAULT 50, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_catalog'
AS $function$
with bounded as (
  select greatest(1, least(coalesce(p_limit, 50), 100)) as page_size,
         greatest(0, coalesce(p_offset, 0)) as page_offset
),
canonical_current as (
  select distinct on (c.canonical_key)
    c.canonical_key,
    c.status,
    c.account_id,
    c.contact_research
  from public.ai_prospect_candidates c
  order by c.canonical_key,
    c.last_seen_at desc nulls last,
    c.created_at desc nulls last,
    c.id desc
),
appearances as (
  select
    c.discovery_run_id as run_id,
    count(*)::integer as appearance_count,
    count(distinct c.canonical_key) filter (
      where not exists (
        select 1
        from public.ai_prospect_candidates prior
        where prior.canonical_key = c.canonical_key
          and (prior.created_at < c.created_at or (prior.created_at = c.created_at and prior.id < c.id))
      )
    )::integer as introduction_count
  from public.ai_prospect_candidates c
  group by c.discovery_run_id
),
current_dispositions as (
  select
    rc.run_id,
    count(*) filter (where cc.status = 'REVIEW_REQUIRED')::integer as review_count,
    count(*) filter (where cc.status = 'QUALIFIED')::integer as qualified_count,
    count(*) filter (where cc.status = 'REJECTED')::integer as rejected_count,
    count(*) filter (where cc.status = 'BLOCKED')::integer as blocked_count,
    count(*) filter (where cc.status = 'DUPLICATE')::integer as duplicate_count,
    count(*) filter (
      where exists (
        select 1
        from public.contacts ct
        where ct.account_id = cc.account_id
          and upper(coalesce(ct.verification_status, '')) in ('VERIFIED', 'VALID')
      )
      or upper(coalesce(cc.contact_research->>'status', '')) in ('VERIFIED', 'VALID', 'CONTACTABLE')
    )::integer as contactable_count
  from (
    select distinct discovery_run_id as run_id, canonical_key
    from public.ai_prospect_candidates
  ) rc
  join canonical_current cc on cc.canonical_key = rc.canonical_key
  group by rc.run_id
),
run_rows as (
  select
    r.id,
    r.territory_code,
    r.focus,
    r.status,
    r.budget,
    r.summary,
    r.provider,
    r.model,
    r.error_message,
    r.started_at,
    r.completed_at,
    r.created_at,
    coalesce(a.appearance_count, 0) as appearance_count,
    coalesce(a.introduction_count, 0) as introduction_count,
    coalesce(d.review_count, 0) as review_count,
    coalesce(d.qualified_count, 0) as qualified_count,
    coalesce(d.rejected_count, 0) as rejected_count,
    coalesce(d.blocked_count, 0) as blocked_count,
    coalesce(d.duplicate_count, 0) as duplicate_count,
    coalesce(d.contactable_count, 0) as contactable_count,
    extract(epoch from (r.completed_at - r.started_at))::integer as duration_seconds,
    coalesce(r.budget->>'maxCandidates', r.budget->>'max_candidates', r.summary->>'maxCandidates', r.summary->>'max_candidates') as requested,
    coalesce(r.summary->>'cost', r.budget->>'cost') as cost
  from public.ai_prospect_discovery_runs r
  left join appearances a on a.run_id = r.id
  left join current_dispositions d on d.run_id = r.id
),
summary as (
  select
    count(*)::integer as total_runs,
    count(*) filter (where upper(status) = 'COMPLETED')::integer as completed_runs,
    count(*) filter (where upper(status) in ('RUNNING', 'STARTED', 'PARTIAL'))::integer as active_or_partial_runs,
    count(*) filter (where upper(status) in ('FAILED', 'ERROR'))::integer as failed_runs,
    coalesce(sum(appearance_count), 0)::integer as appearances,
    coalesce(sum(introduction_count), 0)::integer as introductions
  from run_rows
)
select jsonb_build_object(
  'total', s.total_runs,
  'page', floor(b.page_offset / b.page_size)::integer + 1,
  'pageSize', b.page_size,
  'pageCount', greatest(1, ceil(s.total_runs::numeric / b.page_size)::integer),
  'summary', jsonb_build_object(
    'totalRuns', s.total_runs,
    'completedRuns', s.completed_runs,
    'activeOrPartialRuns', s.active_or_partial_runs,
    'failedRuns', s.failed_runs,
    'appearances', s.appearances,
    'introductions', s.introductions
  ),
  'runs', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', rr.id,
      'territoryCode', rr.territory_code,
      'focus', rr.focus,
      'status', rr.status,
      'startedAt', rr.started_at,
      'completedAt', rr.completed_at,
      'createdAt', rr.created_at,
      'requested', rr.requested,
      'appearances', rr.appearance_count,
      'introductions', rr.introduction_count,
      'durationSeconds', rr.duration_seconds,
      'cost', rr.cost,
      'found', rr.summary->'discovered',
      'decisionsDuringRun', (select jsonb_object_agg(decision,n) from (
        select d.decision,count(*) n from public.ai_prospect_review_decisions d
        join public.ai_prospect_candidates c on c.id=d.candidate_id
        where c.discovery_run_id=rr.id and d.created_at between rr.started_at and rr.completed_at
        group by d.decision) recorded),
      'currentDispositions', jsonb_build_object(
        'review', rr.review_count,
        'qualified', rr.qualified_count,
        'rejected', rr.rejected_count,
        'blocked', rr.blocked_count,
        'duplicates', rr.duplicate_count,
        'contactable', rr.contactable_count
      ),
      'errorMessage', rr.error_message
    ) order by rr.created_at desc nulls last, rr.id desc)
    from (select * from run_rows order by created_at desc nulls last, id desc limit b.page_size offset b.page_offset) rr
  ), '[]'::jsonb)
)
from summary s cross join bounded b;
$function$
;

-- Resolve every appearance in a run in a single read without rewriting its evidence.
create or replace function public.operator_run_current_dispositions(p_run uuid)
returns jsonb language sql stable security invoker set search_path=public,pg_catalog as $$
  select coalesce(jsonb_object_agg(original.id,jsonb_build_object(
    'id',latest.id,'status',latest.status)), '{}'::jsonb)
  from public.ai_prospect_candidates original
  cross join lateral (
    select c.id,c.status from public.ai_prospect_candidates c
    where c.canonical_key=original.canonical_key
    order by c.last_seen_at desc,c.created_at desc,c.id desc limit 1
  ) latest where original.discovery_run_id=p_run
$$;
revoke all on function public.operator_run_current_dispositions(uuid) from public,anon;
grant execute on function public.operator_run_current_dispositions(uuid) to authenticated;
