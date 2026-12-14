# Second 20-venue experiment, controlled discovery retry (2026-12-13)

Run 1 results are preserved unchanged in RUN-1-RESULTS.md.

## Engine
- AIRE f9a82e0 (PR #155), deployment dpl_7HvHnfKc3pSdsHZmsN5pGjwAaNTD.
- Nexus 65ded2e (PR #151) for the retry run, then a3083bf (PR #152) for the re-drive.
- Event Suite migrations applied:
  - resources_cohort_discovery_retry (one marked retry per subject; 20 subjects authorised);
  - resources_terminal_history_predicate_grant.
- Railway retry run: deployment 130fac0c. Re-drive of pending rows: deployment 23cd7722. Normal worker restored: deployment 37cbc695 (`--primary`, ON_FAILURE).

## Totals
- 5 of 20 published (run 1: 0 of 20). Publication was automatic under the four requirements, with no manual websites.
- Paid searches: 37 (Serper web 26, Serper Places 5, Brave 6) = $0.061, or $0.0122 per publication. Including run 1's $0.027, cumulative cost is $0.088, or $0.018 per publication.
- Website requests: 102 in the retry plus 35 in the re-drive. Elapsed time: 378 s plus 89 s. Emails sent or queued: 0.

## Published
| Venue | URL | Site | Email domain | Notes |
|---|---|---|---|---|
| Pizza Pilgrims Canary Wharf | https://www.eventsuite.pro/resources/venues/london/pizza-pilgrims-canary-wharf | pizzapilgrims.co.uk/pizzerias/canary-wharf/ (branch landing page) | pizzapilgrims.co.uk | Good description; address correct |
| ANRÁN | https://www.eventsuite.pro/resources/venues/torquay/anr-n-luxury-boutique-wedding-venue | anran.co.uk | anran.co.uk | One-line description; street address is the postcode only; city shown as Torquay (TQ13 is the Bovey Tracey area) |
| Tower of Song | https://www.eventsuite.pro/resources/venues/birmingham/tower-of-song-music-venue | towerofsong.co.uk | gmail.com (published on the venue site) | Thin one-line description |
| The Wardrobe | https://www.eventsuite.pro/resources/venues/leeds/the-wardrobe-cafe-bar-jazz-club | thewardrobe.co.uk | thewardrobe.co.uk | Good description and address |
| Cary Arms & Spa | https://www.eventsuite.pro/resources/venues/torquay/cary-arms-and-spa | caryarms.co.uk | caryarms.co.uk | Weak description (awards news line); duplicated address; all-caps name |

## Not published (exact reason)
| Venue | Stage | Reason |
|---|---|---|
| The Lanesborough | Discovery | SEARCH_HELD: 6 ladder searches produced no candidate that passed the alignment rules |
| Ye Olde Cock Tavern | Discovery | SEARCH_HELD: 6 searches, no aligned candidate |
| Civic Hall | Discovery | SEARCH_HELD: 6 searches, no aligned candidate (generic name; gov.uk row) |
| Unit 7 London | Identity | NAME_ALIGNED_WITHOUT_LOCATION_OR_IDENTITY_PROOF on unit7london.com (both hosts) |
| Wyllyotts Theatre | Identity | NAME_ALIGNED_WITHOUT_LOCATION_OR_IDENTITY_PROOF on wyllyottstheatre.co.uk |
| Clock Barn Hall | Identity | 3 candidates: 2 with no same-entity evidence, 1 ADDRESS_POSTCODE_CONFLICT |
| Langley's Restaurant | Identity | langleysrestaurant.co.uk: retrieval of 1 page established no identity |
| Bude Beach Hut Weddings | Classification | Only candidates were directories (visitbude.info, cornwallweddings.co.uk); no first-party site. Hold is correct |
| Spices and Spirits | Classification | VENUE_EVIDENCE_COMPLETION_REQUIRED: ORGANISATION_VENUE_CONFLICT on a restaurant site |
| St Giles House Hotel | Classification | VENUE_EVIDENCE_COMPLETION_REQUIRED: only LocalBusiness on the site; no event-venue evidence retained |
| The Shaw Theatre | Classification | VENUE_EVIDENCE_COMPLETION_REQUIRED: the site states "446-seat theatre available to hire", but ticketing/media language kept the classification below high confidence. Likely a false hold |
| Liverpool Cricket Club | Classification | VENUE_EVIDENCE_COMPLETION_REQUIRED: ORGANISATION_VENUE_CONFLICT (club and venue); the other candidates were unresolved |
| Golf World Stansted | Rule 4 | Run 1 permission defect fixed (PR #152); re-drive then held at CLASSIFICATION_CONFLICTING |
| Mareida Restaurant | Infrastructure | DNS EBUSY during robots.txt; the re-drive was deferred by AIRE (DIRECTORY_EXECUTION_DEFERRED, available 2026-12-14) |
| Carr Bank | Contract defect | VERIFY of carrbankweddings.com still fails INVALID_CRAWL_WARNINGS after the AIRE fix. Another warnings path is unbounded. Open defect |

## Conversion
- Inventory to website identity verified: 11 of 20, of which 10 are first-party (Bude verified only against a directory page).
- Verified first-party to published: 5 of 10.
- Inventory to published: 5 of 20 (25%).
