# AIRE Slice 4: shared event and emerging-artist discovery (PRD phase 3)

Status: implemented and accepted locally on fictional data. **Default-off in Production**: the migration is not applied, no cron is scheduled, structured providers are disabled in the database, and the deployment has no provider credential.

PRD: `docs/PRD/aire-platform-pipeline-v1.md`, phase 3.
Builds on: Slice 3 (`docs/architecture/aire-slice3-pipeline.md`), which covers intake, routing, the durable worker, expansion budgets and the operator pipeline.

## What it adds

All products share one discovery capability. There are no per-product research pipelines.

| Capability | Where |
|---|---|
| Geographic discovery areas | `aire_discovery_scope` table, `src/discovery/contracts.ts` (`validateScope`) and `src/discovery/planner.ts`. An area is a market plus a locality or a lat/long radius (≤ 200 km), the products it serves, the providers it uses, a window, a page limit (≤ 5) and an expansion budget. |
| Structured-provider acquisition | `src/discovery/ticketmaster.ts` and `src/discovery/provider-worker.ts`. This is new work purpose `EVENT_PROVIDER_DISCOVERY` in the Slice 3 worker. |
| First-party acquisition | `src/discovery/first-party.ts`. The existing deterministic crawler's `eventCandidates` from verified official sites are normalised after each `SOURCE_DISCOVERY` crawl. |
| Shared event register and duplicate prevention | `aire_discovery_event`, `_event_key` and `_event_evidence`, via `aire_discovery_record_event`. |
| Canonical event and artist relationships, proposed for Nexus | `aire_discovery_relationship` (`OCCURS_AT`, `PERFORMS_AT`, `PROMOTES`, `IS_OFFICIAL_SOURCE_FOR`, `REFERENCES`), recorded by `src/discovery/register.ts`. |
| Bounded expansion | Venues, performers and promoters are routed through Slice 3 `intakeObservation` under the parent's expansion budget. A provider-root budget allows only `[provider, PUBLIC_WEB]`. |
| Nexus handoff readiness | `src/discovery/handoff.ts` (read-only). |
| Product readiness | `src/discovery/consumers.ts` (read-only). |
| Operator view | `/operator/discovery` and `/api/discovery`. |

### Reused, not rebuilt

- **Last Train Home Ticketmaster donor.** `utils/last-train-home/event-providers/ticketmaster.ts` supplied the field mapping, status codes and handling of TBA/TBD dates and missing time zones. Local time without an offset is not treated as an instant. Two more donor rules are reused: attraction `externalLinks.homepage` as the artist's official site, and a request interval of at least 500 ms. The London-only query was generalised to a scope (`latlong`/`radius`/`unit=km`, or `city`). LTH itself is untouched: AIRE carries a copy of the rules and never calls or modifies LTH ingestion.
- **Slice 3 pipeline.** Intake, identity reuse, routing, durable work, leases, retries, the kill switch, expansion budgets, audit (`aire_pipeline_work_event`) and the operator controls are reused as they are. The Slice 3 `aire_pipeline_submit_work` is replaced only to add the new purpose and provider gate.
- **Emerging-artist expansion.** The crawl-level follow-up evaluator (ticketing and streaming rejection, artist-controlled sites, hop limits) keeps routing artist sites. Event registration links to those subjects instead of creating name-only duplicates (`performerSubjects` → `knownPerformerSubjects`).
- **Nexus contracts.** No new cross-product contract IDs were added.

## How the same gig becomes one event

Each listing is normalised and given occurrence keys, strongest first:

1. `ext:ticketmaster:event:<id>`: provider ID (provider listings only).
2. `occ:<venue>:<local date>:<headliner>`: venue name (first comma part, `the`/`ltd`/`live`/`presents` stripped), local calendar date at the venue, and headliner.
3. `occ-title:<venue>:<date>:<title>`: when the title differs from the headliner.

Locality is deliberately left out of the keys. An artist's own site often names the venue but not the town, and one headliner cannot play two venues of the same name on one night.

`aire_discovery_record_event` takes advisory locks on the sorted keys, then:

- **Evidence reuse.** The same fingerprint (same provider record and same material facts) returns `EVIDENCE_REUSED`. Nothing new is created.
- **Match.** Any shared key returns `MATCHED`. Missing fields are filled (time, coordinates, scope, ticket URL) and sources are merged. Existing values are never overwritten.
- **Conflict.** A start time more than 90 minutes apart, a different date, a different status (other than UNKNOWN), or keys matching two events (`KEY_COLLISION`) set `review_state = CONFLICT`. The conflict is recorded; nothing is merged automatically.
- Each event keeps all of its evidence rows. `evidence_count − 1` is the "duplicates prevented" metric.

## Artists and relationships

- An artist reached from both the provider's homepage link and the venue page's link is one subject with one crawl, because the identity key `domain:<site>` matches.
- Two subjects with the same name but different strong identifiers (a Ticketmaster attraction ID with no homepage, and an official domain) are **not merged on name**. The overview flags them (`sameNameSubjects`) for Nexus identity review.
- Every relationship has `authority = 'AIRE_PROPOSED'`. Canonical events, creative entities, venues and their relationships remain owned by Nexus. `canonical_event_id` is filled only from a Nexus reference.

## Controls and default-off boundary

| Gate | Default | Who changes it |
|---|---|---|
| `aire_pipeline_control.structured_providers_enabled` | `false`. No RPC sets it, and a direct member write is refused (tested). | Custodian, through a separately authorised database change. |
| `AIRE_TICKETMASTER_DISCOVERY_ENABLED=true` **and** `AIRE_TICKETMASTER_API_KEY` | Absent | Deployment owner |
| Pipeline `paused` / `kill_switch` (Slice 3) | Paused | Admin resumes; anyone can stop |
| `AIRE_PIPELINE_WORKER_ENABLED` and `CRON_SECRET`; no cron in `vercel.json` | Off | Separately authorised |
| Paid providers (Google Places, Apollo, OpenAI) | Held (`PAID_PROVIDER_DISABLED`) | Unchanged from Slice 3 |

- **Holding.** When the database flag is off, provider work is created `HELD / PROVIDER_NOT_ACTIVATED` and no request is made. When the flag is on but the deployment has no fetcher, the worker also holds the work with zero usage.
- **Release.** Once the custodian has activated providers, planning the scope again releases the held item (`RELEASED`, audited). Nothing else is ever released this way.
- **Credential.** The key exists only inside the fetch closure. Tests confirm it does not appear in results, checkpoints, payloads, the overview or error messages.

### Budget limits

- **Provider pages:** `min(5, scope.maxProviderPages, request budget)`. Truncation is reported, not hidden.
- **Origin:** all provider work shares `app.ticketmaster.com`, so the Slice 3 per-origin lease limit runs Ticketmaster scopes one at a time.
- **Per result:** at most 100 events and 40 routed subjects.
- **Expansion:** depth ≤ 2, follow-ups, requests, pages and bytes come from the scope. Venues that would need a paid lookup to resolve stop at the budget.

### Not done here

No publication, no LTH gigs, no Ticket Report listings, no Prestige Global writes, no messages and no AI calls.

## Nexus contract gap (held, not invented)

- **The gap.** `nexus.research-result.v1` allows the provider classes GOOGLE_PLACES, PUBLIC_WEB, COMPANIES_HOUSE, APOLLO and OPENAI. Ticketmaster is not among them.
- **What goes to Nexus today.** First-party event evidence already reaches Nexus as `eventCandidates` in the existing `nexus.source-discovery-result.v2`.
- **What is held.** Events supported only by Ticketmaster are held as `HELD_CONTRACT_GAP`. Events in conflict are held as `HELD_CONFLICT`.
- **Next step.** Nexus must version a contract for structured event providers. This is a Nexus-owned change, not an AIRE one.

## Product consumers

| Product | State | Why |
|---|---|---|
| Last Train Home | `SHADOW_ONLY` | LTH keeps its Production Ticketmaster ingestion and editorial review. AIRE output is parity evidence only, until a capability-by-capability cutover is agreed. |
| Ticket Report (ZA) | `AWAITING_NEXUS` | Reads Nexus canonical events. |
| Prestige Global | `NEEDS_LOCATION` or `AWAITING_NEXUS` | Discovery areas need venue coordinates, which Nexus owns. Provider coordinates are evidence only. |

`publicationAuthorised` and `writesToProduct` are always `false`.

## PRD §31 answers

1. **Purpose.** `EVENT_PROVIDER_DISCOVERY` for a named discovery area, or `SOURCE_DISCOVERY` of a verified official site.
2. **Subject.**
   - Provider work: `scope:<scopeKey>:<provider>`.
   - Events: occurrence keys.
   - Venues, artists and promoters: Slice 3 identity keys (`canonical:` / `ext:` / `domain:` / `name:`).
3. **Owner.**
   - AIRE: product-local execution state and proposals.
   - Nexus: canonical events, entities and relationships.
   - Each product: its own publication.
4. **Provider.**
   - Ticketmaster: structured listings, behind a database flag, a deployment flag and a credential.
   - PUBLIC_WEB: official-site crawls.
   - Paid providers: never.
5. **Reuse.** Fingerprint evidence reuse, occurrence-key matching, Slice 3 identity and fresh-result reuse, and stored executor results.
6. **Limits.** Per-scope page limit (≤ 5), request budget, freshness (24 h for provider work), the expansion budget, per-origin leases, and per-result caps on events and subjects.
7. **Graph.** Yes: events, and edges between them and venues, artists, promoters and official sources.
8. **Bounds on follow-on work.** The root expansion budget (depth, follow-ups, requests, pages, bytes, provider allowances). Without a budget, subjects are recorded but nothing is spawned.
9. **Products.** Scope `products` plus Slice 3 product dispositions. Readiness is computed per product.
10. **Commercial.** Assessed separately by Slice 3 routing. Discovery never creates prospects or contacts.
11. **AI.** No. Everything is deterministic.
12. **Communication.** None.
13. **Stop, retry, hold, escalate.**
    - Retry: 429, 5xx and transport errors.
    - Fail: 401, 403 and contract errors.
    - Hold: provider not activated.
    - Stop: budget limits.
    - Review: conflicts and same-name artists.
    - Kill switch and pause from Slice 3.
14. **Persistence.**
    - `aire_discovery_*` tables.
    - Work `result_summary` and `aire_pipeline_work_event`.
    - First-party raw evidence in `nexus_executor_results`.
15. **Non-disruption.** LTH is untouched and shadow-only. Migration, cron and providers are all default-off.

## Activation steps (each separately authorised; none done)

1. The custodian applies `20261204180000` (Slice 3), then `20261205090000` (Slice 4), to Production. The Slice 2 lead migrations go first, as already planned.
2. An admin adds and enables discovery areas through `UPSERT_SCOPE` with a reason.
3. To run first-party discovery only, use the Slice 3 activation (worker env, cron, resume). Provider work stays held.
4. To run Ticketmaster:
   - the custodian sets `structured_providers_enabled = true`;
   - the deployment owner sets `AIRE_TICKETMASTER_DISCOVERY_ENABLED=true` and `AIRE_TICKETMASTER_API_KEY`;
   - an operator re-plans the area, which releases any held item.
5. Nexus versions a structured-provider evidence contract before any Ticketmaster-only event is handed off.

## Evidence (local, fictional `.example` data and `ZFIX-*` IDs only)

- `tests/aire-discovery.test.ts` (9 tests):
  - scope administration and roles;
  - held → released provider work;
  - cross-source matching into one event;
  - evidence reuse on re-run;
  - conflicts;
  - relationships;
  - bounded expansion;
  - no paid work;
  - no key leakage;
  - donor mapping rules;
  - page and request bounds;
  - failure classification;
  - occurrence keys;
  - scope validation.
- Slice 3 tests (`tests/aire-pipeline-*.test.ts`) pass unchanged.
- Browser acceptance at `/operator/discovery` on the loopback preview:
  - **Operator:** can plan; providers held; cannot switch the provider (403) or edit scopes (403); short reason rejected (400).
  - **Viewer:** read-only, no controls; plan and worker return 403.
  - **Admin (preview-only local flag):**
    - planning released the held item;
    - the fixture worker produced 5 events, 1 cross-source event and 1 prevented duplicate;
    - Cairn Echo was crawled once;
    - Millgate Tones was flagged as a same-name pair;
    - 3 Ticketmaster-only events were held from the Nexus handoff;
    - LTH showed shadow-only.
  - **Layout:** no horizontal overflow at 375 px.
