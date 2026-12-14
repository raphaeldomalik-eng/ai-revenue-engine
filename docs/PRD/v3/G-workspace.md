# Operator Workspace V1 reconciliation

14 December 2026 · [Adoption](ADOPTION.md) · [Register](B-register.md) · [Atlas roadmap](F-roadmap.md)

The original UX-01–30 rows cover [Operator UI/UX](../ai-revenue-operator-ui-ux-v1.md). They did not cover the separate [Operator Workspace V1](../../product/operator-workspace-v1-prd.md). Retain both. Workspace §§30–31 supply binding product decisions and a design gate for the next redesign. Its August observations describe an earlier build. V3 §22 sets the wider outcome. Where layouts differ, preserve Workspace decisions and the later evidenced features within them. No design, rollout or autonomy approval follows from this reconciliation.

## Functional crosswalk

OW identifiers extend register A18, with A12–17 for domain rules. Each row incorporates the full cited sections, including the field definitions in §17, source mapping in §18, acceptance in §§24–26 and binding decisions in §31. AC numbers below refer to Workspace §24. Status describes the narrowest open question. No row certifies end-to-end acceptance.

| ID and Workspace source | Retained requirement and V3 destination | Evidence, remaining proof and owner |
|---|---|---|
| OW-01 §§1–7,10 · AC1–3,17 | One Overview, Incoming Leads, Runs, Prospect Inventory and Outreach Drafts. V3 §§3,22. Overview must show urgent work, inbound due, outstanding prospect decisions, recent changes, run health and best next action in its first viewport | Partial · A18. AIRE S9 verifies bounded totals against queues. Today belongs to Incoming. Keep catalogue, pipeline and industry tools accessible as specialist views without creating a second home |
| OW-02 §§6,9,11 · AC4–6 | Separate immutable submission and retained activity from mutable lead, customer, contact and outbound prospect. Show source, intent, account uncertainty, timeline, owner, follow-up and quality with one Review action. V3 §§13–14 | Partial · A14–16. Don and AIRE S1/S2 reconcile repeated contact, excluded and customer views, trial unknowns and signed ingestion independently. No automatic promotion or bulk disposition |
| OW-03 §§8,13 · AC9–10,17 | One local prospect across appearances. Lifecycle, identity, contactability, approval for drafting and email version approval remain independent. Preserve saved views, first/latest seen and current run context. V3 §§7,12 | Partial · A12/A18. AIRE S9 compares counts with underlying IDs under insert, filter and sort changes. No unexplained Active total |
| OW-04 §§8,14 · AC11–14 | Identity → relationships → evidence → uncertainty → decision → note → Save review. Resolve organiser explicitly using the lane rules below. V3 §§7,12,14 | Implemented elements · AIRE S9. Confirm every identity route with a persisted readback and separate identity audit. Reject unresolved required identities without side effects |
| OW-05 §§14,17–19,23 · AC14–16,19,22–23 | Draft changes stay local. One explicit atomic, idempotent save. Confirm destructive decisions with record, consequence and reason. Protect dirty close and show saved state before next record. V3 §§16,22 | Partial · AIRE S9. Test double click, lost response, stale concurrent edit and reopening. One decision, one effective transition, independently identifiable audit events |
| OW-06 §§12,15,17 · AC7–8,18 | Runs are immutable executions. Show start, scope, status, requested/found, duration, cost, appearances, first introductions, decisions recorded then and current disposition separately. V3 §§3,20,23 | Partial · A09/A18. S9 tests one prospect across two runs. Later qualification changes current status only. Return from a deep link to the same list position. Historical gaps display “Not recorded” |
| OW-07 §§16,28 · AC20 | Draft review keeps version, edit, approval, rejection and feedback history. Approval never sends, schedules, enrols or publishes. V3 §§15–16 | Partial · A17. S6/S9 prove no transport side effect. A future supervised communications policy cannot silently add execution to this workspace |
| OW-08 §§17–23 · AC21–23 | Preserve actor, server time, before/after, reason, source at decision, selected relationship and action key. Distinguish denied, empty, partial, stale, pending, saved, failed and unknown result. V3 §§21–22 | Partial · A18/A21. AIRE S9 verifies viewer denial, stale read recovery, keyboard announcements, audit retrieval and absence of credentials or private prompts |
| OW-09 §§21–27,30 · all AC | Laptop design and browser gates below. Shared contracts precede changes to dependent surfaces. Preserve the incumbent until functional parity. V3 §24 | Unverified · S9 owner approval record required for redesign. Earlier screenshots, component tests or a release receipt alone do not close this |
| OW-10 §§3–4,27–31 | Treat historic observations as regression cases. Retain exclusions on CRM administration, inferred history, background enrichment, feedback retraining, replay and autonomous outreach. V3 §§16,25 | Retained restrictions · AIRE and Atlas check scope on each existing slice. Do not reopen a delivered workflow solely to change layout |

## Resolve the qualification ambiguity

A canonical prospect organisation is local commercial identity. It cannot create or amend a Nexus entity, EventSuite tenant, customer account or opportunity. For an event, accept the suggested organiser, select another sourced organisation, create a sourced local organisation, keep it unresolved, or mark the relationship inapplicable only after correcting a non-event. Persist subject, organisation, relationship, resolution, evidence references, optional note, actor, server time and idempotency key.

Required identity in UNRESOLVED or CONFLICTING_EVIDENCE blocks qualification. RESOLVED requires authoritative evidence. NOT_APPLICABLE is available only where the relationship is unnecessary. Organisation-first requires the organisation, person-first the person and applicable organisation, venue-first the venue and applicable operator, event-first the organiser relationship. An event claim always needs the relevant relationship.

One attributable, viewable identity or relevance source and a human decision are required. Proof of pain is **not** required to qualify a prospect. AI confidence alone is insufficient. A qualified conversation requires an evidenced two-way exchange confirming fit and an agreed next step. Opportunity creation has its own higher gate in V3 §14. Each can occur at a different time. No review click acquires a contact or grants outreach authority.

## Recheck of the ten historical backend gaps

At AIRE 936633b, [Inventory](../../../app/operator/prospect-inventory-view.tsx), [operator API](../../../app/api/operator/route.ts), [identity migration](../../../supabase/migrations/20260831220417_operator_prospect_identity_review_v1.sql) and [read models](../../../supabase/migrations/20260831223000_operator_workspace_read_models_v1.sql) qualify the August baseline. These are code findings only.

* Gaps 1, 2 and 8. SAVE_REVIEW, relationship fields and record_ai_prospect_review with idempotency checks exist. The client generates a UUID inside the save callback. A repeated operator attempt after an uncertain response may carry another key. Test that case before declaring once-only recovery.
* Gaps 3 and 10. The API exposes scoped queue cursors and paged run history. Verify Inventory uses stable keys end to end, invalid cursors reset with explanation and history exposes partial failures.
* Gaps 4–6. Require separate historical and current metrics, missing provenance labels and appearance-to-inventory links. Do not backfill facts by inference.
* Gap 7. Today and work plans have existing release evidence (R12). Verify note, classification, owner and follow-up persistence under role restrictions before claiming all review paths.
* Gap 9. Reconcile Overview priority and counts to full scoped queries, including empty and overdue cases. A bounded recent list cannot establish a total.

## Design and acceptance record

Retain the full §26 matrix of six surfaces at 1366×768, 1440×900 and 1920×1080. Require all 18 combinations with production-shaped volumes before approving the redesign. Include long names, empty queues, errors, stale state, partial results and denied actions. Overview must answer all six questions. Incoming shows one Review action, Runs one Inspect action, Inventory a readable next decision. Both drawers preserve list state, sticky controls and independent body scrolling. Extra space adds evidence without moving primary actions. Test Drafts separately for isolation.

Verify visible labels, accessible names, keyboard-only traversal, trapped and restored focus, Escape and Back with dirty-state protection, status announcements, stable sorting and page-scoped selection. Retain filter, search, sort and cursor in navigation where safe. Reconcile unknown saves before retry. Require authenticated persistence and reload, source evidence, audit trail and no prohibited effects per changed surface. Preserve the V1 delivery dependencies within S9. This gate applies to the proposed redesign and does not suspend approved work elsewhere.
