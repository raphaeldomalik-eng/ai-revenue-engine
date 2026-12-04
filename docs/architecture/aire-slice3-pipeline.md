# AIRE Slice 3 — Unified acquisition and enrichment pipeline (PRD phases 1 and 2)

Status: implemented locally on `feat/aire-slice3-pipeline` (stacked on Slice 2, PR #140). Not applied to
Production. Execution ships **paused**, the worker cron is **not scheduled**, and paid providers are
**locked off by a database constraint**.

Controlling sources: `docs/PRD/aire-platform-pipeline-v1.md` §10.1, §11, §13, §14, §29 (phases 1–2), §31;
the Prestige Nexus cross-product ownership boundary (Nexus = canonical identity and evidence authority;
AIRE = execution, orchestration and product-local workflow state).

## What this slice delivers

| Capability (assignment) | Where |
| --- | --- |
| Incoming entity classification and routing | `src/pipeline/routing.ts` (`routeObservation`, pure, versioned `route_version`) |
| Durable candidate and research work queues | `aire_pipeline_work_item` + `aire_pipeline_submit_work` / `aire_pipeline_claim_work` |
| Entity disposition and ownership | `aire_pipeline_observation`: separate entity, product, commercial dispositions and next action (PRD §11, §13) |
| Reusable source discovery and evidence collection | `src/pipeline/worker.ts` calls the existing `executeSourceDiscoveryRequest`; results stay in `nexus_executor_results` |
| Duplicate detection and identity reuse | `src/pipeline/identity.ts` + `aire_pipeline_identity_lookup`; duplicates inherit the earlier canonical id and do no work |
| Bounded relationship and graph expansion | `src/pipeline/expansion.ts` reuses `evaluateFollowUpUrlsFromDiscoveryResult`; `aire_pipeline_expansion_budget` |
| Leases, checkpoints, retries and recovery | claim with lease + skip-locked, `checkpoint_work`, lease-loss detection, exponential backoff, dead-letter, admin requeue |
| Provider budgets and cost controls | per-root request/page/byte/spawn/depth budget with reservation on claim; cost ceiling must be 0; paid providers held |
| Operational visibility | `/operator/pipeline` (status, metrics, held, failures/retries, queue, observations, budgets, activity) |

Slice 2 correction carried in this batch (as instructed, not a standalone PR): `revenue_member_directory()`
returns team display names from the existing Supabase Auth profile (`full_name` → `name` → email). No new
identity directory. The incoming-leads API and Today view use it with a fallback to the previous member query.

## Reuse, not a parallel pipeline

- Crawling: the existing deterministic Nexus source-discovery executor (robots, SSRF guard, budgets, replay).
- Evidence storage: the existing `nexus_executor_results` via `SupabaseNexusResultStore`; work items hold only a
  `result_ref`. Requeued or repeated work replays stored evidence and is **not charged again**.
- Graph edges: the existing emerging-artist follow-up evaluator (platform/ticketing rejection, artist-controlled
  site detection, hop limit).
- Access model: existing `private.is_active_revenue_member()` / role helpers; the Chartmetric broker's
  service-role guard, advisory-lock and RLS revoke pattern; the Chartmetric cron route pattern.
- No new cross-product contract IDs. AIRE identity authority is recorded only as `AIRE_PROPOSED` or
  `NEXUS_CANONICAL`; AIRE never mints canonical identity.

## Safety gates (all enforced in the database, repeated in code)

1. `aire_pipeline_control.paused` defaults to **true**; `kill_switch` stops claims immediately.
2. `paid_providers_enabled` has a `check (paid_providers_enabled = false)` constraint. Enabling paid providers
   needs a reviewed migration, not a UI action.
3. Work naming a paid provider (Google Places, Apollo, OpenAI) is stored **HELD** with
   `PAID_PROVIDER_DISABLED` and is never claimed. Companies House is held `PROVIDER_NOT_ACTIVATED`.
4. Only `SOURCE_DISCOVERY` is executable; other purposes are held `EXECUTION_NOT_ACTIVATED`.
5. No AI, model or communication fields are accepted at intake; `communicationAuthorised` is always false.
6. Concurrency: max 4 active leases and 1 per origin (politeness), configurable only by the database owner.
7. RLS on every table; anon/authenticated have no table grants; all access is via SECURITY DEFINER RPCs with
   explicit role checks. Viewers can read the overview only; operators can intake, pause, kill and cancel;
   admins alone can resume, clear the kill switch and requeue. Every control action needs a reason and is
   audited in `aire_pipeline_work_event`.
8. The worker route `/api/cron/pipeline-worker` requires `CRON_SECRET` **and** `AIRE_PIPELINE_WORKER_ENABLED=true`
   and is not listed in `vercel.json`.

## PRD §31 answers

1. **Purpose** — every work item carries a purpose (SOURCE_DISCOVERY, WEBSITE_RESOLUTION, ENTITY_CLASSIFICATION,
   IDENTITY_REVIEW, LEGAL_IDENTITY_RESEARCH, COMMERCIAL_RESEARCH, BUYER_RESEARCH) derived from the routed next action.
2. **Subject** — stable `subject_key` (canonical → external id → domain → name/type/locality) plus optional
   `canonical_entity_id`.
3. **Ownership** — Nexus owns identity and evidence truth; AIRE owns work state, dispositions and budgets.
4. **Provider** — `provider_allowances` per item; only `PUBLIC_WEB` executes; paid providers are held.
5. **Existing evidence** — identity lookup returns the latest stored result; fresh results short-circuit to
   `FRESH_RESULT_EXISTS`; execution replays stored results.
6. **Limits** — request budget per item; per-root expansion budget (depth ≤ 2, spawned, requests, pages, bytes,
   cost ceiling 0); freshness window in the request key.
7. **New nodes/edges** — yes, as `EXPANSION_CANDIDATE` observations with `parent_work_id` and depth.
8. **Bounds** — the root budget; reaching a limit records `STOPPED` with a reason, not a failure.
9. **Products** — `product_dispositions` (LTH, Global, Resources) per observation, independent of commercial fit.
10. **Commercial** — `commercial_disposition` is separate and never authorises contact.
11. **AI** — not used. Classification and routing are deterministic.
12. **Communication** — none. No communication fields are accepted.
13. **Stop/retry/defer/escalate** — routing STOP/DEFER/IDENTITY_REVIEW; retry backoff 30 s × 2^(n−1) (≤ 6 h);
    dead-letter after max attempts or terminal failure; holds for policy reasons.
14. **Persistence** — observations, work, events and budgets in AIRE tables; evidence in `nexus_executor_results`.
15. **Non-disruption** — new tables and routes only; LTH ingestion, Chartmetric broker and Slice 2 flows untouched.

## Local acceptance evidence (isolated loopback preview, fictional `.example` fixtures, no network)

Run with `node scripts/lead-preview/start.mjs --fresh` (PGlite with the real migrations).

- Seed: 7 observations → 4 queued crawls, 1 held (Bright Events Ltd — paid provider), Seafront Fuel stopped
  (petrol station), Harbour Rooms duplicate → no action.
- Admin resumed with reason "Acceptance run on fictional fixtures" → audited `CONTROL_RESUME`.
- Worker run 1: Harbour Rooms and Grand Hotel evidence gathered (5 requests, 4 pages each). Harbour Rooms expansion
  queued Cairn Echo and Millgate Tones at depth 1, rejected the Spotify and Skiddle links, and stopped the
  promoter page (`EXPANSION_PROVIDER_NOT_ALLOWED`). Closed Hall dead-lettered (`SOURCE_BLOCKED`, robots). Slow
  Arts Centre retrying (`SOURCE_FAILED_RETRYABLE`, 1 of 4, backoff).
- Worker run 2: both depth-1 follow-ups completed and expanded no further (depth limit); root budget 15/200
  requests, 12/60 pages, 2/10 follow-ups, $0.00; Slow Arts at attempt 2 of 4 with a longer backoff.
- Operator: Pause/Kill only (enabled once a reason is entered); `RESUME` refused 403 `AIRE_PIPELINE_ADMIN_REQUIRED`.
- Viewer: no controls rendered; `PAUSE` refused 403, `INTAKE` refused 403.
- Mobile 375 px: no horizontal overflow.
- Team display names: directory returns "Morgan · synthetic admin", "Alex · synthetic owner", and the viewer's
  e-mail where no profile name exists.

Automated: `tests/aire-pipeline-sql.test.ts` (7), `tests/aire-pipeline-routing.test.ts` (10),
`tests/aire-pipeline-worker.test.ts` (3, including a real deterministic crawl over a fake fetch and replay
without double charge).

## Activation (not done; each step needs its owner)

1. Atlas sequences this branch after PR #140; the custodian applies
   `20261204180000_aire_pipeline_work_orchestration.sql` to Production after the two Slice 2 lead migrations.
2. Verify the existing 94 leads, memberships and audit history are unchanged (this migration touches none of them).
3. Admin resumes with a reason; a bounded first run uses `AIRE_PIPELINE_WORKER_ENABLED=true` and a manual cron
   invocation before any schedule is added to `vercel.json`.
4. Paid providers, non-crawl purposes, outbound communication and publication stay off until separately authorised.
