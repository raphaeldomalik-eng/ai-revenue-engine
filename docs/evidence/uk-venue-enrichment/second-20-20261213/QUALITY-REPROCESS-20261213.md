# Second-20 quality reprocess: 2026-12-13 (experiment uk-second-20-quality-20261213)

## Released
- AIRE #156 (merge bc5598d), Vercel production dpl_FSzbnRe7jRrdR3h2s9MdvtdCziLD READY. Changes:
  - bounded cached warnings;
  - same-sector identity;
  - profile room, capacity and type hygiene.
- AIRE #158 (merge e4f0d4e) and migration 20261213190000 applied to cdcfmnlmshnustrqficy. This widens the receipt reserved_requests bound from 14 to 40.
- Nexus #153 (merge 2547113) and migration 20261213170000 applied to sbmcrnpdilmpybomxwox. Changes:
  - hire signals;
  - published-profile enrichment;
  - address correction;
  - cohort reprocess.
- Nexus #154 (merge 338452a): the cohort drives a staged pending profile reprocess. Merged but not yet run.

## Cohort runs (Railway, normal start command restored after each)
- Run 1 (deployment 79d211cc, 17:25Z):
  - 47 AIRE crawl requests and 0 provider searches.
  - All 5 ENRICH failed with HTTP 400. Root cause: AIRE `nexus_directory_work_receipt_reserved_requests_check` (<= 14) rejected the adaptive 40-request reservation (postgres log 17:26:10–17:27:09Z). No adaptive ENRICH has ever executed in production.
- Run 2 (deployment 058fcaff, 17:45Z):
  - 11 AIRE crawl requests.
  - The published reprocess was skipped as COHORT_REPROCESS_ALREADY_RUN (fixed by Nexus #154).
  - Shaw and Golf World ENRICH were held by FROZEN_INVENTORY_GATE_HOLDS_REQUEST: the failed attempt (attempt_count=1, no AIRE result) counts as an unresolved website execution.

## Blocked step (needs owner approval)
Set attempt_count 1 → 0 on the five ENRICH outbox rows. AIRE holds zero receipts for them, so the attempts made no requests. The rows are:
- 3fe0345c (ANRÁN)
- f106ca00 (Tower)
- d2e05043 (Cary)
- 75aeeefc (Shaw)
- f7ae82a5 (Golf World)

available_at has already been reset, and manual-retry metadata has been recorded.

## Public listings: content unchanged so far
| Listing | Public URL |
|---|---|
| ANRÁN | https://www.eventsuite.pro/resources/venues/torquay/anr-n-luxury-boutique-wedding-venue |
| Tower of Song | https://www.eventsuite.pro/resources/venues/birmingham/tower-of-song-music-venue |
| Cary Arms | https://www.eventsuite.pro/resources/venues/torquay/cary-arms-and-spa |
| Pizza Pilgrims | https://www.eventsuite.pro/resources/venues/london/pizza-pilgrims-canary-wharf |
| The Wardrobe | https://www.eventsuite.pro/resources/venues/leeds/the-wardrobe-cafe-bar-jazz-club |

Quality conversion remains 2/20 (10%).

## Other holds from run 1
| Venue | Hold |
|---|---|
| Wyllyotts | NO_VENUE_IDENTITY_EVIDENCE on the crawl (the same-sector rule needs the address statement on the crawled pages) |
| Clock Barn | Identity unresolved on all 3 candidate domains |
| Liverpool CC | VENUE_EVIDENCE_COMPLETION_REQUIRED |
| Bude | Only directory pages (visitbude, cornwallweddings) |
| Civic Hall | SEARCH_HELD |
| Carr Bank, Mareida | Pending VERIFY not yet available (backoff) |

## 2026-12-13/14 approved retry of the five enrichments (owner approval: corrections + scoped rerun)
- AIRE #159 (merge a5b4335, migration 20261213200000, Vercel dpl_DKyMwRmUaCc9NoRd5hDW8HsqCPTm): batch scope/receipt bounds 14 -> 40; the receipt reserves base+extension.
- Owner-approved corrections:
  - Nexus outbox: 5 rows attempt 1 -> 0, audit appended.
  - AIRE work receipts: 5 rows request_count 0 and backoff cleared, operatorCorrection recorded.
  - Standing policy resources-sa-uk-per-run-20261025: re-enabled, consecutive_failures 5 -> 0.
- Run 4 (Railway 5c01e9d4, Nexus 338452a), 78 crawl requests:
  - Shaw DELIVERED.
  - ANRAN, Tower of Song, Cary Arms and Golf World crawled (11/24/21/10) but DIRECTORY_ACQUISITION_IDENTITY_BINDING: re-keyed follow-ups did not match the planned key.
- Nexus #155 (3d1c5a2): the re-keyed enrichment binds only when parent, evidence, identity, policy, action, subject, name and URL all match.
- Nexus #156 (18fd5b4): the cohort drives a pending reprocess that has an unconsumed stored result.
- The 4 rows were re-queued (available_at only, audit appended).
- Run 5 (Railway 7b543199, Nexus 18fd5b4), 12 new requests (Shaw profile reprocess); the 4 stored results were consumed with 0 requests:
  - Cary, Tower, Golf World and Shaw PROCESSED and published.
  - Golf World newly published.
  - ANRAN HELD DIRECTORY_ACQUISITION_NAME_CONFLICT (previous content kept).
- Worker restored to `--primary`, ON_FAILURE.
- Published 7/20:
  - Wardrobe
  - Pizza Pilgrims
  - ANRAN
  - Tower of Song
  - Cary Arms
  - Shaw
  - Golf World
- Defects on every page: public lead "Event_venue in <city>." comes from eventsuite-public-next composeLead using the raw venueType; no images shown.
- Space or practical-detail noise:
  - Cary: bedrooms, Wedding FAQs/Gallery
  - Golf World: SUBSCRIPTIONS
  - Pizza: Kids Meal, news headline
  - ANRAN: OUR STORY
- Capacity not projected: Shaw.
- Cycle cost: 136 AIRE crawl requests (58 + 78), 0 provider searches, GBP 0, 0 emails.

## 2026-12-14 listing-quality correction from stored evidence (no re-crawl)

Nexus #157 (merge 674df94) and #158 (merge e6c328e) are deployed on Railway and run with manifest `resources-uk-second20-quality-reprojection-cohort-20261214.json`. The run made 0 website requests, 0 provider searches, 0 emails and no publication decisions.

| Listing | Before | After (live www.eventsuite.pro, verified 01:25 UTC) |
|---|---|---|
| Cary Arms and Spa | 14 spaces including bedrooms, FAQs, gallery and Wellness Suite; no capacities; wifi fragment | 3 rooms with capacities: Conservatory 32, Wheel House 8, Captain's Table 6. 11 junk spaces archived. Full Wi-Fi sentence. 3-sentence description |
| The Shaw Theatre | "Shaw Theatre" as a space; accommodation CTA with phone number; "Weirs Pas-"; transport fragment | Self-named space archived. Accommodation and transport cleared to unknown; "Loading bay". Description: "seating for up to 446 guests…" |
| Golf World Stansted | Evening Reception, SUBSCRIPTIONS and Wedding Breakfast as spaces; staging fact with phone and email | 3 junk spaces archived; staging cleared; bar and AV facts added. Description: "can host up to 78 guests…" |
| Tower of Song | One-sentence "Event uses listed…"; cut-off staging quote | "can host up to 60 guests…", facilities sentence; staging "Stage"; bar and AV facts |
| Pizza Pilgrims | Our Story, Canary Wharf, Kids Meal and "CANARY WHARF GETS REFURBED" as spaces | All 4 archived. No stored AIRE profile, so the marketing description stays (insufficient stored evidence) |
| ANRÁN | "OUR STORY" space; accommodation fragment | Space archived; "On-site accommodation". Reprocess HELD on a name conflict (inventory name defect), so the profile is not used |
| The Wardrobe | Site description; no spaces or facts | Unchanged; no stored profile (insufficient stored evidence) |

Root causes: see the Nexus #157 PR. The pinned Product runtime was stale (seated/unspecified layouts dropped). Heading-derived spaces were consumed without qualification. Raw quote windows were stored as values. Pipeline copy was treated as locked.

Remaining:
- Public Next renders a raw "Event_venue in <City>." lead on all 7 pages, and all-caps names in the H1. Requested from the Public Next session.
- Venue-wide capacities (Shaw 446/100, Golf 78, Tower 60) have no Product capacity model (VENUE_WIDE_CAPACITY_HAS_NO_SPACE_MODEL), so they appear only in the description.
- Images: 0 projected on all 7; candidates held RIGHTS_NOT_CLEARED (correct).

Retries (Nexus #159, manifest `resources-uk-second20-carr-mareida-retry-cohort-20261214.json`; backoff brought forward on 2 rows):
- Carr Bank: the stored VERIFY replay was rejected again with INVALID_CRAWL_WARNINGS. The cache row 3e68636b holds a 556-char warning. AIRE a5b4335 bounds it on read, yet Nexus still rejects, so this is an open contract defect. The second candidate f49c73e9 was not claimed.
- Mareida: AIRE deferred again (DIRECTORY_EXECUTION_DEFERRED); its stored AIRE result is UNRESOLVED.

- Public Next lead fix: the owner assigned it to Antigravity (Prestige-Architecture #19, comment 7683748010, which includes the 7 pages and the all-caps name note). Re-verify the 7 pages once Antigravity releases it.

