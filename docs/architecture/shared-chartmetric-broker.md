# Shared Metered Chartmetric Broker (AIRE Custody & Cross-Product Contract)

**Status:** Implemented (Dormant / Fail-Closed — `$0.00` Live Spend Until Owner Activation)  
**Date:** 2026-12-02  
**Owner:** `raphaeldomalik-eng/ai-revenue-engine` (AIRE)  
**Aligned Architecture:** Consolidated Intelligence Architecture (1 Dec 2026) & Chartmetric Developer API Terms (5 Nov 2026 correspondence)

## 1. Reconciled Four-Product Ownership Model

| Product / Repo | Role in Chartmetric Ecosystem | Credential Custody | Cache & Isolation Rule |
| :--- | :--- | :--- | :--- |
| **AI Revenue Engine (`ai-revenue-engine`)** | **Sole shared metered Chartmetric broker**: HTTP transport, token exchange, unified atomic credit ledger, shared/scoped cache, licence guard, and central scheduled refresh coordinator. | **Permanent sole custodian:** server-only `CHARTMETRIC_REFRESH_TOKEN` + `AIRE_CHARTMETRIC_LIVE_ENABLED=false` (fail-closed default). | Partitions cache by `isolation_scope`: `SHARED_INTERNAL` (internal research/derived-output consumers) vs `PRIVATE_TENANT:artist_career_platform:<tenantId>` (strict per-artist isolation). |
| **Artist OS (`Artist-Career-Platform`)** | Retains private artist workspace persistence (`artist.provider_series`, Andy Cortes ID `5712820`), direct artist-consented OAuth (YouTube/Instagram/TikTok/Apple Music), and UI presentation. Delegates future metered Chartmetric refreshes to AIRE `POST /api/integrations/nexus/chartmetric`. | **Pilot-only local token (`ACP_CHARTMETRIC_REFRESH_TOKEN`) retired upon cutover.** No permanent shared credential in ACP. | Mandatory `intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE"` and `tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId }`. Never readable by other ACP tenants, PI, Nexus, or AIRE. |
| **Prestige Nexus (`Prestige-Nexus`)** | Canonical artist identity (`canonical_artist`), external Chartmetric ID mapping, and governed research proposal orchestration (`nexus.research-request.v1` / `nexus.research-result.v1`). | None. | Requests via `SHARED_INTERNAL` (`INTERNAL_RESEARCH_ANALYSIS` or `DERIVED_OUTPUT_INPUT`). |
| **Prestige Intelligence (`prestige-intelligence`)** | Advisory music discovery, proposal-only investment workflow (`/music/investment`, `£0.00`), and Engineering Control Room custody visibility (`/sources`, `INT-MUS-001`). | None (read-only HMAC status check via `GET /api/integrations/nexus/chartmetric/status`). | Consumes Derived Outputs / governed internal research only; raw Chartmetric data never exposed publicly. |

## 2. Licence & Privacy Guardrails (5 Nov 2026 Chartmetric Terms)

Every request to `POST /api/integrations/nexus/chartmetric` (`aire.chartmetric-broker-request.v1`) is validated before any cache lookup or credit reservation:

- **Permitted `intendedUse` allow-list only:** `INTERNAL_RESEARCH_ANALYSIS`, `NON_PUBLIC_CLIENT_WORKSPACE`, `DERIVED_OUTPUT_INPUT`.
- **Hard-blocked (HTTP 403) before cache or network:** missing `licenceConfirmed: true`, or any prohibited flag (`publicStandaloneDisplay`, `redistributeToThirdParty`, `exposeViaApiOrMcp`, `trainThirdPartyAiModel`, `bulkDatabaseClone`, `resellOrChargeForAccess`).
- **Private Artist OS tenant isolation:** Any request with `originatingProduct: "artist_career_platform"` or `intendedUse: "NON_PUBLIC_CLIENT_WORKSPACE"` requires `isolationMode: "PRIVATE_TENANT_ONLY"` and a non-empty `tenantId`. Cache entries are keyed under `PRIVATE_TENANT:artist_career_platform:<tenantId>` and are physically unreachable from `SHARED_INTERNAL` or any other tenant.
- **No duplicate paid calls:** Shared cache keys hash `(isolationScope, operation, path, sortedQueryParams)` and exclude `requestId`. The scheduled refresh planner (`src/nexus/chartmetric/scheduler.ts`) coalesces duplicate shared schedules across PI, Nexus, and AIRE into a single credit while keeping private ACP schedules isolated.

## 3. Existing Pilot Credit Ledger Reconciliation

- Reconciled Chartmetric Developer Console balance (verified 2026-11-27): **12 credits used ($0.12) across pilot experiments; 488 of 500 credits remaining** (`$0.01` = `10,000` micro-USD per request).
- Production spend to date: **$0.00**.
- Default migration state (`supabase/migrations/20261202180000_aire_shared_chartmetric_broker.sql`): **0 enabled allowances, 0 active schedules, `AIRE_CHARTMETRIC_LIVE_ENABLED=false`**. No Vercel cron is enabled until owner activation.

## 4. Owner Credential-Custody Cutover Checklist (When Live Refresh Is Authorised)

1. Apply migration `20261202180000_aire_shared_chartmetric_broker.sql` to AIRE Supabase (`service_role` RLS verified).
2. Provision `CHARTMETRIC_REFRESH_TOKEN` in AIRE Production Vercel env (copying from the retired local pilot token — never committed or logged).
3. Keep `AIRE_CHARTMETRIC_LIVE_ENABLED=false` until inserting one explicitly capped row into `public.aire_chartmetric_allowance` (e.g. `max_credits <= 488`, explicit validity window).
4. Update ACP's `createChartmetricService` to delegate to AIRE `POST /api/integrations/nexus/chartmetric` (signed with ACP's own consumer secret, see §6), remove ACP's unconfigured `/api/cron/chartmetric-refresh` cron entry, and delete local `.env.local` `ACP_CHARTMETRIC_REFRESH_TOKEN`.
5. Only when ready for live spend, set `AIRE_CHARTMETRIC_LIVE_ENABLED=true` in AIRE Production.

## 5. Dormant Two-Artist Cost-Pilot Interface

ACP issue `#224` may prepare an identical-artist-policy comparison without making a provider request through:

- `POST /api/integrations/nexus/chartmetric/pilot`
- Request: `aire.chartmetric-cost-pilot-request.v1`
- Result: `aire.chartmetric-cost-pilot-result.v1`
- Authentication: the existing signed `x-nexus-timestamp` / `x-nexus-signature` envelope.
- Side effects: none. The route does not load Supabase, credentials, cached payloads or schedules.

The request requires exactly:

1. one `PRIVATE_ARTIST` subject and one `DETACHED_BENCHMARK` subject;
2. distinct canonical artist IDs, Chartmetric IDs, tenant IDs and recipient IDs;
3. `VERIFIED` artist identity evidence and `CONFIRMED` recipient-entitlement evidence for both;
4. one shared profile/version and Artist Management policy ID;
5. the supported endpoint set (`ARTIST_CM_STATS` and `ARTIST_FAN_STAT`), with canonical
   `[startInclusive, endExclusive)` windows that do not overlap per endpoint;
6. explicit `OFFSET` or bounded `CURSOR` pagination, including `limit` and `maxPages`;
7. endpoint-specific `STANDARD` or `PREMIUM` tariff, provider-plan/tariff evidence,
   per-request credits, cost-per-credit and premium-entitlement confirmation;
8. an explicit token-exchange tariff and one configured total credit/cost ceiling.

The result assigns deterministic request, idempotency, correlation and receipt IDs to every
planned page. It attributes each page to the canonical artist, Chartmetric artist, product,
tenant, recipient, endpoint, window, tariff and evidence references. Private Andy and detached
benchmark contexts cannot share an isolation scope or reuse each other's cached payload.
For identical scoped requests within one tenant, the plan reports coalesced requests and
credits avoided; it never claims actual provider reuse before a cached/live execution.

`status: "PLANNED_DORMANT_NO_NETWORK"` is a planning receipt only. It does not authorise
provider execution, broker allowance activation, schedule creation, credential provisioning,
database migration, ACP publication or an ACP workspace write.

The offline planner additionally qualifies explicit endpoint families that are **not** part
of the live broker allowlist: catalogue tracks/albums, top tracks, artist playlists,
audience, radio, charts, similar artists and track detail. These items require an explicit
bounded `/api/...` endpoint reference and carry `endpointExecution:
"OFFLINE_CONTRACT_ONLY"`. They never enter `validateChartmetricBrokerRequest`, the live
transport, the allowance ledger or a schedule. Track detail uses a bounded selected-track
set (`maxItems <= 12`) rather than inferring unlimited catalogue traversal.

Published 1/2-credit guide rates may be used only as `PUBLISHED_GUIDE` conditional amounts.
They do not establish account entitlement, premium access, token-exchange cost, balance or
expiry. A detached benchmark recipient stays `UNVERIFIED` unless an authorized private
recipient authority confirms it; public identity or API documentation cannot promote it to
`CONFIRMED`.

### One-Off Metered Operator Gate

`POST /api/integrations/nexus/chartmetric/pilot/operator` is HMAC-signed and separate from
the dormant planning route. It is also off by default. A call reaches the broker only when
both `AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED=true` and the existing
`AIRE_CHARTMETRIC_LIVE_ENABLED=true` gates are enabled.

Before any token or data request, the operator runner requires:

- exact Atlas/runtime adoption, provider-status and tariff evidence references;
- a provider-confirmed tariff for every executable page;
- the direct operator identity and signed private-recipient attestations;
- `AIRE_CHARTMETRIC_PILOT_RECIPIENTS`, a server-only JSON map binding each subject ID to
  the exact permitted `tenantId` and `recipientId`;
- the existing Chartmetric credential through AIRE-only custody;
- one enabled durable allowance with `max_credits <= 220` and enough remaining credit;
- a private AIRE-only scope for the detached benchmark and an ACP-private scope for Andy.

The request runner executes `ARTIST_CM_STATS` entitlement probes only in this narrow
operator canary. Any other family is held as offline-contract-only. A result classified as
an idempotent replay stops the run; failures do not retry. Reserved, charged and
conservatively-accounted credits, plus cache keys and HMAC-authenticated operator
attribution, are retained in the receipt. The 220-credit approval is the one-off combined
ceiling, not a reusable monthly allocation.

### Local One-Off Operator Path

When the permanent AIRE deployment is not yet available, the supported one-off operator
path is `scripts/chartmetric-oneoff-local.mts`. It:

- reads the named existing config file only into the process;
- never prints or writes the refresh token;
- writes its allowance, durable claims and private response cache to an explicitly supplied
  AIRE-local state directory outside ACP;
- acquires an exclusive lease with expiry/kill-file support;
- reserves and settles auth and data claims in that same atomic 220-credit ledger;
- reuses one access token for the run;
- stops on any replay, failure, cap, recipient mismatch or missing evidence.

The script is fail-closed by default. Provider execution requires an explicit `--execute`
argument. Its receipt writes sanitized accounting only; raw provider payloads remain solely
in the private local cache. This path does not create a second permanent broker, recurring
schedule or ACP workspace writer.

## 6. Product Consumer Principals (#138)

`POST /api/integrations/nexus/chartmetric` no longer trusts the request body for identity. Each
consumer signs the unchanged `x-nexus-timestamp` / `x-nexus-signature` envelope with its **own**
server-only secret; the secret that verifies fixes the product and what it may ask for:

| Principal | AIRE secret env | Isolation | Intended uses | Tenants | Live spend |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Prestige Intelligence | `AIRE_CHARTMETRIC_PI_HMAC_SECRET` | `SHARED_INTERNAL` only | `INTERNAL_RESEARCH_ANALYSIS`, `DERIVED_OUTPUT_INPUT` | none | cache-only unless `AIRE_CHARTMETRIC_PI_LIVE_ALLOWED=true` |
| Prestige Nexus | `AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET` | `SHARED_INTERNAL` only | same | none | cache-only unless `AIRE_CHARTMETRIC_NEXUS_LIVE_ALLOWED=true` |
| Artist OS (ACP) | `AIRE_CHARTMETRIC_ACP_HMAC_SECRET` | `PRIVATE_TENANT_ONLY` | `NON_PUBLIC_CLIENT_WORKSPACE` | exactly `AIRE_CHARTMETRIC_ACP_TENANT_IDS` (comma list) | cache-only unless `AIRE_CHARTMETRIC_ACP_LIVE_ALLOWED=true` |

- A mismatch of product, isolation mode, intended use or tenant is refused with HTTP 403 before any
  cache lookup, replay, credit reservation or provider call.
- The legacy shared `NEXUS_HMAC_SECRET` identifies no product: the broker returns
  `403 CHARTMETRIC_CONSUMER_PRINCIPAL_REQUIRED`. It remains valid only for the aggregate
  `GET …/status` route (no tenant data) and the separately gated pilot routes.
- The registry fails closed (`503 CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID`) if any consumer
  secret is shorter than 32 characters, equals another consumer's secret, or equals
  `NEXUS_HMAC_SECRET`.
- Consumer live permission is additional to, never a substitute for, `AIRE_CHARTMETRIC_LIVE_ENABLED`,
  the credential and an enabled allowance. A cache-only consumer's miss returns
  `409 CHARTMETRIC_CONSUMER_CACHE_ONLY` with zero credits reserved.

Consumer configuration stays in the consumer's protected environment: Prestige Intelligence
already reads `AIRE_CHARTMETRIC_HMAC_SECRET` (falling back to `NEXUS_HMAC_SECRET`) for its broker
bridge, so pairing PI means setting that key to the PI principal secret; no PI code change is needed.

## 7. Replay Isolation

An idempotency key is permanently bound to the request that first claimed it. A replay is honoured
only when isolation scope, cache key, originating product, tenant, intended use and operation all
match the original ledger row (`20261204090000_aire_chartmetric_replay_scope_binding.sql`, and the
same rule in the in-memory and local file stores). Any variation returns
`DENIED / CHARTMETRIC_IDEMPOTENCY_KEY_REUSED` without a payload, ledger row or credit.

## 8. Central Refresh Scheduler Readiness

`GET /api/cron/chartmetric-refresh` is implemented but **not scheduled** (no `vercel.json` entry).
It requires the `CRON_SECRET` bearer and `AIRE_CHARTMETRIC_SCHEDULER_ENABLED=true`, otherwise it
returns `CHARTMETRIC_SCHEDULER_DISABLED` before any database read. Each due schedule runs through the
same broker path (global live switch, credential, allowance, per-run cap
`AIRE_CHARTMETRIC_SCHEDULER_MAX_REQUESTS`, default 10). A schedule row whose stored isolation scope
does not match its product/tenant is rejected (`CHARTMETRIC_SCHEDULE_SCOPE_INVALID`) and never
executed. Activation (cron entry, schedule rows, live switch) remains a separately authorised step.

## 9. Migration Ledger Reconciliation

AIRE's remote migration history records the version assigned at apply time, not the source filename
prefix. Reconciled 2026-12-04 against `cdcfmnlmshnustrqficy`:

| Source file | Remote ledger version | State |
| :--- | :--- | :--- |
| `20261111100000_resources_inventory_search_acceleration.sql` | `20261112003447` | applied (function wiring verified) |
| `20261117192332_incoming_lead_workflow.sql` | — | **unapplied; held under #123** |
| `20261119064444_incoming_lead_accountability_contact_evidence.sql` | — | **unapplied; held under #123** |
| `20261202180000_aire_shared_chartmetric_broker.sql` | `20261203052721` | applied |
| `20261204090000_aire_chartmetric_replay_scope_binding.sql` | assigned at apply | see #138 receipt |

The release candidate's incoming-leads queue read tolerates the absent #123 hold columns, so the
Production lead list keeps working until those migrations are separately released; #123 write actions
stay unavailable until then.

## 10. Music Discovery Programme and Pilot V2

**Two programmes, one broker.** `MUSIC_DISCOVERY` is shared bulk research; `ARTIST_OS` is private
individual-artist analytics. The programme is derived from the originating product, never supplied by
the caller. Each has its own allowance row, so neither can spend the other's credits, and Artist OS
cannot run discovery queries. Cache and tenant scopes are unchanged.

**Query manifest** (`src/nexus/chartmetric/discovery-pilot.ts`). Recovered from the 25 November 2026
experiments: `GET /api/artist/list/filter` with `code2=GB`, `subTagId=501169` (indie rock),
`career_stage` developing or undiscovered, or `firstReleaseDaysAgo=365`, `limit=200`, sorted by
`sp_monthly_listeners`. Pilot V2 buys the pages not yet retained, then applies the same shape to
punk, post-punk, alternative rock, pop punk, indie pop, emo, shoegaze, grunge and alternative.
It stops at 35 pages; the Music Discovery allowance caps spend at 40 credits.

**Running it once.** Apply migration `20261213180000`, deploy, then:

1. The owner adds the replacement `CHARTMETRIC_REFRESH_TOKEN` to AIRE Production.
2. The release custodian sets `AIRE_CHARTMETRIC_LIVE_ENABLED=true` and
   `AIRE_CHARTMETRIC_DISCOVERY_PILOT_ENABLED=true`, and enables one `MUSIC_DISCOVERY` allowance with
   `max_credits = 40`.
3. Use "Run" on the `/api/cron/chartmetric-discovery` cron job. The receipt lists each query page,
   its status, credits and row count.
4. Set both switches back to `false` and disable the allowance.

The cron entry's yearly schedule exists only to provide the "Run" action. With the pilot switch off it
does nothing. No recurring collection is authorised.

## 11. Recurring Music Discovery programme (17 December 2026, revised)

Owner approval: basic bulk discovery only, never more than 40 credits in a calendar month. The queries follow the Music Intelligence allocation (Prestige-Intelligence #159, #162, #164): stage-independent Growth (G) and Explosive Growth (E) monitoring, GB, sorted by `monthly_diff_percent.sp_monthly_listeners` descending, 200 artists a page (verify by returned row count on the first call).

- The broker's `DISCOVERY_ARTIST_FILTER` now accepts `careerTrend` (`career_trend`: decline, gradual decline, steady, growth, explosive growth), `careerTrendScoreRange` (`career_trend_score[]`, a filter only; the provider has no trend-score sort) and `<period>.<stat>` sort columns for `sp_monthly_listeners` and `sp_followers`.
- `GET /api/cron/chartmetric-discovery-programme` runs only the plan named by `AIRE_CHARTMETRIC_DISCOVERY_PROGRAMME_PLAN`. The only plan is `pi-week-1`: Group A genres (indie-rock, alternative-rock, indie-pop, alternative, punk) x profiles E and G = 10 pages, plus a one-credit reserve for the token exchange (11 in all). Later weeks are added only after the joint first-sweep gate. Pages are idempotent per plan and month, so a repeat run buys nothing. The flag is switched off after the first run until the receipt and Music Intelligence's receiving evidence are posted on Prestige-Nexus#137.
- `aire_chartmetric_open_discovery_month` opens one allowance for the UTC month: 40 credits less anything already spent that month by any Music Discovery allowance (December is exhausted, so nothing runs before January), never beside another active allowance. The broker reserves each page atomically against it.
- Every returned artist is stored once in `aire_chartmetric_discovery_row` (run key, query id, profile code, genre slug, offset, position, observation time, provider id `cm_artist`, name, provider row, new or repeat) and counted in `aire_chartmetric_discovery_observation` (first seen, last seen, times seen). Matching is by provider id only. Each run stores its receipt in `aire_chartmetric_discovery_run`.
- The token exchange is not a ledger line; it is reserved conservatively at one credit per run and reported in the receipt. Britpop is not queried. Artist-level lookups, audience data and platform ids are outside this approval.

## 11. One-off Undiscovered population feasibility test (Prestige-Nexus#137, 18 December 2026)

Five list calls, one each for Indie Rock, Alternative Rock, Punk, Pop Punk and Alternative: UK, career stage Undiscovered, career trend Steady, Spotify monthly listeners 500 to 150,000, first release within 1,825 days, sorted by monthly listeners descending, 200 rows. The population is the provider-reported `total`; no further pages are bought. Alternative (501132) is a parent genre and is sent as `tagId`; the other four are sub-genres sent as `subTagId`. The endpoint has no latest-release filter, so none is sent.

It runs from `GET /api/cron/chartmetric-feasibility` and only when `CRON_SECRET`, `AIRE_CHARTMETRIC_FEASIBILITY_ENABLED=true`, `AIRE_CHARTMETRIC_FEASIBILITY_ALLOWANCE_ID`, the live switch, the credential and the one enabled Music Discovery allowance (named in the environment, at most six credits) all agree. It is separate from the recurring programme, whose flag stays off. Each page has a fixed idempotency key, so running it again replays stored results. The response carries counts, query parameters and credits, never artist records. After the run the switches are set back to off and the allowance is disabled.

## 12. One-off career-stage population matrix

Prestige-Nexus#137, 18 December 2026. `GET /api/cron/chartmetric-population` measures the population for five genres (Indie Rock 501169, Alternative Rock 501167, Punk 501168, Pop Punk 501706 as `subTagId`; Alternative 501132 as the parent `tagId`) by three career stages (Undiscovered, Developing, Mid-level) with only country GB and Spotify monthly listeners 500 to 150,000, sorted by monthly listeners descending, limit 200, offset 0. No career trend, trend score, first-release or latest-release restriction is sent. The population is the provider `total`; no later page is bought. It needs `CRON_SECRET`, `AIRE_CHARTMETRIC_POPULATION_ENABLED=true`, `AIRE_CHARTMETRIC_POPULATION_ALLOWANCE_ID`, the live switch and one enabled Music Discovery allowance of at most sixteen credits (fifteen pages plus one reserved token exchange). Fixed idempotency keys and the broker cache mean a repeat buys nothing. It is independent of the recurring programme, which stays disabled.

## 12. Standard acquisition pilot (MI-16, revised 18 December 2026)

`GET /api/cron/chartmetric-weekly` runs every Friday at 06:30 UTC and buys pages only on the three approved dates (Prestige-Nexus#137, comment 7853781160). The 18 December run of the superseded five-genre, 50-credit plan was the first of the four cycles.

| Date | Sweep | Cells | Credits |
|---|---|---|---:|
| 25 Dec 2026 | LIGHT | Alternative and Indie Rock: Developing, Mid-level | 19 |
| 1 Jan 2027 | FULL | Alternative, Indie Rock and Punk: all three stages | 40 |
| 8 Jan 2027 | LIGHT | as 25 Dec | 19 |

- `aire_chartmetric_open_weekly_run` holds the same dates and ceilings. It opens one allowance per date, valid until midnight UTC; `aire_chartmetric_close_weekly_run` disables it when the run ends. Every other date, a second run, a catch-up and a fifth run open nothing.
- Unchanged: GB, 500 to 150,000 monthly listeners, all trends, 200 rows a page, page 0 of every scheduled cell before any deeper page, deeper pages recalculated from the provider total.
- The receipt and the signed rows read separate `skipped` cells (not due, or no routine query), `gaps` (page not obtained) and `truncatedPages` (population larger than the plan). None of these means that an artist declined or left.
- It needs `AIRE_CHARTMETRIC_WEEKLY_ENABLED=true`, `AIRE_CHARTMETRIC_LIVE_ENABLED=true`, the credential and `CRON_SECRET`. `AIRE_CHARTMETRIC_WEEKLY_ALLOWANCE_ID` is no longer read. To stop it, set either switch to `false` and redeploy.
- After 8 January nothing further is bought until the owner's review.

## 13. Industry-database feasibility test (MI-23, Prestige-Nexus#137, 18 December 2026)

One-off, owner-approved, at most seven credits (six list requests expected) against a dedicated allowance, separate from MI-16 weekly discovery and the MI-21 brand test. Operations `INDUSTRY_PLAYLIST_LIST`, `INDUSTRY_CURATOR_LIST`, `INDUSTRY_RADIO_STATIONS`, `INDUSTRY_FESTIVAL_LIST`, `INDUSTRY_VENUE_LIST` and `INDUSTRY_TRACK_FILTER` resolve in `industry-endpoints.ts` to the six documented GET routes, behind the discovery tariff gate, Music Discovery programme only. Only documented parameters are sent: the playlist route sends `editorial=false` explicitly because the reference defaults it to true; the curator route has no country filter and sends none; the radio route has no paging; pagination (offset above 0) is refused. Rights are unchanged (internal research and derived outputs only). `industry-feasibility.ts` runs the plan fresh (no cached reads), stops at the first request that is not a charged live call, and keeps payloads in the broker's internal cache. The receipt holds parameters, counts and per-field completeness only. Route: `GET /api/cron/chartmetric-industry-test`, inert unless `AIRE_CHARTMETRIC_INDUSTRY_TEST_ENABLED=true` and the named allowance, live switch and credential are present.
