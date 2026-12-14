# Third UK experiment: frozen selection (2026-12-14)

Frozen before any crawl, provider call or inspection of these venues. Purpose: test whether the unchanged automated
pipeline generalises to new venues, rather than re-optimising the first two cohorts. Nothing below may change after the run.

## Selection rule (performance-blind, same as second UK-20 except the salt and the exclusions)
- Population: `integration.resources_initial_inventory_subject` (GB snapshot, 15,800) joined to `public.resource_venue_candidate`
  (Event Suite production sbmcrnpdilmpybomxwox), read-only query run 2026-12-14 ~04:45 UTC.
- Eligible: candidate_status qualified or needs_review; business status OPERATIONAL or unknown; not promoted; not a duplicate;
  never referenced by any `integration.outbox_event` payload (conservative "never processed": excludes the original UK-20, the
  second UK-20 and every other subject Nexus ever dispatched). Eligible after exclusions: 10,683.
- Kind: first matching regex over lower(primary type + provider types + name): hotel (hotel|lodging|inn) > theatre (theatre|theater) >
  music (live_music_venue|night_club|music venue|jazz|concert) > wedding > pub (pub|tavern|arms) > restaurant (restaurant|bistro|brasserie) >
  community hall (community_center|hall) > sports club (sports_club|golf|cricket|rugby|football|bowls|tennis|social club) >
  conference (convention_center|banquet_hall|conference|event_venue|events).
- Order within kind: sha256("uk-third-20-20261214:" || candidate_id) ascending; first N.
- Quotas: conference 3, wedding 3, hotel 2, theatre 2, music 2, pub 2, restaurant 2, community hall 2, sports club 2.
- Names are as held (several are truncated by the source register); they are not corrected and no website is supplied.

## The 20
| # | Kind | Candidate | Name as held | City as held |
|---|---|---|---|---|
| 1 | conference | e0b3b4ca-c9c2-4ae2-a552-000401899bdb | ODEON LUXE Birmingham Broadway Plaza | Birmingham |
| 2 | conference | e1b3026b-5417-4bc7-b898-1540196c09ae | Loki Wine Bar & Shop Knowle | Birmingham |
| 3 | conference | 11d0511d-089a-4705-8d56-1e46f8ad6afe | Talwar Express | Bristol |
| 4 | wedding | 51b531ea-aef3-4a67-b4fb-658ea1e41293 | STABLES WEDDING FARM | — |
| 5 | wedding | 46f9a2c9-4794-43b4-8764-b67c8e83e835 | TOWNEND FARM WEDDINGS | — |
| 6 | wedding | 8ab190cd-b686-4434-8d31-96905159d1b2 | Euridge Weddings | Swindon |
| 7 | hotel | 41f2b1ee-78e6-4eee-b6bb-57823755dbcd | HOLIDAY INN | — |
| 8 | hotel | cf490004-da0c-4e23-b933-81a7f8ea8df4 | ANGEL INN, PETWORTH | — |
| 9 | theatre | 4894e625-fb6a-409a-83d1-aa861ff2adde | Church Hill Theatre | Edinburgh |
| 10 | theatre | 487a3913-46c3-41d6-8f8e-e7f7885156d8 | RNCM Theatre | Manchester |
| 11 | music | 459610e8-a358-5e0b-980a-b55f5dcf06bd | Thatched House Pub | Barking |
| 12 | music | 79175250-3d37-53be-839b-e8876fb82b97 | The Red Lion | London |
| 13 | pub | 4cec0852-f961-4a42-a1ee-f68b7dfa84bd | The Torrisdale Tavern | Glasgow |
| 14 | pub | 9c9d37cd-42fa-405e-97d9-ed97a3a61a4e | The Sportsman Pub | Nottingham |
| 15 | restaurant | 60887778-cf59-44e6-ab7d-316bfe4df0c9 | SUNLIGHT RESTAURANT AND | — |
| 16 | restaurant | 554ad1fd-8a4b-41a5-8eeb-28d3ffdeea06 | Afripot Restaurant | Coventry |
| 17 | community hall | 6f0bd74e-0aac-44c1-bd80-046e700686c4 | KIRKLINTON HALL AND | — |
| 18 | community hall | aa18c9e7-02f2-4ab4-97e1-9436ec351a6d | KINGS HALL / WINTER | — |
| 19 | sports club | e5dc0a56-342e-4f6e-b381-364ded0b8e2e | FAIRFIELD GOLF AND | — |
| 20 | sports club | b6ededfd-b306-4c01-b680-76607db413c7 | ROCHDALE CRICKET,LACROSS | — |

## Run conditions
- Same engine as the second UK-20 after its fixes (Nexus main incl. #164/#166/#167; AIRE main incl. group-operator pages once released),
  same per-run policy (resources-sa-uk-per-run-20261025), same adaptive extension, same four publication requirements, results private.
- Execution target: the SA infrastructure (pi-intel-jhb01 render lane) once the PI owner has installed and activated it; static
  venues may run through the existing primary worker. Not to be run until the owner confirms SA activation.
- Scoring: identical to FROZEN-SELECTION.md of the second UK-20 (website-truth benchmark v2, same high-quality definition).
