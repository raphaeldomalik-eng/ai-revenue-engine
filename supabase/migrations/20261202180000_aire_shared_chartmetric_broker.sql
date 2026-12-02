-- AIRE Shared Metered Chartmetric Broker: durable credit allowance, response cache,
-- append-only credit ledger, and central scheduled refresh registry.
--
-- Governance invariants:
--   1. Fail-closed by default: no active allowance is enabled by this migration; live calls
--      remain blocked until both AIRE_CHARTMETRIC_LIVE_ENABLED=true AND an owner-approved
--      allowance row is explicitly enabled.
--   2. Strict RLS + service_role-only RPCs: anon/authenticated have zero access to raw cache
--      payloads, private ACP tenant observations, or credit ledgers.
--   3. Private Artist OS (ACP) tenant isolation: cache and ledger rows are partitioned by
--      `isolation_scope` (`SHARED_INTERNAL` vs `PRIVATE_TENANT:artist_career_platform:<tenantId>`).

create table if not exists public.aire_chartmetric_allowance (
  allowance_id text primary key,
  enabled boolean not null default false,
  max_credits integer not null default 0 check (max_credits >= 0 and max_credits <= 100000),
  credits_consumed integer not null default 0 check (credits_consumed >= 0),
  credits_reserved integer not null default 0 check (credits_reserved >= 0),
  cost_per_credit_micro_usd integer not null default 10000 check (cost_per_credit_micro_usd >= 0),
  valid_from timestamptz not null default now(),
  valid_until timestamptz not null default now() + interval '30 days',
  updated_by text not null default 'system',
  updated_at timestamptz not null default now(),
  constraint aire_chartmetric_allowance_within_cap check (credits_consumed + credits_reserved <= max_credits),
  constraint aire_chartmetric_allowance_window check (valid_until > valid_from)
);

create unique index if not exists aire_chartmetric_one_enabled_allowance
  on public.aire_chartmetric_allowance ((true))
  where enabled;

create table if not exists public.aire_chartmetric_cache (
  isolation_scope text not null,
  cache_key_sha256 text not null check (cache_key_sha256 ~ '^[a-f0-9]{64}$'),
  operation text not null,
  payload jsonb not null,
  rights_metadata jsonb not null,
  originating_product text not null,
  tenant_scope_id text,
  credits_charged integer not null default 1 check (credits_charged >= 0),
  hit_count integer not null default 0 check (hit_count >= 0),
  observed_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (isolation_scope, cache_key_sha256)
);

create index if not exists aire_chartmetric_cache_expires_idx
  on public.aire_chartmetric_cache (expires_at);

create table if not exists public.aire_chartmetric_credit_ledger (
  reservation_id uuid primary key default gen_random_uuid(),
  allowance_id text references public.aire_chartmetric_allowance (allowance_id),
  idempotency_key text not null unique,
  cache_key_sha256 text not null check (cache_key_sha256 ~ '^[a-f0-9]{64}$'),
  isolation_scope text not null,
  originating_product text not null,
  tenant_scope_id text,
  intended_use text not null,
  operation text not null,
  state text not null check (state in ('RESERVED', 'CONSUMED', 'FAILED', 'RELEASED', 'DENIED')),
  credits_reserved integer not null default 0 check (credits_reserved >= 0),
  credits_charged integer not null default 0 check (credits_charged >= 0),
  cost_micro_usd integer not null default 0 check (cost_micro_usd >= 0),
  rate_limit_remaining integer,
  error_code text,
  created_at timestamptz not null default now(),
  settled_at timestamptz
);

create unique index if not exists aire_chartmetric_one_inflight_per_key
  on public.aire_chartmetric_credit_ledger (isolation_scope, cache_key_sha256)
  where state = 'RESERVED';

create table if not exists public.aire_chartmetric_refresh_schedule (
  schedule_id text primary key,
  originating_product text not null,
  tenant_scope_id text,
  isolation_scope text not null,
  intended_use text not null,
  operation text not null,
  target_params jsonb not null default '{}'::jsonb,
  cadence_hours integer not null default 168 check (cadence_hours between 24 and 2160),
  enabled boolean not null default false,
  last_refreshed_at timestamptz,
  next_due_at timestamptz not null default now() + interval '7 days',
  last_status text,
  updated_at timestamptz not null default now()
);

alter table public.aire_chartmetric_allowance enable row level security;
alter table public.aire_chartmetric_cache enable row level security;
alter table public.aire_chartmetric_credit_ledger enable row level security;
alter table public.aire_chartmetric_refresh_schedule enable row level security;

revoke all on table public.aire_chartmetric_allowance from public, anon, authenticated;
revoke all on table public.aire_chartmetric_cache from public, anon, authenticated;
revoke all on table public.aire_chartmetric_credit_ledger from public, anon, authenticated;
revoke all on table public.aire_chartmetric_refresh_schedule from public, anon, authenticated;

grant select, insert, update on table public.aire_chartmetric_allowance to service_role;
grant select, insert, update on table public.aire_chartmetric_cache to service_role;
grant select, insert, update on table public.aire_chartmetric_credit_ledger to service_role;
grant select, insert, update on table public.aire_chartmetric_refresh_schedule to service_role;

create or replace function public.reserve_aire_chartmetric_request(p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_idem text := nullif(p_request->>'idempotencyKey', '');
  v_cache_key text := nullif(p_request->>'cacheKeySha256', '');
  v_scope text := nullif(p_request->>'isolationScope', '');
  v_product text := nullif(p_request->>'originatingProduct', '');
  v_tenant text := nullif(p_request->>'tenantScopeId', '');
  v_use text := nullif(p_request->>'intendedUse', '');
  v_op text := nullif(p_request->>'operation', '');
  v_credits integer := coalesce((p_request->>'creditsRequested')::integer, 1);
  v_max_age_hours integer := coalesce((p_request->>'maxAgeHours')::integer, 168);
  v_allow_live boolean := coalesce((p_request->>'allowReserveLive')::boolean, false);
  v_prior public.aire_chartmetric_credit_ledger;
  v_cached public.aire_chartmetric_cache;
  v_allowance public.aire_chartmetric_allowance;
  v_res_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;

  if v_idem is null or v_cache_key is null or v_cache_key !~ '^[a-f0-9]{64}$'
     or v_scope is null or v_product is null or v_use is null or v_op is null
     or v_credits < 1 or v_credits > 10 then
    raise exception 'CHARTMETRIC_RESERVATION_INVALID';
  end if;

  -- Serialize reservations per (isolation_scope, cache_key_sha256)
  perform pg_advisory_xact_lock(hashtext('aire-chartmetric:' || v_scope || ':' || v_cache_key));

  -- 1. Idempotency replay check
  select * into v_prior
    from public.aire_chartmetric_credit_ledger
   where idempotency_key = v_idem;
  if found then
    if v_prior.state = 'RESERVED' then
      return jsonb_build_object('state', 'DENIED', 'reason', 'IN_FLIGHT_DUPLICATE');
    end if;
    select * into v_cached
      from public.aire_chartmetric_cache
     where isolation_scope = v_prior.isolation_scope
       and cache_key_sha256 = v_prior.cache_key_sha256;
    return jsonb_build_object(
      'state', 'REPLAYED',
      'reservationId', v_prior.reservation_id,
      'status', v_prior.state,
      'errorCode', v_prior.error_code,
      'creditsCharged', v_prior.credits_charged,
      'entry', case when found then jsonb_build_object(
        'cacheKeySha256', v_cached.cache_key_sha256,
        'isolationScope', v_cached.isolation_scope,
        'operation', v_cached.operation,
        'payload', v_cached.payload,
        'rights', v_cached.rights_metadata,
        'observedAt', v_cached.observed_at,
        'expiresAt', v_cached.expires_at,
        'originatingProduct', v_cached.originating_product,
        'tenantScopeId', v_cached.tenant_scope_id,
        'creditsCharged', v_cached.credits_charged
      ) else null end
    );
  end if;

  -- 2. Scoped cache hit BEFORE touching paid credit allowance (0 credits spent)
  select * into v_cached
    from public.aire_chartmetric_cache
   where isolation_scope = v_scope
     and cache_key_sha256 = v_cache_key
     and expires_at > now()
     and observed_at >= now() - make_interval(hours => v_max_age_hours);
  if found then
    update public.aire_chartmetric_cache
       set hit_count = hit_count + 1
     where isolation_scope = v_scope
       and cache_key_sha256 = v_cache_key;
    return jsonb_build_object(
      'state', 'CACHED',
      'entry', jsonb_build_object(
        'cacheKeySha256', v_cached.cache_key_sha256,
        'isolationScope', v_cached.isolation_scope,
        'operation', v_cached.operation,
        'payload', v_cached.payload,
        'rights', v_cached.rights_metadata,
        'observedAt', v_cached.observed_at,
        'expiresAt', v_cached.expires_at,
        'originatingProduct', v_cached.originating_product,
        'tenantScopeId', v_cached.tenant_scope_id,
        'creditsCharged', v_cached.credits_charged
      )
    );
  end if;

  -- 3. Fail closed when live execution switch or credentials are disabled
  if not v_allow_live then
    return jsonb_build_object('state', 'DENIED', 'reason', 'LIVE_EXECUTION_DISABLED');
  end if;

  -- 4. Lock the single enabled allowance row FOR UPDATE
  select * into v_allowance
    from public.aire_chartmetric_allowance
   where enabled = true
   for update;
  if not found then
    return jsonb_build_object('state', 'DENIED', 'reason', 'ALLOWANCE_INACTIVE');
  end if;

  if now() < v_allowance.valid_from or now() >= v_allowance.valid_until then
    return jsonb_build_object('state', 'DENIED', 'reason', 'ALLOWANCE_EXPIRED');
  end if;

  if v_allowance.credits_consumed + v_allowance.credits_reserved + v_credits > v_allowance.max_credits then
    return jsonb_build_object('state', 'DENIED', 'reason', 'CREDITS_EXHAUSTED');
  end if;

  if exists (
    select 1
      from public.aire_chartmetric_credit_ledger
     where isolation_scope = v_scope
       and cache_key_sha256 = v_cache_key
       and state = 'RESERVED'
  ) then
    return jsonb_build_object('state', 'DENIED', 'reason', 'IN_FLIGHT_DUPLICATE');
  end if;

  insert into public.aire_chartmetric_credit_ledger (
    allowance_id, idempotency_key, cache_key_sha256, isolation_scope,
    originating_product, tenant_scope_id, intended_use, operation,
    state, credits_reserved
  ) values (
    v_allowance.allowance_id, v_idem, v_cache_key, v_scope,
    v_product, v_tenant, v_use, v_op,
    'RESERVED', v_credits
  )
  returning reservation_id into v_res_id;

  update public.aire_chartmetric_allowance
     set credits_reserved = credits_reserved + v_credits,
         updated_at = now()
   where allowance_id = v_allowance.allowance_id;

  return jsonb_build_object(
    'state', 'RESERVED',
    'reservationId', v_res_id,
    'allowanceId', v_allowance.allowance_id,
    'creditsReserved', v_credits,
    'costPerCreditMicroUsd', v_allowance.cost_per_credit_micro_usd
  );
end;
$$;

create or replace function public.settle_aire_chartmetric_request(p_settlement jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_res_id uuid := (p_settlement->>'reservationId')::uuid;
  v_outcome text := p_settlement->>'outcome';
  v_charged integer := coalesce((p_settlement->>'creditsCharged')::integer, 0);
  v_cost integer := coalesce((p_settlement->>'costMicroUsd')::integer, 0);
  v_rl integer := case when p_settlement->>'rateLimitRemaining' is not null then (p_settlement->>'rateLimitRemaining')::integer else null end;
  v_err text := nullif(p_settlement->>'errorCode', '');
  v_cache jsonb := p_settlement->'cacheEntry';
  v_row public.aire_chartmetric_credit_ledger;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;

  if v_outcome not in ('CONSUMED', 'FAILED', 'RELEASED') or v_charged < 0 or v_cost < 0 then
    raise exception 'CHARTMETRIC_SETTLEMENT_INVALID';
  end if;

  select * into v_row
    from public.aire_chartmetric_credit_ledger
   where reservation_id = v_res_id
   for update;
  if not found or v_row.state <> 'RESERVED' then
    raise exception 'CHARTMETRIC_RESERVATION_NOT_ACTIVE';
  end if;

  if v_charged > v_row.credits_reserved then
    raise exception 'CHARTMETRIC_CHARGED_EXCEEDS_RESERVED';
  end if;

  if v_row.allowance_id is not null then
    update public.aire_chartmetric_allowance
       set credits_reserved = greatest(0, credits_reserved - v_row.credits_reserved),
           credits_consumed = credits_consumed + v_charged,
           updated_at = now()
     where allowance_id = v_row.allowance_id;
  end if;

  update public.aire_chartmetric_credit_ledger
     set state = v_outcome,
         credits_charged = v_charged,
         cost_micro_usd = v_cost,
         rate_limit_remaining = v_rl,
         error_code = v_err,
         settled_at = now()
   where reservation_id = v_res_id;

  if v_outcome = 'CONSUMED' and v_cache is not null and jsonb_typeof(v_cache) = 'object' then
    insert into public.aire_chartmetric_cache (
      isolation_scope, cache_key_sha256, operation, payload, rights_metadata,
      originating_product, tenant_scope_id, credits_charged, observed_at, expires_at
    ) values (
      v_cache->>'isolationScope',
      v_cache->>'cacheKeySha256',
      v_cache->>'operation',
      v_cache->'payload',
      v_cache->'rights',
      v_cache->>'originatingProduct',
      nullif(v_cache->>'tenantScopeId', ''),
      coalesce((v_cache->>'creditsCharged')::integer, v_charged),
      coalesce((v_cache->>'observedAt')::timestamptz, now()),
      coalesce((v_cache->>'expiresAt')::timestamptz, now() + interval '7 days')
    )
    on conflict (isolation_scope, cache_key_sha256)
    do update set
      payload = excluded.payload,
      rights_metadata = excluded.rights_metadata,
      originating_product = excluded.originating_product,
      credits_charged = excluded.credits_charged,
      observed_at = excluded.observed_at,
      expires_at = excluded.expires_at;
  end if;

  return jsonb_build_object('state', 'SETTLED', 'reservationId', v_res_id, 'outcome', v_outcome);
end;
$$;

create or replace function public.read_aire_chartmetric_budget_status()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_allowance public.aire_chartmetric_allowance;
  v_shared_entries integer;
  v_private_entries integer;
  v_hits integer;
  v_total_sched integer;
  v_enabled_sched integer;
  v_due_sched integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'CHARTMETRIC_SERVICE_ROLE_REQUIRED';
  end if;

  select * into v_allowance
    from public.aire_chartmetric_allowance
   order by enabled desc, updated_at desc
   limit 1;

  select
    count(*) filter (where isolation_scope = 'SHARED_INTERNAL' and expires_at > now())::integer,
    count(*) filter (where isolation_scope <> 'SHARED_INTERNAL' and expires_at > now())::integer,
    coalesce(sum(hit_count), 0)::integer
    into v_shared_entries, v_private_entries, v_hits
    from public.aire_chartmetric_cache;

  select
    count(*)::integer,
    count(*) filter (where enabled)::integer,
    count(*) filter (where enabled and next_due_at <= now())::integer
    into v_total_sched, v_enabled_sched, v_due_sched
    from public.aire_chartmetric_refresh_schedule;

  return jsonb_build_object(
    'allowance', jsonb_build_object(
      'allowanceId', v_allowance.allowance_id,
      'enabled', coalesce(v_allowance.enabled, false),
      'maxCredits', coalesce(v_allowance.max_credits, 0),
      'creditsConsumed', coalesce(v_allowance.credits_consumed, 0),
      'creditsReserved', coalesce(v_allowance.credits_reserved, 0),
      'creditsRemaining', greatest(0, coalesce(v_allowance.max_credits, 0) - (coalesce(v_allowance.credits_consumed, 0) + coalesce(v_allowance.credits_reserved, 0))),
      'costPerCreditMicroUsd', coalesce(v_allowance.cost_per_credit_micro_usd, 10000),
      'validFrom', v_allowance.valid_from,
      'validUntil', v_allowance.valid_until
    ),
    'cache', jsonb_build_object(
      'activeSharedEntries', coalesce(v_shared_entries, 0),
      'activePrivateTenantEntries', coalesce(v_private_entries, 0),
      'totalCacheHits', coalesce(v_hits, 0)
    ),
    'schedules', jsonb_build_object(
      'totalSchedules', coalesce(v_total_sched, 0),
      'enabledSchedules', coalesce(v_enabled_sched, 0),
      'dueNow', coalesce(v_due_sched, 0)
    )
  );
end;
$$;

revoke all on function public.reserve_aire_chartmetric_request(jsonb),
  public.settle_aire_chartmetric_request(jsonb),
  public.read_aire_chartmetric_budget_status() from public, anon, authenticated;

grant execute on function public.reserve_aire_chartmetric_request(jsonb),
  public.settle_aire_chartmetric_request(jsonb),
  public.read_aire_chartmetric_budget_status() to service_role;
