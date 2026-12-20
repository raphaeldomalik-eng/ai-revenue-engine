-- AIRE S6 read-only plan access for aire_migrator.
-- Run by the database owner role (Production: postgres) in ONE reviewed transaction, once, before the protected read-only plan.
-- It is the standing state of the identity outside an apply window (aire-s6-apply-close.sql restores exactly this state).
--
-- aire_migrator may then, and only then:
--   * resolve the migration's identity and pre-state objects (USAGE on private and supabase_migrations),
--   * read the migration ledger columns the runner reads (version, name, idempotency_key),
--   * see whether any outreach_messages row is mid-dispatch: SELECT on the status column only, and a row-level policy that shows
--     only status = 'SENDING' rows to this role. It cannot read recipients, bodies, provider ids or any other row.
-- It owns nothing, can create nothing, and has no access to contacts, revenue_members, auth or any other application table.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
begin
  if not exists (
      select 1 from pg_roles
      where rolname = 'aire_migrator' and rolcanlogin and not rolsuper and not rolcreaterole and not rolcreatedb
        and not rolbypassrls and not rolreplication)
    or exists (select 1 from pg_auth_members where member = (select oid from pg_roles where rolname = 'aire_migrator'))
    or to_regclass('supabase_migrations.schema_migrations') is null
    or to_regclass('public.outreach_messages') is null
    or (select relowner from pg_class where oid = 'public.outreach_messages'::regclass) = (select oid from pg_roles where rolname = 'aire_migrator')
  then
    raise exception 'S6_PLAN_ACCESS_NOT_VERIFIED';
  end if;
end;
$$;

grant usage on schema public, private, supabase_migrations to aire_migrator;
grant select (version, name, idempotency_key) on supabase_migrations.schema_migrations to aire_migrator;
grant select (status) on public.outreach_messages to aire_migrator;

drop policy if exists "aire migrator reads in-flight dispatches" on public.outreach_messages;
create policy "aire migrator reads in-flight dispatches" on public.outreach_messages
  as permissive for select to aire_migrator using (status = 'SENDING');

do $$
begin
  if has_table_privilege('aire_migrator', 'public.outreach_messages', 'SELECT')
    or not has_column_privilege('aire_migrator', 'public.outreach_messages', 'status', 'SELECT')
    or has_column_privilege('aire_migrator', 'public.outreach_messages', 'recipient_email', 'SELECT')
    or has_schema_privilege('aire_migrator', 'public', 'CREATE')
    or has_schema_privilege('aire_migrator', 'private', 'CREATE')
  then
    raise exception 'S6_PLAN_ACCESS_NOT_VERIFIED';
  end if;
end;
$$;
