# UK-100 enrichment experiment: frozen cohort (2026-12-14)

Frozen before any crawl, provider call or inspection of these venues. Nothing below may change after admission.
Supersedes the unrun third UK-20 (uk-third-20-20261214), which is not to be run.

## Selection rule (performance-blind)
- Population: integration.resources_initial_inventory_subject (GB, 15,800) joined to public.resource_venue_candidate
  (Event Suite production), read-only, 2026-12-14 ~05:20 UTC.
- Eligible: candidate_status qualified or needs_review; business status OPERATIONAL or unknown; not promoted; not a duplicate;
  never referenced by any integration.outbox_event payload (excludes UK-20, second UK-20 and everything ever dispatched). 10,683 eligible.
- Category (first match): name regex in order hotel > wedding > theatre/music > restaurant/pub/bar > sports/civic/community >
  generic event words (events, conference, hall, manor, barn, estate, house, castle, centre, venue, suite); then provider types
  (generic event_venue/point_of_interest/establishment/service ignored); then event_venue → wedding & event.
  Pools: hotels 2,040; restaurants/pubs/bars 478; wedding/event 4,924; theatres/live music 53; sports/civic/community 486.
- Geography: postcode area from the held address → London, South East & East, South West, Midlands, North, Wales, Scotland,
  Northern Ireland, or "no postcode held".
- Order: within category and stratum by sha256("uk-100-20261214:" || candidate_id); then round-robin across strata; first 20 per category.
- Batches: within each category the n-th selected venue goes to batch ((n-1) mod 5)+1 → 4 per category per batch, 7–8 strata per batch.
- Names are as held (several truncated by the source register); nothing corrected, no website supplied. Known inventory noise is kept
  (e.g. an office centre matched as "bar" from the place name Potters Bar; inflatable/studio businesses typed event_venue) and
  reported separately as correctly held non-venues.
- Website complexity is not knowable without inspecting the venues; it is recorded from the run (static / render-required /
  group-operator property / no website) rather than used to select.

## The 100
| # | Batch | Category | Region | Candidate | Name as held | City as held |
|---|---|---|---|---|---|---|
| 1 | 1 | Hotels and hospitality | London | 68e835e0-6c89-41cc-8255-dd4b87bfb4db | CHANCERY ROSEWOOD HOTEL | - |
| 2 | 1 | Hotels and hospitality | Scotland | 32f7e18f-73ec-47d4-b17e-ae602da51302 | Glen Clova Hotel | Dundee |
| 3 | 1 | Hotels and hospitality | South East and East | f42613c5-b4e6-47cf-bc95-0fc53d28a5a2 | OXFORD BELFRY HOTEL AND | - |
| 4 | 1 | Hotels and hospitality | Wales | 0794e7b8-f5c0-46f1-8004-6becd7715e39 | HOLIDAY INN | - |
| 5 | 1 | Restaurants, pubs and bars | Wales | ae4e114e-8e4e-4a6c-9024-0c98271bdf8a | DNC BAR | Cardiff |
| 6 | 1 | Restaurants, pubs and bars | South East and East | 24e0f098-d60e-4b7e-a048-1a3e903ea2fd | Lost And Found Taproom | Brighton |
| 7 | 1 | Restaurants, pubs and bars | Scotland | 384ef67a-23f6-4262-8918-e35496934425 | The Golf Tavern | Edinburgh |
| 8 | 1 | Restaurants, pubs and bars | London | e00ac2b7-b2fa-4e7c-bbdb-5b3b203cc7e6 | The Peoples Park Tavern | London |
| 9 | 1 | Sports, civic and community | South West | 87f4902c-3852-4d6e-89a5-5def416de281 | DAINTON PARK GOLF CLUB | - |
| 10 | 1 | Sports, civic and community | Wales | 14817d69-c852-45a2-aaf8-9949dc1f5663 | WEST MONMOUTHSHIRE GOLF | - |
| 11 | 1 | Sports, civic and community | No postcode held | 5a0f3afe-cee9-4f77-9c1f-ee9d15386f98 | Guildford Jubilee Social Club | Guildford |
| 12 | 1 | Sports, civic and community | London | b3a70264-8c4c-41ac-9a58-06a001855f91 | LEA ROWING CLUB | - |
| 13 | 1 | Theatres and live music | London | 77924738-8f63-48d2-ace3-670060b8b2bf | THE NATIONAL THEATRE | - |
| 14 | 1 | Theatres and live music | South West | d80cbcb2-32b9-432b-9063-faf45b96f63e | Tobacco Factory Theatres | Bristol |
| 15 | 1 | Theatres and live music | Scotland | a8731c4e-76cf-4d20-bb90-825c2300554c | Edinburgh Festival Theatre | Edinburgh |
| 16 | 1 | Theatres and live music | Midlands | 241f0bf8-6ff3-409a-9cad-6c9fe1885f76 | THE ALBANY THEATRE | - |
| 17 | 1 | Wedding and event venues | Scotland | 115c569d-c098-427b-b238-d5cd235fb30f | Innoflate Cumbernauld | Glasgow |
| 18 | 1 | Wedding and event venues | Wales | 4077f5df-ee37-4211-ad0c-8577599cbffe | Luna's Vegan Corner | Cardiff |
| 19 | 1 | Wedding and event venues | London | ee9ecd7c-8a1c-4b5d-b9c6-0468202d88ad | The Royal Exchange | London |
| 20 | 1 | Wedding and event venues | South East and East | 9c403662-5827-41a0-92c8-b1bea1e0d61d | THE GREAT HOUSE AT | - |
| 21 | 2 | Hotels and hospitality | South West | 112a273c-7db8-4ed8-a222-105a5814e5cf | QUEEN`S COURT HOTEL | - |
| 22 | 2 | Hotels and hospitality | South East and East | 186e035d-e7c9-4834-8773-8f45bafed28a | THE MITRE HOTEL | - |
| 23 | 2 | Hotels and hospitality | Northern Ireland | f7cd8eb8-7360-4f94-bb9c-2b8099b8b613 | Millbrook Lodge | Belfast |
| 24 | 2 | Hotels and hospitality | Scotland | 4d1d4157-72f5-44fc-9602-9712d9c98e3c | Barony Castle Hotel | Edinburgh |
| 25 | 2 | Restaurants, pubs and bars | South East and East | 6ad39b65-0d8e-4c67-b964-4206f1bdfceb | Regus Potters Bar High Street | Enfield |
| 26 | 2 | Restaurants, pubs and bars | Scotland | 47f23bea-5dcf-45f7-a08c-b3942f9a2378 | Merchants Restaurant | Edinburgh |
| 27 | 2 | Restaurants, pubs and bars | Northern Ireland | 3d129a3b-5266-4f90-805f-0deb4d0be16c | AMPM Restaurant | Belfast |
| 28 | 2 | Restaurants, pubs and bars | South West | 829fca1f-5d77-4c01-b9fc-d95fb7aa010c | THE COVE CAFE | - |
| 29 | 2 | Sports, civic and community | London | eed02fa1-fc37-4cfc-bc7f-8c4df0aeecbb | SWISS COTTAGE LIBRARY | - |
| 30 | 2 | Sports, civic and community | Scotland | d2dd604b-e624-5ae9-b55c-45d92cd780ae | Elgin Library | Elgin |
| 31 | 2 | Sports, civic and community | Midlands | 9430443e-654b-4680-b7f4-9e7e1be198b7 | PRIDE PARK STADIUM | - |
| 32 | 2 | Sports, civic and community | South East and East | fd86413b-02f0-4e8d-a4c8-3ec82cea7464 | Batchworth Park Golf Club | Watford |
| 33 | 2 | Theatres and live music | No postcode held | 7d0fef2a-c587-4dec-8e3e-e37f4f3b39eb | Barnfield Theatre | Exeter |
| 34 | 2 | Theatres and live music | Midlands | 940fdb0a-56b3-41de-93f5-1c4fa5a88383 | The Birmingham Repertory Theatre | Birmingham |
| 35 | 2 | Theatres and live music | North | e6e007b4-6efe-49f9-86d5-1585ad0549ae | THE HIPPODROME THEATRE | - |
| 36 | 2 | Theatres and live music | South East and East | de843cf6-4db3-4792-8c8c-670d675c1ff0 | KENNETH MORE THEATRE | - |
| 37 | 2 | Wedding and event venues | Scotland | c9065f02-49f3-4404-bf4e-394760a35aa0 | Saspod Studio | Glasgow |
| 38 | 2 | Wedding and event venues | South East and East | b054e6b8-44e8-43e1-8334-0a5792925629 | Hurtwood Hideout | Redhill |
| 39 | 2 | Wedding and event venues | South West | 83b285a0-c507-44a2-a560-46b695d5f75a | The Royal West Of England Academy | Bristol |
| 40 | 2 | Wedding and event venues | Northern Ireland | 419aae04-3c76-4a32-bd18-56e043a223f3 | 1G1 Studio's Belfast | Belfast |
| 41 | 3 | Hotels and hospitality | No postcode held | 90ac6dea-6644-4e93-b7d3-d33f348a25d2 | Commercial Inn | Letham |
| 42 | 3 | Hotels and hospitality | Northern Ireland | 1df71b02-2156-42cd-b6f9-84c4af5b1240 | Maldron Hotel Belfast City | Belfast |
| 43 | 3 | Hotels and hospitality | Midlands | c1d2c654-b477-4e2d-8c6e-645a000dc611 | Holiday Inn Express Walsall | Walsall |
| 44 | 3 | Hotels and hospitality | South West | 902ba0d2-1795-4724-81c0-0eede9210d7e | THE FALMOUTH HOTEL | - |
| 45 | 3 | Restaurants, pubs and bars | South West | ae1044ea-1f89-4d26-8e88-2a62bdf5b25c | Bar Beyond | Bournemouth |
| 46 | 3 | Restaurants, pubs and bars | Northern Ireland | 0eeb2412-59f0-4e32-88d5-d10f80db4539 | Betty's Cafe & Bistro | Belfast |
| 47 | 3 | Restaurants, pubs and bars | Midlands | 8e6c3979-1326-4315-b6a0-6e4fa6d882dd | BREWHOUSE AND KITCHEN | - |
| 48 | 3 | Restaurants, pubs and bars | No postcode held | 8633fe05-0b2e-4571-b7f9-98c1658fb308 | The Olive Tree (Sergi's Tapas Bar) | Spalding |
| 49 | 3 | Sports, civic and community | South West | 9722bbbc-f4b4-4cb8-8e40-cd0d140e87aa | WELLWORTHY SPORTS AND | - |
| 50 | 3 | Sports, civic and community | North | 86acb9b3-2272-4c66-83b6-899d01e0d5c1 | ROMANBY GOLF AND COUNTRY | - |
| 51 | 3 | Sports, civic and community | South East and East | 288a5580-3a30-447b-8982-286badbe4bf7 | BEARSTED GOLF CLUB | - |
| 52 | 3 | Sports, civic and community | No postcode held | 38916122-70e9-4efd-a741-b4ea370f9854 | Glenn Social & Sports Club | Watford |
| 53 | 3 | Theatres and live music | London | 79175250-3d37-53be-839b-e8876fb82b97 | The Red Lion | London |
| 54 | 3 | Theatres and live music | Scotland | 4894e625-fb6a-409a-83d1-aa861ff2adde | Church Hill Theatre | Edinburgh |
| 55 | 3 | Theatres and live music | South West | 887a3a38-49ee-4b3c-bbb5-d046149ef9be | THE MARINE THEATRE | - |
| 56 | 3 | Theatres and live music | North | 287dd337-0189-4618-95e6-deca27f0aa5f | STEPHEN JOSEPH THEATRE | - |
| 57 | 3 | Wedding and event venues | Midlands | 88efb55d-65ee-4d39-908c-b4cf617021ee | UBCUK Birmingham Airport/NEC | Birmingham |
| 58 | 3 | Wedding and event venues | Northern Ireland | aabac1d1-eccc-46b3-8dca-f1e1da0d4bee | Cido Innovation Centre | Belfast |
| 59 | 3 | Wedding and event venues | No postcode held | 1570af92-904b-4692-8292-c1dbaeda3d45 | Ye Olde Murenger House | Newport |
| 60 | 3 | Wedding and event venues | South West | 239aa676-a8c3-49c1-9aa3-dbc9a22bbde9 | The White Harte Bristol | Bristol |
| 61 | 4 | Hotels and hospitality | North | 2eb30566-c05b-4153-bb6e-23a883670e80 | HERRIOTS HOTEL | - |
| 62 | 4 | Hotels and hospitality | Midlands | 27a83b5d-f676-4dd1-b35b-4e7101f4d5bd | THE PARK HOUSE HOTEL | - |
| 63 | 4 | Hotels and hospitality | No postcode held | 3ca96a5d-bb2d-4678-9d75-5067bc052ae3 | The Bull Inn | Paisley |
| 64 | 4 | Hotels and hospitality | London | da72c19a-078d-4a2b-a11b-c3ecda89b772 | ONE ALDWYCH HOTEL | - |
| 65 | 4 | Restaurants, pubs and bars | North | 02d0b4d2-9e18-4e12-8900-50ef023bf7fd | Roland Arms | Sheffield |
| 66 | 4 | Restaurants, pubs and bars | No postcode held | 8ee646cc-6361-4097-99d8-efced5725d73 | Cheetahs Bar & Grill | Porthcawl |
| 67 | 4 | Restaurants, pubs and bars | London | dadd1bb4-004b-589d-9d8b-6d5b974e6052 | Berry and Barrel | London |
| 68 | 4 | Restaurants, pubs and bars | Midlands | 398a5ca0-17f6-4099-bfae-d958009cc77a | All Bar One Brindley Place | Birmingham |
| 69 | 4 | Sports, civic and community | Midlands | 3e406b20-8309-4af6-bdcb-e6ed3f9bba00 | WEST MIDLANDS GOLF CLUB | - |
| 70 | 4 | Sports, civic and community | Wales | 9abde536-b48c-44bb-8133-77766066c9d3 | CARDIFF CITY STADIUM | - |
| 71 | 4 | Sports, civic and community | London | 87d240b7-4898-56fa-ad52-221456c86109 | Staffordshire St | London |
| 72 | 4 | Sports, civic and community | South West | 22ea70c9-1628-4c6a-8791-2208309661e2 | DARTMOUTH GOLF AND | - |
| 73 | 4 | Theatres and live music | London | dd1e6a94-b5c8-4425-b01c-5ac4146b88af | THE BROADWAY THEATRE | - |
| 74 | 4 | Theatres and live music | Midlands | 4f4faab6-c43e-4ba4-a24c-098dffc8ab7a | Wolverhampton Grand Theatre | Wolverhampton |
| 75 | 4 | Theatres and live music | South East and East | e11b28a1-faa1-4b14-9761-d4dd83514a97 | THE BARRANDOV OPERA | - |
| 76 | 4 | Theatres and live music | London | fd918bf7-f447-4b2e-accd-db42fec05e82 | Bloomsbury Theatre | London |
| 77 | 4 | Wedding and event venues | London | df202785-c87d-44b2-bc85-3ffc02156e88 | The Boardrooms At Barbican | London |
| 78 | 4 | Wedding and event venues | Midlands | 11fe1da2-7756-430d-b0eb-852b361c902d | Three Counties Centre | Worcester |
| 79 | 4 | Wedding and event venues | North | 5422c3c6-e082-4e5e-ab14-f776acb61561 | The Park Suite | Bradford |
| 80 | 4 | Wedding and event venues | No postcode held | 2dee55b0-9855-409b-bb32-26d2f531e650 | Skye Gathering Hall | Portree |
| 81 | 5 | Hotels and hospitality | South East and East | 16d821e2-99c1-4da8-a6c3-78f7ddd8298e | THE PHEASANT HOTEL | - |
| 82 | 5 | Hotels and hospitality | Wales | 4fd2f97b-8274-4be5-a482-acc1712488bf | ASHBURNHAM HOTEL | - |
| 83 | 5 | Hotels and hospitality | London | fadc063d-e850-4870-8462-9c24f5e65648 | SHERLOCK HOLMES HOTEL | - |
| 84 | 5 | Hotels and hospitality | North | 20620858-a577-4dbf-a829-8cb1258aa30d | CHILTON COUNTRY HOTEL | - |
| 85 | 5 | Restaurants, pubs and bars | North | c5c218b0-922d-4dc3-8cdb-7a11363c1e28 | PUPA Restaurant & Bar | Manchester |
| 86 | 5 | Restaurants, pubs and bars | Wales | d8133e7d-c8de-4a3d-9dc7-8ba878563c24 | THOMAS ARMS | - |
| 87 | 5 | Restaurants, pubs and bars | London | e8c4e081-4ffc-4574-990a-c70a93a568ee | Kks Cafe Bar Grill | London |
| 88 | 5 | Restaurants, pubs and bars | South East and East | 87d5f518-7e12-446a-8e42-d31d28b5e118 | NOTWENTY9 BAR AND | - |
| 89 | 5 | Sports, civic and community | Scotland | b6d407b0-6b78-47d5-a6cf-b889f404479c | Scottish Rugby Hospitality | Edinburgh |
| 90 | 5 | Sports, civic and community | Midlands | f6be55df-63e3-4067-8187-78bd8eaf922e | OAKRIDGE GOLF CLUB | - |
| 91 | 5 | Sports, civic and community | North | 404c4659-0d49-48dc-b924-5ed6caf85435 | CREWE ALEXANDRA FOOTBALL | - |
| 92 | 5 | Sports, civic and community | South East and East | 1a0019c3-51bd-464d-aa43-35d96d96dd11 | BLAKES GOLF CLUB | - |
| 93 | 5 | Theatres and live music | South East and East | b71d523b-53de-44fb-9de1-d44aebf006ee | NORWICH PUPPET THEATRE | - |
| 94 | 5 | Theatres and live music | South East and East | 334e1895-51ef-497e-ad1e-351c45aabf49 | THE THEATRE CHIPPING | - |
| 95 | 5 | Theatres and live music | South West | 2f1cc46d-637b-47d0-911f-d1dfe7c7e644 | LANDMARK THEATRE | - |
| 96 | 5 | Theatres and live music | North | eb0f6270-6832-4a3b-bbca-8449fd788770 | CLONTER OPERA THEATRE | - |
| 97 | 5 | Wedding and event venues | South East and East | c5b66f31-5099-4bfd-adcb-1bf31d6ac3e1 | MARRIOTT HANBURY MANOR | - |
| 98 | 5 | Wedding and event venues | Wales | c5532977-4007-47f8-80bd-dced67792c1f | THE LLANDAFF SUITE | - |
| 99 | 5 | Wedding and event venues | North | b9fde164-c4b2-4970-abb9-d33db61f4020 | The New Roxy | Halifax |
| 100 | 5 | Wedding and event venues | London | 81dd3b9b-9c84-4137-add5-f7a4442ff00d | THE HOUSE MILL | - |
