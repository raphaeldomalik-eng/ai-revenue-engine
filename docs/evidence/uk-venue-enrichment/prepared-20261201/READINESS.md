# UK-20 prepared records — readiness review (1 Dec 2026)

Prepared offline from the retained 20 Nov direct-source receipts with the recovered AIRE extraction correction (`45851aa…`) and the source-page gate in `scripts/uk20/retained-handoff.ts`. No network, provider or AI calls. Contacts and images withheld. Holds 1, 2, 14 and 16 untouched. Ordinals 15 (Weymouth) and 18 (Marine Hall) are already in Staging and only regenerated for comparison.

`projection-dry-run.json` is the production Resources projection's output for each record against an empty draft. No database involved.

| # | Venue | Verdict | Notes |
|---|---|---|---|
| 3 | The Old Bridge Inn | **Do not write** | Description and Wi-Fi/kitchen facts come from `/stay` (the holiday let next door), not the venue. |
| 4 | BALLIN' Maidstone | Description reviewable | Promotional but accurate venue description. No structured facts. |
| 5 | Land Rover Sports And Social Club | Nothing usable | No description or facts survive the gates. |
| 6 | Portsmouth Guildhall | Thin | Generic production sentence; access-guide pages were supplementary (30 Nov) and are not in Staging's recorded page set. |
| 7 | Freight Island | Description reviewable | Describes the Sports Bar hire space. The 350 capacity was attached to a heading literally called "Spaces" and is withheld. |
| 8 | The Old Department Store | Description reviewable | Accurate, community-hub focused. |
| 9 | Blind Tiger | Thin | One promotional line. |
| 10 | The Prince Albert, Brighton | Thin | One line. |
| 11 | Shenanigans | Partial | Rooftop description is not hire-focused; AV fact plausible. |
| 12 | The Kerry Hereford | Nothing usable | |
| 13 | The Canteen | Description reviewable | Accurate. |
| 17 | Olde Red Lion | Description reviewable | Accurate one-liner. |
| 19 | Brewood Jubilee Hall | Partial | Description is a navigation teaser; parking fact is event-specific ("on these occasions"); bar/stage/kitchen fact plausible. |
| 20 | The Brook | **Do not write** | Description is the drinks list; parking fact truncated. |

**Conclusion.** None of the 14 is write-ready without review, and none has a room with a capacity. The retained crawl kept only 2–4 pages per venue and mostly missed hire/rooms pages. Reliable completion needs a targeted, budgeted fetch of each venue's hire or rooms page (free, robots-respecting, using the existing crawler), plus a stricter description selector, before any write.
