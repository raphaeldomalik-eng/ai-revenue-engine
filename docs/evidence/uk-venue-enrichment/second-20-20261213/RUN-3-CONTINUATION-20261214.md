# Second UK-20: 2026-12-14 continuation results

- Liverpool Cricket Club: PUBLISHED, ACCEPTABLE 93 (capacity below 60), browser-verified. Totals: 9 published, 8 high-quality.
- Retry attempt 3, existing gate, no DDL (run 2026-12-14 04:50 UTC, experiment uk-second-20-retry3-stgiles-yeoldecock-20261214, Nexus efefdc9, AIRE c7722a6):
  - ST GILES HOUSE HOTEL: website discovered and verified, https://www.stgileshousenorwich.com/ (5 crawl requests, 0 search requests).
    HELD VENUE_EVIDENCE_COMPLETION_REQUIRED; enrichment continues through the normal primary queue.
  - Ye Olde Cock Tavern: SEARCH_HELD (0 new paid requests: the 13 Dec queries were still within the 24 h search-result cache and were reused; no aligned candidate. Correction, 2026-12-14: an earlier note said "search capacity held". That was wrong; capacity was available). Its authorised attempts are now used.
- Pending at scheduled backoff, not overridden: Mareida VERIFY at 2026-12-14 15:56 UTC; Spices ENRICH at 2026-12-15 03:27 UTC.
- Attempt 4 (Bude, Civic Hall, Clock Barn, Wyllyotts) waits on custodian migration 20261214130000.
- The Lanesborough: AIRE group-operator support is released (AIRE #162, production c7722a6); Nexus scoped identity is merged (#167).
  The materializer migration 20261214150000 is not applied, so it is held, not collapsed.
- Unit 7 (render) waits on the SA render lane. Langley's is held (invalid TLS).
- The eight high-quality listings were not reprocessed.
