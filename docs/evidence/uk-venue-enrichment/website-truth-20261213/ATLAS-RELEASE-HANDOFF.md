# UK-20 quality → operational enrichment: release handoff for Atlas (2026-12-13)

Owner direction (2026-12-13): integrate the quality work, activate the authorised provider limit removal,
restore productive enrichment within existing balances, and show persisted results through the existing
pipeline. Publication requirements, image rights, contact delivery permission and identity verification unchanged.

## Candidates (exact heads)

| # | Repo / branch | Head | State | Local evidence |
|---|---|---|---|---|
| 1 | AIRE `feat/uk20-website-truth-quality` → PR #151 | e0969f8f311443fd91f46436c693fbe7368606f9 | open, CI green, CLEAN; merge awaiting owner approval in session | receipt e0969f8 (typecheck, lint, 1,266 tests, build) |
| 2 | AIRE `feat/uk20-website-truth-quality-2` (stacked on 1) | a657d4d4a3ad1a869a8c46cf9d7b9490cf2321bc (includes 6930956) | local, unpushed; open after 1 merges | receipt a657d4d (typecheck, lint, 1,279 tests, build, uk20:regression) |
| 3 | AIRE `claude/provider-throughput-0c1e7b` | 55075fb | local, unpushed | session local_a8476c8c: typecheck, tests 0 failures, 8 SQL tests on local Postgres |

## What 2 changes in production behaviour

- AIRE accepts an optional, bounded `crawlBudget.adaptiveExtension` (≤ +12 pages, +26 requests, 120 s, 20 MB; tier-2 hire/room pages and PDFs only). Absent → unchanged behaviour.
- VENUE_FACTS results carry one additive fact `venueProfile` (`aire.venue-profile.v1`, `reviewRequired: true`): description, rooms, capacities, facilities, contact purposes (ambiguous = UNCLASSIFIED), photo counts (no rights change), missing reasons. Consumers that do not know the field ignore it.
- `npm run uk20:regression` is the permanent quality gate (floors in scripts/uk20/benchmark/floors.json).

## Nexus adoption of the adaptive budget (Nexus owner)

AIRE only extends when the request carries the field. Nexus request builders send fixed budgets
(e.g. scripts/build-continuous-directory-queue.mjs: maxPages 8 / maxRequests 14), and Nexus's own
validator (src/contracts/resources-v2-shared-contracts.mjs `crawlBudget`) must accept the field first.
AIRE's in-process continuous directory verification uses its own 4-page budget for website/email
verification, which this change does not alter. Proposed value:

```json
"adaptiveExtension": { "maxExtraPages": 12, "maxExtraRequests": 26, "maxElapsedMs": 120000, "maxTotalBytes": 20000000,
  "dimensions": ["VENUE_FACTS:SPACES","VENUE_FACTS:CAPACITY","VENUE_FACTS:FACILITIES","VENUE_FACTS:ACCESSIBILITY"], "tiers": [2] }
```

Batch scopes must allow `maxRequests + maxExtraRequests` per venue (AIRE refuses otherwise).

## Provider activation order (from the provider-throughput session)

1. Release 3's migration. 2. Record a fresh balance reading for each provider (month 2026-12). The last Brave
reading is 31 Oct and implies ≈ $3.41 left, not $10 / 2,000: needs an owner-signed-in dashboard read.
3. Serper allowance from the fresh reading (≈ 47,539,000 micro-USD / 47,539 requests). 4. Brave stays 10,000,000 / 2,000.
5. Throughput rows (`enabled=true`, `daily_limit=NULL`, owner authorisation reference). 6. Re-enable allowances.
7. Lift the 16 Nov disabled start (Nexus #133) for Resources processing.

Safeguards retained: balance observation and Brave $0.50 reserve, per-run caps, spend cap, spacing, cache/dedupe, fail-over, policy hash.

## Not yet available

No persisted operational results exist from the improved engine: processing stays disabled until 1–3 are
integrated and released and step 7 is lifted.
