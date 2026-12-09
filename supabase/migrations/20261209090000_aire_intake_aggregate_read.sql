-- Incoming intake analytics for Prestige Intelligence, and attribution carried onto opportunities.
--
-- 1. public.aire_intake_aggregate(p jsonb): read-only (STABLE) counts over the existing intake ledger
--    for a date range. It is the only data path behind /api/integrations/intelligence/intake-aggregate,
--    which verifies Prestige Intelligence's own HMAC principal before calling it with the service role.
--    It returns counts only: no names, e-mail addresses, phone numbers, organisations, ids, free-text
--    detail or referral codes (a referral code is tied to one referrer, so it is never a dimension).
--    UTM values are lower-cased, truncated and redacted when they look like contact values, because
--    they are typed by whoever built the link.
--    Test and non-production submissions are excluded.
-- 2. When an incoming lead gains a product opportunity, the lead's first-touch and latest-touch
--    attribution, link code (referralCode) and resource are copied into
--    product_opportunities.metadata.attribution, once. Existing metadata keys are never overwritten.
--
-- No grant to anon or authenticated. Nothing here sends a message or changes lead state.

create or replace function private.aire_intake_dimension(p_value text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case
    when nullif(btrim(p_value), '') is null then '(none)'
    when p_value ~ '@' or p_value ~ '\d{7,}' then '(redacted)'
    else lower(left(btrim(p_value), 80))
  end;
$$;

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
      'withAttribution', (select count(*) from o where has_attribution))
  ) into v_result;
  return v_result;
end;
$$;

-- Counts each value in a JSON array of strings; the top N by count (ties by key), the rest folded into
-- one "(other)" bucket so the response size is bounded.
create or replace function private.aire_intake_top(p_values jsonb, p_top integer)
returns jsonb
language sql
immutable
set search_path = pg_catalog
as $$
  with c as (
    select coalesce(v, '(none)') as k, count(*) as n
      from jsonb_array_elements_text(coalesce(p_values, '[]'::jsonb)) v
     group by 1
  ), r as (
    select k, n, row_number() over (order by n desc, k) as rk from c
  )
  select coalesce(jsonb_agg(jsonb_build_object('key', k, 'count', n) order by n desc, k), '[]'::jsonb)
    from (
      select k, n from r where rk <= p_top
      union all
      select '(other)', sum(n)::bigint from r where rk > p_top having count(*) > 0
    ) t;
$$;

-- Attribution onto the opportunity, once, from the lead's own submissions.
create or replace function private.aire_incoming_lead_opportunity_attribution()
returns trigger
language plpgsql
security definer
set search_path = public, private, pg_catalog
as $$
declare
  v_first record;
  v_latest record;
begin
  if new.product_opportunity_id is null or new.product_opportunity_id is not distinct from old.product_opportunity_id then
    return new;
  end if;
  select first_touch_attribution, resource_identifier, template_identifier, campaign_identifier, source_category, occurred_at
    into v_first from public.incoming_submissions where incoming_lead_id = new.id order by occurred_at asc, id asc limit 1;
  select current_touch_attribution, resource_identifier, source_category, occurred_at
    into v_latest from public.incoming_submissions where incoming_lead_id = new.id order by occurred_at desc, id desc limit 1;
  if v_first is null then return new; end if;
  update public.product_opportunities
     set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('attribution', jsonb_strip_nulls(jsonb_build_object(
           'incomingLeadId', new.id,
           'firstTouch', nullif(v_first.first_touch_attribution, '{}'::jsonb),
           'latestTouch', nullif(v_latest.current_touch_attribution, '{}'::jsonb),
           'linkCode', coalesce(nullif(v_first.first_touch_attribution->>'referralCode', ''), nullif(v_latest.current_touch_attribution->>'referralCode', '')),
           'firstSourceCategory', v_first.source_category,
           'latestSourceCategory', v_latest.source_category,
           'resourceIdentifier', v_first.resource_identifier,
           'latestResourceIdentifier', v_latest.resource_identifier,
           'templateIdentifier', v_first.template_identifier,
           'campaignIdentifier', v_first.campaign_identifier,
           'firstOccurredAt', v_first.occurred_at,
           'latestOccurredAt', v_latest.occurred_at,
           'copiedAt', now())))
   where id = new.product_opportunity_id
     and not (coalesce(metadata, '{}'::jsonb) ? 'attribution');
  return new;
end;
$$;

drop trigger if exists incoming_lead_opportunity_attribution_trigger on public.incoming_leads;
create trigger incoming_lead_opportunity_attribution_trigger
  after update of product_opportunity_id on public.incoming_leads
  for each row execute function private.aire_incoming_lead_opportunity_attribution();

revoke all on function private.aire_intake_dimension(text) from public, anon, authenticated;
revoke all on function private.aire_intake_top(jsonb, integer) from public, anon, authenticated;
revoke all on function public.aire_intake_aggregate(jsonb) from public, anon, authenticated;
revoke all on function private.aire_incoming_lead_opportunity_attribution() from public, anon, authenticated;
grant execute on function public.aire_intake_aggregate(jsonb) to service_role;
