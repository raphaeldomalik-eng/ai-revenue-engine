-- Disable S6 write entry points without removing delivery evidence, safeguards, or ledger history.
-- Run as a protected DBA transaction only after disabling response ingest, review and sending.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
begin
  if current_database() <> 'postgres' or to_regclass('public.outreach_responses') is null
    or not exists (
      select 1 from supabase_migrations.schema_migrations where name = 'outreach_response_receipts'
    ) then
    raise exception 'S6_ROLLBACK_TARGET_NOT_VERIFIED';
  end if;
end;
$$;

revoke execute on function public.record_outreach_response(jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.review_outreach_response(uuid,text,text,uuid) from public, anon, authenticated, service_role;
revoke execute on function public.assign_outreach_response(uuid,uuid,timestamptz) from public, anon, authenticated, service_role;
revoke execute on function public.accept_outreach_response(uuid) from public, anon, authenticated, service_role;

-- Retain the read-only work queue and all stop and uncertain-dispatch triggers.
-- Late provider traffic stays in upstream custody until the verified receiver is deliberately restored.
