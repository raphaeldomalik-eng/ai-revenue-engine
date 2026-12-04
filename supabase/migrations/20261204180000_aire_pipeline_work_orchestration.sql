-- AIRE Slice 3: unified acquisition and enrichment pipeline, PRD phases 1 and 2.
--
-- Phase 1 (disposition/routing): an observation is recorded with separate entity, source,
-- product and commercial dispositions plus one machine-readable next action. Recording an
-- observation never creates a prospect, account, contact or communication.
--
-- Phase 2 (durable orchestration): idempotent work items with leases, checkpoints, retry/backoff,
-- dead and held states, bounded graph-expansion budgets, deterministic usage accounting,
-- per-origin politeness and a pause/kill control.
--
-- Ownership: Prestige Nexus stays the canonical identity, classification, matching and evidence
-- authority. AIRE stores only execution state and AIRE-proposed dispositions. canonical_entity_id
-- is a reference supplied by Nexus (or reused from an earlier Nexus-supplied observation); this
-- migration never writes Nexus canonical tables.
--
-- Fail-closed defaults:
--   * the pipeline starts paused;
--   * paid providers (GOOGLE_PLACES, APOLLO, OPENAI) are disabled by a check constraint, so
--     enabling them needs a separately reviewed migration;
--   * only SOURCE_DISCOVERY (deterministic, zero-cost, verified first-party crawl) is executable;
--     every other purpose is recorded as HELD with an explicit reason;
--   * tables are RLS-enabled with no direct grants to anon/authenticated.
--
-- Also included (Slice 2 correction): revenue_member_directory() serves team display names from
-- the existing Supabase Auth identity to active revenue members only. No separate directory.

create table if not exists public.aire_pipeline_control (
  singleton boolean primary key default true check (singleton),
  paused boolean not null default true,
  kill_switch boolean not null default false,
  max_active_leases integer not null default 4 check (max_active_leases between 1 and 50),
  per_origin_active_leases integer not null default 1 check (per_origin_active_leases between 1 and 4),
  paid_providers_enabled boolean not null default false
    constraint aire_pipeline_paid_providers_disabled check (paid_providers_enabled = false),
  reason text check (reason is null or length(reason) <= 500),
  updated_by text not null default 'migration',
  updated_at timestamptz not null default now()
);

insert into public.aire_pipeline_control (singleton) values (true) on conflict do nothing;

create table if not exists public.aire_pipeline_observation (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (length(idempotency_key) between 8 and 200),
  originating_product text not null check (originating_product in ('prestige_nexus','event_suite_resources','last_train_home','ticket_report','ai_revenue_engine')),
  observation_kind text not null check (observation_kind in ('SOURCE_URL','EVENT_CANDIDATE','ENTITY_MENTION','PROVIDER_RECORD','EXPANSION_CANDIDATE')),
  subject_entity_type text not null check (subject_entity_type in ('ORGANISATION','PLACE','VENUE','EVENT','CREATIVE_ENTITY','UNKNOWN')),
  subject_key text not null check (length(subject_key) between 3 and 512),
  subject_label text check (subject_label is null or length(subject_label) <= 300),
  canonical_entity_id uuid,
  external_refs jsonb not null default '[]'::jsonb check (jsonb_typeof(external_refs) = 'array'),
  source_url text check (source_url is null or (source_url ~ '^https://' and length(source_url) <= 2048)),
  source_class text not null check (source_class in ('PROVIDER_API','OFFICIAL_FIRST_PARTY_PAGE','OFFICIAL_FEED','OFFICIAL_PDF','PUBLIC_CONTACT','SECONDARY_PUBLIC_WEB','LEGAL_REGISTRY','COMMERCIAL_PEOPLE_PROVIDER','AI_DERIVED','OPERATOR_SUPPLIED')),
  evidence_refs jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence_refs) = 'array'),
  identity_state text not null check (identity_state in ('CANONICAL_MATCH','CANDIDATE_MATCH','AMBIGUOUS','UNRESOLVED','DUPLICATE_OBSERVATION')),
  duplicate_of uuid references public.aire_pipeline_observation (id),
  entity_disposition jsonb not null check (jsonb_typeof(entity_disposition) = 'object'),
  product_dispositions jsonb not null check (jsonb_typeof(product_dispositions) = 'object'),
  commercial_disposition jsonb not null check (jsonb_typeof(commercial_disposition) = 'object'),
  next_action text not null check (next_action in ('STOP','NO_ACTION','IDENTITY_REVIEW','ENTITY_CLASSIFICATION','SOURCE_DISCOVERY','WEBSITE_RESOLUTION','EVENT_DISCOVERY','RESOURCES_REVIEW','RESOURCES_CREATE_LISTING','COMMERCIAL_CLASSIFICATION','COMMERCIAL_RESEARCH','BUYER_RESEARCH','HUMAN_REVIEW','COMMUNICATION_READY','DEFER')),
  next_action_reason text not null check (length(next_action_reason) between 3 and 500),
  route_version text not null check (length(route_version) between 3 and 80),
  work_item_id uuid,
  observed_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint aire_pipeline_observation_duplicate_consistent check ((identity_state = 'DUPLICATE_OBSERVATION') = (duplicate_of is not null))
);

create index if not exists aire_pipeline_observation_subject_idx on public.aire_pipeline_observation (subject_key, created_at);
create index if not exists aire_pipeline_observation_canonical_idx on public.aire_pipeline_observation (canonical_entity_id) where canonical_entity_id is not null;
create index if not exists aire_pipeline_observation_next_action_idx on public.aire_pipeline_observation (next_action, created_at desc);

create table if not exists public.aire_pipeline_expansion_budget (
  id uuid primary key default gen_random_uuid(),
  purpose text not null check (length(purpose) between 3 and 80),
  originating_product text not null check (originating_product in ('prestige_nexus','event_suite_resources','last_train_home','ticket_report','ai_revenue_engine')),
  root_subject_key text not null check (length(root_subject_key) between 3 and 512),
  market_scope text not null check (length(market_scope) between 2 and 80),
  allowed_entity_types text[] not null check (cardinality(allowed_entity_types) between 1 and 6 and allowed_entity_types <@ array['ORGANISATION','PLACE','VENUE','EVENT','CREATIVE_ENTITY','UNKNOWN']),
  provider_allowances text[] not null check (provider_allowances <@ array['GOOGLE_PLACES','PUBLIC_WEB','COMPANIES_HOUSE','APOLLO','OPENAI']),
  max_depth integer not null check (max_depth between 0 and 2),
  max_spawned integer not null check (max_spawned between 0 and 100),
  spawned_count integer not null default 0 check (spawned_count >= 0),
  max_requests integer not null check (max_requests between 1 and 2000),
  requests_reserved integer not null default 0 check (requests_reserved >= 0),
  requests_used integer not null default 0 check (requests_used >= 0),
  max_pages integer not null check (max_pages between 1 and 1000),
  pages_used integer not null default 0 check (pages_used >= 0),
  max_bytes bigint not null check (max_bytes between 1 and 200000000),
  bytes_used bigint not null default 0 check (bytes_used >= 0),
  cost_ceiling_micro_usd bigint not null default 0 check (cost_ceiling_micro_usd >= 0),
  cost_used_micro_usd bigint not null default 0 check (cost_used_micro_usd >= 0),
  freshness_hours integer not null check (freshness_hours between 1 and 8760),
  state text not null default 'OPEN' check (state in ('OPEN','EXHAUSTED','STOPPED')),
  stop_reason text check (stop_reason is null or length(stop_reason) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint aire_pipeline_budget_spawn_cap check (spawned_count <= max_spawned),
  constraint aire_pipeline_budget_request_cap check (requests_reserved + requests_used <= max_requests)
);

create table if not exists public.aire_pipeline_work_item (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (length(idempotency_key) between 8 and 200),
  purpose text not null check (purpose in ('SOURCE_DISCOVERY','WEBSITE_RESOLUTION','ENTITY_CLASSIFICATION','IDENTITY_REVIEW','LEGAL_IDENTITY_RESEARCH','COMMERCIAL_RESEARCH','BUYER_RESEARCH')),
  originating_product text not null check (originating_product in ('prestige_nexus','event_suite_resources','last_train_home','ticket_report','ai_revenue_engine')),
  subject_entity_type text not null check (subject_entity_type in ('ORGANISATION','PLACE','VENUE','EVENT','CREATIVE_ENTITY','UNKNOWN')),
  subject_key text not null check (length(subject_key) between 3 and 512),
  subject_label text check (subject_label is null or length(subject_label) <= 300),
  canonical_entity_id uuid,
  observation_id uuid references public.aire_pipeline_observation (id),
  trigger_ref text check (trigger_ref is null or length(trigger_ref) <= 512),
  requested_outputs text[] not null default '{}' check (cardinality(requested_outputs) <= 12),
  provider_allowances text[] not null check (provider_allowances <@ array['GOOGLE_PLACES','PUBLIC_WEB','COMPANIES_HOUSE','APOLLO','OPENAI']),
  expansion_budget_id uuid references public.aire_pipeline_expansion_budget (id),
  depth integer not null default 0 check (depth between 0 and 2),
  parent_work_id uuid references public.aire_pipeline_work_item (id),
  request_budget integer not null default 20 check (request_budget between 1 and 200),
  cost_ceiling_micro_usd bigint not null default 0 check (cost_ceiling_micro_usd >= 0),
  freshness_hours integer not null default 168 check (freshness_hours between 1 and 8760),
  origin_key text check (origin_key is null or length(origin_key) <= 253),
  priority integer not null default 50 check (priority between 0 and 100),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object' and length(payload::text) <= 32768),
  state text not null default 'QUEUED' check (state in ('QUEUED','LEASED','SUCCEEDED','NO_FURTHER_ACTION','HELD','STOPPED','DEAD','CANCELLED')),
  hold_reason text check (hold_reason is null or length(hold_reason) <= 120),
  stop_reason text check (stop_reason is null or length(stop_reason) <= 120),
  available_at timestamptz not null default now(),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  max_attempts integer not null default 4 check (max_attempts between 1 and 20),
  lease_owner text,
  leased_at timestamptz,
  lease_expires_at timestamptz,
  checkpoint jsonb check (checkpoint is null or (jsonb_typeof(checkpoint) = 'object' and length(checkpoint::text) <= 65536)),
  checkpoint_at timestamptz,
  last_error_code text check (last_error_code is null or length(last_error_code) <= 128),
  last_error text check (last_error is null or length(last_error) <= 1000),
  result_ref text check (result_ref is null or length(result_ref) <= 512),
  result_summary jsonb check (result_summary is null or length(result_summary::text) <= 32768),
  usage jsonb not null default '{"requests":0,"pages":0,"bytes":0,"costMicroUsd":0}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint aire_pipeline_work_lease_consistent check ((state = 'LEASED') = (lease_owner is not null and lease_expires_at is not null)),
  constraint aire_pipeline_work_hold_reason check ((state = 'HELD') = (hold_reason is not null))
);

-- No duplicate active work for the same effective purpose and subject.
create unique index if not exists aire_pipeline_one_active_work_per_subject
  on public.aire_pipeline_work_item (purpose, subject_key)
  where state in ('QUEUED','LEASED','HELD');
create index if not exists aire_pipeline_work_claim_idx
  on public.aire_pipeline_work_item (priority desc, available_at, created_at)
  where state in ('QUEUED','LEASED');
create index if not exists aire_pipeline_work_origin_lease_idx
  on public.aire_pipeline_work_item (origin_key)
  where state = 'LEASED';
create index if not exists aire_pipeline_work_state_idx on public.aire_pipeline_work_item (state, updated_at desc);
create index if not exists aire_pipeline_work_budget_idx on public.aire_pipeline_work_item (expansion_budget_id);
create index if not exists aire_pipeline_work_parent_idx on public.aire_pipeline_work_item (parent_work_id);
create index if not exists aire_pipeline_work_observation_idx on public.aire_pipeline_work_item (observation_id);

create table if not exists public.aire_pipeline_work_event (
  id bigint generated always as identity primary key,
  work_item_id uuid references public.aire_pipeline_work_item (id),
  event text not null check (length(event) between 3 and 60),
  from_state text,
  to_state text,
  detail jsonb not null default '{}'::jsonb check (length(detail::text) <= 8192),
  actor text not null check (length(actor) between 1 and 160),
  created_at timestamptz not null default now()
);
create index if not exists aire_pipeline_work_event_item_idx on public.aire_pipeline_work_event (work_item_id, created_at desc);
create index if not exists aire_pipeline_work_event_created_idx on public.aire_pipeline_work_event (created_at desc);

alter table public.aire_pipeline_control enable row level security;
alter table public.aire_pipeline_observation enable row level security;
alter table public.aire_pipeline_expansion_budget enable row level security;
alter table public.aire_pipeline_work_item enable row level security;
alter table public.aire_pipeline_work_event enable row level security;

revoke all on table public.aire_pipeline_control, public.aire_pipeline_observation, public.aire_pipeline_expansion_budget,
  public.aire_pipeline_work_item, public.aire_pipeline_work_event from public, anon, authenticated;
grant select on table public.aire_pipeline_control, public.aire_pipeline_observation, public.aire_pipeline_expansion_budget,
  public.aire_pipeline_work_item, public.aire_pipeline_work_event to service_role;

-- Writers: the service-role worker, or an active operator/admin using the operator API.
create or replace function private.aire_pipeline_writer()
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text;
begin
  if auth.role() = 'service_role' then
    return 'service_role';
  end if;
  select member.member_role into v_role
    from public.revenue_members member
   where member.user_id = auth.uid() and member.active;
  if v_role in ('operator','admin') then
    return 'member:' || auth.uid()::text;
  end if;
  raise exception 'AIRE_PIPELINE_WRITER_REQUIRED';
end;
$$;

create or replace function private.aire_pipeline_log(p_work uuid, p_event text, p_from text, p_to text, p_detail jsonb, p_actor text)
returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  insert into public.aire_pipeline_work_event (work_item_id, event, from_state, to_state, detail, actor)
  values (p_work, p_event, p_from, p_to, coalesce(p_detail, '{}'::jsonb), p_actor);
$$;

-- Identity reuse and duplicate detection: earlier observations of the same subject key or
-- external reference, the Nexus canonical ID they carried, and the latest fresh result.
create or replace function public.aire_pipeline_identity_lookup(p_subject_keys text[], p_purpose text default 'SOURCE_DISCOVERY')
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_matches jsonb;
  v_latest jsonb;
begin
  perform private.aire_pipeline_writer();
  if p_subject_keys is null or cardinality(p_subject_keys) = 0 or cardinality(p_subject_keys) > 20 then
    raise exception 'AIRE_PIPELINE_LOOKUP_INVALID';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'observationId', o.id, 'subjectKey', o.subject_key, 'canonicalEntityId', o.canonical_entity_id,
           'identityState', o.identity_state, 'subjectEntityType', o.subject_entity_type, 'createdAt', o.created_at)
           order by o.created_at), '[]'::jsonb)
    into v_matches
    from (
      select distinct on (subject_key) *
        from public.aire_pipeline_observation
       where subject_key = any (p_subject_keys) and identity_state <> 'DUPLICATE_OBSERVATION'
       order by subject_key, created_at
    ) o;
  select jsonb_build_object('workId', w.id, 'state', w.state, 'completedAt', w.completed_at, 'subjectKey', w.subject_key,
                            'freshUntil', w.completed_at + make_interval(hours => w.freshness_hours), 'resultRef', w.result_ref)
    into v_latest
    from public.aire_pipeline_work_item w
   where w.subject_key = any (p_subject_keys) and w.purpose = p_purpose
     and w.state in ('SUCCEEDED','NO_FURTHER_ACTION')
   order by w.completed_at desc nulls last
   limit 1;
  return jsonb_build_object('matches', v_matches, 'latestResult', v_latest);
end;
$$;

create or replace function public.aire_pipeline_record_observation(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text := private.aire_pipeline_writer();
  v_idem text := nullif(p->>'idempotencyKey', '');
  v_subject text := nullif(p->>'subjectKey', '');
  v_prior public.aire_pipeline_observation;
  v_primary public.aire_pipeline_observation;
  v_identity text := p->>'identityState';
  v_duplicate uuid := nullif(p->>'duplicateOf', '')::uuid;
  v_next text := p->>'nextAction';
  v_reason text := p->>'nextActionReason';
  v_canonical uuid := nullif(p->>'canonicalEntityId', '')::uuid;
  v_row public.aire_pipeline_observation;
begin
  if v_idem is null or v_subject is null then
    raise exception 'AIRE_PIPELINE_OBSERVATION_INVALID';
  end if;
  perform pg_advisory_xact_lock(hashtext('aire-pipeline-subject:' || v_subject));
  select * into v_prior from public.aire_pipeline_observation where idempotency_key = v_idem;
  if found then
    return jsonb_build_object('outcome', 'REPLAYED', 'observationId', v_prior.id, 'nextAction', v_prior.next_action,
                              'identityState', v_prior.identity_state, 'workItemId', v_prior.work_item_id);
  end if;
  -- A concurrent observation of the same subject may have been recorded after routing read it.
  if v_identity <> 'DUPLICATE_OBSERVATION' then
    select * into v_primary from public.aire_pipeline_observation
     where subject_key = v_subject and identity_state <> 'DUPLICATE_OBSERVATION'
     order by created_at limit 1;
    if found then
      v_identity := 'DUPLICATE_OBSERVATION';
      v_duplicate := v_primary.id;
      v_canonical := coalesce(v_canonical, v_primary.canonical_entity_id);
      v_next := 'NO_ACTION';
      v_reason := 'The same subject was recorded concurrently; the earlier observation carries the work.';
    end if;
  end if;
  insert into public.aire_pipeline_observation (
    idempotency_key, originating_product, observation_kind, subject_entity_type, subject_key, subject_label,
    canonical_entity_id, external_refs, source_url, source_class, evidence_refs, identity_state, duplicate_of,
    entity_disposition, product_dispositions, commercial_disposition, next_action, next_action_reason, route_version, observed_at)
  values (
    v_idem, p->>'originatingProduct', p->>'observationKind', p->>'subjectEntityType', v_subject, nullif(p->>'subjectLabel', ''),
    v_canonical, coalesce(p->'externalRefs', '[]'::jsonb), nullif(p->>'sourceUrl', ''), p->>'sourceClass',
    coalesce(p->'evidenceRefs', '[]'::jsonb), v_identity, v_duplicate,
    p->'entityDisposition', p->'productDispositions', p->'commercialDisposition', v_next, v_reason,
    p->>'routeVersion', coalesce((p->>'observedAt')::timestamptz, now()))
  returning * into v_row;
  perform private.aire_pipeline_log(null, 'OBSERVATION_ROUTED', null, v_row.next_action,
    jsonb_build_object('observationId', v_row.id, 'subjectKey', v_row.subject_key, 'identityState', v_row.identity_state), v_actor);
  return jsonb_build_object('outcome', 'CREATED', 'observationId', v_row.id, 'nextAction', v_row.next_action,
                            'identityState', v_row.identity_state, 'duplicateOf', v_row.duplicate_of);
end;
$$;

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
      array(select jsonb_array_elements_text(v_exp->'allowedEntityTypes')), v_allow,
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

  select * into v_control from public.aire_pipeline_control where singleton;
  if v_stop is not null then
    v_state := 'STOPPED';
  elsif v_allow && array['GOOGLE_PLACES','APOLLO','OPENAI'] and not coalesce(v_control.paid_providers_enabled, false) then
    v_state := 'HELD'; v_hold := 'PAID_PROVIDER_DISABLED';
  elsif v_allow && array['COMPANIES_HOUSE'] then
    v_state := 'HELD'; v_hold := 'PROVIDER_NOT_ACTIVATED';
  elsif v_purpose = 'IDENTITY_REVIEW' then
    v_state := 'HELD'; v_hold := 'HUMAN_REVIEW_REQUIRED';
  elsif v_purpose <> 'SOURCE_DISCOVERY' then
    v_state := 'HELD'; v_hold := 'EXECUTION_NOT_ACTIVATED';
  elsif v_purpose = 'SOURCE_DISCOVERY' and (p->'payload'->>'verifiedSourceUrl') is null then
    v_state := 'HELD'; v_hold := 'VERIFIED_SOURCE_REQUIRED';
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

-- Worker claim: pause/kill aware, bounded global concurrency, per-origin politeness, lease 10-600s,
-- request reservation against the expansion budget, dead-lettering when attempts are exhausted.
create or replace function public.aire_pipeline_claim_work(p_worker text, p_batch integer default 5, p_lease_seconds integer default 120)
returns setof public.aire_pipeline_work_item
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_control public.aire_pipeline_control;
  v_active integer;
  v_capacity integer;
  v_claimed integer := 0;
  v_origins text[] := '{}';
  v_row public.aire_pipeline_work_item;
  v_out public.aire_pipeline_work_item;
  v_budget public.aire_pipeline_expansion_budget;
  v_origin_busy integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if p_worker is null or length(p_worker) not between 3 and 128 or p_batch not between 1 and 25 or p_lease_seconds not between 10 and 600 then
    raise exception 'AIRE_PIPELINE_CLAIM_INVALID';
  end if;
  select * into v_control from public.aire_pipeline_control where singleton;
  if v_control.paused or v_control.kill_switch then
    return;
  end if;

  for v_row in
    update public.aire_pipeline_work_item
       set state = 'DEAD', lease_owner = null, leased_at = null, lease_expires_at = null, updated_at = now(), completed_at = now(),
           last_error_code = 'LEASE_EXPIRED_ATTEMPTS_EXHAUSTED', last_error = 'The last lease expired and no attempts remain.'
     where state = 'LEASED' and lease_expires_at <= now() and attempt_count >= max_attempts
    returning *
  loop
    if v_row.expansion_budget_id is not null then
      update public.aire_pipeline_expansion_budget
         set requests_reserved = greatest(requests_reserved - v_row.request_budget, 0), updated_at = now()
       where id = v_row.expansion_budget_id;
    end if;
    perform private.aire_pipeline_log(v_row.id, 'DEAD_LETTERED', 'LEASED', 'DEAD', jsonb_build_object('code', v_row.last_error_code), 'service_role');
  end loop;

  select count(*) into v_active from public.aire_pipeline_work_item where state = 'LEASED' and lease_expires_at > now();
  v_capacity := least(p_batch, v_control.max_active_leases - v_active);
  if v_capacity <= 0 then
    return;
  end if;

  for v_row in
    select * from public.aire_pipeline_work_item
     where (state = 'QUEUED' and available_at <= now())
        or (state = 'LEASED' and lease_expires_at <= now() and attempt_count < max_attempts)
     order by priority desc, available_at, created_at
     for update skip locked
  loop
    exit when v_claimed >= v_capacity;
    if v_row.origin_key is not null then
      select count(*) into v_origin_busy from public.aire_pipeline_work_item
       where state = 'LEASED' and lease_expires_at > now() and origin_key = v_row.origin_key and id <> v_row.id;
      v_origin_busy := v_origin_busy + coalesce(array_length(array_positions(v_origins, v_row.origin_key), 1), 0);
      continue when v_origin_busy >= v_control.per_origin_active_leases;
    end if;
    if v_row.expansion_budget_id is not null and v_row.state = 'QUEUED' then
      select * into v_budget from public.aire_pipeline_expansion_budget where id = v_row.expansion_budget_id for update;
      if v_budget.state <> 'OPEN' or v_budget.requests_reserved + v_budget.requests_used + v_row.request_budget > v_budget.max_requests then
        update public.aire_pipeline_work_item
           set state = 'STOPPED', stop_reason = case when v_budget.state <> 'OPEN' then 'EXPANSION_BUDGET_' || v_budget.state else 'EXPANSION_REQUEST_BUDGET_EXHAUSTED' end,
               completed_at = now(), updated_at = now()
         where id = v_row.id;
        perform private.aire_pipeline_log(v_row.id, 'STOPPED', 'QUEUED', 'STOPPED', jsonb_build_object('budgetId', v_budget.id), 'service_role');
        continue;
      end if;
      update public.aire_pipeline_expansion_budget
         set requests_reserved = requests_reserved + v_row.request_budget, updated_at = now()
       where id = v_budget.id;
    end if;
    update public.aire_pipeline_work_item
       set state = 'LEASED', lease_owner = p_worker, leased_at = now(),
           lease_expires_at = now() + make_interval(secs => p_lease_seconds),
           attempt_count = attempt_count + 1, updated_at = now()
     where id = v_row.id
    returning * into v_out;
    perform private.aire_pipeline_log(v_out.id, case when v_row.state = 'LEASED' then 'LEASE_RECLAIMED' else 'LEASED' end,
      v_row.state, 'LEASED', jsonb_build_object('attempt', v_out.attempt_count, 'previousOwner', v_row.lease_owner), p_worker);
    if v_row.origin_key is not null then
      v_origins := v_origins || v_row.origin_key;
    end if;
    v_claimed := v_claimed + 1;
    return next v_out;
  end loop;
end;
$$;

create or replace function public.aire_pipeline_checkpoint_work(p_work_id uuid, p_worker text, p_checkpoint jsonb, p_lease_seconds integer default 120)
returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_expires timestamptz;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if p_lease_seconds not between 10 and 600 or jsonb_typeof(p_checkpoint) <> 'object' then
    raise exception 'AIRE_PIPELINE_CHECKPOINT_INVALID';
  end if;
  update public.aire_pipeline_work_item
     set checkpoint = p_checkpoint, checkpoint_at = now(),
         lease_expires_at = now() + make_interval(secs => p_lease_seconds), updated_at = now()
   where id = p_work_id and state = 'LEASED' and lease_owner = p_worker and lease_expires_at > now()
  returning lease_expires_at into v_expires;
  if v_expires is null then
    raise exception 'AIRE_PIPELINE_LEASE_LOST';
  end if;
  perform private.aire_pipeline_log(p_work_id, 'CHECKPOINTED', 'LEASED', 'LEASED', jsonb_build_object('keys', (select jsonb_agg(k) from jsonb_object_keys(p_checkpoint) k)), p_worker);
  return v_expires;
end;
$$;

-- Completion: deterministic usage accounting into the expansion budget, retry with exponential
-- backoff (30s doubling, capped at 6h, or the source's retryNotBefore), dead-lettering on
-- exhaustion or terminal failure, explicit HELD and NO_FURTHER_ACTION outcomes.
create or replace function public.aire_pipeline_complete_work(p_work_id uuid, p_worker text, p_outcome jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.aire_pipeline_work_item;
  v_out public.aire_pipeline_work_item;
  v_kind text := p_outcome->>'kind';
  v_requests integer := greatest(coalesce((p_outcome->'usage'->>'requests')::integer, 0), 0);
  v_pages integer := greatest(coalesce((p_outcome->'usage'->>'pages')::integer, 0), 0);
  v_bytes bigint := greatest(coalesce((p_outcome->'usage'->>'bytes')::bigint, 0), 0);
  v_cost bigint := greatest(coalesce((p_outcome->'usage'->>'costMicroUsd')::bigint, 0), 0);
  v_state text;
  v_available timestamptz := now();
  v_budget public.aire_pipeline_expansion_budget;
  v_charged integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'AIRE_PIPELINE_SERVICE_ROLE_REQUIRED';
  end if;
  if v_kind not in ('SUCCEEDED','NO_FURTHER_ACTION','HELD','RETRY','FAILED') then
    raise exception 'AIRE_PIPELINE_OUTCOME_INVALID';
  end if;
  if v_kind = 'HELD' and nullif(p_outcome->>'holdReason', '') is null then
    raise exception 'AIRE_PIPELINE_HOLD_REASON_REQUIRED';
  end if;
  select * into v_row from public.aire_pipeline_work_item where id = p_work_id for update;
  if not found or v_row.state <> 'LEASED' or v_row.lease_owner is distinct from p_worker then
    raise exception 'AIRE_PIPELINE_LEASE_LOST';
  end if;

  v_charged := least(v_requests, v_row.request_budget);
  if v_row.expansion_budget_id is not null then
    update public.aire_pipeline_expansion_budget
       set requests_reserved = greatest(requests_reserved - v_row.request_budget, 0),
           requests_used = requests_used + v_charged,
           pages_used = pages_used + v_pages,
           bytes_used = bytes_used + v_bytes,
           cost_used_micro_usd = cost_used_micro_usd + v_cost,
           updated_at = now()
     where id = v_row.expansion_budget_id
    returning * into v_budget;
    if v_budget.state = 'OPEN' and (v_budget.requests_used >= v_budget.max_requests or v_budget.pages_used >= v_budget.max_pages
        or v_budget.bytes_used >= v_budget.max_bytes or (v_budget.cost_used_micro_usd > v_budget.cost_ceiling_micro_usd)) then
      update public.aire_pipeline_expansion_budget
         set state = 'EXHAUSTED', stop_reason = 'BUDGET_LIMIT_REACHED', updated_at = now()
       where id = v_budget.id;
    end if;
  end if;

  if v_kind = 'RETRY' then
    if v_row.attempt_count >= v_row.max_attempts then
      v_state := 'DEAD';
    else
      v_state := 'QUEUED';
      v_available := greatest(now() + make_interval(secs => least(30 * power(2, greatest(v_row.attempt_count - 1, 0)), 21600)),
                              coalesce((p_outcome->>'retryNotBefore')::timestamptz, now()));
    end if;
  elsif v_kind = 'FAILED' then
    v_state := 'DEAD';
  else
    v_state := v_kind;
  end if;

  update public.aire_pipeline_work_item
     set state = v_state,
         hold_reason = case when v_state = 'HELD' then left(p_outcome->>'holdReason', 120) end,
         lease_owner = null, leased_at = null, lease_expires_at = null,
         available_at = v_available,
         last_error_code = case when v_kind in ('RETRY','FAILED','HELD') then left(nullif(p_outcome->>'errorCode', ''), 128) else last_error_code end,
         last_error = case when v_kind in ('RETRY','FAILED','HELD') then left(nullif(p_outcome->>'error', ''), 1000) else last_error end,
         result_ref = coalesce(left(nullif(p_outcome->>'resultRef', ''), 512), result_ref),
         result_summary = coalesce(p_outcome->'resultSummary', result_summary),
         usage = jsonb_build_object(
           'requests', coalesce((usage->>'requests')::integer, 0) + v_requests,
           'pages', coalesce((usage->>'pages')::integer, 0) + v_pages,
           'bytes', coalesce((usage->>'bytes')::bigint, 0) + v_bytes,
           'costMicroUsd', coalesce((usage->>'costMicroUsd')::bigint, 0) + v_cost),
         completed_at = case when v_state in ('SUCCEEDED','NO_FURTHER_ACTION','DEAD') then now() end,
         updated_at = now()
   where id = p_work_id
  returning * into v_out;
  perform private.aire_pipeline_log(p_work_id, 'COMPLETED_' || v_kind, 'LEASED', v_state,
    jsonb_build_object('errorCode', v_out.last_error_code, 'usage', jsonb_build_object('requests', v_requests, 'pages', v_pages, 'bytes', v_bytes, 'costMicroUsd', v_cost),
                       'availableAt', v_out.available_at, 'attempt', v_out.attempt_count), p_worker);
  return jsonb_build_object('workId', v_out.id, 'state', v_out.state, 'availableAt', v_out.available_at, 'attemptCount', v_out.attempt_count);
end;
$$;

-- Operator controls. Pausing and the kill switch reduce risk, so any operator may apply them.
-- Resuming, clearing the kill switch and requeueing need an admin. Paid providers cannot be
-- enabled from here; the check constraint holds them off.
create or replace function public.aire_pipeline_operator_action(p_action text, p_work_id uuid default null, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_role text;
  v_actor text;
  v_row public.aire_pipeline_work_item;
begin
  select member.member_role into v_role from public.revenue_members member where member.user_id = auth.uid() and member.active;
  if v_role not in ('operator','admin') or v_role is null then
    raise exception 'AIRE_PIPELINE_OPERATOR_REQUIRED';
  end if;
  v_actor := 'member:' || auth.uid()::text;
  if p_reason is null or length(trim(p_reason)) < 5 or length(p_reason) > 500 then
    raise exception 'AIRE_PIPELINE_REASON_REQUIRED';
  end if;
  if p_action in ('RESUME','CLEAR_KILL','REQUEUE') and v_role <> 'admin' then
    raise exception 'AIRE_PIPELINE_ADMIN_REQUIRED';
  end if;

  if p_action = 'PAUSE' then
    update public.aire_pipeline_control set paused = true, reason = p_reason, updated_by = v_actor, updated_at = now() where singleton;
  elsif p_action = 'KILL' then
    update public.aire_pipeline_control set paused = true, kill_switch = true, reason = p_reason, updated_by = v_actor, updated_at = now() where singleton;
  elsif p_action = 'RESUME' then
    update public.aire_pipeline_control set paused = false, reason = p_reason, updated_by = v_actor, updated_at = now() where singleton and not kill_switch;
    if not found then
      raise exception 'AIRE_PIPELINE_KILL_SWITCH_ACTIVE';
    end if;
  elsif p_action = 'CLEAR_KILL' then
    update public.aire_pipeline_control set kill_switch = false, reason = p_reason, updated_by = v_actor, updated_at = now() where singleton;
  elsif p_action in ('REQUEUE','CANCEL') then
    select * into v_row from public.aire_pipeline_work_item where id = p_work_id for update;
    if not found then
      raise exception 'AIRE_PIPELINE_WORK_NOT_FOUND';
    end if;
    if p_action = 'REQUEUE' then
      if v_row.state not in ('DEAD','HELD') or v_row.hold_reason in ('PAID_PROVIDER_DISABLED','PROVIDER_NOT_ACTIVATED','EXECUTION_NOT_ACTIVATED','VERIFIED_SOURCE_REQUIRED') then
        raise exception 'AIRE_PIPELINE_REQUEUE_NOT_PERMITTED';
      end if;
      if exists (select 1 from public.aire_pipeline_work_item where purpose = v_row.purpose and subject_key = v_row.subject_key and state in ('QUEUED','LEASED','HELD') and id <> v_row.id) then
        raise exception 'AIRE_PIPELINE_DUPLICATE_ACTIVE';
      end if;
      update public.aire_pipeline_work_item
         set state = 'QUEUED', hold_reason = null, attempt_count = 0, available_at = now(), completed_at = null, updated_at = now()
       where id = v_row.id;
      perform private.aire_pipeline_log(v_row.id, 'REQUEUED', v_row.state, 'QUEUED', jsonb_build_object('reason', p_reason), v_actor);
    else
      if v_row.state not in ('QUEUED','HELD','DEAD') then
        raise exception 'AIRE_PIPELINE_CANCEL_NOT_PERMITTED';
      end if;
      update public.aire_pipeline_work_item
         set state = 'CANCELLED', hold_reason = null, completed_at = now(), updated_at = now()
       where id = v_row.id;
      perform private.aire_pipeline_log(v_row.id, 'CANCELLED', v_row.state, 'CANCELLED', jsonb_build_object('reason', p_reason), v_actor);
    end if;
    return jsonb_build_object('action', p_action, 'workId', v_row.id);
  else
    raise exception 'AIRE_PIPELINE_ACTION_INVALID';
  end if;
  perform private.aire_pipeline_log(null, 'CONTROL_' || p_action, null, null, jsonb_build_object('reason', p_reason), v_actor);
  return jsonb_build_object('action', p_action);
end;
$$;

-- Operational visibility for active revenue members: progress, failures, held records, leases,
-- budgets and routed observations. No raw crawl payloads.
create or replace function public.aire_pipeline_operator_overview()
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
    'control', (select jsonb_build_object('paused', c.paused, 'killSwitch', c.kill_switch, 'maxActiveLeases', c.max_active_leases,
                 'perOriginActiveLeases', c.per_origin_active_leases, 'paidProvidersEnabled', c.paid_providers_enabled,
                 'reason', c.reason, 'updatedBy', c.updated_by, 'updatedAt', c.updated_at)
                from public.aire_pipeline_control c where c.singleton),
    'states', coalesce((select jsonb_object_agg(state, n) from (select state, count(*)::int n from public.aire_pipeline_work_item group by state) s), '{}'::jsonb),
    'byPurpose', coalesce((select jsonb_agg(jsonb_build_object('purpose', purpose, 'state', state, 'count', n) order by purpose, state)
                  from (select purpose, state, count(*)::int n from public.aire_pipeline_work_item group by purpose, state) s), '[]'::jsonb),
    'oldestQueuedAt', (select min(available_at) from public.aire_pipeline_work_item where state = 'QUEUED'),
    'held', coalesce((select jsonb_agg(row_to_json(h)) from (
                select id, purpose, subject_key as "subjectKey", subject_label as "subjectLabel", originating_product as "originatingProduct",
                       hold_reason as "holdReason", provider_allowances as "providerAllowances", last_error_code as "lastErrorCode", created_at as "createdAt"
                  from public.aire_pipeline_work_item where state = 'HELD' order by created_at desc limit 50) h), '[]'::jsonb),
    'failures', coalesce((select jsonb_agg(row_to_json(f)) from (
                select id, purpose, subject_key as "subjectKey", subject_label as "subjectLabel", state, attempt_count as "attemptCount",
                       max_attempts as "maxAttempts", last_error_code as "lastErrorCode", last_error as "lastError", available_at as "availableAt", updated_at as "updatedAt"
                  from public.aire_pipeline_work_item
                 where state = 'DEAD' or (state = 'QUEUED' and attempt_count > 0)
                 order by updated_at desc limit 50) f), '[]'::jsonb),
    'active', coalesce((select jsonb_agg(row_to_json(a)) from (
                select id, purpose, subject_key as "subjectKey", subject_label as "subjectLabel", lease_owner as "leaseOwner",
                       lease_expires_at as "leaseExpiresAt", attempt_count as "attemptCount", checkpoint_at as "checkpointAt", origin_key as "originKey"
                  from public.aire_pipeline_work_item where state = 'LEASED' order by leased_at limit 50) a), '[]'::jsonb),
    'queued', coalesce((select jsonb_agg(row_to_json(q)) from (
                select id, purpose, subject_key as "subjectKey", subject_label as "subjectLabel", priority, depth, available_at as "availableAt", origin_key as "originKey"
                  from public.aire_pipeline_work_item where state = 'QUEUED' order by priority desc, available_at limit 50) q), '[]'::jsonb),
    'completed', coalesce((select jsonb_agg(row_to_json(d)) from (
                select id, purpose, subject_key as "subjectKey", subject_label as "subjectLabel", state, stop_reason as "stopReason", depth,
                       result_ref as "resultRef", result_summary as "resultSummary", usage, completed_at as "completedAt"
                  from public.aire_pipeline_work_item where state in ('SUCCEEDED','NO_FURTHER_ACTION','STOPPED','CANCELLED')
                 order by completed_at desc nulls last limit 50) d), '[]'::jsonb),
    'budgets', coalesce((select jsonb_agg(row_to_json(b)) from (
                select id, purpose, originating_product as "originatingProduct", root_subject_key as "rootSubjectKey", market_scope as "marketScope",
                       state, stop_reason as "stopReason", max_depth as "maxDepth", spawned_count as "spawned", max_spawned as "maxSpawned",
                       requests_used as "requestsUsed", requests_reserved as "requestsReserved", max_requests as "maxRequests",
                       pages_used as "pagesUsed", max_pages as "maxPages", bytes_used as "bytesUsed", max_bytes as "maxBytes",
                       cost_used_micro_usd as "costUsedMicroUsd", cost_ceiling_micro_usd as "costCeilingMicroUsd", updated_at as "updatedAt"
                  from public.aire_pipeline_expansion_budget order by updated_at desc limit 20) b), '[]'::jsonb),
    'nextActions', coalesce((select jsonb_object_agg(next_action, n) from (select next_action, count(*)::int n from public.aire_pipeline_observation group by next_action) s), '{}'::jsonb),
    'observations', coalesce((select jsonb_agg(row_to_json(o)) from (
                select id, subject_label as "subjectLabel", subject_key as "subjectKey", subject_entity_type as "subjectEntityType",
                       originating_product as "originatingProduct", source_class as "sourceClass", identity_state as "identityState",
                       canonical_entity_id as "canonicalEntityId", entity_disposition as "entityDisposition",
                       product_dispositions as "productDispositions", commercial_disposition as "commercialDisposition",
                       next_action as "nextAction", next_action_reason as "nextActionReason", work_item_id as "workItemId", created_at as "createdAt"
                  from public.aire_pipeline_observation order by created_at desc limit 25) o), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(row_to_json(e)) from (
                select e.id, e.work_item_id as "workItemId", e.event, e.from_state as "fromState", e.to_state as "toState", e.detail,
                       case when e.actor like 'member:%' then 'member' else e.actor end as actor, e.created_at as "createdAt"
                  from public.aire_pipeline_work_event e order by e.id desc limit 40) e), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;

-- Slice 2 correction: team display names from the existing Supabase Auth identity.
-- Active revenue members only; returns name metadata when present, otherwise the email.
create or replace function public.revenue_member_directory()
returns table (user_id uuid, member_role text, active boolean, display_name text)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if not exists (select 1 from public.revenue_members m where m.user_id = auth.uid() and m.active) then
    raise exception 'REVENUE_MEMBER_REQUIRED';
  end if;
  return query
    select m.user_id, m.member_role::text, m.active,
           coalesce(nullif(trim(u.raw_user_meta_data->>'full_name'), ''), nullif(trim(u.raw_user_meta_data->>'name'), ''), u.email::text)::text
      from public.revenue_members m
      left join auth.users u on u.id = m.user_id
     where m.active
     order by m.member_role, m.user_id;
end;
$$;

revoke all on function private.aire_pipeline_writer() from public, anon, authenticated;
revoke all on function private.aire_pipeline_log(uuid, text, text, text, jsonb, text) from public, anon, authenticated;
-- Both helpers run only inside the definer functions below; no direct caller grant is needed.

revoke all on function public.aire_pipeline_identity_lookup(text[], text) from public, anon;
revoke all on function public.aire_pipeline_record_observation(jsonb) from public, anon;
revoke all on function public.aire_pipeline_submit_work(jsonb) from public, anon;
revoke all on function public.aire_pipeline_claim_work(text, integer, integer) from public, anon, authenticated;
revoke all on function public.aire_pipeline_checkpoint_work(uuid, text, jsonb, integer) from public, anon, authenticated;
revoke all on function public.aire_pipeline_complete_work(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.aire_pipeline_operator_action(text, uuid, text) from public, anon;
revoke all on function public.aire_pipeline_operator_overview() from public, anon;
revoke all on function public.revenue_member_directory() from public, anon;

grant execute on function public.aire_pipeline_identity_lookup(text[], text) to authenticated, service_role;
grant execute on function public.aire_pipeline_record_observation(jsonb) to authenticated, service_role;
grant execute on function public.aire_pipeline_submit_work(jsonb) to authenticated, service_role;
grant execute on function public.aire_pipeline_claim_work(text, integer, integer) to service_role;
grant execute on function public.aire_pipeline_checkpoint_work(uuid, text, jsonb, integer) to service_role;
grant execute on function public.aire_pipeline_complete_work(uuid, text, jsonb) to service_role;
grant execute on function public.aire_pipeline_operator_action(text, uuid, text) to authenticated;
grant execute on function public.aire_pipeline_operator_overview() to authenticated, service_role;
grant execute on function public.revenue_member_directory() to authenticated;
