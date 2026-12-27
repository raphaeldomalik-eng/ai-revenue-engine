# SA render worker (private directory-execute and directory-verify with Playwright)

Owner of the host: PI (Antigravity). Owner of the code: AIRE. This document is for the VM owner to apply on
`pi-intel-jhb01` (Ubuntu 24.04, Node v22.24.0, 4 vCPU / 16 GiB shared with PI's PostgreSQL and worker).
AIRE does not access the host.

## What it is

`scripts/directory-render-server.ts` is the crawling executor for a normal Nexus directory cohort run. It runs the two
existing standing endpoints that crawl websites, with a Playwright render adapter injected, so JavaScript-only venue
pages are rendered instead of being recorded as "no rendering adapter is available":

| Route | Shared handler (identical to the Vercel route) |
| --- | --- |
| `POST /api/integrations/nexus/directory-execute` | `src/nexus/source-discovery/directory-execute-handler.ts` |
| `POST /api/integrations/nexus/directory-verify` | `src/nexus/source-discovery/directory-verify-handler.ts` |

`directory-search` and `directory-run` are **not** served here: they stay on Vercel, and no search-provider keys are
placed on the VM. The Nexus dispatcher points only the execute and verify calls at this host.

- Binds to `127.0.0.1:${AIRE_RENDER_PORT:-8787}` only. Exposure is via `tailscale serve` on the tailnet; no public ingress.
- Serves only the two `POST` routes above and `GET /healthz`; everything else is 404.
- Body cap 100 000 bytes (Nexus transport limit), 413 beyond it.
- One request at a time **across both routes** (one shared slot); a concurrent request on either route gets `503` with
  `Retry-After: 30`.
- Hard per-request timeout `AIRE_REQUEST_TIMEOUT_MS` (default 280 000 ms, under Vercel's 300 s `maxDuration`): on expiry
  the caller gets `504 {"code":"RENDER_SERVICE_TIMEOUT"}`, the slot is freed and the shared browser is closed so any
  in-flight rendering stops (it relaunches on the next request and counts as a browser restart).
- If the shared browser disconnects or crashes it is relaunched on the next request; restarts are counted on `/healthz`.
- Requests are HMAC-verified by the existing handlers (`NEXUS_HMAC_SECRET`), then bound to the standing policy in
  `nexus_directory_standing_policy` (id + approved SHA-256). `x-nexus-cache-only` is forwarded for verify cache reads.
- Per-host batch-budget accounting (`reserveBatchRequest`/`completeBatchRequest`) is mandatory: the service refuses to
  start unless `AIRE_DIRECTORY_BUDGET_ACCOUNTING=required`.
- Startup fails closed (exit 78, missing variable names only) if any required variable is absent or invalid.
- Logs one JSON line per request:
  `{"event":"directory_request","route":"directory-verify","status":200,"durationMs":5321,"crawlRequests":3,"renderedPages":1,"rssMb":212}`
  (`crawlRequests` = receipt `actualHttpRequestsKnown`, `renderedPages` = crawl observability, each only when present).
  No bodies, headers, URLs, query strings or secrets.
- Render safety is unchanged from the crawler: TLS verification on, a fresh non-persistent browser context per page,
  same-origin / robots / public-DNS guards on every browser request, `maxRenderedPages` 2 per venue, 15 s per render.

## Environment (`/etc/aire-render/env`, root:root 0600)

Values are supplied by the owner out of band. Names only:

| Name | Notes |
| --- | --- |
| `NEXUS_DIRECTORY_STANDING_POLICY_ID` | Same value as the AIRE Production deployment |
| `NEXUS_DIRECTORY_STANDING_POLICY_SHA256` | Same approved policy hash |
| `NEXT_PUBLIC_SUPABASE_URL` | AIRE Supabase project URL |
| `SUPABASE_SECRET_KEY` (or legacy `SUPABASE_SERVICE_ROLE_KEY`) | Server-side key; never leaves this file |
| `NEXUS_HMAC_SECRET` | Shared with the Nexus dispatcher |
| `AIRE_DIRECTORY_BUDGET_ACCOUNTING` | Must be exactly `required` |
| `AIRE_RENDER_PORT` | Optional, default `8787` |
| `AIRE_REQUEST_TIMEOUT_MS` | Optional, default `280000`; integer ≥ 1000 or startup is refused |
| `NEXUS_DIRECTORY_AUDIT_REQUEST_ID`, `NEXUS_DIRECTORY_AUDIT_VALID_FROM`, `NEXUS_DIRECTORY_AUDIT_VALID_UNTIL` | Optional verify audit-capture selector, same semantics as Vercel; absent or invalid disables capture only |

`AIRE_RELEASE_SHA` (the deployed git SHA, reported as `version` on `/healthz`; anything that is not a hex SHA is reported
as `unknown`) is written by the update procedure into `/etc/aire-render/release.env`, not into the secrets file.

Both routes need exactly the same required variables. Do not set `VERCEL_ENV`. Do not set
`NEXUS_SOURCE_DISCOVERY_ENABLED`, `NEXUS_EXECUTOR_ENABLED` or any search-provider key (Brave, Serper, Google Places);
this service only serves directory-execute and directory-verify.

## Music research lane and SA evidence archive (Prestige-Nexus#137, MI-18)

The same service also serves the signed music research lane, `POST /api/nexus/research-job`, from composite builds of
this repository. The lane is **off unless** `AIRE_NEXUS_RESEARCH_JOB_ENABLED=true` and `AIRE_PIPELINE_WORKER_ENABLED=true`.

- **Activation is temporary.** Under the owner's circular mandate it is enabled only for a bounded, approved run, then
  removed again. Each activation and removal is a guarded restart, and an env backup goes to
  `/var/backups/aire-render-env-<ts>` first.
- **The restart guard:**
  - no `nexus-sa-cohort@*` unit is active;
  - `/healthz` shows `busy:false`;
  - no `nexus-sa-retry@*` timer is due within 150 s.

When the lane is on, the crawler's `DocumentCache` can be backed by a **raw page-evidence archive** kept in South Africa.
The archive is turned on with these variables:

| Name | Notes |
| --- | --- |
| `AIRE_EVIDENCE_ARCHIVE_DIR` | Archive root, e.g. `/var/lib/aire-render/evidence`. It must sit under the unit's `ReadWritePaths`, mode 0700. When unset, the archive is off and `/healthz` reports `evidenceArchive:{enabled:false}`. |
| `AIRE_EVIDENCE_ARCHIVE_QUOTA_MB` | Optional, default `10240`, range 1–102400. At the quota the longest-unread pages are removed to make room (log event `evidence_archive_removed`); a page that still cannot be stored is counted in `quotaRefusals`. |
| `AIRE_EVIDENCE_ARCHIVE_RETENTION_DAYS` | Optional, default `30`, range 1–365. Expired pages are not served. Venue visits need `90`, and the host's prune run must pass the same number. |

**Scope.** The research-job lane reads and writes the archive. directory-execute and directory-verify only write to it
(a visit never reads an old copy), so a venue decision can be re-taken later with `evidence-archive.ts verdict`. It
holds only public first-party pages the crawler is already allowed to fetch (robots.txt honoured). It never holds
provider or Chartmetric content, and nothing in it is published.

**Storage layout:**
- `objects/<aa>/<sha256>.json.gz`: each page, content-addressed by the sha256 of its payload, which is re-checked on
  every read.
- `urls/<aa>/<sha256(url)>.json`: the latest record for each URL.
- `manifest/<day>.jsonl`: an append-only log.

**Replay.** A retry inside a job's freshness window, for example after a crash before the UK write, serves pages from
the archive (`retrieval: CACHE_FRESH`) instead of fetching them again.

**Rendered pages.** A page that needed Playwright rendering is archived as rendered (`retrieval: RENDERED` in its URL
record and manifest line), under the requested URL, only when the render stayed on that URL. A replay returns the
rendered body with `archivedRetrieval: RENDERED`, so it is neither re-fetched nor re-rendered. A rendered record carries
no ETag or Last-Modified: once it is stale the page is fetched and rendered again, never revalidated against the static
shell. Records written before this change are static and replay as before.

**Maintenance.** `scripts/evidence-archive.ts` prints counts only, never page content:
- `verify <root>` re-hashes every object (exit 1 on any failure);
- `prune <root> <days>` removes expired records and unreferenced objects;
- `list <root>` counts URL records by acquisition mode;
- `replay <root> <url|latest> [maxAgeHours]` is the recovery proof: it crawls the page from the archive alone, answers
  robots.txt locally and refuses every page request. Exit 0 means the job is recoverable with `pageRequests: 0`.

**Host operations** are run by the PI owner's `pi-evidence-archive.timer` (daily 02:40, after `pi-pg-backup`). Each run:
1. prunes expired pages;
2. indexes the manifest into `prestige_intelligence_sa.pi_processing.evidence_archive_manifest`;
3. writes a tgz backup with its sha256 to `/var/backups/pi-intel/evidence`, keeping 14 days;
4. restores the backup into a scratch root, re-hashes every object and replays the newest archived page from the
   restored copy with zero page requests (the run fails if either check fails);
5. updates `pi_processing.sync_checkpoints('sa_evidence_archive_index')`.

**Measured capacity (18 Dec 2026, pi-intel-jhb01: 4 vCPU, 16 GB RAM, 139 GB free disk).** Run under the UK-100 guard
(no cohort active, no retry timer within 240 s), with the benchmark at `nice 19`, idle IO class and a 1-CPU quota, in
scratch roots that were deleted afterwards. These are single measurements on one host, not a load test at cohort size.

| Measure | Result | Basis |
|---|---|---|
| Cold rendered crawl (robots, static shell, Chrome render, archive write) | 2.5–4.0 s each, mean 3.2 s | 6 renders of a neutral reference page; the 1.5 s per-origin politeness delay is included |
| Chrome memory for one render | 427 MB total RSS peak; the Node process adds about 165 MB | sampled every 0.4 s during 3 renders |
| CPU per rendered page | about 1.4 s | 4.3 s CPU for 3 renders, including Node start-up |
| Research-job requests on the lane | median 1.2 s, maximum 12.5 s (3 completed jobs) | the MI-18 acceptance jobs; `/healthz` counters reset on restart |
| Archive write | 306 pages/s (17.9 MB/s) | 2,000 synthetic pages averaging 60 KB, a third of them rendered |
| Archive replay read | 908 pages/s | same set, from a fresh archive instance |
| Archive verify | 1,056 pages/s | every object re-hashed |
| Backup (tgz) and restore plus re-hash | 3.1 s and 2.9 s for 2,000 pages (43 MB) | scratch restore |
| Stored size per page | 18.6 KB real, 21.9 KB synthetic | real: 2 archived pages went from 172,819 bytes to 37,213 (4.6:1); synthetic is 2.7:1 and pessimistic |
| Pages within the 10 GiB quota | about 490,000 (synthetic) to 577,000 (real ratio) | quota divided by stored size per page |

What this means:
- The lane serves one research job at a time (a second request gets 503), so lane throughput is job time. At the
  12.5 s worst case that is about 290 jobs an hour, and about 3,000 an hour at the 1.2 s median.
- A render needs under 0.5 GB, so the service limit (`MemoryMax 4G`) is not the constraint. The disk is not either:
  the archive holds about 500,000 pages and the nightly backup and restore of 100,000 pages takes a few minutes.
- The binding limits are the one-job lane, the per-origin politeness delay, and the UK-100 timers that share the
  renderer. A first broader rollout should cap the lane near 100 jobs an hour and watch `/healthz` (`busy503`, `p95Ms`,
  `evidenceArchive.quotaRefusals`) before raising it.
- Not yet measured: a sustained run at cohort size. Treat the figures above as a basis for the cap, not a guarantee.

**Rollback:** unset the three variables and restart. Archived files stay until they are pruned, and nothing reads them
while the archive is off.

## Install (as an admin on the VM)

```bash
# 1. Service account: no sudo, no login shell, no home login.
sudo useradd --system --no-create-home --home-dir /var/lib/aire-render --shell /usr/sbin/nologin aire-render

# 2. Code: root-owned and read-only to the service.
sudo install -d -o root -g root -m 0755 /opt/aire-render
sudo git clone --depth 1 --branch <release-ref> https://github.com/raphaeldomalik-eng/ai-revenue-engine.git /opt/aire-render/app
cd /opt/aire-render/app && sudo git rev-parse HEAD        # record the deployed SHA
echo "AIRE_RELEASE_SHA=$(sudo git -C /opt/aire-render/app rev-parse HEAD)" | sudo tee /etc/aire-render/release.env >/dev/null
sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# 3. Chromium and its OS libraries, into a root-owned read-only path.
sudo PLAYWRIGHT_BROWSERS_PATH=/opt/aire-render/ms-playwright npx --no-install playwright install --with-deps chromium
sudo chown -R root:root /opt/aire-render && sudo chmod -R go-w /opt/aire-render

# 4. Writable state and the secrets file.
sudo install -d -o aire-render -g aire-render -m 0750 /var/lib/aire-render
sudo install -d -o root -g root -m 0755 /etc/aire-render
sudo install -o root -g root -m 0600 /dev/null /etc/aire-render/env   # then fill in the values above
```

`@playwright/test` is a runtime dependency, so `npm ci --omit=dev` installs Playwright; `--ignore-scripts` keeps
install scripts off. The crawler tries system Chrome/Edge first and falls back to the bundled Chromium installed above.

## systemd unit (`/etc/systemd/system/aire-render.service`)

```ini
[Unit]
Description=AIRE private directory render service
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=aire-render
Group=aire-render
WorkingDirectory=/opt/aire-render/app
EnvironmentFile=/etc/aire-render/env
EnvironmentFile=-/etc/aire-render/release.env
Environment=NODE_ENV=production
Environment=HOME=/var/lib/aire-render
Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/aire-render/ms-playwright
ExecStart=/usr/bin/node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/directory-render-server.ts
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=78
TimeoutStopSec=30
KillMode=mixed

# Capacity: 4 GiB of the VM's 16 GiB; PostgreSQL shared_buffers is 4 GB.
MemoryMax=4G
MemoryHigh=3584M
CPUQuota=150%
TasksMax=512

# Hardening
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ReadWritePaths=/var/lib/aire-render
StateDirectory=aire-render
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077

[Install]
WantedBy=multi-user.target
```

Do not add `MemoryDenyWriteExecute=yes` (V8 and Chromium JIT need it off) or `RestrictNamespaces=yes` on first
rollout without testing a render; Playwright launches Chromium headless without its own sandbox by default, the
systemd confinement above is the boundary.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now aire-render
sudo systemctl status aire-render --no-pager
journalctl -u aire-render -n 20 --no-pager     # expect {"event":"listening","host":"127.0.0.1","port":8787,"version":"<sha>","requestTimeoutMs":280000}
```

If it exits with status 78 the journal lists the missing variable names; fix `/etc/aire-render/env` and restart.

## Tailnet exposure only

```bash
sudo tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve status
```

Never use `tailscale funnel`. Restrict who can reach the node with the tailnet ACL (only the Nexus dispatcher's
tag/identity to `tcp:443` on this node). The URL the Nexus dispatcher calls is
`https://<vm>.<tailnet>.ts.net/api/integrations/nexus/directory-execute` and
`https://<vm>.<tailnet>.ts.net/api/integrations/nexus/directory-verify`, signed with `NEXUS_HMAC_SECRET` exactly as for
the Vercel endpoints. The dispatcher should treat `503` (busy, honour `Retry-After`) and `504` (timeout) as retryable.

## Health check (`GET /healthz`)

`/healthz` is unauthenticated and therefore reachable only on loopback and the tailnet (ACL above). It reads no
database row, does no network call and returns no secret, URL or configuration value:

```json
{"ok":true,"version":"<git sha|unknown>","busy":false,"uptimeSec":8123,
 "browser":{"launched":true,"restarts":0},
 "process":{"rssMb":214,"heapMb":61},
 "host":{"loadavg1":0.42,"cpuCount":4,"freeMemMb":5120,"totalMemMb":16008,"diskFreeMb":40213},
 "requests":{"total":120,"ok":104,"busy503":9,"errors":2,"lastDurationMs":6120,"p50Ms":5400,"p95Ms":41000},
 "evidenceArchive":{"enabled":true,"objects":2,"bytesStored":37213,"quotaBytes":10737418240,"retentionDays":30,
  "hits":3,"misses":1,"writes":0,"renderedWrites":0,"deduplicated":0,"expired":0,"integrityFailures":0,"quotaRefusals":0,"writeFailures":0}}
```

`evidenceArchive` counters reset on restart, except `objects` and `bytesStored`, which are recounted from disk at
start-up. Alert when `integrityFailures`, `writeFailures` or `quotaRefusals` rise.

`diskFreeMb` is for `/var/lib/aire-render` (the working directory if that does not exist, `null` if unreadable).
`requests` counts calls to the two served routes since process start: `ok` = 2xx, `busy503` = slot busy, `errors` = 5xx
from the handler or service (including 504 timeouts); `p50Ms`/`p95Ms` cover the last 50 handled requests. Counters
reset on restart; compare `uptimeSec` to detect restarts.

```bash
systemctl is-active aire-render                                        # active
curl -fsS --max-time 5 http://127.0.0.1:8787/healthz                   # JSON above
curl -fsS --max-time 5 https://<vm>.<tailnet>.ts.net/healthz           # from a tailnet peer = serve path up
```

### Scraping into the PI health-monitor records

The PI owner's existing health-monitor timer can add one step that records the JSON as-is (no secrets in it):

```bash
# inside the existing monitor script, run as its current account
if h=$(curl -fsS --max-time 5 http://127.0.0.1:8787/healthz); then
  printf '{"at":"%s","service":"aire-render","health":%s}\n' "$(date -u +%FT%TZ)" "$h" >> <existing-record-file>
else
  printf '{"at":"%s","service":"aire-render","health":null,"probe":"failed"}\n' "$(date -u +%FT%TZ)" >> <existing-record-file>
fi
```

Suggested alert conditions for that monitor: probe failed twice in a row; `browser.restarts` rising between scrapes;
`requests.errors` rising faster than `requests.ok`; `process.rssMb` above ~3000 (MemoryHigh is 3584M); `host.freeMemMb`
or `host.diskFreeMb` low for the VM as a whole; `busy` true across several consecutive scrapes longer than the timeout
(a stuck slot, restart the unit). Use the record-file path and alerting the monitor already uses; AIRE does not need
access to it.

An unsigned `POST` to either route returns 4xx (404 when the standing policy is inactive, otherwise 400/401); it
reads the policy row, so do not use it as a probe. Watch `journalctl -u aire-render` for `status` 5xx and for
`MemoryHigh` throttling (`systemctl show aire-render -p MemoryCurrent`).

## Update / rollback

```bash
cd /opt/aire-render/app
sudo git fetch --depth 1 origin <ref> && sudo git checkout --detach FETCH_HEAD
sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund
echo "AIRE_RELEASE_SHA=$(sudo git rev-parse HEAD)" | sudo tee /etc/aire-render/release.env >/dev/null
sudo chown -R root:root /opt/aire-render && sudo systemctl restart aire-render
curl -fsS --max-time 5 http://127.0.0.1:8787/healthz   # "version" must equal the SHA just checked out
```

Rollback: check out the previously recorded SHA and repeat the last four commands. Taking the service out of
rotation is immediate and safe: `sudo tailscale serve --https=443 off` (Nexus calls then fail and retry; the Vercel
endpoint is unaffected).

## Uninstall

```bash
sudo tailscale serve --https=443 off
sudo systemctl disable --now aire-render
sudo rm /etc/systemd/system/aire-render.service && sudo systemctl daemon-reload
sudo rm -r /opt/aire-render /var/lib/aire-render
sudo rm -f /etc/aire-render/env /etc/aire-render/release.env && sudo rmdir /etc/aire-render
sudo userdel aire-render
```

Playwright's apt OS libraries installed by `--with-deps` remain; remove them only if nothing else uses them.

## Capacity

The service is capped at 4 GiB (`MemoryMax`) and 1.5 CPUs (`CPUQuota=150%`) of the VM's 16 GiB / 4 vCPU, leaving
PostgreSQL (`shared_buffers` 4 GB plus work memory and page cache) and the PI worker their share. Concurrency is 1
across both routes, so at most one Chromium (headless) with one page context is live; typical peak is well under 1 GiB.
After a 504 the abandoned handler may still finish its bounded static fetches (each crawl has its own request/time
budget) while the next request starts; the browser itself is closed at the timeout. If memory pressure
appears on PostgreSQL, lower `MemoryMax` first; the service will be OOM-killed and restarted by systemd rather than
affecting PostgreSQL.
