import test from "node:test";
import assert from "node:assert/strict";
import { assessLeadAttention, buildAttentionBoard, leadSegment, type AttentionLead } from "../src/incoming-leads/attention.ts";

const now = new Date("2026-12-04T10:00:00.000Z");
const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const lead = (id: string, fields: Partial<AttentionLead> = {}): AttentionLead => ({
  id,
  display_name: `Lead ${id}`,
  organisation_name: `Org ${id}`,
  lead_classification: "GENUINE_PROSPECT",
  current_intent: "MEDIUM",
  stage: "QUALIFIED",
  owner_id: owner,
  next_action: "Call back",
  follow_up_at: "2026-12-10T09:00:00.000Z",
  product_opportunity_id: "opp",
  ...fields,
});

test("overdue follow-up outranks everything else and states the missed action", () => {
  const item = assessLeadAttention(lead("a", { follow_up_at: "2026-12-01T09:00:00.000Z", next_action: "Send proposal" }), now);
  assert.equal(item?.reason, "OVERDUE");
  assert.match(item!.why, /3 days ago for: Send proposal/);
  assert.match(item!.nextStep, /Send proposal/);
});

test("untriaged demo request is new high intent with a same-day ownership step", () => {
  const item = assessLeadAttention(lead("b", { lead_classification: "NEEDS_REVIEW", current_intent: "VERY_HIGH", highest_intent_source_category: "DEMO_REQUEST", owner_id: null, next_action: null, follow_up_at: null }), now);
  assert.equal(item?.reason, "NEW_HIGH_INTENT");
  assert.match(item!.why, /requested a demo/);
  assert.match(item!.nextStep, /take ownership/);
});

test("due today, unassigned, incomplete plan, triage and qualify each produce one reason", () => {
  assert.equal(assessLeadAttention(lead("c", { follow_up_at: "2026-12-04T16:00:00.000Z" }), now)?.reason, "DUE_TODAY");
  assert.equal(assessLeadAttention(lead("d", { owner_id: null }), now)?.reason, "UNASSIGNED");
  assert.equal(assessLeadAttention(lead("e", { next_action: "" }), now)?.reason, "INCOMPLETE_PLAN");
  assert.equal(assessLeadAttention(lead("f", { follow_up_at: null }), now)?.reason, "INCOMPLETE_PLAN");
  assert.equal(assessLeadAttention(lead("g", { lead_classification: "NEEDS_REVIEW", current_intent: "LOW" }), now)?.reason, "NEEDS_REVIEW");
  assert.equal(assessLeadAttention(lead("h", { product_opportunity_id: null }), now)?.reason, "QUALIFY");
});

test("fully planned, terminal, test, excluded and held-not-due leads need no attention", () => {
  assert.equal(assessLeadAttention(lead("i"), now), null);
  assert.equal(assessLeadAttention(lead("j", { stage: "CONVERTED", follow_up_at: "2026-11-01T00:00:00.000Z" }), now), null);
  assert.equal(assessLeadAttention(lead("k", { is_test: true, owner_id: null }), now), null);
  assert.equal(assessLeadAttention(lead("l", { lead_classification: "TICKETING_PROVIDER", owner_id: null }), now), null);
  assert.equal(assessLeadAttention(lead("m", { hold_reason: "Awaiting budget", hold_review_at: "2026-12-20T00:00:00.000Z", follow_up_at: "2026-11-01T00:00:00.000Z" }), now), null);
});

test("a held lead resurfaces when its review date arrives", () => {
  const item = assessLeadAttention(lead("n", { hold_reason: "Awaiting budget", hold_review_condition: "Budget approved", hold_review_at: "2026-12-03T00:00:00.000Z" }), now);
  assert.equal(item?.reason, "HOLD_REVIEW_DUE");
  assert.match(item!.why, /Awaiting budget.*Budget approved/);
});

test("customers and trials are separated from new prospects and get service-first guidance", () => {
  assert.equal(leadSegment(lead("o", { lead_classification: "EXISTING_CUSTOMER" })), "EXISTING_CUSTOMER");
  assert.equal(leadSegment(lead("p", { stage: "TRIAL_ACTIVE" })), "TRIAL");
  // Trial tenants are recorded as customer/tenant records but remain in the trial queue while active.
  assert.equal(leadSegment(lead("p2", { stage: "TRIAL_ACTIVE", lead_classification: "EXISTING_CUSTOMER" })), "TRIAL");
  assert.match(assessLeadAttention(lead("p3", { stage: "TRIAL_ACTIVE", lead_classification: "EXISTING_CUSTOMER", owner_id: null }), now)!.why, /trial is active/);
  assert.equal(leadSegment(lead("q")), "NEW_PROSPECT");
  const customer = assessLeadAttention(lead("r", { lead_classification: "EXISTING_CUSTOMER", follow_up_at: "2026-12-01T00:00:00.000Z" }), now);
  assert.equal(customer?.reason, "OVERDUE");
  assert.match(customer!.nextStep, /not .*new-business outreach/);
  // Customers are never pushed into prospect triage or qualification.
  assert.equal(assessLeadAttention(lead("s", { lead_classification: "EXISTING_CUSTOMER", product_opportunity_id: null }), now), null);
});

test("board ranks by urgency then intent, counts segments, and narrows to my work", () => {
  const leads = [
    lead("low-triage", { lead_classification: "NEEDS_REVIEW", current_intent: "LOW" }),
    lead("unassigned", { owner_id: null }),
    lead("overdue-other", { owner_id: other, follow_up_at: "2026-12-02T00:00:00.000Z" }),
    lead("hot", { lead_classification: "NEEDS_REVIEW", current_intent: "HIGH", owner_id: null }),
    lead("hotter", { lead_classification: "NEEDS_REVIEW", current_intent: "VERY_HIGH", owner_id: null }),
    lead("trial", { stage: "TRIAL_ACTIVE", follow_up_at: "2026-12-04T12:00:00.000Z" }),
    lead("quiet"),
  ];
  const board = buildAttentionBoard(leads, { now });
  assert.deepEqual(board.items.map((item) => item.leadId), ["overdue-other", "hotter", "hot", "trial", "unassigned", "low-triage"]);
  assert.equal(board.bySegment.TRIAL, 1);
  assert.equal(board.bySegment.NEW_PROSPECT, 5);
  assert.equal(board.byReason.NEW_HIGH_INTENT, 2);
  const mine = buildAttentionBoard(leads, { now, ownerId: owner });
  assert.deepEqual(mine.items.map((item) => item.leadId), ["trial", "low-triage"]);
  const trials = buildAttentionBoard(leads, { now, segment: "TRIAL" });
  assert.deepEqual(trials.items.map((item) => item.leadId), ["trial"]);
  assert.equal(trials.bySegment.NEW_PROSPECT, 5, "segment counts stay visible while filtered");
});
