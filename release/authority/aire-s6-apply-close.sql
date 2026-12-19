-- AIRE S6 apply authority window: CLOSE.
-- Run by the database owner role (Production: postgres) in ONE reviewed transaction after the protected runner has finished,
-- whether the apply committed or was rolled back. It is safe to run when nothing was installed.
--
-- The migration's SECURITY DEFINER functions and new table were created by aire_migrator, so they would run with that role's
-- (deliberately small) authority and fail at runtime (for example "permission denied for table revenue_members"). This script returns
-- the three outreach tables and everything the migration created to the database owner, then removes every window grant.
-- What remains for aire_migrator is exactly the read-only plan access of aire-s6-plan-access.sql; it owns nothing.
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
  then
    raise exception 'S6_AUTHORITY_CLOSE_NOT_VERIFIED';
  end if;
end;
$$;

grant aire_migrator to current_user with set true;

do $$
declare
  migrator oid := (select oid from pg_roles where rolname = 'aire_migrator');
  dba name := current_user;
  item record;
begin
  for item in
    select c.oid::regclass::text as name from pg_class c
    where c.relowner = migrator and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and c.relnamespace in ('public'::regnamespace, 'private'::regnamespace)
    order by c.oid
  loop
    execute format('alter table %s owner to %I', item.name, dba);
  end loop;
  for item in
    select p.oid::regprocedure::text as name from pg_proc p
    where p.proowner = migrator and p.prokind = 'f'
      and p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
    order by p.oid
  loop
    execute format('alter function %s owner to %I', item.name, dba);
  end loop;
  if exists (select 1 from pg_class where relowner = migrator)
    or exists (select 1 from pg_proc where proowner = migrator)
    or exists (select 1 from pg_type where typowner = migrator)
    or exists (select 1 from pg_namespace where nspowner = migrator)
  then
    raise exception 'S6_AUTHORITY_CLOSE_OWNED_OBJECTS_REMAIN';
  end if;
end;
$$;

revoke create on schema public from aire_migrator;
revoke create on schema private from aire_migrator;
revoke references on public.revenue_members, public.product_opportunities from aire_migrator;
revoke insert (version, name, created_by, idempotency_key) on supabase_migrations.schema_migrations from aire_migrator;
-- Changing a table's owner drops the previous owner's column grants, so restore the read-only plan access (aire-s6-plan-access.sql).
grant usage on schema public, private, supabase_migrations to aire_migrator;
grant select (version, name, idempotency_key) on supabase_migrations.schema_migrations to aire_migrator;
grant select (status) on public.outreach_messages to aire_migrator;
drop policy if exists "aire migrator reads in-flight dispatches" on public.outreach_messages;
create policy "aire migrator reads in-flight dispatches" on public.outreach_messages
  as permissive for select to aire_migrator using (status = 'SENDING');

revoke set option for aire_migrator from current_user;

do $$
declare
  migrator oid := (select oid from pg_roles where rolname = 'aire_migrator');
begin
  if has_schema_privilege('aire_migrator', 'public', 'CREATE')
    or has_table_privilege('aire_migrator', 'public.outreach_messages', 'SELECT')
    or not has_column_privilege('aire_migrator', 'public.outreach_messages', 'status', 'SELECT')
    or has_schema_privilege('aire_migrator', 'private', 'CREATE')
    or has_table_privilege('aire_migrator', 'public.revenue_members', 'REFERENCES')
    or has_table_privilege('aire_migrator', 'public.product_opportunities', 'REFERENCES')
    or has_any_column_privilege('aire_migrator', 'supabase_migrations.schema_migrations', 'INSERT,UPDATE')
    or exists (select 1 from pg_auth_members where roleid = migrator and set_option
               and member = (select oid from pg_roles where rolname = current_user))
    or exists (select 1 from pg_auth_members where member = migrator)
  then
    raise exception 'S6_AUTHORITY_CLOSE_NOT_VERIFIED';
  end if;
end;
$$;
