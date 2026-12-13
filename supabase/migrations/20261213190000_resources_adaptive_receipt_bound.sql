-- The adaptive venue budget (20261213120000) lets reserve_nexus_directory_run_work accept
-- requestBudget up to least(14, maxRequestsPerVenue) + directory_adaptive_extra_requests(policy),
-- but the receipt row it then inserts was still bounded at 14 reserved requests. Every adaptive
-- ENRICH reservation therefore raised a check violation (surfaced to Nexus as HTTP 400) and no
-- adaptive enrichment ever ran. Widen the row bound to the function's own ceiling: 14 base plus
-- the 26-request adaptive maximum (ADAPTIVE_MAX_EXTRA_REQUESTS). The function still enforces the
-- per-policy limit, and the extension stays off unless nexus_directory_adaptive_budget enables it.
set local lock_timeout = '5s';

alter table public.nexus_directory_work_receipt
  drop constraint if exists nexus_directory_work_receipt_reserved_requests_check;
alter table public.nexus_directory_work_receipt
  add constraint nexus_directory_work_receipt_reserved_requests_check
  check (reserved_requests >= 1 and reserved_requests <= 40);
