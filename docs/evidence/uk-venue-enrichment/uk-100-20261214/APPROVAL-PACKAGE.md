# UK-100: consolidated approval package (final, 2026-12-14)

**APPROVED by the owner on 2026-12-14**, with these conditions:
- $5 ceiling from existing prepaid credit;
- runner memory limit of 1.5 GB, subject to the VM safeguards;
- conditional on Belgrave's end-to-end acceptance;
- five batches, each two runs of 10 or fewer venues;
- continue automatically while the limits pass; hold individual venues without stopping the programme;
- SA is primary and Railway the fallback;
- no per-batch dependency on the PI agent.

**Execution mechanism** (Nexus #176, 6b6740e):
- Ten `awaitActivation` manifests (`batch{1..5}{a,b}`), each run by the existing hourly timer template. They are installed once on the host (Arch #28 comment 7694266186).
- The operator starts each batch by inserting its 20 `directory_cohort_subject` rows, once Belgrave and the previous batch pass the stop rules.
- `ACTIVATION.sql` is therefore applied per batch, not all at once.
Facts below are reconciled against the persisted database. Where a fact comes only from the PI host custodian's report, it is marked "(PI report)".

## 1. SA executor: operational
- **Code.** `aire-render` runs AIRE main a6ab9d3 (#163) on `127.0.0.1:8787`. The Nexus SA runner is staged at main f024559 (#173 loopback). The custodian is asked to restage it at f796f6b, which adds only the Belgrave manifest.
- **Network.** No Tailscale, no new ports; ufw is unchanged (22/tcp only). The runner reaches AIRE over same-host loopback. Search and run control stay on Vercel, so no provider keys are on the VM.
- **Secrets.** Three existing values, bound out of band by the owner. None were created or rotated.
- **Resource limits.**
  - `aire-render`: MemoryMax 4G, CPUQuota 150% (as approved).
  - **Nexus runner: MemoryMax raised from the approved 512M to 1536M**, with `NODE_OPTIONS=--max-old-space-size=1024` (PI report).
    - Reason: the first attempt ran out of heap at about 260 MB while loading 26,119 outbox rows. The accepted run peaked at 428 MB.
    - This needs owner ratification. It is included in the approval below.
- **Receipt table.**
  - RLS is on. The Nexus worker has SELECT+INSERT. `service_role` has no access (custodian revoke applied in production at 06:44 UTC, now recorded in the repository by Nexus #175).
  - The dashboard reads through the database owner role, so it is unaffected.

## 2. Unit 7 London acceptance (run ec6355d4-8e28-4dfb-82b7-6c75bda2b41b)
- **Lease and receipt.** Lease acquired as `SA_EXECUTOR`, then released. Receipt a15c1f80 on host pi-intel-jhb01.
- **Stages.** DISCOVER (attempt 3) reused stored candidates (0 searches). Two VERIFY calls on the SA server made 6 crawl requests each. All 3 outbox rows were delivered once.
- **Outcome.** **HELD, `WEBSITE_IDENTITY_UNRESOLVED`: the hold stands.** No listing, no publication, no email.
- **Measured.** 69.3 s; 12 website requests; **$0.00** paid search (AIRE ledger: 0 Brave, 0 Serper); executor RSS 177 MB (peak 428 MB, PI report); host load 0.36; free memory 14.9 of 16 GB; free disk 143 GB.
- **Restart.** `/healthz` returned 200 before the run, after it, and after `systemctl restart aire-render` (PI report).

## 3. Positive end-to-end acceptance: requested
- **Venue.** Belgrave Music Hall, Leeds. Its verified first-party site is `belgravemusichall.com`, and an enrichment has been staged since November. It is not in UK-100.
- **Scope.** Activated alone under `uk-sa-positive-acceptance-20261214`, expiring 2026-12-21. Manifest from Nexus #174. The run drives only the staged enrichment: no discovery, no new admission.
- **Run request.** Arch #28 comment 7690992356. Result: pending.
- **Gate.** Batch 1 starts only after this run delivers its enrichment on SA. A content-level hold is acceptable; an executor or infrastructure failure is not.

## 4. Scheduled retries
- **Timer.** `nexus-sa-retry@resources-uk-second20-scheduled-retries-cohort-20261214.timer` is enabled (PI report). It runs hourly with `Persistent=true`. Its first idle run is corroborated by the lease heartbeat at 07:01:39 UTC (fence 257); it dispatched nothing.
- **Mareida (VERIFY).** Due 15:56 UTC on 14 Dec. It runs on the 16:00 UTC tick.
- **Spices (ENRICH).** Due 03:27 UTC on 15 Dec. It runs on the 04:00 UTC tick.
- **No manual step.** The runs are idempotent and lease-fenced. A missed tick fires after a restart. The dashboard's "Scheduled retries" table flags anything more than 2 h overdue.
- **UK-100 batches.** After each batch, the same timer is enabled for that batch's manifest, so deferred continuations run without intervention.

## 5. Execution limits, cost and recovery for UK-100
- **Concurrency.** One executor at a time under the fenced lease. The SA server handles one request at a time (busy → 503 → bounded deferral ≤ 240 s).
- **Per-run caps** (policy `resources-sa-uk-per-run-20261025` v5, unchanged):
  - 10 venues and 140 requests per run; 14 requests per venue;
  - Brave ≤ 2 and Serper ≤ 8 per run;
  - 100 venues a day.
- **Runtime.**
  - Unit 7 took 69 s for a held venue. A fully enriched venue should take about 2–4 minutes (crawl plus render). That is an estimate until Belgrave is measured.
  - Expect about 40–80 minutes per batch of 20, with five batches run consecutively.
- **Cost.** Website crawling and rendering are free. Paid search is used for discovery only.
  - Expected spend is about $0.65 for all 100, based on the second-20's measured 56 searches for $0.088.
  - The ceiling is $5.00 from existing prepaid allowances: Serper ≤ $2, Brave ≤ $3, with the Brave $0.50 reserve kept. Google $0. No purchases.
  - Paid-search spend per venue is recorded.
- **Recovery.**
  - Every stage is a durable outbox row with an idempotency key.
  - At most 3 attempts per stage, with 24 h backoff.
  - A run stops after 5 consecutive failures. 503 and 504 responses are retryable.
  - An expired lease can be reclaimed after a crash. Deferred work is resumed by the hourly timer.
- **Fallback.** If the SA VM is unavailable for more than 24 h, a batch may run through the existing Railway cohort path with the same manifests. That path does no rendering, so quality may be lower; any such run is reported.

## 6. What the single approval covers
- **Activation.** `ACTIVATION.sql`: 100 `integration.directory_cohort_subject` rows for `uk-100-20261214`, expiring 2027-01-31, with the rule-based discovery retry reference (attempts 2–3).
- **Cohort.** `FROZEN-SELECTION.md`, sha256 70bdbe97…1515. Manifests `resources-uk100-batch{1..5}-cohort-20261214.json` (Nexus #169).
- **Execution.** Five consecutive batches of 20 on the SA executor, starting once Belgrave passes. Enable the retry timer per batch, and use the Railway fallback above if needed.
- **Budget.** As in section 5.
- **Nexus runner limit.** Ratify MemoryMax 1536M.
- **Stop rules.** These are the only reasons to pause between batches:
  - 5 consecutive failures;
  - a batch with fewer than 50% of venues reaching a terminal state;
  - a security issue;
  - the budget ceiling;
  - any confirmed incorrect public information;
  - an SA host alarm: memory above 90%, disk below 10 GiB, or more than 3 browser restarts per batch.
- **Recorded per venue.** Outcome, processing time, website requests, paid search spend, recovery attempts and failure or hold reason. Batch and cumulative views are on the dashboard (`uk100`).
- **Targets.** ≥ 80 published; ≥ 75 high quality; ≥ 90% high quality among published; ≥ 90 average completeness; 0 confirmed incorrect; 0 manual venue-specific corrections. Thresholds unchanged.
