# UK-20 prepared records — readiness after targeted acquisition (1 Dec 2026)

Inputs: retained 20 Nov receipts (unchanged) plus `C:\Dev\_uk20-evidence\targeted-20261201`. That acquisition fetched 16 new official pages across 9 venues: at most 48 requests, no paid, provider, search or AI calls, and each page written once so it is never re-fetched. Extractor at AIRE #134 with:
- the recovered access-guide and named-room correction;
- single-room page binding;
- layout labels before "Up to N";
- non-layout labels refused;
- programme, accommodation and drinks-list gates.

Holds 1, 2, 14 and 16 untouched; nothing written to Staging. `projection-dry-run.json` is the Resources projection against an empty draft.

| # | Venue | Verdict | What a write would contain |
|---|---|---|---|
| 6 | Portsmouth Guildhall | **Ready for review** | Hire description; Zodiac Gallery and Freda Swain Lounge — reception 200, theatre 90, cabaret 56 each (source pages state identical figures; dimensions differ). AV and public-transport facts. The Lens Studio withheld (page title differs from its URL). |
| 20 | The Brook | **Ready for review** | Accurate description ("Southampton's independent live music venue… intimate 600-capacity space"). Parking fact is truncated — drop before write. |
| 8 | The Old Department Store | Description reviewable | Community-hub description. Space-hire PDF refused: it redirects to a third-party CDN. |
| 4 | BALLIN' Maidstone | Description reviewable | Promotional but accurate; AV fact. |
| 17 | Olde Red Lion | Description reviewable | One accurate line. |
| 7 | Freight Island | **Ready for review** | Sports Bar hire description; The Sports Bar — standing 700, theatre 400 ("Capacity for up to 700 guests standing 400 theatre style"). Viewing Gallery and Casa Pomelo pages state no figures, so none are invented. |
| 19 | Brewood Jubilee Hall | Partial | Description is about hall management, not the venue offer; the parking fact is event-specific — drop. |
| 13 | The Canteen | Partial | Description is about external catering, not the venue. |
| 9, 10, 11 | Blind Tiger, The Prince Albert, Shenanigans | Thin | One promotional line each; no hire page exists in their links or sitemaps. |
| 3, 5, 12 | The Old Bridge Inn, Land Rover S&SC, The Kerry Hereford | Nothing usable | 3 no longer takes the holiday-let copy; 5's room pages state no figures; 12 has no hire page. |

**Next step:** owner review of the 3 "ready" records (6, 7, 20) before any write. Weymouth (15) and Marine Hall (18) projections are unchanged by these extractor changes.
