-- Artist OS sales enquiries (artistos.co.uk/contact) join the existing Incoming Leads ledger and queue.
--
-- Additive: one product row, one service-role function, and one extra count (submissions.byProductCode) in the aggregate read by
-- Prestige Intelligence. No table, column, policy, existing row or existing function signature changes, and nothing here sends anything.
--
-- Only enquiries about buying Artist OS arrive here. Booking, press and fan messages for an artist stay in that artist's own
-- Artist OS workspace and are never sent to AIRE.
--
-- The enquirer is anonymous, so what they type is never trusted as identity: an organisation name is recorded but never matched to,
-- or used to create, an account. An operator does that. A new lead starts in NEEDS_REVIEW like every other one.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'products' and column_name = 'status') then
    insert into public.products(code, name, status) values ('artist-os', 'Artist OS', 'active') on conflict (code) do nothing;
  else
    insert into public.products(code, name, active) values ('artist-os', 'Artist OS', true) on conflict (code) do nothing;
  end if;
end $$;

-- outcome: 'created'  a new enquiry was recorded
--          'retry'    the same submission arrived again (same sourceRecordId and content); nothing is written
--          'repeat'   the same person sent the same enquiry again within 24 hours; nothing is written
create or replace function public.ingest_artist_os_sales_enquiry(p_payload jsonb)
returns table(submission_id uuid, lead_id uuid, outcome text)
language plpgsql security definer set search_path = public, private, pg_catalog as $$
declare
  c_product constant text := 'artist-os';
  v_record_id text := nullif(btrim(p_payload->>'sourceRecordId'), '');
  v_email text := nullif(lower(btrim(p_payload->>'submittedEmail')), '');
  v_name text := nullif(btrim(p_payload->>'contactName'), '');
  v_org text := nullif(btrim(p_payload->>'organisationName'), '');
  v_goal text := nullif(btrim(p_payload->'originalPayload'->>'goal'), '');
  v_detail text := coalesce(nullif(btrim(p_payload->>'sourceDetail'), ''), 'Artist OS sales enquiry');
  v_now timestamptz := now();
  v_fingerprint text; v_existing_fingerprint text;
  v_product_id uuid; v_contact_id uuid; v_account_id uuid; v_submission_id uuid; v_lead_id uuid; v_identity text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'ARTIST_OS_SERVICE_ROLE_REQUIRED'; end if;
  if p_payload is null or octet_length(p_payload::text) > 40000 then raise exception 'ARTIST_OS_ENQUIRY_INVALID'; end if;
  if p_payload->>'sourceSystem' is distinct from 'artist_os' or p_payload->>'productCode' is distinct from c_product
     or p_payload->>'sourceCategory' is distinct from 'TALK_TO_SALES' or p_payload->>'environment' is distinct from 'PRODUCTION'
     or v_record_id is null or v_record_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_email is null or length(v_email) > 254 or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'
     or v_name is null or v_org is null or v_goal is null
  then raise exception 'ARTIST_OS_ENQUIRY_INVALID'; end if;

  -- One at a time, so two simultaneous copies of an enquiry cannot both be recorded.
  perform pg_advisory_xact_lock(hashtext('ingest_artist_os_sales_enquiry'));

  v_fingerprint := md5(jsonb_build_array(v_email, lower(v_name), lower(v_org), p_payload->'originalPayload'->>'projectType',
    p_payload->'originalPayload'->>'website', v_goal, p_payload->'originalPayload'->>'details')::text);

  select s.id, s.incoming_lead_id, s.original_payload->>'fingerprint' into v_submission_id, v_lead_id, v_existing_fingerprint
    from public.incoming_submissions s where s.source_system = 'artist_os' and s.source_record_id = v_record_id;
  if v_submission_id is not null then
    if v_existing_fingerprint is distinct from v_fingerprint then raise exception 'ARTIST_OS_ENQUIRY_KEY_CONFLICT'; end if;
    return query select v_submission_id, v_lead_id, 'retry'::text; return;
  end if;

  select s.id, s.incoming_lead_id into v_submission_id, v_lead_id
    from public.incoming_submissions s
   where s.source_system = 'artist_os' and s.normalized_contact_email = v_email and s.received_at > v_now - interval '24 hours'
     and s.original_payload->>'fingerprint' = v_fingerprint
   order by s.received_at limit 1;
  if v_submission_id is not null then return query select v_submission_id, v_lead_id, 'repeat'::text; return; end if;

  if (select count(*) from public.incoming_submissions s where s.source_system = 'artist_os' and s.normalized_contact_email = v_email and s.received_at > v_now - interval '24 hours') >= 5
     or (select count(*) from public.incoming_submissions s where s.source_system = 'artist_os' and s.received_at > v_now - interval '1 hour') >= 60
  then raise exception 'ARTIST_OS_ENQUIRY_RATE_LIMITED'; end if;

  select id into v_product_id from public.products where code = c_product limit 1;
  if v_product_id is null then raise exception 'INCOMING_PRODUCT_NOT_CONFIGURED'; end if;

  -- An existing contact is reused by exact e-mail address and never overwritten.
  select id, account_id into v_contact_id, v_account_id from public.contacts where normalized_email = v_email limit 1;
  if v_contact_id is null then
    insert into public.contacts(account_id, full_name, email, normalized_email, source, metadata)
    values (null, v_name, btrim(p_payload->>'submittedEmail'), v_email, 'incoming_lead', jsonb_build_object('identityKey', 'exact_normalized_email'))
    returning id into v_contact_id;
  end if;
  v_identity := case when v_account_id is null then 'UNRESOLVED' else 'RESOLVED' end;

  insert into public.incoming_submissions(source_system, source_record_id, schema_version, product_code, source_category, source_detail, source_page,
    campaign_identifier, contact_name, submitted_email, normalized_contact_email, organisation_name, consent_state, consent_evidence,
    first_touch_attribution, current_touch_attribution, occurred_at, environment, is_test, original_payload, processing_state)
  values ('artist_os', v_record_id, 'artist-os.sales-enquiry.v1', c_product, 'TALK_TO_SALES', v_detail, p_payload->>'sourcePage',
    p_payload->>'campaignIdentifier', v_name, btrim(p_payload->>'submittedEmail'), v_email, v_org, 'NOT_REQUESTED', coalesce(p_payload->'consentEvidence', '{}'::jsonb),
    coalesce(p_payload->'attribution', '{}'::jsonb), coalesce(p_payload->'attribution', '{}'::jsonb), v_now, 'PRODUCTION', false,
    (p_payload->'originalPayload') || jsonb_build_object('fingerprint', v_fingerprint), 'PROCESSING')
  returning id into v_submission_id;

  select id into v_lead_id from public.incoming_leads where canonical_key = v_email || '|' || c_product limit 1;
  if v_lead_id is null then
    insert into public.incoming_leads(canonical_key, product_id, product_code, account_id, contact_id, display_name, organisation_name,
      originating_source_category, originating_source_detail, latest_source_category, latest_source_detail, highest_intent_source_category,
      highest_intent_rank, current_intent, priority, priority_rank, priority_reason, stage, communication_policy, identity_review_state,
      activity_count, first_activity_at, last_activity_at, is_test, lead_classification)
    values (v_email || '|' || c_product, v_product_id, c_product, v_account_id, v_contact_id, v_name, v_org,
      'TALK_TO_SALES', v_detail, 'TALK_TO_SALES', v_detail, 'TALK_TO_SALES',
      5, 'VERY_HIGH', 'URGENT', 5, 'Artist OS sales enquiry needs a personal reply', 'NEW',
      public.incoming_communication_policy('TALK_TO_SALES', 'NOT_REQUESTED'), v_identity, 1, v_now, v_now, false, 'NEEDS_REVIEW')
    returning id into v_lead_id;
  else
    update public.incoming_leads set latest_source_category = 'TALK_TO_SALES', latest_source_detail = v_detail,
      highest_intent_source_category = 'TALK_TO_SALES', highest_intent_rank = greatest(highest_intent_rank, 5), current_intent = 'VERY_HIGH',
      priority = 'URGENT', priority_rank = greatest(priority_rank, 5), priority_reason = 'Artist OS sales enquiry needs a personal reply',
      stage = case when stage in ('NEW', 'NURTURE') then 'REVIEWING' else stage end,
      activity_count = activity_count + 1, last_activity_at = greatest(last_activity_at, v_now), updated_at = v_now
    where id = v_lead_id;
  end if;

  insert into public.activities(account_id, contact_id, incoming_submission_id, incoming_lead_id, activity_type, occurred_at, summary, metadata)
  values (v_account_id, v_contact_id, v_submission_id, v_lead_id, 'talk_to_sales_submitted', v_now, v_detail,
    jsonb_build_object('sourceSystem', 'artist_os', 'sourceRecordId', v_record_id, 'sourceCategory', 'TALK_TO_SALES', 'consentState', 'NOT_REQUESTED'));
  update public.incoming_submissions set incoming_lead_id = v_lead_id, processing_state = 'PROCESSED', account_id = v_account_id, contact_id = v_contact_id
   where id = v_submission_id;
  return query select v_submission_id, v_lead_id, 'created'::text;
end;
$$;
revoke all on function public.ingest_artist_os_sales_enquiry(jsonb) from public, anon, authenticated;
grant execute on function public.ingest_artist_os_sales_enquiry(jsonb) to service_role;

-- The Prestige Intelligence aggregate, verbatim from 20261211090000 plus submissions.byProductCode.
create or replace function public.aire_intake_aggregate(p jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, private, pg_catalog
as $$
declare
  v_from date := nullif(p->>'from', '')::date;
  v_to date := nullif(p->>'to', '')::date;
  v_granularity text := lower(coalesce(nullif(p->>'granularity', ''), 'none'));
  v_top integer := 50;
  v_start timestamptz;
  v_end timestamptz;
  v_result jsonb;
begin
  if v_from is null or v_to is null or v_to < v_from then raise exception 'AIRE_INTAKE_AGGREGATE_RANGE_INVALID'; end if;
  if v_to - v_from > 731 then raise exception 'AIRE_INTAKE_AGGREGATE_RANGE_TOO_LONG'; end if;
  if v_granularity not in ('none', 'day', 'week', 'month') then raise exception 'AIRE_INTAKE_AGGREGATE_GRANULARITY_INVALID'; end if;
  v_start := v_from::timestamptz;
  v_end := (v_to + 1)::timestamptz;

  with s as (
    select s.source_category, s.product_code,
           private.aire_intake_dimension(coalesce(nullif(s.first_touch_attribution->>'source', ''), nullif(s.current_touch_attribution->>'source', ''))) as utm_source,
           private.aire_intake_dimension(coalesce(nullif(s.first_touch_attribution->>'medium', ''), nullif(s.current_touch_attribution->>'medium', ''))) as utm_medium,
           private.aire_intake_dimension(coalesce(nullif(s.first_touch_attribution->>'campaign', ''), nullif(s.current_touch_attribution->>'campaign', ''))) as utm_campaign,
           private.aire_intake_dimension(s.campaign_identifier) as campaign_identifier,
           private.aire_intake_dimension(s.resource_identifier) as resource_identifier,
           private.aire_intake_dimension(s.template_identifier) as template_identifier,
           coalesce(nullif(s.first_touch_attribution->>'referralCode', ''), nullif(s.current_touch_attribution->>'referralCode', '')) is not null as has_link_code,
           case s.source_category
             when 'RESOURCE_DOWNLOAD' then 'resource_download'
             when 'DEMO_REQUEST' then 'demo_request'
             when 'TALK_TO_SALES' then 'sales_enquiry'
             when 'TRIAL_STARTED' then case lower(btrim(coalesce(s.original_payload->>'enquiryType', '')))
               when 'ticketing_free_registration' then 'ticketing_free_registration'
               when 'trial_interest' then 'product_trial'
               else 'trial_unclassified' end
             else '(unclassified)' end as registration_type,
           s.occurred_at
      from public.incoming_submissions s
     where not s.is_test and s.environment = 'PRODUCTION'
       and s.occurred_at >= v_start and s.occurred_at < v_end
  ),
  l as (
    select l.stage, l.lead_classification, l.originating_source_category, l.owner_id is not null as has_owner,
           l.product_opportunity_id, l.created_at
      from public.incoming_leads l
     where not l.is_test and l.created_at >= v_start and l.created_at < v_end
  ),
  o as (
    select o.stage, o.metadata ? 'attribution' as has_attribution
      from l join public.product_opportunities o on o.id = l.product_opportunity_id
  )
  select jsonb_build_object(
    'range', jsonb_build_object('from', v_from, 'to', v_to),
    'submissions', jsonb_build_object(
      'total', (select count(*) from s),
      'bySourceCategory', private.aire_intake_top((select jsonb_agg(source_category) from s), v_top),
      'byProductCode', private.aire_intake_top((select jsonb_agg(product_code) from s), v_top),
      'byRegistrationType', private.aire_intake_top((select jsonb_agg(registration_type) from s), v_top),
      'byUtmSource', private.aire_intake_top((select jsonb_agg(utm_source) from s), v_top),
      'byUtmMedium', private.aire_intake_top((select jsonb_agg(utm_medium) from s), v_top),
      'byUtmCampaign', private.aire_intake_top((select jsonb_agg(utm_campaign) from s), v_top),
      'byCampaignIdentifier', private.aire_intake_top((select jsonb_agg(campaign_identifier) from s), v_top),
      'byResourceIdentifier', private.aire_intake_top((select jsonb_agg(resource_identifier) from s), v_top),
      'byTemplateIdentifier', private.aire_intake_top((select jsonb_agg(template_identifier) from s), v_top),
      'withLinkCode', (select count(*) from s where has_link_code),
      'attributionCoverage', jsonb_build_object(
        'utmSource', (select count(*) from s where utm_source not in ('(none)', '(redacted)')),
        'utmMedium', (select count(*) from s where utm_medium not in ('(none)', '(redacted)')),
        'utmCampaign', (select count(*) from s where utm_campaign not in ('(none)', '(redacted)'))),
      'series', case when v_granularity = 'none' then '[]'::jsonb else coalesce((
        select jsonb_agg(jsonb_build_object('period', period, 'count', n) order by period)
          from (select to_char(date_trunc(v_granularity, occurred_at at time zone 'UTC'), 'YYYY-MM-DD') as period, count(*) as n
                  from s group by 1) x), '[]'::jsonb) end),
    'leads', jsonb_build_object(
      'total', (select count(*) from l),
      'byStage', private.aire_intake_top((select jsonb_agg(stage) from l), v_top),
      'byClassification', private.aire_intake_top((select jsonb_agg(coalesce(lead_classification, '(none)')) from l), v_top),
      'byOriginatingSourceCategory', private.aire_intake_top((select jsonb_agg(originating_source_category) from l), v_top),
      'withOwner', (select count(*) from l where has_owner),
      'withOpportunity', (select count(*) from l where product_opportunity_id is not null)),
    'opportunities', jsonb_build_object(
      'total', (select count(*) from o),
      'byStage', private.aire_intake_top((select jsonb_agg(stage) from o), v_top),
      'withAttribution', (select count(*) from o where has_attribution)),
    'conversions', jsonb_build_object(
      'paidConversionFeed', 'NOT_MEASURED',
      'convertedOpportunities', (select count(*) from o where stage = 'converted'))
  ) into v_result;
  return v_result;
end;
$$;

revoke all on function public.aire_intake_aggregate(jsonb) from public, anon, authenticated;
grant execute on function public.aire_intake_aggregate(jsonb) to service_role;
