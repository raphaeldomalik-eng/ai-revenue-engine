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
4. Update ACP's `createChartmetricService` to delegate to AIRE `POST /api/integrations/nexus/chartmetric` (signed with `NEXUS_HMAC_SECRET`), remove ACP's unconfigured `/api/cron/chartmetric-refresh` cron entry, and delete local `.env.local` `ACP_CHARTMETRIC_REFRESH_TOKEN`.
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
