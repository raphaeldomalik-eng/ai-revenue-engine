# Second UK-20: The Lanesborough, discovery attempt 3 (2026-12-14)

- Manifest: `docs/manifests/resources-uk-second20-retry3-lanesborough-cohort-20261214.json` (Nexus #169, renamed in #170 to match the loader's `-cohort-` filename rule).
- The first deployment failed closed with `COHORT_MANIFEST_SCOPE` before any claim or dispatch. The second went to STANDBY because the merge's auto-deploy of `--primary` held the lease.
- The run: `af1eecde-ef60-4610-9e1f-19e5f8d51efd`. Nexus 65768ce, AIRE c7722a6, Railway deployment a909e75e, fence 254.
- Outcome: **HELD, SEARCH_HELD.** 0 crawl requests, 0 new paid searches (the 13 Dec queries were reused from cache; it expires 15:53 UTC on 14 Dec), 8.1 s.
- The cached Serper results for "the lanesborough hotel london" rank `https://www.oetkerhotels.com/hotels/the-lanesborough/` first. Discovery still produced no aligned candidate, so property-page verification never ran.
- The held address concatenates two addresses: "LANESBOROUGH PLACE, LONDON, SW1X 7A" (truncated postcode) and "1 PORTLAND PLACE, LONDON, W1B 1PR". The postcode queries used W1B 1PR.
- A diagnosis is in progress (AIRE, branch `fix/discovery-multi-address-held-postcodes`). The fix will be general only. No venue-specific correction or manually supplied URL.
- The Lanesborough has now used its 3 authorised discovery attempts. A 4th needs the attempt-4 gate (migration `20261214130000`, not approved).
- Railway was restored to `--primary` (deployment 42411c91).
