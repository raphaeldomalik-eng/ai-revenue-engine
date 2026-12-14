# Second 20-venue experiment — run 1 (2026-12-13 14:44–14:48 UTC)

Engine: AIRE production ae423df (dpl_85vaJxFpcXvQMcyHBP9G6Tb3Dpv7). Nexus 2fa2af2, cohort mode `uk-second-20-20261213`,
Railway deployment 0b0d8ea1-edc1-4d5c-8f23-db504bb6fa57 (start command restored to `--primary`, restart ON_FAILURE afterwards).
Controls: AIRE nexus_directory_adaptive_budget enabled (26 extra); integration.directory_cohort_subject 20 rows enabled, expires 2026-12-20.

## Outcome
Published 0 / 20. Held 19, failed 1. No venue reached enrichment, so the adaptive budget and venueProfile were not exercised.
Inventory → published conversion: 0%. Elapsed 223 s. Provider searches 19 (Serper 17, Brave 2). Website requests 40. Emails 0.

| # | Venue | Stage reached | Website chosen | Result / exact reason |
|---|---|---|---|---|
| 1 | Spices and Spirits | Discovery | none (TripAdvisor, Facebook only) | SEARCH_HELD |
| 2 | Pizza Pilgrims Canary Wharf | Not admitted | — | COHORT_FRESH_ADMISSION_REQUIRED (first_pass=false: prior history on subject/URL) |
| 3 | Unit 7 London | Discovery | none (Frieze, ArtRabbit, RA) | SEARCH_HELD |
| 4 | Bude Beach Hut Weddings | Discovery | none (Hitched, Facebook) | SEARCH_HELD |
| 5 | ANRÁN Torquay | Verification | theweddingcarhirepeople.co.uk (wrong business) | WEBSITE_IDENTITY_UNRESOLVED (correctly refused) |
| 6 | Carr Bank Wedding Venue | Verification | carrbankweddings.com (correct) | FAILED INVALID_CRAWL_WARNINGS (Nexus contract rejects AIRE crawl warnings: >256 chars or duplicate) |
| 7 | St Giles House Hotel | Verification | thespastgiles.co.uk/contact-us (wrong) | WEBSITE_IDENTITY_UNRESOLVED (correctly refused) |
| 8 | The Lanesborough Hotel | Discovery | — | DIRECTORY_EXECUTION_DEFERRED |
| 9 | The Shaw Theatre | Verification | shaw-theatre.com/whats-on/... (event page, not root) | VENUE_EVIDENCE_COMPLETION_REQUIRED |
| 10 | Wyllyotts Theatre | Discovery | none (TripAdvisor, Facebook, LinkedIn) | SEARCH_HELD |
| 11 | Tower Of Song | Not admitted | — | COHORT_EXACT_QUEUE_PAYLOAD_REQUIRED (no product-queue payload) |
| 12 | The Wardrobe Leeds | Discovery | none (Companies House) | SEARCH_HELD |
| 13 | Ye Olde Cock Tavern | Discovery | none (TripAdvisor; Greene King page not chosen) | SEARCH_HELD |
| 14 | Cary Arms and Spa | Discovery | none (aggregators) | SEARCH_HELD |
| 15 | Langley's Restaurant | Discovery | none (Facebook only) | SEARCH_HELD |
| 16 | Mareida Restaurant | Discovery | none (OpenTable, Instagram) | SEARCH_HELD |
| 17 | Civic Hall | Verification ×2 | two different towns' civic halls | WEBSITE_IDENTITY_UNRESOLVED (name ambiguous; correctly refused) |
| 18 | Clock Barn Hall | Discovery | none | SEARCH_HELD |
| 19 | Golf World Stansted | Discovery | none (directories) | SEARCH_HELD |
| 20 | Liverpool Cricket Club | Verification | liverpoolcricketclub.co.uk/membership/membership-form/ (deep page) | VENUE_EVIDENCE_COMPLETION_REQUIRED |

## Root causes (website discovery, the first pipeline step)
1. Query construction: names quoted verbatim incl. inventory suffixes ("ANRÁN : Luxury Boutique Wedding Venue",
   "The Wardrobe Cafe Bar & Jazz Club", "langley`s restaurant"); missing towns become `"united kingdom" "united kingdom"`.
2. One query per venue; no alternative query when results are aggregator-only, although per-run caps allow 2 Brave + 8 Serper.
3. Candidate selection keeps deep URLs (membership form, what's-on event, contact page) instead of the site root.
4. Nexus/AIRE contract mismatch on crawl warnings (Carr Bank, correct site found).
5. Two subjects could not be admitted from the product queue (prior history; no payload).

Identity safeguards worked: all three wrong-business candidates were refused.
