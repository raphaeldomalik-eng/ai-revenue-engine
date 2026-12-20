# UK-wide music intelligence: AIRE → Nexus → Prestige Intelligence

Status: code and migration delivered on branch `claude/sleepy-goodall-eh78gu`. **Nothing activated.** The retention migration is not applied, no scope exists, structured providers are off, no credential is deployed. No provider spend.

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
