# SA render worker (private directory-execute with Playwright)

Owner of the host: PI (Antigravity). Owner of the code: AIRE. This document is for the VM owner to apply on
`pi-intel-jhb01` (Ubuntu 24.04, Node v22.24.0, 4 vCPU / 16 GiB shared with PI's PostgreSQL and worker).
AIRE does not access the host.

## What it is

`scripts/directory-render-server.ts` runs the existing standing endpoint
`POST /api/integrations/nexus/directory-execute` (the same handler as the Vercel route,
`src/nexus/source-discovery/directory-execute-handler.ts`) with a Playwright render adapter injected, so
JavaScript-only venue pages are rendered instead of being recorded as "no rendering adapter is available".

- Binds to `127.0.0.1:${AIRE_RENDER_PORT:-8787}` only. Exposure is via `tailscale serve` on the tailnet; no public ingress.
- Serves only `POST /api/integrations/nexus/directory-execute`; everything else is 404.
- Body cap 100 000 bytes (Nexus transport limit), 413 beyond it.
- One request at a time; a concurrent request gets `503` with `Retry-After: 30`.
- Requests are HMAC-verified by the existing handler (`NEXUS_HMAC_SECRET`), then bound to the standing policy in
  `nexus_directory_standing_policy` (id + approved SHA-256).
- Per-host batch-budget accounting (`reserveBatchRequest`/`completeBatchRequest`) is mandatory: the service refuses to
  start unless `AIRE_DIRECTORY_BUDGET_ACCOUNTING=required`.
- Startup fails closed (exit 78, missing variable names only) if any required variable is absent.
- Logs one JSON line per request with status and duration only. No bodies, headers, URLs or secrets.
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

Do not set `VERCEL_ENV`. Do not set `NEXUS_SOURCE_DISCOVERY_ENABLED` or `NEXUS_EXECUTOR_ENABLED`; this service only
serves the directory endpoint.

## Install (as an admin on the VM)

```bash
# 1. Service account: no sudo, no login shell, no home login.
sudo useradd --system --no-create-home --home-dir /var/lib/aire-render --shell /usr/sbin/nologin aire-render

# 2. Code: root-owned and read-only to the service.
sudo install -d -o root -g root -m 0755 /opt/aire-render
sudo git clone --depth 1 --branch <release-ref> https://github.com/raphaeldomalik-eng/ai-revenue-engine.git /opt/aire-render/app
cd /opt/aire-render/app && sudo git rev-parse HEAD        # record the deployed SHA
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
journalctl -u aire-render -n 20 --no-pager     # expect {"event":"listening","host":"127.0.0.1","port":8787}
```

If it exits with status 78 the journal lists the missing variable names; fix `/etc/aire-render/env` and restart.

## Tailnet exposure only

```bash
sudo tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve status
```

Never use `tailscale funnel`. Restrict who can reach the node with the tailnet ACL (only the Nexus dispatcher's
tag/identity to `tcp:443` on this node). The URL the Nexus dispatcher calls is
`https://<vm>.<tailnet>.ts.net/api/integrations/nexus/directory-execute`, signed with `NEXUS_HMAC_SECRET` exactly as for
the Vercel endpoint.

## Health check

```bash
systemctl is-active aire-render                                            # active
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/            # 404 = process up (no DB call)
curl -s -o /dev/null -w '%{http_code}\n' https://<vm>.<tailnet>.ts.net/    # 404 from a tailnet peer = serve path up
```

An unsigned `POST` to the endpoint returns 4xx (404 when the standing policy is inactive, otherwise 400/401); it
reads the policy row, so do not use it as a frequent probe. Watch `journalctl -u aire-render` for `status` 5xx and for
`MemoryHigh` throttling (`systemctl show aire-render -p MemoryCurrent`).

## Update / rollback

```bash
cd /opt/aire-render/app
sudo git fetch --depth 1 origin <ref> && sudo git checkout --detach FETCH_HEAD
sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund
sudo chown -R root:root /opt/aire-render && sudo systemctl restart aire-render
```

Rollback: check out the previously recorded SHA and repeat the two last commands. Taking the service out of
rotation is immediate and safe: `sudo tailscale serve --https=443 off` (Nexus calls then fail and retry; the Vercel
endpoint is unaffected).

## Uninstall

```bash
sudo tailscale serve --https=443 off
sudo systemctl disable --now aire-render
sudo rm /etc/systemd/system/aire-render.service && sudo systemctl daemon-reload
sudo rm -r /opt/aire-render /var/lib/aire-render
sudo rm /etc/aire-render/env && sudo rmdir /etc/aire-render
sudo userdel aire-render
```

Playwright's apt OS libraries installed by `--with-deps` remain; remove them only if nothing else uses them.

## Capacity

The service is capped at 4 GiB (`MemoryMax`) and 1.5 CPUs (`CPUQuota=150%`) of the VM's 16 GiB / 4 vCPU, leaving
PostgreSQL (`shared_buffers` 4 GB plus work memory and page cache) and the PI worker their share. Concurrency is 1, so
at most one Chromium (headless) with one page context is live; typical peak is well under 1 GiB. If memory pressure
appears on PostgreSQL, lower `MemoryMax` first; the service will be OOM-killed and restarted by systemd rather than
affecting PostgreSQL.
