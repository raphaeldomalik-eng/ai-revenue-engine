-- Second half of the adaptive venue budget fix (see 20261213190000). The scoped source-discovery
-- batch tables still bounded a venue at 14 requests, so the inner executor's batch reservation for
-- an adaptive ENRICH (14 base + up to 26 extension = 40) raised a check violation and AIRE answered
-- 422 before any website request. The receipt also has to hold the full authorised budget so
-- complete_nexus_source_discovery_batch_request (request_count <= reserved_requests) can record a
-- crawl that used its extension. The application still bounds the extension per policy.
set local lock_timeout = '5s';

alter table public.nexus_source_discovery_batch_scopes
  drop constraint if exists nexus_source_discovery_batch_scope_max_requests_per_venue_check;
alter table public.nexus_source_discovery_batch_scopes
  add constraint nexus_source_discovery_batch_scope_max_requests_per_venue_check
  check (max_requests_per_venue >= 1 and max_requests_per_venue <= 40);

alter table public.nexus_source_discovery_batch_receipts
  drop constraint if exists nexus_source_discovery_batch_receipts_reserved_requests_check;
alter table public.nexus_source_discovery_batch_receipts
  add constraint nexus_source_discovery_batch_receipts_reserved_requests_check
  check (reserved_requests >= 1 and reserved_requests <= 40);
