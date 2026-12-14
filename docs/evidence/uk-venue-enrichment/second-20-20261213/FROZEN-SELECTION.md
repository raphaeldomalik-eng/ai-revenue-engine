# Second UK experiment: frozen selection, method and scoring (2026-12-13)

Frozen before any crawl, provider call or inspection of these venues. Nothing below may change after the run.

## Selection rule (performance-blind)
- Population: `integration.resources_initial_inventory_subject` (snapshot, 15,800 GB subjects) joined to
  `public.resource_venue_candidate` in Event Suite production (sbmcrnpdilmpybomxwox).
- Eligible: candidate_status qualified or needs_review; business status operational or unknown; not promoted
  to a listing; not a duplicate; no AIRE `nexus_directory_work_receipt` for the identity key (never processed);
  not in the original UK-20.
- Kind: first matching rule over lower(primary type + provider types + name):
  hotel (hotel|lodging|inn) > theatre > music venue (live_music_venue|night_club|music venue|jazz|concert) >
  wedding venue > pub (pub|tavern|arms) > restaurant (restaurant|bistro|brasserie) >
  community hall (community_center|…hall) > sports club (sports_club|golf|cricket|rugby|football|bowls|tennis|social club) >
  conference/event venue (convention_center|banquet_hall|conference|event_venue|events).
- Order within kind: sha256("uk-second-20-20261213:" || candidate_id) ascending; take the first eligible.
- Quotas: conference/event 3, wedding 3, hotel 2, theatre 2, music 2, pub 2, restaurant 2, community hall 2, sports club 2.
- Skipped because already processed in AIRE (rule, not judgement): Great Hall Reading, Paisley Town Hall, Vinegar Yard,
  Pizza Express Jazz Club, Verdict Jazz Club, The Jazz Bar, Foundry Brecon, West Road Concert Hall, Queens Road Baptist Centre,
  Grand Central Manchester, O'Rileys, Imperial Mexborough, Stonemasons Arms, Rutland Arms, Wooden Cross, Ardhowen,
  Bush Theatre, Lamproom, Tom Thumb.
- Website known or requiring discovery is recorded from the pipeline's own first step, not used to select.

## The 20
| # | Kind | Candidate | Name as held | City as held |
|---|---|---|---|---|
| 1 | conference | 6228caed-a3e3-4573-947c-d4af2b1c599f | Spices and Spirits | Reading |
| 2 | conference | 82ae88b6-6152-4b20-be46-9b5f69561544 | Pizza Pilgrims Canary Wharf | London |
| 3 | conference | 707a748b-facf-48bd-bcc0-5774416c4cb2 | Unit 7 London | London |
| 4 | wedding | ac4dc3da-f0c0-4f29-8cff-2da59dc11899 | BUDE BEACH HUT WEDDINGS | — |
| 5 | wedding | 84f73399-dac6-44e3-b3ef-1c024bac24a2 | ANRÁN : Luxury Boutique Wedding Venue | Torquay |
| 6 | wedding | 2c65bf89-4757-43da-a435-04a194fcfeea | CARR BANK WEDDING VENUE | — |
| 7 | hotel | e0778c56-2643-4d95-b93c-b0409569c984 | ST GILES HOUSE HOTEL | — |
| 8 | hotel | 8f9fe9c6-9fdc-4457-a911-6dcd32e2b70e | THE LANESBOROUGH HOTEL | — |
| 9 | theatre | 04e139cf-e7ba-4141-b9f9-a0538027173b | The Shaw Theatre | London |
| 10 | theatre | e30b521e-e620-41b2-9bfd-dc375425aa99 | Wyllyotts Theatre | Enfield |
| 11 | music | e99c43f1-1bb3-4690-b93e-bb4dfdb6e3b3 | Tower Of Song Music Venue | Birmingham |
| 12 | music | f2276bd4-a74f-412e-a20c-b57605105327 | The Wardrobe Cafe Bar & Jazz Club | Leeds |
| 13 | pub | 6fc75d03-a5ae-4b5e-b1aa-f75d0be3f13c | Ye Olde Cock Tavern | London |
| 14 | pub | ef8fb737-cc5a-4676-b40a-4ba1c7208d3b | CARY ARMS AND SPA | — |
| 15 | restaurant | e6edc75f-dde1-4e03-8b14-ae134f5b8248 | LANGLEY`S RESTAURANT | — |
| 16 | restaurant | 8acbe3e0-572e-429d-bc5c-06fa48dc7aca | Mareida Restaurant | London |
| 17 | community hall | f91bd0f5-7bde-4d37-8a2b-0b030e0e981f | CIVIC HALL | — |
| 18 | community hall | de7ea8d4-ba81-46c6-a0d1-65afb9247ae4 | CLOCK BARN HALL | — |
| 19 | sports club | 988258ca-a6b0-4b28-bf46-9b100941613c | GOLF WORLD STANSTED | — |
| 20 | sports club | 92eceb97-31b0-4239-ad70-fbee0bdc1b79 | LIVERPOOL CRICKET CLUB | — |

## Engine revision
The AIRE main merge commit that contains PR #152 (head a657d4d4a3ad1a869a8c46cf9d7b9490cf2321bc), as deployed,
with the provider-throughput change and Nexus sending `crawlBudget.adaptiveExtension` (VENUE_ADAPTIVE_EXTENSION values).
The serving revision is recorded before the first venue runs. No engine change during the experiment.

## Scoring (same as UK-20)
- scripts/uk20/website-truth-benchmark.ts v2 per-field rules at a657d4d: completeness = published items found / published
  items available; accuracy = correct / (correct + incorrect); missing and incorrect counted apart; withheld (UNCLASSIFIED)
  contacts and unverifiable assertions outside accuracy. Fields: description, rooms, capacities, facilities, contacts, photos.
- Added fields, same definitions: official website and identity (correct site, correct venue), accessibility (as facilities),
  event suitability (stated event uses).
- Ground truth: independent inspection of each official website by a reviewer who does not see the engine output.
- Published content is scored as it appears on the public listing; operational measures: provider credits, crawl requests,
  elapsed time, website discovery success, publication under the existing four rules, automatic or not, exact reason if not.
- Conversion = high-quality published listings / 20. "High quality" fixed now: published, description present and accurate,
  at least one room or capacity or facility stated, no incorrect field.
