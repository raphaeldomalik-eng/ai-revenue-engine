# UK-100 enrichment experiment: plan, budget and controls (prepared 2026-12-14)

## Scope
100 frozen, never-processed GB venues (FROZEN-SELECTION.md, sha256 70bdbe97…1515). There are 5 categories × 20, and each batch of 20 has 4 per category across 7–8 regions.
Manifests: Prestige-Nexus `docs/manifests/resources-uk100-batch{1..5}-cohort-20261214.json`. All share qualityExperimentId `uk-100-20261214`.

## Pipeline (unchanged thresholds)
Normal automated pipeline:
1. Website discovery and verification.
2. AIRE enrichment, with crawling and Playwright rendering on SA pi-intel-jhb01 (`--sa-executor`). Search and run control stay on AIRE Vercel.
3. Adaptive crawl extension.
4. Canonical consumer.
5. Property-scoped identity for group-operator domains.
6. The existing four publication requirements and listing-quality-v3.

There is no manual website input and no venue-specific correction. Results stay private (Event Suite listings as today). There is no outbound communication.

## Cadence and recovery
- Batch n runs once. Venues held at discovery get up to two automated discovery retries (attempts 2 and 3). Each retry follows the normal 24 h backoff, and the same rule applies to every venue: "held at DISCOVER with no verified website". No re-runs of published or high-quality listings.
- The next batch starts when the previous batch's first pass has completed. Retries for earlier batches run independently.
- No owner approval between batches, unless a stop rule fires.

## Stop rules (halt and report)
- Systemic failure: ≥ 5 consecutive venue failures (policy stopAfterConsecutiveFailures), the SA executor crashing twice in one batch, or Nexus receipt write errors.
- Security: any TLS bypass, an identity collision (two venues materialising on one identity), or exposure of a private result or secret.
- Budget: cumulative paid search > $5.00, or the Brave balance falling to the policy reserve ($0.50).
- Quality: any confirmed incorrect public field. The listing is withdrawn through the existing review path and the run halts for a root-cause fix that applies to all venues.

## Search budget
| | Rate (measured) | Remaining prepaid | Expected (100 venues) | Ceiling |
|---|---|---|---|---|
| Serper | $0.001/request | $45.41 (45,412 requests) | ~250 requests ≈ $0.25 | 2,000 requests / $2.00 |
| Brave | $0.005/request | $4.23 (846 requests) | ~80 requests ≈ $0.40 | 600 requests / $3.00 |
| Google Places | none (policy: paid calls not allowed) | – | $0 | $0 |
| **Total** | | | **≈ $0.65** | **$5.00** |

- Basis: the second UK-20 used 56 searches for $0.088 (first pass 19 for 20 venues; retry ladders up to 6 per venue).
- Worst case: 100 venues × 3 discovery attempts × 6 searches = $4.20, which is under the $5.00 ceiling.
- Brave stays ≥ $1.23 above its reserve, even in the worst case.
- This reuses the existing allowances `resources-serper-prepaid-20261025` and `resources-brave-free-20261025` under the 2026-12-13 owner authorisation. No purchases, no auto top-up.

## Targets (unchanged definitions)
| Measure | Target |
|---|---|
| Published | ≥ 80 |
| High-quality listings | ≥ 75 |
| High-quality share of published | ≥ 90% |
| Average completeness (assessed) | ≥ 90% |
| Confirmed incorrect public information | 0 |
| Manual venue-specific corrections | 0 |

## Recorded per venue
Batch, category and region; outcome and hold/failure reason; processing time; website requests (crawl and render); paid searches and cost; recovery attempts; website complexity (static, render-required, group-operator property, none); publication state; quality score and completeness.
- Source: `integration.directory_cohort_venue_receipt` (new). It is joined to the outbox, the AIRE run ledger and search receipts.

## Monitoring
- Per venue: SA host metrics in each receipt (load, free memory, RSS, free disk).
- The SA render service `/healthz`: busy, browser restarts, p50/p95 duration, 503/504 counts.
- Queue: outbox wait and claim-to-delivery times.
- Dashboard: batch-by-batch and cumulative views.

## Prerequisites before admission
1. PI owner installs and smoke-tests the AIRE SA server and the Nexus SA executor on pi-intel-jhb01 (Arch #28).
2. Custodian applies migration `20261214160000_sa_executor_and_cohort_receipts`.
3. The SA end-to-end proof passes on one venue: job receipt, crawl/render, evidence return, Nexus consumption, and receipt plus monitoring visible.
4. The owner gives one consolidated approval, covering the activation (ACTIVATION.sql), this budget and these stop rules.
