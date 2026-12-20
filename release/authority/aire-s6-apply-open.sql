-- AIRE S6 apply authority window: OPEN.
-- Run by the database owner role (Production: postgres) in ONE reviewed transaction, immediately before the protected
-- runner applies release/aire-s6-response-migrations.json as aire_migrator, and only after that runner's plan is accepted.
-- The matching CLOSE script (aire-s6-apply-close.sql) is run in the same maintenance window whatever the apply outcome.
--
-- It gives aire_migrator exactly what the reviewed migration needs and nothing more:
--   * ownership of the three outreach tables the migration alters (ALTER TABLE needs ownership),
--   * CREATE on schemas public and private (the new table, functions and triggers; they are owned by aire_migrator until CLOSE),
--   * REFERENCES on revenue_members and product_opportunities (foreign keys of outreach_responses),
--   * USAGE on private (to_regprocedure in the identity check) and the migration ledger columns the runner reads and writes.
-- It grants no table data access beyond ownership of those three tables, no role attributes, no membership and no access to auth.
-- The owner's SET option on aire_migrator is needed only to transfer ownership; it is revoked again before this script ends.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
declare
  dba name := current_user;
  migrator oid;
begin
  select oid into migrator from pg_roles
    where rolname = 'aire_migrator' and rolcanlogin and not rolsuper and not rolcreaterole and not rolcreatedb
      and not rolbypassrls and not rolreplication;
  if migrator is null
    or exists (select 1 from pg_auth_members where member = migrator)
    or exists (select 1 from pg_class where relowner = migrator)
    or exists (select 1 from pg_proc where proowner = migrator)
    or exists (select 1 from pg_namespace where nspowner = migrator)
    or to_regclass('supabase_migrations.schema_migrations') is null
    or to_regclass('public.revenue_members') is null or to_regclass('public.product_opportunities') is null
    or to_regclass('public.outreach_responses') is not null
    or exists (select 1 from supabase_migrations.schema_migrations where name = 'outreach_response_receipts')
    or (select count(*) from pg_class where relkind = 'r' and oid in (
          'public.outreach_sequences'::regclass, 'public.outreach_suppressions'::regclass, 'public.outreach_messages'::regclass)
        and relowner = (select oid from pg_roles where rolname = dba)) <> 3
  then
    raise exception 'S6_AUTHORITY_OPEN_NOT_VERIFIED';
  end if;
end;
$$;

grant aire_migrator to current_user with set true;

grant create on schema public to aire_migrator;
grant usage, create on schema private to aire_migrator;

alter table public.outreach_sequences owner to aire_migrator;
alter table public.outreach_suppressions owner to aire_migrator;
alter table public.outreach_messages owner to aire_migrator;
grant references on public.revenue_members, public.product_opportunities to aire_migrator;
grant usage on schema supabase_migrations to aire_migrator;
grant select (version, name, idempotency_key), insert (version, name, created_by, idempotency_key)
  on supabase_migrations.schema_migrations to aire_migrator;

revoke set option for aire_migrator from current_user;

do $$
declare
  migrator oid := (select oid from pg_roles where rolname = 'aire_migrator');
begin
  if exists (select 1 from pg_auth_members where roleid = migrator and set_option and member = (select oid from pg_roles where rolname = current_user))
    or not has_schema_privilege('aire_migrator', 'public', 'CREATE')
    or not has_schema_privilege('aire_migrator', 'private', 'CREATE')
    or has_schema_privilege('aire_migrator', 'auth', 'USAGE')
  then
    raise exception 'S6_AUTHORITY_OPEN_NOT_VERIFIED';
  end if;
end;
$$;
