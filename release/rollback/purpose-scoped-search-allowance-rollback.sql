-- Rollback for 20261218150000_aire_purpose_scoped_search_allowance.sql.
-- Precondition: no purpose-scoped allowance is enabled (disable it first), otherwise the restored unique index fails and nothing changes.
begin;
update public.nexus_directory_search_allowance set enabled = false where policy_id is null and enabled;
drop index if exists public.directory_one_active_purpose_allowance;
drop index if exists public.directory_one_active_provider_allowance;
create unique index directory_one_active_provider_allowance on public.nexus_directory_search_allowance(provider_id) where enabled;
alter table public.nexus_directory_search_allowance drop constraint if exists directory_enabled_unscoped_needs_purpose;
alter table public.nexus_directory_search_allowance drop column if exists purpose;
commit;
