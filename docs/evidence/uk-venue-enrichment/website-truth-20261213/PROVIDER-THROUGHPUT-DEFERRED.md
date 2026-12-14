# Provider throughput: deferred (separate from enrichment quality)

Recorded 2026-12-13. The owner's direction: removing the daily provider limits is a separate throughput
improvement and must not distract from enrichment quality. Nothing below has been changed.

Authorised (owner, 2026-12-13): use all currently available Brave (2,000 searches / $10) and Serper
(45,460 credits) for the existing programme, remove the artificial 50 Brave / 100 Serper daily limits.
No purchases, no auto top-up, no extra expenditure.

Findings from the earlier investigation:
- Daily caps are hard-coded (50 Brave / 100 Serper) and provider allowances are currently disabled.
- Serper carries a $5 lifetime cap in configuration.
- Ceilings needed to use the authorised balances: Serper 47,539 requests / $47.539; Brave 3,146 / $15.73
  (re-check the live balances before setting them).
- Required behaviour: respect rate limits and balances, fail over between providers, reuse and dedupe
  results, stop on exhaustion, detect replenishment, alert, report usage.
- Re-enabling the Nexus flags is Atlas's release responsibility; coordinate rather than release here.
- Do not replay historical retries; Weymouth's private result stays as is.

Crawl budget note (from this quality work): on 20 Nov the receipts show 2-4 pages per venue, so Nexus
passed a smaller budget than AIRE's VENUE_CRAWL_BUDGET (8 pages, the batch-scope maximum). The 13 Dec
quality capture used the standard 8. Raising what Nexus passes is also an Atlas coordination item.
