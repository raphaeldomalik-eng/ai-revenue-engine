-- Intake analytics for Prestige Intelligence: registration type (owner approval, 10 December 2026).
--
-- Adds submissions.byRegistrationType and a conversions block to public.aire_intake_aggregate.
-- Additive only: every existing field, the signature, the grants and the date filters are unchanged.
--
-- Controlled registration types (never echoes caller text):
--   resource_download            RESOURCE_DOWNLOAD
--   demo_request                 DEMO_REQUEST
--   sales_enquiry                TALK_TO_SALES
--   ticketing_free_registration  TRIAL_STARTED with enquiryType ticketing_free_registration (free Ticketing sign-up)
--   product_trial                TRIAL_STARTED with enquiryType trial_interest (Event Suite product trial)
--   trial_unclassified           TRIAL_STARTED with no or an unknown enquiryType, including every row delivered
--                                before Event Suite started sending enquiryType. Never assumed to be a product trial.
-- conversions.paidConversionFeed is NOT_MEASURED: incoming-lead.v1 cannot carry a paid conversion.
-- conversions.convertedOpportunities counts operator-recorded conversions on opportunities linked to leads in range.
-- No row is changed; historical dates and records are preserved.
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
    select s.source_category,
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