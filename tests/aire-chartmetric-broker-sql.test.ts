import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const MIGRATION_SQL = readFileSync(
  "supabase/migrations/20261202180000_aire_shared_chartmetric_broker.sql",
  "utf8",
);
const REPLAY_BINDING_SQL = readFileSync(
  "supabase/migrations/20261204090000_aire_chartmetric_replay_scope_binding.sql",
  "utf8",
);

async function createBrokerTestDb() {
  const db = new PGlite();
  await db.exec(`
    do $$ begin
      if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
      if not exists (select from pg_roles where rolname = 'service_role') then create role service_role; end if;
    end $$;
    create schema if not exists auth;
    create or replace function auth.role() returns text language sql as $$
      select current_setting('request.jwt.claim.role', true)
    $$;
  `);
  await db.exec(MIGRATION_SQL);
  await db.exec(`begin; ${REPLAY_BINDING_SQL}; commit;`);
  return db;
}

test("SQL migration enforces service_role RLS, atomic credit cap, shared cache reuse, and private ACP tenant isolation", async () => {
  const db = await createBrokerTestDb();
  try {
    const cacheHash = "a".repeat(64);
    const baseReq = {
      idempotencyKey: randomUUID(),
      cacheKeySha256: cacheHash,
      isolationScope: "SHARED_INTERNAL",
      originatingProduct: "prestige_nexus",
      tenantScopeId: null,
      intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
      operation: "ARTIST_CM_STATS",
      creditsRequested: 1,
      maxAgeHours: 168,
      allowReserveLive: true,
    };

    // 1. Non-service_role caller rejected by SECURITY DEFINER guard
    await assert.rejects(
      db.query("select public.reserve_aire_chartmetric_request($1::jsonb)", [JSON.stringify(baseReq)]),
      /CHARTMETRIC_SERVICE_ROLE_REQUIRED/,
    );
    await assert.rejects(
      db.query("select public.read_aire_chartmetric_budget_status()"),
      /CHARTMETRIC_SERVICE_ROLE_REQUIRED/,
    );

    // 2. Elevate to service_role; without an enabled allowance, fails closed with ALLOWANCE_INACTIVE
    await db.query("select set_config('request.jwt.claim.role', 'service_role', false)");
    const inactive = await db.query<{ r: Record<string, unknown> }>(
      "select public.reserve_aire_chartmetric_request($1::jsonb) as r",
      [JSON.stringify(baseReq)],
    );
    assert.equal(inactive.rows[0]?.r.state, "DENIED");
    assert.equal(inactive.rows[0]?.r.reason, "ALLOWANCE_INACTIVE");

    // 3. Insert an explicitly capped 1-credit allowance
    await db.query(`
      insert into public.aire_chartmetric_allowance (allowance_id, enabled, max_credits, cost_per_credit_micro_usd, valid_from, valid_until, updated_by)
      values ('test-cap-1', true, 1, 10000, now() - interval '1 hour', now() + interval '30 days', 'owner-test')
    `);

    // 4. First reservation succeeds and reserves the 1 credit
    const reserved = await db.query<{ r: Record<string, unknown> }>(
      "select public.reserve_aire_chartmetric_request($1::jsonb) as r",
      [JSON.stringify(baseReq)],
    );
    assert.equal(reserved.rows[0]?.r.state, "RESERVED");
    const reservationId = String(reserved.rows[0]?.r.reservationId);

    // 5. Settle CONSUMED + write SHARED_INTERNAL cache
    await db.query("select public.settle_aire_chartmetric_request($1::jsonb)", [
      JSON.stringify({
        reservationId,
        outcome: "CONSUMED",
        creditsCharged: 1,
        costMicroUsd: 10000,
        rateLimitRemaining: 99,
        cacheEntry: {
          isolationScope: "SHARED_INTERNAL",
          cacheKeySha256: cacheHash,
          operation: "ARTIST_CM_STATS",
          payload: { obj: { sp_monthly_listeners: 9876 } },
          rights: { licenceClass: "STRICT_INTERNAL_DERIVED_OUTPUTS_ONLY_2026_11_05" },
          originatingProduct: "prestige_nexus",
          tenantScopeId: null,
          creditsCharged: 1,
          observedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        },
      }),
    ]);

    // 6. Prestige Intelligence hits the SHARED_INTERNAL cache at 0 credits even though allowance is now 0 remaining!
    const piCached = await db.query<{ r: Record<string, unknown> }>(
      "select public.reserve_aire_chartmetric_request($1::jsonb) as r",
      [
        JSON.stringify({
          ...baseReq,
          idempotencyKey: randomUUID(),
          originatingProduct: "prestige_intelligence",
          intendedUse: "DERIVED_OUTPUT_INPUT",
          allowReserveLive: false,
        }),
      ],
    );
    assert.equal(piCached.rows[0]?.r.state, "CACHED");

    // 7. Private ACP tenant CANNOT read SHARED_INTERNAL cache and is denied by CREDITS_EXHAUSTED (0 remaining)
    const acpIsolated = await db.query<{ r: Record<string, unknown> }>(
      "select public.reserve_aire_chartmetric_request($1::jsonb) as r",
      [
        JSON.stringify({
          ...baseReq,
          idempotencyKey: randomUUID(),
          originatingProduct: "artist_career_platform",
          tenantScopeId: "andy-cortes",
          isolationScope: "PRIVATE_TENANT:artist_career_platform:andy-cortes",
          intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
          allowReserveLive: true,
        }),
      ],
    );
    assert.equal(acpIsolated.rows[0]?.r.state, "DENIED");
    assert.equal(acpIsolated.rows[0]?.r.reason, "CREDITS_EXHAUSTED");

    // 8. Aggregate status RPC reports exact consumed/remaining/cache-hit metrics
    const status = await db.query<{ s: Record<string, any> }>(
      "select public.read_aire_chartmetric_budget_status() as s",
    );
    assert.equal(status.rows[0]?.s.allowance.creditsConsumed, 1);
    assert.equal(status.rows[0]?.s.allowance.creditsRemaining, 0);
    assert.equal(status.rows[0]?.s.cache.activeSharedEntries, 1);
    assert.equal(status.rows[0]?.s.cache.activePrivateTenantEntries, 0);
    assert.equal(status.rows[0]?.s.cache.totalCacheHits, 1);

    // 9. Verify anon role has zero table access
    await db.exec("set role anon");
    await assert.rejects(db.query("select * from public.aire_chartmetric_cache"), /permission denied/);
    await assert.rejects(db.query("select * from public.aire_chartmetric_credit_ledger"), /permission denied/);
    await db.exec("reset role");
  } finally {
    await db.close();
  }
});

test("SQL replay binding: an idempotency key replays only its original product, tenant, scope, use, operation and cache key", async () => {
  const db = await createBrokerTestDb();
  try {
    await db.query("select set_config('request.jwt.claim.role', 'service_role', false)");
    await db.query(`
      insert into public.aire_chartmetric_allowance (allowance_id, enabled, max_credits, cost_per_credit_micro_usd, valid_from, valid_until, updated_by)
      values ('test-replay', true, 5, 10000, now() - interval '1 hour', now() + interval '30 days', 'owner-test')
    `);
    const key = randomUUID();
    const privateHash = "b".repeat(64);
    const original = {
      idempotencyKey: key,
      cacheKeySha256: privateHash,
      isolationScope: "PRIVATE_TENANT:artist_career_platform:tenant-a",
      originatingProduct: "artist_career_platform",
      tenantScopeId: "tenant-a",
      intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE",
      operation: "ARTIST_CM_STATS",
      creditsRequested: 1,
      maxAgeHours: 168,
      allowReserveLive: true,
    };
    const reserve = async (req: Record<string, unknown>) =>
      (await db.query<{ r: Record<string, any> }>("select public.reserve_aire_chartmetric_request($1::jsonb) as r", [JSON.stringify(req)])).rows[0]!.r;

    const reserved = await reserve(original);
    assert.equal(reserved.state, "RESERVED");
    await db.query("select public.settle_aire_chartmetric_request($1::jsonb)", [
      JSON.stringify({
        reservationId: reserved.reservationId,
        outcome: "CONSUMED",
        creditsCharged: 1,
        costMicroUsd: 10000,
        cacheEntry: {
          isolationScope: original.isolationScope,
          cacheKeySha256: privateHash,
          operation: "ARTIST_CM_STATS",
          payload: { obj: { private_marker: "tenant-a-only" } },
          rights: { licenceClass: "STRICT_INTERNAL_DERIVED_OUTPUTS_ONLY_2026_11_05" },
          originatingProduct: "artist_career_platform",
          tenantScopeId: "tenant-a",
          creditsCharged: 1,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      }),
    ]);

    // The exact original request replays its own payload.
    const replay = await reserve(original);
    assert.equal(replay.state, "REPLAYED");
    assert.equal(replay.entry.payload.obj.private_marker, "tenant-a-only");

    // Every scope variation reusing the key is denied without a payload.
    const variations: Array<Record<string, unknown>> = [
      { tenantScopeId: "tenant-b", isolationScope: "PRIVATE_TENANT:artist_career_platform:tenant-b" },
      { tenantScopeId: "tenant-b" },
      { originatingProduct: "prestige_intelligence", tenantScopeId: null, isolationScope: "SHARED_INTERNAL", intendedUse: "DERIVED_OUTPUT_INPUT" },
      { cacheKeySha256: "c".repeat(64) },
      { intendedUse: "INTERNAL_RESEARCH_ANALYSIS" },
      { operation: "ARTIST_PROFILE" },
    ];
    for (const variation of variations) {
      const denied = await reserve({ ...original, ...variation });
      assert.equal(denied.state, "DENIED", JSON.stringify(variation));
      assert.equal(denied.reason, "IDEMPOTENCY_KEY_REUSED", JSON.stringify(variation));
      assert.equal(denied.entry, undefined);
    }

    // Denied reuse reserved no credit and wrote no ledger row.
    const ledger = await db.query<{ n: number }>("select count(*)::int as n from public.aire_chartmetric_credit_ledger");
    assert.equal(ledger.rows[0]?.n, 1);
    const allowance = await db.query<{ c: number; r: number }>(
      "select credits_consumed as c, credits_reserved as r from public.aire_chartmetric_allowance where allowance_id = 'test-replay'",
    );
    assert.deepEqual(allowance.rows[0], { c: 1, r: 0 });
  } finally {
    await db.close();
  }
});
