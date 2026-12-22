# UK-wide music intelligence: AIRE → Nexus → Prestige Intelligence

Status: code delivered on branch `claude/sleepy-goodall-eh78gu` (PR #227). Corrected 2026-12-20: all deletion, retention and removal code removed (none was ever applied or deployed). There is no migration in this slice. **Activation gated** on custodian steps below. No provider spend.

## Decisions (reconciled, not re-assessed)

- Permissions are the owner's existing LTH agreements, used for internal research only (Prestige Music Intelligence, not commercial). Licensing was not re-assessed. Only restrictions encoded in LTH production were carried over.
- **Ticketmaster retention (corrected 2026-12-20, owner direction).** The published terms establish no universal zero-day post-event retention requirement; the 24-hour obligation concerns **content removal requests**. LTH's zero-day setting and 12 h freshness are LTH's own operational policy for its public listings; public-listing expiry is not historical-intelligence retention and is not carried into AIRE. Nothing is deleted because an event has happened, because Ticketmaster supplied it, or on an assumed 24 h expiry. Past events are historical intelligence (gig history, touring patterns, venue/artist relationships) and are kept. No retention limit is encoded until the applicable agreement text evidences one (`evidencedRetentionLimitDays: null` in `src/discovery/source-policy.ts`). Content removal requests are handled case by case outside this slice; no removal code exists in AIRE. Use is internal research, not publishable.
- **Ticketmaster is a discovery source, not the intelligence database (owner clarification).** Artists and venues are persistent canonical entities, enriched from our own crawler, MusicBrainz, official sites and other permitted sources. They are never deleted or recreated because a listing expired; the existing gig lifecycle already expires listings. A Ticketmaster restriction applies only to Ticketmaster-sourced content, tracked through existing per-source provenance; later enrichment does not remove it, and Ticketmaster does not make independently sourced facts removable. No new retention architecture.
- **No statistics table.** The content-free monthly count table existed only to survive deletion; with no deletion it is removed.
- **London stays with LTH.** `validateScope` refuses any provider scope within 35 km of London plus its radius (`DISCOVERY_SCOPE_LONDON_RESERVED`). AIRE makes no London Ticketmaster call; no duplicate acquisition, LTH freshness untouched. London evidence reaches Nexus through the LTH route Nexus designed (`lth-event-intake-contract.md`).
- **One mechanism:** the existing GB Ticketmaster adapter, scopes, worker, register and Nexus catalogue read. No new adapter, register or canonical writer.

## UK programme (`src/discovery/uk-programme.ts`)

18 disabled scopes (England 12, Wales 1, Scotland 3, Northern Ireland 1 plus Cambridge), outside London, 45-day window, 2–5 pages each. Worst case **≈ 55 calls/day** (≤ 5,500 events/day), planned once per day; plan once per day only. The account's actual daily allowance is unknown to me (LTH's review cites the default 5,000/day for the Open API).

## Scheduled acquisition (`/api/cron/ticketmaster-schedule`, PI-18)

Unattended acquisition for the UK scopes, with no operator session. It adds no crawler, adapter or register.

- **Route:** `GET /api/cron/ticketmaster-schedule`, `CRON_SECRET` bearer, `20 5-9 * * *` UTC in `vercel.json` (five runs a day; planning is idempotent per scope and UTC day, so a later run resumes unfinished work and never repeats a request).
- **What it does:** reads the discovery overview, picks enabled GB Ticketmaster scopes outside the London reservation (re-checked here), plans each once per day with `planScope`, then claims and runs only `EVENT_PROVIDER_DISCOVERY` work through the purpose-scoped claim (`aire_pipeline_claim_work(..., p_purpose)`, migration `20261222120000`). It cannot claim crawl, website-resolution or source-discovery work, and it does not touch `AIRE_PIPELINE_SCHEDULED_CRAWL_ENABLED`.
- **Gates (all existing, plus one):** `CRON_SECRET`; `AIRE_PIPELINE_WORKER_ENABLED`; `AIRE_TICKETMASTER_SCHEDULE_ENABLED=true` (new, default off); `AIRE_TICKETMASTER_DISCOVERY_ENABLED`; `AIRE_TICKETMASTER_API_KEY`; the database pause, kill switch and `structured_providers_enabled`; and the scope's own `enabled`.
- **Bounds:** `AIRE_TICKETMASTER_DAILY_CALL_CAP` (default 60, ceiling 200) limits the pages a day may plan, oldest plan first. A scope that does not fit is reported as deferred, not dropped. The whole run stops at about 200 s and the next run continues.
- **Entitlement:** the provider's own quota headers (`Rate-Limit`, `Rate-Limit-Available`, `Rate-Limit-Over`, `Rate-Limit-Reset`) are stored in each work item's result summary, so remaining allowance is recorded rather than assumed.
- **No duplicate intake:** London scopes are refused (`overlapsReservedLondon`) so Last Train Home's London intake is not duplicated, and the event register resolves the same occurrence from any source to one event with added evidence.
- **Activation order:** deploy, apply the migration through the reviewed release path, set `AIRE_TICKETMASTER_SCHEDULE_ENABLED=true`, then enable scopes in stages (the Leeds-Bradford canary first). Roll back by unsetting the flag; the migration rollback is `release/rollback/purpose-scoped-claim-rollback.sql`.

## Nexus handoff correction

AIRE marked provider-only events `HELD_CONTRACT_GAP`. That was stale: the `EVENTS` section of `aire-local/industry-catalogue-read@1` carries them without a provider filter, and Nexus's `integration.research_event_occurrence` stores `providers` as free text with `data_scope = PRIVATE_RESEARCH`. Handoff state is now `CARRIED_BY_EVENT_CATALOGUE_READ`.

## Retention and removal

No deletion, retention or removal code exists in AIRE for Ticketmaster. A content removal request is handled case by case using existing per-source provenance, applied only to Ticketmaster-sourced content.
## Remaining blockers (exact)

1. **Nexus receiving side (no deletion).** Nexus must not delete or retire content because an event has passed or because Ticketmaster is listed in `providers`. Needed: confirm Ticketmaster provenance stays attributable per source so a content removal request can remove only Ticketmaster-derived content (preserving independently sourced facts), and that Prestige Intelligence projections keep that provenance. Nexus owner to confirm; no bulk retention job is requested.
2. **Custodian actions:** set `structured_providers_enabled`; deployment env `AIRE_TICKETMASTER_DISCOVERY_ENABLED` and `AIRE_TICKETMASTER_API_KEY`; admin enables scopes. No database migration is needed for this slice. Key custody and account quota are not visible to me.
3. **WeGotTickets:** LTH's adapter requests `region: London` under affiliate 696; LTH records no agreement text. A UK-wide request and AIRE adapter need the custodian to confirm the affiliate terms do not restrict region or internal cross-product use. The parser is 440 lines of LTH-specific code; porting is the next slice, not done here.
4. **GigXchange / venue network:** registered in the Nexus source register (`gigxchange`, `INTERNAL_CONTRACT`) and read by Nexus; no AIRE acquisition code for it exists. Inventory against `docs/manifests` and the existing seed programme is not done.
5. **Nexus's two outstanding migrations and UK ingestion holds:** not identified in the Nexus repo by name; the owner needs to name them.
6. **Prestige Intelligence receiving evidence:** none; no events have been delivered.

## Handover: completed work

- `src/discovery/source-policy.ts`: Ticketmaster policy (no automatic expiry, no evidenced retention limit, internal research, not publishable) and the London reservation test.
- (No migration.) The earlier retention/removal migration was withdrawn.
- `src/discovery/uk-programme.ts`: 18 disabled GB scopes and `programmeBudget` (about 55 calls/day worst case).
- (Removed) the per-tick retention call in the pipeline worker.
- `src/discovery/store.ts`: no retention or removal methods.
- (Removed) the per-tick retention call in the pipeline worker; nothing deletes automatically.
- `src/discovery/handoff.ts` and `app/operator/discovery/discovery-view.tsx`: provider-only events are `CARRIED_BY_EVENT_CATALOGUE_READ`, not held.
- `tests/aire-uk-music-programme.test.ts` (5 tests) and an updated `tests/aire-discovery.test.ts`.

## Verification (cloud session, 2026-12-20)

- `npm test`: 1,555 tests, **1,547 pass, 0 fail, 8 skipped**.
- `npx tsc --noEmit`: clean.
- `npm run lint` (`eslint .`): clean, exit 0.
- `npm run build` was not run.
- Read-only Production evidence: 0 discovery scopes, 0 provider work items, 0 Ticketmaster evidence, 105 first-party evidence rows, 98 events, 45 venues, all GB; `structured_providers_enabled = false`.

## Outstanding dependencies

1. **Nexus receiving side:** confirm per-source provenance and request-scoped removal of Ticketmaster-derived content, no deletion by event date. Do not offer Ticketmaster events to Nexus before this is confirmed.
2. **Migration:** none required.
3. **Credential custody:** `AIRE_TICKETMASTER_API_KEY` and `AIRE_TICKETMASTER_DISCOVERY_ENABLED` are deployment-owner items. No key was handled or transferred. Whether AIRE shares LTH's key or has its own, and the real daily allowance, are unknown.
4. **Provider activation:** custodian sets `structured_providers_enabled`, an admin enables scopes through `UPSERT_SCOPE` with a reason, then planning releases held work. Not done.
5. **WeGotTickets:** LTH requests `region: London` under affiliate 696 and records no agreement text. Custodian to confirm no regional or internal cross-product restriction, then port the LTH parser (`utils/last-train-home/event-providers/wegottickets.ts`, 440 lines) under AIRE ownership. Not started.
6. **GigXchange and venue network:** `gigxchange` is in the Nexus source register (`INTERNAL_CONTRACT`); no AIRE acquisition code exists. The consolidated inventory is not built.
7. **Nexus's two outstanding migrations and UK ingestion holds:** not identified by name in the Nexus repo. Owner to name them.
8. **Prestige Intelligence receiving acceptance:** none. 0 events delivered; the Nexus read routes and Prestige Intelligence screens are unverified end to end.

## Unresolved questions and gaps

- **Agreement text:** no retention limit is evidenced; custodian to confirm the applicable Ticketmaster agreement. If it evidences one, set `evidencedRetentionLimitDays` and implement a proportionate rule then.
- **National coverage gaps:** London is deliberately excluded (LTH). Circles are conurbation-centred, so rural England, mid-Wales, the Scottish borders and islands, and Northern Ireland outside the 100 km Belfast circle are uncovered. Dense centres (Manchester, Birmingham) can exceed 500 events in 45 days and truncate; truncation is reported, not hidden. Scope centres and radii are untested against live data.
- WeGotTickets and Communion are not covered nationally, so grassroots coverage is incomplete.

## Exact next actions (local)

1. Pull the branch and run `npm ci`, `npm test`, `npx tsc --noEmit`, `npm run lint`.
2. Get the Nexus provenance/removal-request confirmation from the Nexus owner.
3. Have the custodian confirm Ticketmaster key custody and allowance, and the WeGotTickets affiliate terms.
4. Run one scope (for example `uk-music-leeds-bradford`) with `maxProviderPages` 1 and check the call count against the allowance.
5. Verify Nexus receives the rows and Prestige Intelligence shows them. Only then enable further scopes.
6. Then WeGotTickets, then the GigXchange inventory.
