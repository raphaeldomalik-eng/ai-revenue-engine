-- AIRE Shared Chartmetric Broker: bind idempotent replay to the original request scope.
--
-- Corrects the reviewed broker (`aire_shared_chartmetric_broker`, ledger version 20261203052721):
-- the replay branch previously loaded the prior reservation's scope and returned its cached payload
-- without verifying that the current request matches the request that first claimed the key.
-- A replay is now honoured only when isolation scope, cache key, originating product, tenant,
-- intended use and operation all match the original ledger row. Any mismatch is denied with
-- IDEMPOTENCY_KEY_REUSED before any cache read, payload return, credit reservation or provider call.
--
-- Forward-only, idempotent, no data change. Grants, RLS and the other RPCs are unchanged.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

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

  -- 1. Idempotency replay, bound to the exact original request scope
  select * into v_prior
    from public.aire_chartmetric_credit_ledger
   where idempotency_key = v_idem;
  if found then
    if v_prior.isolation_scope is distinct from v_scope
       or v_prior.cache_key_sha256 is distinct from v_cache_key
       or v_prior.originating_product is distinct from v_product
       or v_prior.tenant_scope_id is distinct from v_tenant
       or v_prior.intended_use is distinct from v_use
       or v_prior.operation is distinct from v_op then
      return jsonb_build_object('state', 'DENIED', 'reason', 'IDEMPOTENCY_KEY_REUSED');
    end if;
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

  -- 3. Fail closed when live execution switch, consumer permission or credentials are disabled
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

revoke all on function public.reserve_aire_chartmetric_request(jsonb) from public, anon, authenticated;
grant execute on function public.reserve_aire_chartmetric_request(jsonb) to service_role;
