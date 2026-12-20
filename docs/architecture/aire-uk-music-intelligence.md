# UK-wide music intelligence: AIRE → Nexus → Prestige Intelligence

Status: code and migration delivered on branch `claude/sleepy-goodall-eh78gu` (code commit `48493fae757b5aa5c5a65a54136f041b54e37332`; this handover is committed after it). Development moves to a local Windows environment. **Nothing activated.** The retention migration is not applied, no scope exists, structured providers are off, no credential is deployed. No provider spend.

## Decisions (reconciled, not re-assessed)

- Permissions are the owner's existing LTH agreements, used for internal research only (Prestige Music Intelligence, not commercial). Licensing was not re-assessed. Only restrictions encoded in LTH production were carried over.
- **Ticketmaster rules carried from LTH** (`utils/last-train-home/event-source-policy.ts`): 12 h freshness, **0 days retention after the event**, 24 h removal. `src/discovery/source-policy.ts`.
- **Historical statistics:** event content is deleted once the event date passes. Content-free monthly counts (market, scope, month, events, cancelled; no title, venue, performer, URL or id) are kept in `aire_discovery_event_stat`. This rests on counts not being Event Content; the owner confirms that reading.
- **London stays with LTH.** `validateScope` refuses any provider scope within 35 km of London plus its radius (`DISCOVERY_SCOPE_LONDON_RESERVED`). AIRE makes no London Ticketmaster call; no duplicate acquisition, LTH freshness untouched. London evidence reaches Nexus through the LTH route Nexus designed (`lth-event-intake-contract.md`).
- **One mechanism:** the existing GB Ticketmaster adapter, scopes, worker, register and Nexus catalogue read. No new adapter, register or canonical writer.

## UK programme (`src/discovery/uk-programme.ts`)

18 disabled scopes (England 12, Wales 1, Scotland 3, Northern Ireland 1 plus Cambridge), outside London, 45-day window, 2–5 pages each. Worst case **≈ 55 calls/day** (≤ 5,500 events/day), planned once per day; plan once per day only. The account's actual daily allowance is unknown to me (LTH's review cites the default 5,000/day for the Open API).

## Nexus handoff correction

AIRE marked provider-only events `HELD_CONTRACT_GAP`. That was stale: the `EVENTS` section of `aire-local/industry-catalogue-read@1` carries them without a provider filter, and Nexus's `integration.research_event_occurrence` stores `providers` as free text with `data_scope = PRIVATE_RESEARCH`. Handoff state is now `CARRIED_BY_EVENT_CATALOGUE_READ`.

## Retention enforcement

`aire_discovery_apply_provider_retention` runs on each pipeline-worker tick (independent of provider activation); `aire_discovery_remove_provider_record` handles 24 h removals. Mixed provider/first-party events keep first-party evidence only.

## Remaining blockers (exact)

1. **Nexus retention (demonstrable restriction).** Nexus's candidate pull retires rows AIRE stops offering (`retired_at`) but keeps their content. Ticketmaster-derived rows in `integration.research_event_occurrence` would outlive the 0-day rule. Nexus owner: purge or blank content of retired rows where `providers` includes `TICKETMASTER`, within 24 h. Until then, activation should not offer Ticketmaster events to Nexus.
2. **Custodian actions:** apply migration `20261220060000`; set `structured_providers_enabled`; deployment env `AIRE_TICKETMASTER_DISCOVERY_ENABLED` and `AIRE_TICKETMASTER_API_KEY`; admin enables scopes. Key custody and account quota are not visible to me.
3. **WeGotTickets:** LTH's adapter requests `region: London` under affiliate 696; LTH records no agreement text. A UK-wide request and AIRE adapter need the custodian to confirm the affiliate terms do not restrict region or internal cross-product use. The parser is 440 lines of LTH-specific code; porting is the next slice, not done here.
4. **GigXchange / venue network:** registered in the Nexus source register (`gigxchange`, `INTERNAL_CONTRACT`) and read by Nexus; no AIRE acquisition code for it exists. Inventory against `docs/manifests` and the existing seed programme is not done.
5. **Nexus's two outstanding migrations and UK ingestion holds:** not identified in the Nexus repo by name; the owner needs to name them.
6. **Prestige Intelligence receiving evidence:** none; no events have been delivered.

## Handover: completed work

- `src/discovery/source-policy.ts`: Ticketmaster policy (12 h, 0 days after event, 24 h removal, internal research, not publishable) and the London reservation test.
- `src/discovery/contracts.ts`: `validateScope` refuses provider scopes over London.
- `src/discovery/uk-programme.ts`: 18 disabled GB scopes and `programmeBudget` (about 55 calls/day worst case).
- `supabase/migrations/20261220060000_aire_provider_event_retention.sql`: `aire_discovery_event_stat`, `aire_discovery_apply_provider_retention`, `aire_discovery_remove_provider_record`. **Not applied to Production.** Registered in `scripts/lead-preview/database.ts` for tests.
- `src/discovery/store.ts`: `applyProviderRetention`, `removeProviderRecord`.
- `app/api/cron/pipeline-worker/route.ts`: retention runs each tick behind the existing worker gates.
- `src/discovery/handoff.ts` and `app/operator/discovery/discovery-view.tsx`: provider-only events are `CARRIED_BY_EVENT_CATALOGUE_READ`, not held.
- `tests/aire-uk-music-programme.test.ts` (5 tests) and an updated `tests/aire-discovery.test.ts`.

## Verification (cloud session, 2026-12-20)

- `npm test`: 1,555 tests, **1,547 pass, 0 fail, 8 skipped**.
- `npx tsc --noEmit`: clean.
- `npm run lint` (`eslint .`): clean, exit 0.
- `npm run build` was not run.
- Read-only Production evidence: 0 discovery scopes, 0 provider work items, 0 Ticketmaster evidence, 105 first-party evidence rows, 98 events, 45 venues, all GB; `structured_providers_enabled = false`; retention table absent (migration not applied).

## Outstanding dependencies

1. **Nexus retention:** Nexus retires rows AIRE stops offering but keeps content. Ticketmaster rows in `integration.research_event_occurrence` would outlive the 0-day rule. Nexus owner to purge or blank retired rows whose `providers` include `TICKETMASTER` within 24 h. Do not offer Ticketmaster events to Nexus before this.
2. **Migration:** custodian applies `20261220060000` through the established protected route.
3. **Credential custody:** `AIRE_TICKETMASTER_API_KEY` and `AIRE_TICKETMASTER_DISCOVERY_ENABLED` are deployment-owner items. No key was handled or transferred. Whether AIRE shares LTH's key or has its own, and the real daily allowance, are unknown.
4. **Provider activation:** custodian sets `structured_providers_enabled`, an admin enables scopes through `UPSERT_SCOPE` with a reason, then planning releases held work. Not done.
5. **WeGotTickets:** LTH requests `region: London` under affiliate 696 and records no agreement text. Custodian to confirm no regional or internal cross-product restriction, then port the LTH parser (`utils/last-train-home/event-providers/wegottickets.ts`, 440 lines) under AIRE ownership. Not started.
6. **GigXchange and venue network:** `gigxchange` is in the Nexus source register (`INTERNAL_CONTRACT`); no AIRE acquisition code exists. The consolidated inventory is not built.
7. **Nexus's two outstanding migrations and UK ingestion holds:** not identified by name in the Nexus repo. Owner to name them.
8. **Prestige Intelligence receiving acceptance:** none. 0 events delivered; the Nexus read routes and Prestige Intelligence screens are unverified end to end.

## Unresolved questions and gaps

- **Historical aggregates:** the design keeps content-free monthly counts after events expire. That a count is not Ticketmaster Event Content is my reading, not a confirmed permission. Owner to confirm, or drop `aire_discovery_event_stat`.
- **National coverage gaps:** London is deliberately excluded (LTH). Circles are conurbation-centred, so rural England, mid-Wales, the Scottish borders and islands, and Northern Ireland outside the 100 km Belfast circle are uncovered. Dense centres (Manchester, Birmingham) can exceed 500 events in 45 days and truncate; truncation is reported, not hidden. Scope centres and radii are untested against live data.
- WeGotTickets and Communion are not covered nationally, so grassroots coverage is incomplete.

## Exact next actions (local)

1. Pull the branch and run `npm ci`, `npm test`, `npx tsc --noEmit`, `npm run lint`.
2. Get the Nexus retention change agreed with the Nexus owner.
3. Have the custodian confirm Ticketmaster key custody and allowance, and the WeGotTickets affiliate terms.
4. Apply the migration through the protected route, then run one scope (for example `uk-music-leeds-bradford`) with `maxProviderPages` 1 and check the call count against the allowance.
5. Verify Nexus receives the rows and Prestige Intelligence shows them. Only then enable further scopes.
6. Then WeGotTickets, then the GigXchange inventory.
