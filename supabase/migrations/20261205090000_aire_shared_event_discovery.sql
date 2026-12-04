-- AIRE Slice 4: shared event and emerging-artist discovery (PRD aire-platform-pipeline-v1, phase 3).
--
-- Extends the Slice 3 pipeline instead of adding a parallel one:
--   * structured-provider discovery is a new work purpose (EVENT_PROVIDER_DISCOVERY) on the same
--     durable queue, leases, budgets and audit;
--   * first-party event evidence comes from the existing deterministic crawler results;
--   * one shared event register reconciles provider and first-party evidence into AIRE-proposed
--     event occurrences, preventing duplicates across sources and products;
--   * event/artist/venue/promoter relationships are recorded as AIRE proposals with evidence;
--   * geographic discovery scopes bound what is discovered, where, and with which providers.
--
-- Ownership: Prestige Nexus remains the canonical identity, relationship and evidence authority.
-- AIRE never writes Nexus tables here; canonical_event_id is only a Nexus-supplied reference.
-- LTH, Ticket Report and Prestige Global keep their editorial and publication decisions; nothing in
-- this migration publishes, notifies or contacts anyone.
--
-- Fail-closed defaults:
--   * structured_providers_enabled defaults to false; provider discovery work is HELD with
--     PROVIDER_NOT_ACTIVATED until a separately reviewed change turns it on (no RPC sets it);
--   * paid providers stay locked off by the Slice 3 check constraint;
--   * discovery scopes are created disabled;
--   * all tables are RLS-enabled with no direct grants to anon/authenticated.

alter table public.aire_pipeline_control
  add column if not exists structured_providers_enabled boolean not null default false;

-- Structured event providers join the governed allowance vocabulary (zero marginal cost, keyed).
alter table public.aire_pipeline_work_item drop constraint if exists aire_pipeline_work_item_purpose_check;
alter table public.aire_pipeline_work_item add constraint aire_pipeline_work_item_purpose_check
  check (purpose in ('SOURCE_DISCOVERY','EVENT_PROVIDER_DISCOVERY','WEBSITE_RESOLUTION','ENTITY_CLASSIFICATION','IDENTITY_REVIEW',
                     'LEGAL_IDENTITY_RESEARCH','COMMERCIAL_RESEARCH','BUYER_RESEARCH'));
alter table public.aire_pipeline_work_item drop constraint if exists aire_pipeline_work_item_provider_allowances_check;
alter table public.aire_pipeline_work_item add constraint aire_pipeline_work_item_provider_allowances_check
  check (provider_allowances <@ array['GOOGLE_PLACES','PUBLIC_WEB','COMPANIES_HOUSE','APOLLO','OPENAI','TICKETMASTER']);
alter table public.aire_pipeline_expansion_budget drop constraint if exists aire_pipeline_expansion_budget_provider_allowances_check;
alter table public.aire_pipeline_expansion_budget add constraint aire_pipeline_expansion_budget_provider_allowances_check
  check (provider_allowances <@ array['GOOGLE_PLACES','PUBLIC_WEB','COMPANIES_HOUSE','APOLLO','OPENAI','TICKETMASTER']);

-- Geographic discovery scope: what to discover, where, for which products, with which providers.
create table if not exists public.aire_discovery_scope (
  id uuid primary key default gen_random_uuid(),
  scope_key text not null unique check (scope_key ~ '^[a-z0-9][a-z0-9-]{2,63}$'),
  label text not null check (length(label) between 2 and 120),
  market text not null check (market ~ '^[A-Z]{2}$'),
  locality text check (locality is null or length(locality) <= 120),
  latitude numeric(9,6) check (latitude is null or latitude between -90 and 90),
  longitude numeric(9,6) check (longitude is null or longitude between -180 and 180),
  radius_km integer check (radius_km is null or radius_km between 1 and 200),
  products text[] not null check (cardinality(products) between 1 and 4
    and products <@ array['last_train_home','ticket_report','prestige_global','event_suite_resources']),
  providers text[] not null default '{}' check (providers <@ array['TICKETMASTER']),
  classification text not null default 'music' check (classification in ('music','arts','comedy','all')),
  window_days integer not null default 60 check (window_days between 1 and 180),
  max_provider_pages integer not null default 2 check (max_provider_pages between 1 and 5),
  seeds jsonb not null default '[]'::jsonb check (jsonb_typeof(seeds) = 'array' and jsonb_array_length(seeds) <= 50),
  expansion jsonb not null default '{}'::jsonb check (jsonb_typeof(expansion) = 'object'),
  enabled boolean not null default false,
  last_planned_at timestamptz,
  updated_by text not null default 'migration',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint aire_discovery_scope_geo check ((latitude is null) = (longitude is null) and (radius_km is null or latitude is not null))
);

-- One row per proposed real-world occurrence. AIRE proposal only; Nexus decides canonical events.
create table if not exists public.aire_discovery_event (
  id uuid primary key default gen_random_uuid(),
  occurrence_key text not null unique check (length(occurrence_key) between 8 and 400),
  title text not null check (length(title) between 1 and 300),
  local_date date not null,
  start_at timestamptz,
  timezone text check (timezone is null or length(timezone) <= 64),
  status text not null default 'SCHEDULED' check (status in ('SCHEDULED','CANCELLED','POSTPONED','RESCHEDULED','UNKNOWN')),
  venue_subject_key text check (venue_subject_key is null or length(venue_subject_key) <= 512),
  venue_label text check (venue_label is null or length(venue_label) <= 300),
  locality text check (locality is null or length(locality) <= 120),
  market text not null check (market ~ '^[A-Z]{2}$'),
  latitude numeric(9,6),
  longitude numeric(9,6),
  scope_key text,
  canonical_event_id uuid,
  identity_authority text not null default 'AIRE_PROPOSED' check (identity_authority in ('AIRE_PROPOSED','NEXUS_CANONICAL')),
  review_state text not null default 'CANDIDATE' check (review_state in ('CANDIDATE','CONFLICT')),
  conflicts jsonb not null default '[]'::jsonb check (jsonb_typeof(conflicts) = 'array'),
  source_kinds text[] not null default '{}' check (source_kinds <@ array['PROVIDER','FIRST_PARTY']),
  providers text[] not null default '{}',
  performers jsonb not null default '[]'::jsonb check (jsonb_typeof(performers) = 'array'),
  ticket_url text check (ticket_url is null or (ticket_url ~ '^https://' and length(ticket_url) <= 2048)),
  evidence_count integer not null default 0 check (evidence_count >= 0),
  first_observed_at timestamptz not null default now(),
  last_observed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists aire_discovery_event_date_idx on public.aire_discovery_event (market, local_date);
create index if not exists aire_discovery_event_venue_idx on public.aire_discovery_event (venue_subject_key);

-- Every identity key that resolves to an occurrence (provider event id, venue+date+headliner, ...).
create table if not exists public.aire_discovery_event_key (
  key text primary key check (length(key) between 8 and 400),
  event_id uuid not null references public.aire_discovery_event (id),
  created_at timestamptz not null default now()
);
create index if not exists aire_discovery_event_key_event_idx on public.aire_discovery_event_key (event_id);

-- Evidence is stored once per fingerprint; repeat observations are reused, not duplicated.
create table if not exists public.aire_discovery_event_evidence (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.aire_discovery_event (id),
  fingerprint text not null unique check (length(fingerprint) between 16 and 128),
  source_kind text not null check (source_kind in ('PROVIDER','FIRST_PARTY')),
  provider text check (provider is null or provider in ('TICKETMASTER','PUBLIC_WEB')),
  external_id text check (external_id is null or length(external_id) <= 256),
  source_url text check (source_url is null or (source_url ~ '^https://' and length(source_url) <= 2048)),
  evidence_ref text not null check (length(evidence_ref) between 3 and 512),
  title text not null check (length(title) between 1 and 300),
  start_at timestamptz,
  local_date date not null,
  status text not null,
  work_item_id uuid references public.aire_pipeline_work_item (id),
  observed_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists aire_discovery_event_evidence_event_idx on public.aire_discovery_event_evidence (event_id);

-- Proposed graph edges: OCCURS_AT, PERFORMS_AT, PROMOTES, IS_OFFICIAL_SOURCE_FOR, REFERENCES.
create table if not exists public.aire_discovery_relationship (
  id uuid primary key default gen_random_uuid(),
  from_key text not null check (length(from_key) between 3 and 512),
  from_type text not null check (from_type in ('ORGANISATION','PLACE','VENUE','EVENT','CREATIVE_ENTITY','SOURCE','PROVIDER_RECORD')),
  from_label text check (from_label is null or length(from_label) <= 300),
  relation text not null check (relation in ('OCCURS_AT','PERFORMS_AT','PROMOTES','IS_OFFICIAL_SOURCE_FOR','REFERENCES')),
  to_key text not null check (length(to_key) between 3 and 512),
  to_type text not null check (to_type in ('ORGANISATION','PLACE','VENUE','EVENT','CREATIVE_ENTITY')),
  to_label text check (to_label is null or length(to_label) <= 300),
  evidence_refs jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence_refs) = 'array' and jsonb_array_length(evidence_refs) <= 50),
  source_kinds text[] not null default '{}' check (source_kinds <@ array['PROVIDER','FIRST_PARTY']),
  authority text not null default 'AIRE_PROPOSED' check (authority = 'AIRE_PROPOSED'),
  first_observed_at timestamptz not null default now(),
  last_observed_at timestamptz not null default now(),
  unique (from_key, relation, to_key)
);
create index if not exists aire_discovery_relationship_to_idx on public.aire_discovery_relationship (to_key, relation);

alter table public.aire_discovery_scope enable row level security;
alter table public.aire_discovery_event enable row level security;
alter table public.aire_discovery_event_key enable row level security;
alter table public.aire_discovery_event_evidence enable row level security;
alter table public.aire_discovery_relationship enable row level security;
revoke all on table public.aire_discovery_scope, public.aire_discovery_event, public.aire_discovery_event_key,
  public.aire_discovery_event_evidence, public.aire_discovery_relationship from public, anon, authenticated;
grant select on table public.aire_discovery_scope, public.aire_discovery_event, public.aire_discovery_event_key,
  public.aire_discovery_event_evidence, public.aire_discovery_relationship to service_role;

-- Submit: Slice 3 behaviour plus structured-provider gating.
create or replace function public.aire_pipeline_submit_work(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text := private.aire_pipeline_writer();
  v_control public.aire_pipeline_control;
  v_idem text := nullif(p->>'idempotencyKey', '');
  v_purpose text := p->>'purpose';
  v_subject text := nullif(p->>'subjectKey', '');
  v_entity text := p->>'subjectEntityType';
  v_allow text[] := coalesce(array(select jsonb_array_elements_text(coalesce(p->'providerAllowances', '[]'::jsonb))), '{}');
  v_outputs text[] := coalesce(array(select jsonb_array_elements_text(coalesce(p->'requestedOutputs', '[]'::jsonb))), '{}');
  v_depth integer := coalesce((p->>'depth')::integer, 0);
  v_fresh integer := coalesce((p->>'freshnessHours')::integer, 168);
  v_budget_id uuid := nullif(p->>'expansionBudgetId', '')::uuid;
  v_budget public.aire_pipeline_expansion_budget;
  v_existing public.aire_pipeline_work_item;
  v_state text := 'QUEUED';
  v_hold text;
  v_stop text;
  v_row public.aire_pipeline_work_item;
  v_exp jsonb := nullif(p->'expansion', 'null'::jsonb);
begin
  if v_idem is null or v_subject is null or v_purpose is null or v_entity is null then
    raise exception 'AIRE_PIPELINE_WORK_INVALID';
  end if;
  perform pg_advisory_xact_lock(hashtext('aire-pipeline-work:' || v_purpose || ':' || v_subject));
  select * into v_control from public.aire_pipeline_control where singleton;

  -- Provider discovery planned while providers were off stays HELD. Once the custodian has activated
  -- structured providers, planning the scope again releases that same item (audited) instead of being
  -- blocked by it; nothing else is ever released this way.
  if v_purpose = 'EVENT_PROVIDER_DISCOVERY' and coalesce(v_control.structured_providers_enabled, false)
     and not coalesce(v_control.kill_switch, false) then
    update public.aire_pipeline_work_item
       set state = 'QUEUED', hold_reason = null, available_at = now()
     where purpose = v_purpose and subject_key = v_subject and state = 'HELD' and hold_reason = 'PROVIDER_NOT_ACTIVATED'
    returning * into v_existing;
    if found then
      perform private.aire_pipeline_log(v_existing.id, 'RELEASED', 'HELD', 'QUEUED', jsonb_build_object('reason', 'STRUCTURED_PROVIDERS_ACTIVATED'), v_actor);
      return jsonb_build_object('outcome', 'RELEASED', 'workId', v_existing.id, 'state', 'QUEUED', 'holdReason', null);
    end if;
  end if;

  select * into v_existing from public.aire_pipeline_work_item where idempotency_key = v_idem;
  if found then
    return jsonb_build_object('outcome', 'REPLAYED', 'workId', v_existing.id, 'state', v_existing.state, 'holdReason', v_existing.hold_reason);
  end if;
  select * into v_existing from public.aire_pipeline_work_item
   where purpose = v_purpose and subject_key = v_subject and state in ('QUEUED','LEASED','HELD');
  if found then
    return jsonb_build_object('outcome', 'DUPLICATE_ACTIVE', 'workId', v_existing.id, 'state', v_existing.state, 'holdReason', v_existing.hold_reason);
  end if;
  select * into v_existing from public.aire_pipeline_work_item
   where purpose = v_purpose and subject_key = v_subject and state in ('SUCCEEDED','NO_FURTHER_ACTION')
     and completed_at + make_interval(hours => least(freshness_hours, v_fresh)) > now()
   order by completed_at desc limit 1;
  if found then
    return jsonb_build_object('outcome', 'FRESH_RESULT_EXISTS', 'workId', v_existing.id, 'state', v_existing.state, 'resultRef', v_existing.result_ref);
  end if;

  if v_exp is not null and v_budget_id is not null then
    raise exception 'AIRE_PIPELINE_BUDGET_AMBIGUOUS';
  end if;
  if v_exp is not null then
    insert into public.aire_pipeline_expansion_budget (
      purpose, originating_product, root_subject_key, market_scope, allowed_entity_types, provider_allowances,
      max_depth, max_spawned, max_requests, max_pages, max_bytes, cost_ceiling_micro_usd, freshness_hours)
    values (
      v_purpose, p->>'originatingProduct', v_subject, coalesce(v_exp->>'marketScope', 'UNSCOPED'),
      array(select jsonb_array_elements_text(v_exp->'allowedEntityTypes')),
      -- A provider-discovery root may let its follow-ups use a different zero-cost allowance
      -- (PUBLIC_WEB crawls); without an explicit list the root's own allowances apply (Slice 3).
      case when v_exp ? 'providerAllowances' then array(select jsonb_array_elements_text(v_exp->'providerAllowances')) else v_allow end,
      (v_exp->>'maxDepth')::integer, (v_exp->>'maxSpawned')::integer, (v_exp->>'maxRequests')::integer,
      (v_exp->>'maxPages')::integer, (v_exp->>'maxBytes')::bigint, coalesce((v_exp->>'costCeilingMicroUsd')::bigint, 0), v_fresh)
    returning * into v_budget;
    v_budget_id := v_budget.id;
    v_depth := 0;
  elsif v_budget_id is not null then
    select * into v_budget from public.aire_pipeline_expansion_budget where id = v_budget_id for update;
    if not found then
      raise exception 'AIRE_PIPELINE_BUDGET_NOT_FOUND';
    end if;
    if v_budget.state <> 'OPEN' then
      v_stop := 'EXPANSION_BUDGET_' || v_budget.state;
    elsif v_depth > v_budget.max_depth then
      v_stop := 'EXPANSION_DEPTH_LIMIT';
    elsif v_budget.spawned_count >= v_budget.max_spawned then
      v_stop := 'EXPANSION_SPAWN_LIMIT';
    elsif not (v_entity = any (v_budget.allowed_entity_types)) then
      v_stop := 'EXPANSION_ENTITY_TYPE_NOT_ALLOWED';
    elsif not (v_allow <@ v_budget.provider_allowances) then
      v_stop := 'EXPANSION_PROVIDER_NOT_ALLOWED';
    end if;
    if v_stop is null then
      update public.aire_pipeline_expansion_budget
         set spawned_count = spawned_count + 1, updated_at = now()
       where id = v_budget_id;
    end if;
  end if;

  if v_stop is not null then
    v_state := 'STOPPED';
  elsif v_allow && array['GOOGLE_PLACES','APOLLO','OPENAI'] and not coalesce(v_control.paid_providers_enabled, false) then
    v_state := 'HELD'; v_hold := 'PAID_PROVIDER_DISABLED';
  elsif v_allow && array['COMPANIES_HOUSE'] then
    v_state := 'HELD'; v_hold := 'PROVIDER_NOT_ACTIVATED';
  elsif (v_purpose = 'EVENT_PROVIDER_DISCOVERY' or v_allow && array['TICKETMASTER'])
        and not coalesce(v_control.structured_providers_enabled, false) then
    v_state := 'HELD'; v_hold := 'PROVIDER_NOT_ACTIVATED';
  elsif v_purpose = 'IDENTITY_REVIEW' then
    v_state := 'HELD'; v_hold := 'HUMAN_REVIEW_REQUIRED';
  elsif v_purpose not in ('SOURCE_DISCOVERY','EVENT_PROVIDER_DISCOVERY') then
    v_state := 'HELD'; v_hold := 'EXECUTION_NOT_ACTIVATED';
  elsif v_purpose = 'SOURCE_DISCOVERY' and (p->'payload'->>'verifiedSourceUrl') is null then
    v_state := 'HELD'; v_hold := 'VERIFIED_SOURCE_REQUIRED';
  elsif v_purpose = 'EVENT_PROVIDER_DISCOVERY' and (p->'payload'->>'scopeKey') is null then
    v_state := 'HELD'; v_hold := 'DISCOVERY_SCOPE_REQUIRED';
  end if;

  insert into public.aire_pipeline_work_item (
    idempotency_key, purpose, originating_product, subject_entity_type, subject_key, subject_label, canonical_entity_id,
    observation_id, trigger_ref, requested_outputs, provider_allowances, expansion_budget_id, depth, parent_work_id,
    request_budget, cost_ceiling_micro_usd, freshness_hours, origin_key, priority, payload, state, hold_reason, stop_reason,
    max_attempts, completed_at)
  values (
    v_idem, v_purpose, p->>'originatingProduct', v_entity, v_subject, nullif(p->>'subjectLabel', ''),
    nullif(p->>'canonicalEntityId', '')::uuid, nullif(p->>'observationId', '')::uuid, nullif(p->>'triggerRef', ''),
    v_outputs, v_allow, v_budget_id, v_depth, nullif(p->>'parentWorkId', '')::uuid,
    coalesce((p->>'requestBudget')::integer, 20), coalesce((p->>'costCeilingMicroUsd')::bigint, 0), v_fresh,
    nullif(lower(p->>'originKey'), ''), coalesce((p->>'priority')::integer, 50), coalesce(p->'payload', '{}'::jsonb),
    v_state, v_hold, v_stop, coalesce((p->>'maxAttempts')::integer, 4),
    case when v_state = 'STOPPED' then now() end)
  returning * into v_row;

  if v_row.observation_id is not null then
    update public.aire_pipeline_observation set work_item_id = v_row.id where id = v_row.observation_id and work_item_id is null;
  end if;
  perform private.aire_pipeline_log(v_row.id, 'SUBMITTED', null, v_row.state,
    jsonb_build_object('purpose', v_purpose, 'holdReason', v_hold, 'stopReason', v_stop, 'depth', v_depth, 'budgetId', v_budget_id), v_actor);
  return jsonb_build_object('outcome', case when v_state = 'STOPPED' then 'STOPPED' else 'CREATED' end,
                            'workId', v_row.id, 'state', v_row.state, 'holdReason', v_hold, 'stopReason', v_stop,
                            'expansionBudgetId', v_budget_id);
end;
$$;

-- Record one observed occurrence. Keys are resolved under advisory locks so concurrent workers
-- cannot create the same occurrence twice; repeat evidence (same fingerprint) is reused.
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
    update public.aire_discovery_event set last_observed_at = now() where id = v_existing_evidence.event_id;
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

create or replace function public.aire_discovery_record_relationship(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.aire_discovery_relationship;
  v_kind text := p->>'sourceKind';
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if nullif(p->>'fromKey', '') is null or nullif(p->>'toKey', '') is null or p->>'fromKey' = p->>'toKey' then
    raise exception 'AIRE_DISCOVERY_RELATIONSHIP_INVALID';
  end if;
  insert into public.aire_discovery_relationship (from_key, from_type, from_label, relation, to_key, to_type, to_label, evidence_refs, source_kinds)
  values (p->>'fromKey', p->>'fromType', nullif(p->>'fromLabel', ''), p->>'relation', p->>'toKey', p->>'toType', nullif(p->>'toLabel', ''),
          coalesce(p->'evidenceRefs', '[]'::jsonb), array[v_kind])
  on conflict (from_key, relation, to_key) do update
    set evidence_refs = (select coalesce(jsonb_agg(distinct x), '[]'::jsonb) from (
            select x from jsonb_array_elements(aire_discovery_relationship.evidence_refs || excluded.evidence_refs) x limit 50) refs),
        source_kinds = (select array_agg(distinct s order by s) from unnest(aire_discovery_relationship.source_kinds || excluded.source_kinds) s),
        from_label = coalesce(aire_discovery_relationship.from_label, excluded.from_label),
        to_label = coalesce(aire_discovery_relationship.to_label, excluded.to_label),
        last_observed_at = now()
  returning * into v_row;
  return jsonb_build_object('relationshipId', v_row.id, 'created', v_row.first_observed_at = v_row.last_observed_at);
end;
$$;

-- Scopes are configured by admins with a reason. Enabling a scope allows planning only; it never
-- activates a provider (structured_providers_enabled has no RPC).
create or replace function public.aire_discovery_upsert_scope(p jsonb, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text;
  v_row public.aire_discovery_scope;
begin
  if auth.role() is distinct from 'service_role' then
    select member.member_role into v_role from public.revenue_members member where member.user_id = auth.uid() and member.active;
    if v_role is distinct from 'admin' then
      raise exception 'AIRE_PIPELINE_ADMIN_REQUIRED';
    end if;
  end if;
  if p_reason is null or length(trim(p_reason)) < 5 then
    raise exception 'AIRE_PIPELINE_REASON_REQUIRED';
  end if;
  insert into public.aire_discovery_scope (scope_key, label, market, locality, latitude, longitude, radius_km, products, providers,
                                           classification, window_days, max_provider_pages, seeds, expansion, enabled, updated_by)
  values (p->>'scopeKey', p->>'label', upper(p->>'market'), nullif(p->>'locality', ''), nullif(p->>'latitude', '')::numeric,
          nullif(p->>'longitude', '')::numeric, nullif(p->>'radiusKm', '')::integer,
          array(select jsonb_array_elements_text(p->'products')), coalesce(array(select jsonb_array_elements_text(p->'providers')), '{}'),
          coalesce(p->>'classification', 'music'), coalesce((p->>'windowDays')::integer, 60), coalesce((p->>'maxProviderPages')::integer, 2),
          coalesce(p->'seeds', '[]'::jsonb), coalesce(p->'expansion', '{}'::jsonb), coalesce((p->>'enabled')::boolean, false),
          coalesce(case when auth.role() = 'service_role' then 'service_role' end, 'member:' || auth.uid()::text))
  on conflict (scope_key) do update
    set label = excluded.label, market = excluded.market, locality = excluded.locality, latitude = excluded.latitude,
        longitude = excluded.longitude, radius_km = excluded.radius_km, products = excluded.products, providers = excluded.providers,
        classification = excluded.classification, window_days = excluded.window_days, max_provider_pages = excluded.max_provider_pages,
        seeds = excluded.seeds, expansion = excluded.expansion, enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now()
  returning * into v_row;
  perform private.aire_pipeline_log(null, 'SCOPE_UPSERTED', null, case when v_row.enabled then 'ENABLED' else 'DISABLED' end,
    jsonb_build_object('scopeKey', v_row.scope_key, 'reason', p_reason), v_row.updated_by);
  return jsonb_build_object('scopeKey', v_row.scope_key, 'enabled', v_row.enabled);
end;
$$;

-- Planning reads a scope for the (operator/admin or service) planner and stamps it.
create or replace function public.aire_discovery_claim_scope(p_scope_key text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text := private.aire_pipeline_writer();
  v_row public.aire_discovery_scope;
  v_control public.aire_pipeline_control;
begin
  if p_reason is null or length(trim(p_reason)) < 5 then
    raise exception 'AIRE_PIPELINE_REASON_REQUIRED';
  end if;
  select * into v_row from public.aire_discovery_scope where scope_key = p_scope_key for update;
  if not found then
    raise exception 'AIRE_DISCOVERY_SCOPE_NOT_FOUND';
  end if;
  if not v_row.enabled then
    raise exception 'AIRE_DISCOVERY_SCOPE_DISABLED';
  end if;
  select * into v_control from public.aire_pipeline_control where singleton;
  update public.aire_discovery_scope set last_planned_at = now() where id = v_row.id returning * into v_row;
  perform private.aire_pipeline_log(null, 'SCOPE_PLANNED', null, null, jsonb_build_object('scopeKey', v_row.scope_key, 'reason', p_reason), v_actor);
  return to_jsonb(v_row) || jsonb_build_object('structuredProvidersEnabled', v_control.structured_providers_enabled);
end;
$$;

-- Discovery visibility for active revenue members. No raw provider payloads.
create or replace function public.aire_discovery_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text;
  v_result jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    select member.member_role into v_role from public.revenue_members member where member.user_id = auth.uid() and member.active;
    if v_role is null then
      raise exception 'AIRE_PIPELINE_MEMBER_REQUIRED';
    end if;
  end if;
  select jsonb_build_object(
    'generatedAt', now(),
    'viewerRole', coalesce(v_role, 'service_role'),
    'control', (select jsonb_build_object('paused', c.paused, 'killSwitch', c.kill_switch, 'paidProvidersEnabled', c.paid_providers_enabled,
                 'structuredProvidersEnabled', c.structured_providers_enabled) from public.aire_pipeline_control c where c.singleton),
    'metrics', jsonb_build_object(
      'events', (select count(*)::int from public.aire_discovery_event),
      'conflicts', (select count(*)::int from public.aire_discovery_event where review_state = 'CONFLICT'),
      'crossSourceEvents', (select count(*)::int from public.aire_discovery_event where cardinality(source_kinds) > 1),
      'evidence', (select count(*)::int from public.aire_discovery_event_evidence),
      'duplicatesPrevented', (select coalesce(sum(evidence_count - 1), 0)::int from public.aire_discovery_event),
      'relationships', (select count(*)::int from public.aire_discovery_relationship),
      'artists', (select count(*)::int from public.aire_pipeline_observation where subject_entity_type = 'CREATIVE_ENTITY' and identity_state <> 'DUPLICATE_OBSERVATION'),
      'venues', (select count(*)::int from public.aire_pipeline_observation where subject_entity_type = 'VENUE' and identity_state <> 'DUPLICATE_OBSERVATION'),
      'providerWorkHeld', (select count(*)::int from public.aire_pipeline_work_item where purpose = 'EVENT_PROVIDER_DISCOVERY' and state = 'HELD'),
      'providerRequests', (select coalesce(sum((usage->>'requests')::int), 0)::int from public.aire_pipeline_work_item where purpose = 'EVENT_PROVIDER_DISCOVERY')),
    'scopes', coalesce((select jsonb_agg(row_to_json(s) order by s."scopeKey") from (
        select scope_key as "scopeKey", label, market, locality, latitude, longitude, radius_km as "radiusKm", products, providers,
               classification, window_days as "windowDays", max_provider_pages as "maxProviderPages", jsonb_array_length(seeds) as "seedCount",
               enabled, last_planned_at as "lastPlannedAt",
               (select count(*)::int from public.aire_discovery_event e where e.scope_key = sc.scope_key) as "eventCount",
               (select w.state || coalesce(':' || w.hold_reason, '') from public.aire_pipeline_work_item w
                 where w.purpose = 'EVENT_PROVIDER_DISCOVERY' and w.payload->>'scopeKey' = sc.scope_key order by w.created_at desc limit 1) as "providerWork"
          from public.aire_discovery_scope sc) s), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(row_to_json(e) order by e."localDate", e.title) from (
        select ev.id, ev.title, ev.local_date as "localDate", ev.start_at as "startAt", ev.timezone, ev.status, ev.venue_label as "venueLabel",
               ev.venue_subject_key as "venueSubjectKey", ev.locality, ev.market, ev.latitude, ev.longitude, ev.scope_key as "scopeKey",
               ev.canonical_event_id as "canonicalEventId", ev.identity_authority as "identityAuthority", ev.review_state as "reviewState",
               ev.conflicts, ev.source_kinds as "sourceKinds", ev.providers, ev.performers, ev.ticket_url as "ticketUrl",
               ev.evidence_count as "evidenceCount", ev.occurrence_key as "occurrenceKey", ev.last_observed_at as "lastObservedAt",
               (select coalesce(jsonb_agg(jsonb_build_object('sourceKind', x.source_kind, 'provider', x.provider, 'externalId', x.external_id,
                        'sourceUrl', x.source_url, 'evidenceRef', x.evidence_ref, 'startAt', x.start_at, 'status', x.status, 'observedAt', x.observed_at)
                        order by x.observed_at), '[]'::jsonb) from public.aire_discovery_event_evidence x where x.event_id = ev.id) as evidence
          from public.aire_discovery_event ev order by ev.last_observed_at desc limit 100) e), '[]'::jsonb),
    'relationships', coalesce((select jsonb_agg(row_to_json(r)) from (
        select id, from_key as "fromKey", from_type as "fromType", from_label as "fromLabel", relation, to_key as "toKey", to_type as "toType",
               to_label as "toLabel", jsonb_array_length(evidence_refs) as "evidenceCount", source_kinds as "sourceKinds", authority
          from public.aire_discovery_relationship order by last_observed_at desc limit 200) r), '[]'::jsonb),
    'artists', coalesce((select jsonb_agg(row_to_json(a)) from (
        select o.subject_key as "subjectKey", o.subject_label as "subjectLabel", o.source_url as "sourceUrl", o.source_class as "sourceClass",
               o.external_refs as "externalRefs", o.identity_state as "identityState", o.next_action as "nextAction",
               o.canonical_entity_id as "canonicalEntityId",
               (select count(*)::int from public.aire_discovery_relationship r where r.from_key = o.subject_key and r.relation = 'PERFORMS_AT') as "performances",
               (select w.state from public.aire_pipeline_work_item w where w.id = o.work_item_id) as "workState",
               -- Same name, different strong identifiers (provider ID vs official domain): AIRE does not
               -- merge on name alone; the pair is surfaced for Nexus identity review.
               (select count(*)::int from public.aire_pipeline_observation o2
                 where o2.subject_entity_type = 'CREATIVE_ENTITY' and o2.identity_state <> 'DUPLICATE_OBSERVATION'
                   and o2.subject_key <> o.subject_key and lower(o2.subject_label) = lower(o.subject_label)) as "sameNameSubjects"
          from public.aire_pipeline_observation o
         where o.subject_entity_type = 'CREATIVE_ENTITY' and o.identity_state <> 'DUPLICATE_OBSERVATION'
         order by o.created_at desc limit 100) a), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;

revoke all on function public.aire_discovery_record_event(jsonb) from public, anon, authenticated;
revoke all on function public.aire_discovery_record_relationship(jsonb) from public, anon, authenticated;
revoke all on function public.aire_discovery_upsert_scope(jsonb, text) from public, anon;
revoke all on function public.aire_discovery_claim_scope(text, text) from public, anon;
revoke all on function public.aire_discovery_overview() from public, anon;
grant execute on function public.aire_discovery_record_event(jsonb) to service_role;
grant execute on function public.aire_discovery_record_relationship(jsonb) to service_role;
grant execute on function public.aire_discovery_upsert_scope(jsonb, text) to authenticated, service_role;
grant execute on function public.aire_discovery_claim_scope(text, text) to authenticated, service_role;
grant execute on function public.aire_discovery_overview() to authenticated, service_role;
