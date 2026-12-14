// Minimal synthetic receiving roles and relations shared by the embedded and concurrent tests.
export function foundation(owner:string,accountId:string,contactId:string,opportunity:string) {
  return `
    create role authenticated; create role anon; create role service_role;
    create schema auth; create schema private;
    grant usage on schema auth,private to authenticated;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select '${owner}'::uuid $$;
    create table public.revenue_members(user_id uuid primary key, active boolean, member_role text);
    create function private.current_revenue_member_role() returns text language sql security definer set search_path=pg_catalog,public as $$
      select member_role from revenue_members where user_id=auth.uid() and active $$;
    create table accounts(id uuid primary key,name text default 'Fixture');
    create table contacts(id uuid primary key, account_id uuid, email text);
    create table ai_sales_briefs(id uuid primary key);
    create table product_opportunities(id uuid primary key, account_id uuid, stage text default 'identified');
    create table activities(id uuid primary key default gen_random_uuid(),account_id uuid,contact_id uuid,
      opportunity_id uuid, activity_type text not null, summary text, metadata jsonb);
    insert into auth.users values ('${owner}');
    insert into revenue_members values ('${owner}',true,'operator');
    insert into accounts values ('${accountId}');
    insert into contacts values ('${contactId}','${accountId}','first@example.invalid');
    insert into product_opportunities values ('${opportunity}','${accountId}');
    create function private.is_active_revenue_member() returns boolean language sql as $$select true$$;
  `;
}
