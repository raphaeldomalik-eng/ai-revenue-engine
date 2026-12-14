# AIRE venue enrichment: Codex handover (checkpoint 2026-12-14)

The Claude development session hands ongoing AIRE venue-enrichment ownership to Codex. This is the single entry point. It points to existing evidence rather than repeating it.

## 1. Repositories, revisions and deployments

| Item | Value |
|---|---|
| AIRE repository | `raphaeldomalik-eng/ai-revenue-engine`, primary checkout `C:\Dev\ai-revenue-engine` (branch `main`) |
| AIRE `main` | `936633bf937acb649ff24b4d2d706fa11b37eaef` (#165, Chartmetric broker, music workstream) |
| AIRE production | Vercel `event-suite-team/ai-revenue-engine`, deployment `dpl_2473ZNrGaNqkjwB9nD9oPAwH18WT` (CLI deploy, 2026-12-14 09:21 UTC, alias `ai-revenue-engine-pearl.vercel.app`, lhr1). It postdates #165 (merged 07:29). Venue-enrichment code last changed in #164 `75d9ce2`. CLI deploys record no commit SHA; confirm with `vercel inspect` before the next deploy. |
| AIRE on the SA server | `aire-render` at `a6ab9d30b4b9dedff0fadb468562dd9ae1878f5f` (#163), `127.0.0.1:8787` |
| Nexus repository | `raphaeldomalik-eng/Prestige-Nexus` |
| Nexus `main` / Railway | `6b6740eea531255b3f95efe25040a67db52d25c1` (#176). Railway `nexus-directory-worker` auto-deployed it (SUCCESS 09:44 UTC); it runs `--primary` with the standing pipeline DISABLED, so it is standby only |
| Nexus on the SA server | `/opt/nexus-sa/app`, byte-identical to `6b6740e` for every file changed since `f024559` (all 16 hashes verified); `/etc/nexus-sa/release.env` `NEXUS_STAGED_SHA=6b6740e…`. A backup of the replaced files is at `/var/backups/nexus-sa-app-f0245595-20261214T100001Z.tar.gz` |
| Event Suite database (Nexus truth) | Supabase `sbmcrnpdilmpybomxwox` |
| AIRE database | Supabase `cdcfmnlmshnustrqficy` (search ledger `nexus_directory_run`, `nexus_directory_search_receipt`) |
| Coordination | Architecture #28 (`raphaeldomalik-eng/Prestige-Architecture` issue 28): SA executor thread |

**Migrations applied this checkpoint** (Event Suite production, owner-approved):
- `20261214150000`;
- `20261214160000 sa_executor_and_cohort_receipts`: the `SA_EXECUTOR` owner kind, plus `integration.directory_cohort_venue_receipt` with RLS;
- production version `20261214064457`, the custodian's `service_role` revoke, recorded in the repo as Nexus `20261214170000` (#175). Do not re-apply it.

**Not applied, and not approved:** `20261214130000` (attempt 4).

**PRs this session:**
- AIRE #163 (SA render server) and #164 (discovery: venue-type suffix, all held postcodes, `PROPERTY_PAGE_ADDRESS_CONFLICT`).
- Nexus #169–#176:
  - #169 and #170: UK-100 and Lanesborough manifests;
  - #171: SA executor;
  - #172: retry timer;
  - #173: loopback AIRE;
  - #174: Belgrave manifest;
  - #175: ACL record;
  - #176: `awaitActivation` and the ten 10-venue UK-100 manifests.

All are merged.

**Read first:**
- `docs/PRD.md` and `docs/PRD/aire-platform-pipeline-v1.md`;
- `docs/architecture/resources-per-run-enrichment.md` and `docs/architecture/venue-enrichment-completeness.md`;
- `docs/operations/sa-render-worker.md`;
- in Nexus, `docs/operations/sa-executor.md` (the full SA runbook) and the cross-product architecture contract.

## 2. Pipeline architecture (venue enrichment)

1. **Nexus owns truth.** Candidates (`public.resource_venue_candidate`) become durable outbox stages (`integration.outbox_event`) in this order:
   - `DISCOVER_WEBSITE`, served by AIRE `directory-search` on Vercel (Serper, then Brave; paid, ledgered);
   - `VERIFY_WEBSITE`, served by `directory-verify` (crawl);
   - `ENRICH_VERIFIED_VENUE`, served by `directory-execute` (crawl plus render, adaptive extension).

   The results land in `integration.inbox_event`. The canonical consumer then writes `public.resource_venue_listing` and the quality assessor writes `venue_listing_quality_latest_v1`.
2. **One executor at a time** holds the fenced lease `integration.shared_runtime_execution`, with owner kind `RAILWAY`, `GITHUB_FAILOVER` or `SA_EXECUTOR`.
3. **Cohort runs only.** The standing pipeline is disabled. Work runs as operator-activated cohorts:
   - each cohort is a manifest in `docs/manifests/resources-*-cohort-YYYYMMDD.json`;
   - its subjects must be activated in `integration.directory_cohort_subject`;
   - every venue writes a receipt to `integration.directory_cohort_venue_receipt` (outcome, hold reason, requests, elapsed time, host metrics).
4. **Controls (unchanged).**
   - Policy `resources-sa-uk-per-run-20261025` (sha `657adca4…6e56`): 10 venues and 140 requests per run, 14 per venue, 100 venues a day, 3 attempts with 24 h backoff, stop after 5 consecutive failures.
   - The four publication requirements are unchanged, as are the identity verification rules (property-scoped website identity, postcode match), image rights and TLS.
   - No outbound communication: `outreachAllowed` and `publicationAllowed` are false in the cohort path.
   - Brave/Serper use existing prepaid credit only. No purchases.

## 3. SA executor and the authorised execution route

- **Host.** `pi-intel-jhb01` (Ubuntu VM on Hyper-V host `sa-hyperv-jhb004`), 4 vCPU, 16 GB RAM, about 143 GB free disk.
- **Access route.** The operator connects over the existing owner-authorised route: workstation → the Hyper-V bastion over Tailscale (pinned host key, existing workstation key) → the VM with the bastion's existing key. Nothing was created or widened, and the route does not depend on the PI agent. The exact hosts, accounts, key locations, transfer method and a working helper are in the **local-only** operator note `C:\Dev\_uk20-evidence\sa-executor\OPERATOR-ACCESS.md`. It is deliberately not committed.
- **Services.**
  - `aire-render.service`: MemoryMax 4G, CPUQuota 150%, `/healthz`, monitored by `pi-health-monitor`.
  - `nexus-sa-cohort@<manifest>.service`: oneshot running as `nexus-sa`; MemoryMax **1536M** (owner-approved 2026-12-14), `NODE_OPTIONS=--max-old-space-size=1024`.
  - Execute and verify go to `http://127.0.0.1:8787` (loopback, #173). Search and the run ledger stay on Vercel, so no provider keys are on the VM.
  - Env files `/etc/aire-render/env` and `/etc/nexus-sa/env` are root 0600. Their three secrets were bound out of band by the owner. Never print them.
- **Timers** (template `nexus-sa-retry@.timer`, `Persistent=true`; the drop-in `nexus-sa-retry@.timer.d/cadence.conf` sets every 15 minutes with `RandomizedDelaySec=240`):
  - **Enabled:**
    - `resources-uk-second20-scheduled-retries-cohort-20261214` (Mareida and Spices);
    - `resources-uk100-batch1{a,b}` (pending continuations);
    - `resources-uk100-batch2{a,b}`.
  - **Disabled:**
    - Belgrave (done);
    - batches 3–5, until each is activated.
  - The `awaitActivation` manifests idle at exit 0 while their subjects are not activated. A run that loses the lease race exits STANDBY with exit 1 (unit `failed`) and retries at its next tick.
- **Starting a run now:** `sudo systemctl start --no-block nexus-sa-cohort@<manifest>.service`. Follow it with `journalctl -u nexus-sa-cohort@<manifest>`.
- **Gating batches:** insert the batch's 20 `directory_cohort_subject` rows (experiment `uk-100-20261214`; the identity keys are in the manifests). To pause, set `enabled=false`.
- **Rollback.** Restore `/var/backups/nexus-sa-app-f0245595-*.tar.gz` and reset `NEXUS_STAGED_SHA`. Disable the timers with `systemctl disable --now nexus-sa-retry@<m>.timer`.

## 4. Railway fallback and recovery

- Railway `nexus-directory-worker` stays operational as the controlled fallback (project `1686860a…`, service `4bb7b916…`, environment `55d7f835…`).
- **Cohort procedure:**
  1. `update-service` startCommand `node scripts/run-shared-venue-runtime.mjs --primary --cohort docs/manifests/<file>`;
  2. wait for the lease to expire;
  3. redeploy;
  4. read the logs;
  5. restore `--primary` and redeploy.
- Railway has no renderer, so quality may be lower. Use it only if SA is unavailable for more than 24 h (recovery policy).
- **Do not** read Railway variables with `list-variables`: it returns plaintext secrets. `get-service-config` (names only) is safe.
- **Recovery:** every stage is an idempotent outbox row. An expired lease can be reclaimed after a crash. 503 and 504 responses are retryable. The hourly timers resume deferred work. The dashboard "Scheduled retries" table flags anything more than 2 h overdue.

## 5. Results and state at handover

See section 8 for the UK-100 results at closure. Evidence is in `docs/evidence/uk-venue-enrichment/`; large page captures stay in `C:\Dev\_uk20-evidence`, which is retained.

- **UK-20 and second UK-20:** `second-20-20261213/RUN-*.md`, `QUALITY-REPROCESS-20261213.md`, `INDEPENDENT-WEBSITE-REVIEW.md`.
- **Unit 7 London:** SA run `ec6355d4`, HELD `WEBSITE_IDENTITY_UNRESOLVED`, $0. The hold is preserved. Its discovery attempts are exhausted (3/3).
- **The Lanesborough:** held. The held postcode `SW1X 7A` is not a prefix of `SW1X 7TA`, so it stays held after #164. All 3 attempts are used. Identity changes need owner approval.
- **Belgrave Music Hall** (SA positive acceptance, 2026-12-14 10:03 UTC):
  - enrichment delivered on SA (render used, 9 requests, 57.5 s, $0);
  - listing `92a0539e` is a draft, HELD `VERIFIED_SOURCE_AND_EMAIL_EVIDENCE_REQUIRED`;
  - completeness 40, 0 incorrect;
  - its recovery plan stops with "information not published by the venue".
- **Scheduled retries:** Mareida (VERIFY, due 15:56 UTC 14 Dec) and Spices (ENRICH, due 03:27 UTC 15 Dec) run on the hourly SA timer.
- **Approval package:** `docs/evidence/uk-venue-enrichment/uk-100-20261214/APPROVAL-PACKAGE.md`. Dashboard artifact: `79793f3f-5de3-4fbe-82b6-0f13bfe8f273` (datasets `uk100` and `retries`).

## 6. Remaining deliverables, limitations and the next productive task

- **Next productive task: complete UK-100.**
  1. Activate the next batch once the previous one meets the stop rules (APPROVAL-PACKAGE section 6).
  2. Run its `a` and `b` manifests on SA.
  3. After all five, run the rule-based discovery retries (attempts 2–3) for venues held at discovery. This needs a retry manifest with `discoveryRetry` and `baseExperimentId: uk-100-20261214`; the `discovery_retry_ref` is already on every activation row.
  4. Report against the targets: ≥80 published; ≥75 high quality; ≥90% high quality among published; ≥90 average completeness; 0 incorrect; 0 manual corrections.
- **Limitation: the gate between batches is operator-driven.** No automatic process evaluates the stop rules between batches. The operator activates each batch.
- **Limitation: thin first-party sites.** Venues like Belgrave publish little about event spaces or capacity, so completeness stays low by design. Thresholds must not be lowered to compensate.
- **Limitation: cohort runs block other timers.** Each 10-venue run loads the whole outbox (about 26k rows; about 2 minutes and 450 MB before work starts). Any timer that ticks while a run holds the lease exits and waits an hour.
- **Outstanding contract for the Nexus circular music discovery programme (not this workstream; do not modify):** AIRE PR #166 `feat/nexus-research-job-intake` (head `28d7e58`, open). It is the receiving side of `nexus.research-job.v1`, `POST /api/nexus/research-job`, behind a default-off flag, pairing with Prestige-Nexus #177 (`feat/music-artist-intake`, open). It is owned by the music research workstream and approved as package P1–P6 (P5 = AIRE receiving route). It needs review and merge by that workstream, then a production deploy with the flag off.
- **Unchanged constraints:** Last Train Home is not cut over. The Event-project repository is not modified.

## 7. Workspaces

Codex opens **`C:\Dev\ai-revenue-engine`**. It is the PRIMARY checkout, on `main`, fast-forwarded to `936633b` and clean.

Two generated stubs were set aside in `stash@{0}` ("closeout-20261214"), with no unique content:
- `next-env.d.ts`, pointing at `.next-lead-preview`;
- an empty `src/nexus/source-discovery/venue/profile-synthesis.ts`, whose real file is merged in `1a894ac`.

| Folder | Class | Reason |
|---|---|---|
| `C:\Dev\ai-revenue-engine` | PRIMARY | Main checkout; its `node_modules` is shared through a junction by `aire-research-job-intake` |
| `C:\Dev\aire-research-job-intake` | STILL REQUIRED | Open PR #166 (music workstream's AIRE receiving contract); not ours to touch |
| `C:\Dev\ai-revenue-engine-music-discovery` | STILL REQUIRED | Music workstream (Chartmetric); not ours to touch |
| `C:\Dev\ai-revenue-engine-broker-release` | STILL REQUIRED | Music workstream's local-only release tree `382fde4` (not on any remote); its owner must push or retire it |
| `C:\Dev\_uk20-evidence` | STILL REQUIRED | About 118 MB of raw page captures and receipts (not committed: third-party content, large). Its reports are preserved in `docs/evidence/uk-venue-enrichment/` |
| Removed (merged, clean, remote-verified) | REDUNDANT | `ai-revenue-engine-discovery`, `-industry`, `-pipeline`, `-sales`, `-sales-release` (preserved first as `recovery/aire-sales-release-7ddb78e`), `.claude/worktrees/provider-throughput-0c1e7b`, `aire-discovery-fix`, `aire-sa-render`, `aire-uk20-quality`, plus Nexus `Prestige-Nexus-render-lane`, `Prestige-Nexus-second20`, `nexus-closeout-docs` |

## 8. UK-100 results at closure (2026-12-14 11:05 UTC)

**Batch 1 (20 venues, runs 1a 10:05–10:31 and 1b 10:32–10:59 UTC, on SA)**

| Measure | Result |
|---|---|
| Processed | 20 / 20 (0 failed, 0 executor errors) |
| Published | 6 (Lea Rowing Club, Lost And Found Taproom, Innoflate Cumbernauld, Tobacco Factory Theatres, West Monmouthshire Golf, Oxford Belfry Hotel) |
| High quality | 1 (Lost And Found Taproom: accuracy 91, completeness 95). Four others are ACCEPTABLE (completeness 61–93). |
| Average completeness (published) | 84.0 |
| Held | 14: `WEBSITE_IDENTITY_UNRESOLVED` 8, `VENUE_EVIDENCE_COMPLETION_REQUIRED` 4, `DIRECTORY_ACQUISITION_NAME_CONFLICT` 1, `DIRECTORY_ACQUISITION_ADDRESS_CONFLICT` 1 |
| Requests | 266 website (crawl/render) requests and 26 paid searches. The AIRE ledger shows 20 runs, all COMPLETED. |
| Provider spend | **$0.026** (26 Serper, 0 Brave), against the $5 ceiling |
| Time | 92 s per venue on average (max 206 s); about 26 min per 10-venue run |
| SA host | 140 s CPU per run; memory peak 460–520 MB (limit 1.5 GB); `/healthz` OK; 0 browser restarts |
| Retries pending | VERIFY rows for 3 subjects (`14817d69`, `f42613c5`, `d80cbcb2`), driven by the batch 1 timers. The first two are already published. |
| Stop rules | None fired, so batch 2 was activated at 11:00 UTC |

**Known issue (no manual correction made).** Tobacco Factory Theatres was published. The assessor then rated it `NEEDS_CORRECTION`: its facilities list shows "bar: Bar" (`UNREADABLE_VALUE`, scored INCORRECT). This is a profile-formatting defect where a label is repeated as its value, not a confirmed factual error. Fix it generally in the profile builder or consumer (reject a value equal to its label), then re-project through the existing stored-reprojection path. Count it against the "0 incorrect" target until fixed.

**Programme state at handover**
- Batch 2 is activated (20 subjects). Its timers `batch2a` and `batch2b` run every 15 minutes on SA; 2a lost the 11:00 lease race and retries automatically.
- Batches 3–5 are not activated, and their timers are disabled.
- **The next operator** (Codex) checks batch 2 against the stop rules, then activates batches 3, 4 and 5 one at a time (section 3 and the Nexus runbook).
- **Mareida and Spices** (`8acbe3e0`, `6228caed`) are on the retry timer.
  - **Correction at 11:10 UTC:** until then the retry timer had refused every tick since 06:50 with `COHORT_SUBJECTS_NOT_ACTIVATED: 0/2`. Its manifest has no `qualityExperimentId`, so activation is read under `uk-second-20-scheduled-retries-20261214`, which had no rows.
  - Both subjects are now activated under that experiment (expiry 2026-12-20, same retry reference).
  - Due: Mareida at 15:56 UTC on 14 Dec, Spices at 03:27 UTC on 15 Dec.
  - **Codex:** confirm both receipts after those times.

**SA timer operating change.** The 15-minute cadence drop-in and live-only timers are documented in Nexus branch `docs/sa-executor-operating-route` (41cd46e). It could not open as a PR because the Nexus lane is occupied by #177. Open it once #177 clears.
