-- Purpose-scoped search allowances (owner decision, Prestige-Nexus#137, 18 Dec 2026: catalogue-wide artist source discovery
-- may run beside the Resources Serper allowance with its own hard cap and expiry; Resources behaviour is unchanged).
--
-- Before: one enabled allowance per provider (directory_one_active_provider_allowance), so any other programme had to take the
-- Resources allowance offline.
-- After:
--  * Standing, policy-bound allowances (policy_id is not null) keep exactly one enabled allowance per provider.
--  * An unscoped allowance (policy_id is null, requires_run=false) may be enabled alongside it only when it carries a
--    purpose label, and only one per (provider, purpose). Its spend is hard-capped by reserve_directory_search through its own
--    max_requests, allocated_micro_usd and expiry; those checks are unchanged. Standing-policy lookups select by policy_id and
--    are not affected. No allowance, counter or balance is changed here.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.nexus_directory_search_allowance add column if not exists purpose text
 check (purpose is null or purpose ~ '^[a-z0-9][a-z0-9-]{2,63}$');
alter table public.nexus_directory_search_allowance add constraint directory_enabled_unscoped_needs_purpose
 check (not enabled or policy_id is not null or purpose is not null);

drop index public.directory_one_active_provider_allowance;
create unique index directory_one_active_provider_allowance on public.nexus_directory_search_allowance(provider_id) where enabled and policy_id is not null;
create unique index directory_one_active_purpose_allowance on public.nexus_directory_search_allowance(provider_id, purpose) where enabled and policy_id is null;
