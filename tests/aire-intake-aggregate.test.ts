// Signed, read-only intake counts for Prestige Intelligence, and attribution carried onto opportunities.
import test from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { asMember, asService, createPreviewDatabase, operatorId } from "../scripts/lead-preview/database.ts";
import {
  INTAKE_AGGREGATE_REQUEST, INTAKE_AGGREGATE_RESPONSE, handleIntakeAggregateRequest, loadIntakeAggregatePrincipal,
} from "../src/incoming-leads/intelligence-aggregate.ts";
import { buildNexusEnvelope } from "../src/nexus/transport.ts";
import { sqlRpc } from "../src/pipeline/store.ts";

const PI_SECRET = "pi-intake-aggregate-secret-0123456789abcdef";
const NOW = Date.parse("2026-12-09T12:00:00.000Z");

async function ingest(db: PGlite, n: number, extra: Record<string, unknown>) {
  return asService(db, async (tx) => (await tx.query<{ submission_id: string; lead_id: string }>(
    "select * from ingest_event_suite_incoming_submission($1::jsonb)",
    [JSON.stringify({
      sourceSystem: "event_suite", sourceRecordId: `agg-fixture-${n}`, schemaVersion: "event-suite.incoming-lead.v1", productCode: "event-suite",
      sourceCategory: "RESOURCE_DOWNLOAD", submittedEmail: `person${n}@aggregate.invalid`, contactName: `Synthetic person ${n}`,
      organisationName: `Synthetic organisation ${n}`, countryCode: "GB", environment: "PRODUCTION",
      occurredAt: "2026-12-01T10:00:00.000Z", originalPayload: { fixture: true, organisationConfidence: "HIGH" }, ...extra,
    })])).rows[0]);
}

async function fixture() {
  const db = await createPreviewDatabase();
  await ingest(db, 1, { resourceIdentifier: "venue-checklist", firstTouchAttribution: { source: "LinkedIn", medium: "social", campaign: "Winter-Venues", referralCode: "REF-ALEX-1" } });
  await ingest(db, 2, { resourceIdentifier: "venue-checklist", firstTouchAttribution: { source: "linkedin", campaign: "Jo Bloggs" } });
  await ingest(db, 3, { resourceIdentifier: "ticketing-guide", firstTouchAttribution: { source: "newsletter-jo@example.com", campaign: "07700900123" } });
  await ingest(db, 4, { resourceIdentifier: "ticketing-guide", occurredAt: "2026-10-01T10:00:00.000Z" });
  const demo = await ingest(db, 5, {
    sourceCategory: "DEMO_REQUEST", resourceIdentifier: null, occurredAt: "2026-12-02T10:00:00.000Z",
    firstTouchAttribution: { source: "google", medium: "cpc", campaign: "brand", referralCode: "LINK-42" },
    currentTouchAttribution: { source: "email", medium: "newsletter", campaign: "december" },
  });
  // Leads are created at the wall clock; pin them inside the fixed test range so the test is date-independent.
  await db.query("update incoming_leads set created_at = '2026-12-03T10:00:00Z'");
  return { db, demo, rpc: sqlRpc((sql, params) => db.query(sql, params) as any) };
}

const signed = (payload: Record<string, unknown>, key = PI_SECRET, at = NOW) => {
  const { body, timestamp, signature } = buildNexusEnvelope(payload, key, String(Math.floor(at / 1000)));
  return new Request("https://aire.test/api/integrations/intelligence/intake-aggregate", {
    method: "POST", body, headers: { "content-type": "application/json", "x-nexus-timestamp": timestamp, "x-nexus-signature": signature },
  });
};
const ask = (extra: Record<string, unknown> = {}) => ({
  contractVersion: INTAKE_AGGREGATE_REQUEST, requestId: "pi-1", originatingProduct: "prestige_intelligence", dataScope: "AGGREGATE_ONLY",
  from: "2026-11-09", to: "2026-12-09", granularity: "week", ...extra,
});

test("principal: own secret only, fails closed on reuse of shared or Chartmetric secrets", () => {
  assert.equal(loadIntakeAggregatePrincipal({}).ok, false);
  assert.equal(loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: "short" }).ok, false);
  assert.equal(loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET, NEXUS_HMAC_SECRET: PI_SECRET }).ok, false);
  assert.equal(loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET, AIRE_CHARTMETRIC_PI_HMAC_SECRET: PI_SECRET }).ok, false);
  assert.equal(loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET, NEXUS_HMAC_SECRET: "other-secret" }).ok, true);
});

test("signed intake aggregate: gated, authenticated, scoped, counts only and no personal data", async () => {
  const { db, rpc } = await fixture();
  try {
    const config = loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET });
    const options = { enabled: true, config, rpc, now: () => NOW };
    const call = async (request: Request, opts: Partial<typeof options> = {}) => {
      const response = await handleIntakeAggregateRequest(request, { ...options, ...opts });
      return { status: response.status, body: await response.json() as any };
    };

    assert.equal((await call(signed(ask()), { enabled: false })).status, 404);
    assert.equal((await call(signed(ask()), { config: loadIntakeAggregatePrincipal({}) })).status, 503);
    assert.equal((await call(new Request("https://aire.test/x", { method: "POST", body: JSON.stringify({ payload: ask() }) }))).body.code, "NEXUS_SIGNATURE_REQUIRED");
    assert.equal((await call(signed(ask(), "a-different-secret-that-is-long-enough-000"))).body.code, "NEXUS_SIGNATURE_INVALID");
    assert.equal((await call(signed(ask(), PI_SECRET, NOW - 10 * 60_000))).body.code, "NEXUS_TIMESTAMP_EXPIRED");
    assert.equal((await call(signed(ask({ originatingProduct: "prestige_nexus" })))).status, 403);
    assert.equal((await call(signed(ask({ dataScope: "TENANT:acme" })))).status, 403);
    assert.equal((await call(signed(ask({ contractVersion: "x@1" })))).status, 422);
    assert.equal((await call(signed(ask({ from: "2026-12-10", to: "2026-12-01" })))).body.code, "AIRE_INTAKE_AGGREGATE_RANGE_INVALID");
    assert.equal((await call(signed(ask({ from: "2026-02-30" })))).body.code, "AIRE_INTAKE_AGGREGATE_RANGE_INVALID");
    assert.equal((await call(signed(ask({ from: "2023-01-01" })))).body.code, "AIRE_INTAKE_AGGREGATE_RANGE_TOO_LONG");
    assert.equal((await call(signed(ask({ granularity: "hour" })))).body.code, "AIRE_INTAKE_AGGREGATE_GRANULARITY_INVALID");
    // Members cannot reach the function directly.
    await assert.rejects(asMember(db, operatorId, (tx) => tx.query("select aire_intake_aggregate('{}'::jsonb)")), /permission denied/);

    const { status, body } = await call(signed(ask()));
    assert.equal(status, 200);
    assert.equal(body.contractVersion, INTAKE_AGGREGATE_RESPONSE);
    assert.equal(body.dataScope, "AGGREGATE_ONLY");
    const s = body.submissions;
    assert.equal(s.total, 4, "the October submission is outside the range");
    const map = (rows: { key: string; count: number }[]) => Object.fromEntries(rows.map((r) => [r.key, r.count]));
    assert.deepEqual(map(s.bySourceCategory), { RESOURCE_DOWNLOAD: 3, DEMO_REQUEST: 1 });
    assert.deepEqual(map(s.byUtmSource), { linkedin: 2, "(redacted)": 1, google: 1 });
    assert.deepEqual(map(s.byUtmMedium), { "(none)": 2, social: 1, cpc: 1 });
    assert.deepEqual(map(s.byUtmCampaign), { "(redacted)": 1, "(unclassified)": 1, brand: 1, "winter-venues": 1 }, "free-form labels are classified, never echoed");
    assert.deepEqual(map(s.byResourceIdentifier), { "venue-checklist": 2, "(none)": 1, "ticketing-guide": 1 });
    assert.equal(s.withLinkCode, 2);
    assert.deepEqual(s.attributionCoverage, { utmSource: 3, utmMedium: 2, utmCampaign: 3 });
    assert.equal(s.series.reduce((n: number, p: any) => n + p.count, 0), 4);
    assert.equal(body.leads.total, 5);
    assert.equal(body.leads.withOpportunity, 0);

    // No personal data, identifiers or link codes anywhere in the response.
    const text = JSON.stringify(body);
    assert.equal(/[\w.+-]+@[\w-]+\.[\w.]+/.test(text), false, "response leaked an e-mail address");
    for (const forbidden of ["aggregate.invalid", "example.com", "Synthetic person", "Jo Bloggs", "jo bloggs", "Synthetic organisation", "REF-ALEX-1", "LINK-42", "07700900123"]) {
      assert.equal(text.includes(forbidden), false, `response leaked ${forbidden}`);
    }
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(text), false, "response leaked a record id");
  } finally {
    await db.close();
  }
});

test("linking an opportunity copies the lead's attribution and link code once, without touching other metadata", async () => {
  const { db, demo, rpc } = await fixture();
  try {
    const mutate = (action: string, value = {}) =>
      asMember(db, operatorId, (tx) => tx.query("select * from update_incoming_lead($1,$2,$3::jsonb)", [demo.lead_id, action, JSON.stringify(value)]));
    await mutate("CLASSIFY", { classification: "GENUINE_PROSPECT", reason: "Synthetic demo fit reviewed." });
    await mutate("SET_WORK_PLAN", { ownerId: operatorId, nextAction: "Prepare demo brief", followUpAt: "2026-12-10T09:00:00Z" });
    await mutate("LINK_OPPORTUNITY", { reason: "Synthetic Event Suite fit." });

    const opp = (await db.query<any>(
      "select o.metadata from product_opportunities o join incoming_leads l on l.product_opportunity_id = o.id where l.id = $1", [demo.lead_id])).rows[0];
    assert.equal(opp.metadata.incomingLeadId, demo.lead_id, "existing metadata is kept");
    assert.equal(opp.metadata.fitEvidence, "Synthetic Event Suite fit.");
    const a = opp.metadata.attribution;
    assert.equal(a.linkCode, "LINK-42");
    assert.deepEqual(a.firstTouch, { source: "google", medium: "cpc", campaign: "brand", referralCode: "LINK-42" });
    assert.deepEqual(a.latestTouch, { source: "email", medium: "newsletter", campaign: "december" });
    assert.equal(a.firstSourceCategory, "DEMO_REQUEST");

    // Re-linking does not overwrite the first copy.
    await db.query("update product_opportunities set metadata = jsonb_set(metadata, '{attribution,linkCode}', '\"KEEP\"')");
    await mutate("LINK_OPPORTUNITY", { reason: "Retry the same explicit link." });
    const again = (await db.query<any>("select metadata from product_opportunities")).rows[0];
    assert.equal(again.metadata.attribution.linkCode, "KEEP");

    // Through the guarded lifecycle to conversion: attribution and existing metadata survive every stage.
    await mutate("SET_WORK_PLAN", {ownerId:operatorId,nextAction:"Confirm linked fit",followUpAt:"2026-12-11T09:00:00Z"});
    const {plan,version}=(await db.query<{plan:string;version:string}>(
      "select id as plan,new_values->>'updated_at' as version from incoming_lead_changes where incoming_lead_id=$1 and action='SET_WORK_PLAN' order by created_at desc limit 1",[demo.lead_id])).rows[0];
    await mutate("ADD_NOTE",{note:"Work review · "+plan+" · Accepted · Synthetic fit reviewed"});
    await mutate("PROGRESS_OPPORTUNITY",{stage:"qualified",source:demo.submission_id,fit:"Synthetic progression to qualified.",plan,version});
    for (const stage of ["contacted", "proposal", "converted"]) {
      await mutate("PROGRESS_OPPORTUNITY", { stage, reason: `Synthetic progression to ${stage}.` });
    }
    const converted = (await db.query<any>("select stage, metadata from product_opportunities")).rows[0];
    assert.equal(converted.stage, "converted");
    assert.equal(converted.metadata.fitEvidence, "Synthetic Event Suite fit.");
    assert.equal(converted.metadata.attribution.firstTouch.campaign, "brand");
    assert.equal(converted.metadata.attribution.firstSourceCategory, "DEMO_REQUEST");

    const { body } = await (await handleIntakeAggregateRequest(signed(ask()), {
      enabled: true, config: loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET }), rpc, now: () => NOW,
    })).json().then((b) => ({ body: b as any }));
    assert.equal(body.leads.withOpportunity, 1);
    assert.equal(body.opportunities.total, 1);
    assert.deepEqual(body.opportunities.byStage, [{ key: "converted", count: 1 }]);
    assert.equal(body.opportunities.withAttribution, 1);
  } finally {
    await db.close();
  }
});

test("the outward response is an allowlist: unexpected database fields never reach Prestige Intelligence", async () => {
  const leaky = {
    submissions: { total: 1, bySourceCategory: [{ key: "DEMO_REQUEST", count: 1, email: "x@y.invalid" }], byRegistrationType: [{ key: "demo_request", count: 1 }], byUtmSource: [], byUtmMedium: [], byUtmCampaign: [],
      byCampaignIdentifier: [], byResourceIdentifier: [], byTemplateIdentifier: [], withLinkCode: 0,
      attributionCoverage: { utmSource: 0, utmMedium: 0, utmCampaign: 0, contact: "x@y.invalid" }, series: [], rows: [{ email: "x@y.invalid" }] },
    leads: { total: 1, byStage: [], byClassification: [], byOriginatingSourceCategory: [], withOwner: 0, withOpportunity: 0, names: ["Jo"] },
    opportunities: { total: 0, byStage: [], withAttribution: 0 },
    conversions: { paidConversionFeed: "NOT_MEASURED", convertedOpportunities: 0, revenue: "secret" },
    debug: { email: "x@y.invalid" },
  };
  const response = await handleIntakeAggregateRequest(signed(ask()), {
    enabled: true, config: loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET }), rpc: async () => leaky, now: () => NOW,
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const leaked of ["x@y.invalid", "debug", "rows", "names", "contact", "revenue"]) assert.equal(text.includes(leaked), false, `leaked ${leaked}`);
  const bad = await handleIntakeAggregateRequest(signed(ask()), {
    enabled: true, config: loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET }), rpc: async () => ({ submissions: "x" }), now: () => NOW,
  });
  assert.equal(bad.status, 503, "an unexpected shape fails closed");
});

test("registration types: free Ticketing sign-ups, product trials and unlabelled historical trials are reported apart", async () => {
  const db = await createPreviewDatabase();
  try {
    await ingest(db, 11, { resourceIdentifier: "venue-checklist" });
    const demo = await ingest(db, 12, { sourceCategory: "DEMO_REQUEST", originalPayload: { organisationConfidence: "HIGH", enquiryType: "book_demo" } });
    await ingest(db, 13, { sourceCategory: "TALK_TO_SALES", originalPayload: { organisationConfidence: "HIGH", enquiryType: "talk_to_sales" } });
    await ingest(db, 14, { sourceCategory: "TRIAL_STARTED", originalPayload: { organisationConfidence: "HIGH", enquiryType: "ticketing_free_registration" } });
    await ingest(db, 15, { sourceCategory: "TRIAL_STARTED", originalPayload: { organisationConfidence: "HIGH", enquiryType: "Ticketing_Free_Registration " } });
    await ingest(db, 16, { sourceCategory: "TRIAL_STARTED", originalPayload: { organisationConfidence: "HIGH", enquiryType: "trial_interest" } });
    // Delivered before Event Suite sent enquiryType: never assumed to be a product trial.
    await ingest(db, 17, { sourceCategory: "TRIAL_STARTED", originalPayload: { organisationConfidence: "HIGH", inquiryType: "trial_interest" } });
    await ingest(db, 18, { sourceCategory: "TRIAL_STARTED", originalPayload: { organisationConfidence: "HIGH", enquiryType: "Jo Bloggs free trial" } });
    await db.query("update incoming_leads set created_at = '2026-12-03T10:00:00Z'");
    const before = (await db.query<any>("select md5(string_agg(id::text || occurred_at::text || source_category, ',' order by id)) h from incoming_submissions")).rows[0].h;

    const mutate = (action: string, value = {}) =>
      asMember(db, operatorId, (tx) => tx.query("select * from update_incoming_lead($1,$2,$3::jsonb)", [demo.lead_id, action, JSON.stringify(value)]));
    await mutate("CLASSIFY", { classification: "GENUINE_PROSPECT", reason: "Synthetic demo fit reviewed." });
    await mutate("SET_WORK_PLAN", { ownerId: operatorId, nextAction: "Prepare demo brief", followUpAt: "2026-12-10T09:00:00Z" });
    await mutate("LINK_OPPORTUNITY", { reason: "Synthetic Event Suite fit." });
    await mutate("SET_WORK_PLAN", {ownerId:operatorId,nextAction:"Confirm linked fit",followUpAt:"2026-12-11T09:00:00Z"});
    const {plan,version}=(await db.query<{plan:string;version:string}>(
      "select id as plan,new_values->>'updated_at' as version from incoming_lead_changes where incoming_lead_id=$1 and action='SET_WORK_PLAN' order by created_at desc limit 1",[demo.lead_id])).rows[0];
    await mutate("ADD_NOTE",{note:"Work review · "+plan+" · Accepted · Synthetic fit reviewed"});
    await mutate("PROGRESS_OPPORTUNITY",{stage:"qualified",source:demo.submission_id,fit:"Synthetic progression to qualified.",plan,version});
    for (const stage of ["contacted", "proposal", "converted"]) {
      await mutate("PROGRESS_OPPORTUNITY", { stage, reason: `Synthetic progression to ${stage}.` });
    }

    const response = await handleIntakeAggregateRequest(signed(ask()), {
      enabled: true, config: loadIntakeAggregatePrincipal({ AIRE_INTAKE_PI_HMAC_SECRET: PI_SECRET }), rpc: sqlRpc((sql, params) => db.query(sql, params) as any), now: () => NOW,
    });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    const map = (rows: { key: string; count: number }[]) => Object.fromEntries(rows.map((r) => [r.key, r.count]));
    assert.deepEqual(map(body.submissions.byRegistrationType), {
      resource_download: 1, demo_request: 1, sales_enquiry: 1,
      ticketing_free_registration: 2, product_trial: 1, trial_unclassified: 2,
    });
    // Backward compatible: the existing breakdown is unchanged and still lumps all trials together.
    assert.deepEqual(map(body.submissions.bySourceCategory), { TRIAL_STARTED: 5, DEMO_REQUEST: 1, RESOURCE_DOWNLOAD: 1, TALK_TO_SALES: 1 });
    assert.equal(body.submissions.total, 8);
    assert.deepEqual(body.conversions, { paidConversionFeed: "NOT_MEASURED", convertedOpportunities: 1 });
    assert.equal(JSON.stringify(body).includes("Jo Bloggs"), false, "caller text is never echoed");
    // Reading changes nothing: historical dates and records are preserved.
    const after = (await db.query<any>("select md5(string_agg(id::text || occurred_at::text || source_category, ',' order by id)) h from incoming_submissions")).rows[0].h;
    assert.equal(after, before);
  } finally {
    await db.close();
  }
});
