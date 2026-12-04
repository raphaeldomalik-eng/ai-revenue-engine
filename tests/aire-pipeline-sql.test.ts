import test from "node:test";
import assert from "node:assert/strict";
import { createPreviewDatabase, asMember, operatorId, viewerId } from "../scripts/lead-preview/database.ts";
import type { PGlite } from "@electric-sql/pglite";

const adminId = "12300000-0000-4000-8000-000000000003";

async function db() {
  const database = await createPreviewDatabase();
  await database.exec(`insert into auth.users(id,email) values ('${adminId}','admin@aire-123.invalid');
    insert into revenue_members(user_id,member_role) values ('${adminId}','admin');`);
  return database;
}
async function asService(database: PGlite) {
  await database.query("select set_config('app.preview_role','service_role',false), set_config('app.preview_user','',false)");
}
async function rpc<T = any>(database: PGlite, sql: string, params: unknown[] = []): Promise<T> {
  return (await database.query<{ r: T }>(sql, params)).rows[0]!.r;
}
function work(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: `work-${Math.random().toString(36).slice(2, 12)}`,
    purpose: "SOURCE_DISCOVERY", originatingProduct: "ai_revenue_engine", subjectEntityType: "VENUE",
    subjectKey: "domain:venue.example", subjectLabel: "Example Venue", providerAllowances: ["PUBLIC_WEB"],
    originKey: "venue.example", requestBudget: 10, payload: { verifiedSourceUrl: "https://venue.example/" },
    ...overrides,
  };
}
const submit = (database: PGlite, body: Record<string, unknown>) => rpc(database, "select public.aire_pipeline_submit_work($1::jsonb) r", [JSON.stringify(body)]);
const claim = async (database: PGlite, worker = "worker-a", batch = 5, lease = 60) => (await database.query<any>("select * from public.aire_pipeline_claim_work($1,$2,$3)", [worker, batch, lease])).rows;
const complete = (database: PGlite, id: string, worker: string, outcome: Record<string, unknown>) => rpc(database, "select public.aire_pipeline_complete_work($1,$2,$3::jsonb) r", [id, worker, JSON.stringify(outcome)]);

test("pipeline RPCs fail closed for anonymous, viewer and non-service callers", async () => {
  const database = await db();
  await assert.rejects(submit(database, work()), /AIRE_PIPELINE_WRITER_REQUIRED/);
  await assert.rejects(claim(database), /AIRE_PIPELINE_SERVICE_ROLE_REQUIRED/);
  await assert.rejects(asMember(database, viewerId, (tx) => tx.query("select public.aire_pipeline_submit_work($1::jsonb)", [JSON.stringify(work())])), /AIRE_PIPELINE_WRITER_REQUIRED/);
  await assert.rejects(asMember(database, operatorId, (tx) => tx.query("select * from public.aire_pipeline_claim_work('w-op',1,60)")), /permission denied|AIRE_PIPELINE_SERVICE_ROLE_REQUIRED/);
  await assert.rejects(asMember(database, viewerId, (tx) => tx.query("select * from public.aire_pipeline_work_item")), /permission denied/);
  // Viewers may see the overview but not change controls.
  const overview = await asMember(database, viewerId, async (tx) => (await tx.query<any>("select public.aire_pipeline_operator_overview() r")).rows[0].r);
  assert.equal(overview.control.paused, true, "the pipeline starts paused");
  assert.equal(overview.control.paidProvidersEnabled, false);
  await assert.rejects(asMember(database, viewerId, (tx) => tx.query("select public.aire_pipeline_operator_action('PAUSE',null,'viewer attempt')")), /AIRE_PIPELINE_OPERATOR_REQUIRED/);
  // Paid providers cannot be switched on without a reviewed migration.
  await assert.rejects(database.query("update aire_pipeline_control set paid_providers_enabled = true"), /aire_pipeline_paid_providers_disabled/);
});

test("submission is idempotent, deduplicates active and fresh work, and holds paid or inactive purposes", async () => {
  const database = await db();
  await asService(database);
  const first = await submit(database, work({ idempotencyKey: "same-key-001" }));
  assert.equal(first.outcome, "CREATED");
  assert.equal((await submit(database, work({ idempotencyKey: "same-key-001" }))).outcome, "REPLAYED");
  const dup = await submit(database, work());
  assert.equal(dup.outcome, "DUPLICATE_ACTIVE");
  assert.equal(dup.workId, first.workId);

  const paid = await submit(database, work({ purpose: "WEBSITE_RESOLUTION", subjectKey: "name:venue:x:any", providerAllowances: ["GOOGLE_PLACES"], payload: {} }));
  assert.deepEqual([paid.state, paid.holdReason], ["HELD", "PAID_PROVIDER_DISABLED"]);
  const registry = await submit(database, work({ purpose: "LEGAL_IDENTITY_RESEARCH", subjectKey: "ext:ch:1", providerAllowances: ["COMPANIES_HOUSE"], payload: {} }));
  assert.equal(registry.holdReason, "PROVIDER_NOT_ACTIVATED");
  const review = await submit(database, work({ purpose: "IDENTITY_REVIEW", subjectKey: "domain:ambiguous.example", providerAllowances: [], payload: {} }));
  assert.equal(review.holdReason, "HUMAN_REVIEW_REQUIRED");
  const noSource = await submit(database, work({ subjectKey: "domain:nosource.example", payload: {} }));
  assert.equal(noSource.holdReason, "VERIFIED_SOURCE_REQUIRED");

  // A fresh successful result blocks re-crawling the same subject within its freshness window.
  await database.exec("update aire_pipeline_control set paused = false");
  const [leased] = await claim(database);
  assert.equal(leased.id, first.workId);
  await complete(database, leased.id, "worker-a", { kind: "SUCCEEDED", resultRef: "nexus_executor_results:x", usage: { requests: 4, pages: 2, bytes: 1000 } });
  const fresh = await submit(database, work());
  assert.equal(fresh.outcome, "FRESH_RESULT_EXISTS");
});

test("claims honour pause, kill switch, concurrency, per-origin politeness and lease expiry", async () => {
  const database = await db();
  await asService(database);
  for (let index = 0; index < 3; index += 1) await submit(database, work({ subjectKey: `domain:a${index}.example`, originKey: "shared.example" }));
  await submit(database, work({ subjectKey: "domain:b.example", originKey: "other.example" }));
  assert.equal((await claim(database)).length, 0, "paused pipeline claims nothing");

  await database.exec("update aire_pipeline_control set paused = false, max_active_leases = 4, per_origin_active_leases = 1");
  const firstBatch = await claim(database, "worker-a", 5, 30);
  assert.deepEqual(firstBatch.map((row: any) => row.origin_key).sort(), ["other.example", "shared.example"], "one lease per origin");
  assert.equal((await claim(database, "worker-b")).length, 0, "the shared origin stays busy while leased");

  await database.exec("update aire_pipeline_control set kill_switch = true");
  await database.exec("update aire_pipeline_work_item set lease_expires_at = now() - interval '1 second' where state = 'LEASED'");
  assert.equal((await claim(database, "worker-b")).length, 0, "kill switch stops all claims");
  await database.exec("update aire_pipeline_control set kill_switch = false");

  // Expired leases are reclaimed by another worker; the old owner can no longer complete.
  const reclaimed = await claim(database, "worker-b", 5, 30);
  assert.ok(reclaimed.some((row: any) => row.id === firstBatch[0].id));
  const events = (await database.query<any>("select event from aire_pipeline_work_event where work_item_id = $1 order by id", [firstBatch[0].id])).rows.map((row) => row.event);
  assert.ok(events.includes("LEASE_RECLAIMED"));
  await assert.rejects(complete(database, firstBatch[0].id, "worker-a", { kind: "SUCCEEDED", usage: {} }), /AIRE_PIPELINE_LEASE_LOST/);
  await assert.rejects(database.query("select public.aire_pipeline_checkpoint_work($1,'worker-a','{}'::jsonb,30)", [firstBatch[0].id]), /AIRE_PIPELINE_LEASE_LOST/);
  const until = await rpc(database, "select public.aire_pipeline_checkpoint_work($1,'worker-b','{\"stage\":\"x\"}'::jsonb,30) r", [firstBatch[0].id]);
  assert.ok(until);
});

test("retries back off exponentially, then dead-letter; operators can requeue dead work", async () => {
  const database = await db();
  await asService(database);
  const created = await submit(database, work({ maxAttempts: 2 }));
  await database.exec("update aire_pipeline_control set paused = false");
  const [first] = await claim(database);
  const retry = await complete(database, first.id, "worker-a", { kind: "RETRY", errorCode: "SOURCE_FAILED_RETRYABLE", error: "timeout", usage: { requests: 1 } });
  assert.equal(retry.state, "QUEUED");
  const delay = Date.parse(retry.availableAt) - Date.now();
  assert.ok(delay > 20_000 && delay <= 31_000, `first backoff is about 30s, got ${delay}`);
  assert.equal((await claim(database)).length, 0, "not claimable before backoff");
  await database.exec("update aire_pipeline_work_item set available_at = now()");
  const [second] = await claim(database);
  assert.equal(second.attempt_count, 2);
  const dead = await complete(database, second.id, "worker-a", { kind: "RETRY", errorCode: "SOURCE_FAILED_RETRYABLE", error: "timeout", usage: {} });
  assert.equal(dead.state, "DEAD");

  await assert.rejects(asMember(database, operatorId, (tx) => tx.query("select public.aire_pipeline_operator_action('REQUEUE',$1,'operator retry')", [created.workId])), /AIRE_PIPELINE_ADMIN_REQUIRED/);
  await asMember(database, adminId, (tx) => tx.query("select public.aire_pipeline_operator_action('REQUEUE',$1,'Source back online after outage')", [created.workId]));
  await asService(database);
  const row = (await database.query<any>("select state, attempt_count from aire_pipeline_work_item where id = $1", [created.workId])).rows[0];
  assert.deepEqual([row.state, row.attempt_count], ["QUEUED", 0]);

  // Paid-provider holds cannot be requeued while paid providers are disabled.
  const paid = await submit(database, work({ purpose: "WEBSITE_RESOLUTION", subjectKey: "name:venue:paid:any", providerAllowances: ["GOOGLE_PLACES"], payload: {} }));
  await assert.rejects(asMember(database, adminId, (tx) => tx.query("select public.aire_pipeline_operator_action('REQUEUE',$1,'try paid anyway')", [paid.workId])), /AIRE_PIPELINE_REQUEUE_NOT_PERMITTED/);
});

test("expansion budgets bound depth, spawn, requests and usage; exhaustion stops rather than fails", async () => {
  const database = await db();
  await asService(database);
  const root = await submit(database, work({
    requestBudget: 10,
    expansion: { marketScope: "GB", allowedEntityTypes: ["VENUE", "CREATIVE_ENTITY"], maxDepth: 1, maxSpawned: 2, maxRequests: 25, maxPages: 100, maxBytes: 1_000_000 },
  }));
  const budgetId = root.expansionBudgetId;
  const child = (key: string, overrides: Record<string, unknown> = {}) => submit(database, work({ subjectKey: key, originKey: key.slice(7), expansionBudgetId: budgetId, depth: 1, parentWorkId: root.workId, ...overrides }));
  assert.equal((await child("domain:c1.example")).outcome, "CREATED");
  assert.equal((await child("domain:deep.example", { depth: 2 })).stopReason, "EXPANSION_DEPTH_LIMIT");
  assert.equal((await child("domain:org.example", { subjectEntityType: "ORGANISATION" })).stopReason, "EXPANSION_ENTITY_TYPE_NOT_ALLOWED");
  assert.equal((await child("domain:paid.example", { providerAllowances: ["GOOGLE_PLACES"] })).stopReason, "EXPANSION_PROVIDER_NOT_ALLOWED");
  assert.equal((await child("domain:c2.example")).outcome, "CREATED");
  assert.equal((await child("domain:c3.example")).stopReason, "EXPANSION_SPAWN_LIMIT");

  // Request reservation: root (10) + c1 (10) fit in 25; c2 would exceed and is stopped at claim.
  await database.exec("update aire_pipeline_control set paused = false, per_origin_active_leases = 4, max_active_leases = 10");
  const leased = await claim(database, "worker-a", 10, 60);
  assert.equal(leased.length, 2);
  const stopped = (await database.query<any>("select stop_reason from aire_pipeline_work_item where subject_key = 'domain:c2.example'")).rows[0];
  assert.equal(stopped.stop_reason, "EXPANSION_REQUEST_BUDGET_EXHAUSTED");

  // Usage above the reservation is capped; the budget becomes exhausted, never negative.
  for (const row of leased) await complete(database, row.id, "worker-a", { kind: "SUCCEEDED", usage: { requests: 50, pages: 3, bytes: 10_000 } });
  const budget = (await database.query<any>("select state, requests_used, requests_reserved, pages_used, spawned_count from aire_pipeline_expansion_budget where id = $1", [budgetId])).rows[0];
  assert.deepEqual([budget.requests_used, budget.requests_reserved, budget.pages_used, budget.spawned_count], [20, 0, 6, 2]);
  assert.equal((await child("domain:late.example")).stopReason, "EXPANSION_SPAWN_LIMIT");
});

test("operator visibility and controls are member-scoped and audited", async () => {
  const database = await db();
  await asService(database);
  await submit(database, work());
  await submit(database, work({ purpose: "WEBSITE_RESOLUTION", subjectKey: "name:venue:held:any", providerAllowances: ["GOOGLE_PLACES"], payload: {} }));
  await asMember(database, operatorId, (tx) => tx.query("select public.aire_pipeline_operator_action('KILL',null,'Stop everything while investigating')"));
  await assert.rejects(asMember(database, operatorId, (tx) => tx.query("select public.aire_pipeline_operator_action('RESUME',null,'operator resume')")), /AIRE_PIPELINE_ADMIN_REQUIRED/);
  await assert.rejects(asMember(database, adminId, (tx) => tx.query("select public.aire_pipeline_operator_action('RESUME',null,'Resume with kill on')")), /AIRE_PIPELINE_KILL_SWITCH_ACTIVE/);
  await asMember(database, adminId, (tx) => tx.query("select public.aire_pipeline_operator_action('CLEAR_KILL',null,'Investigation complete')"));
  await asMember(database, adminId, (tx) => tx.query("select public.aire_pipeline_operator_action('RESUME',null,'Resume deterministic crawling')"));
  const overview = await asMember(database, viewerId, async (tx) => (await tx.query<any>("select public.aire_pipeline_operator_overview() r")).rows[0].r);
  assert.equal(overview.control.paused, false);
  assert.equal(overview.control.killSwitch, false);
  assert.equal(overview.states.QUEUED, 1);
  assert.equal(overview.held[0].holdReason, "PAID_PROVIDER_DISABLED");
  assert.ok(overview.events.some((event: any) => event.event === "CONTROL_KILL" && event.actor === "member"), "actors are shown without user IDs");
});

test("member directory serves Auth display names to active members only", async () => {
  const database = await db();
  await assert.rejects(database.query("select * from public.revenue_member_directory()"), /REVENUE_MEMBER_REQUIRED/);
  const rows = await asMember(database, viewerId, async (tx) => (await tx.query<any>("select * from public.revenue_member_directory()")).rows);
  const names = Object.fromEntries(rows.map((row: any) => [row.user_id, row.display_name]));
  assert.equal(names[operatorId], "Alex · synthetic owner", "name metadata wins");
  assert.equal(names[viewerId], "reviewer@aire-123.invalid", "email is the fallback");
  await database.exec(`update revenue_members set active = false where user_id = '${viewerId}'`);
  await assert.rejects(asMember(database, viewerId, (tx) => tx.query("select * from public.revenue_member_directory()")), /REVENUE_MEMBER_REQUIRED/);
});
