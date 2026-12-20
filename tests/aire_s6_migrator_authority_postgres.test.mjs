import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {run, ledgerFingerprint} from '../scripts/release/apply-reviewed-migrations.mjs';
import {foundation} from './fixtures/s6-foundation.ts';

// Real PostgreSQL proof that the exact reviewed S6 migration installs through the restricted aire_migrator identity, shaped like
// Production: a NON-superuser database owner (Production's postgres has no SET option on aire_migrator), a migrator with no
// memberships and no table grants, Supabase-style default privileges, and the owner's auth access that cannot be delegated.
const connection = process.env.SHARED_EXECUTION_TEST_URL;
const REPO = fileURLToPath(new URL('..', import.meta.url));
const MANIFEST = path.join(REPO, 'release/aire-s6-response-migrations.json');
const OPEN = fs.readFileSync(path.join(REPO, 'release/authority/aire-s6-apply-open.sql'), 'utf8');
const PLAN_ACCESS = fs.readFileSync(path.join(REPO, 'release/authority/aire-s6-plan-access.sql'), 'utf8');
const CLOSE = fs.readFileSync(path.join(REPO, 'release/authority/aire-s6-apply-close.sql'), 'utf8');
const approvedAvailable = (() => {try {execFileSync('git', ['cat-file', '-e', JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).source.approvedCommit + '^{commit}'], {cwd: REPO, stdio: 'ignore'}); return true;} catch {return false;}})();
const fixture = name => fs.readFileSync(path.join(REPO, name), 'utf8');
const ID = {owner: '00000000-0000-4000-8000-000000000001', account: '00000000-0000-4000-8000-000000000002', contact: '00000000-0000-4000-8000-000000000003', opportunity: '00000000-0000-4000-8000-000000000004'};
const HISTORY = [{version: '20261215213417', name: 'manual_inbound_composer'}];
const sha256 = text => createHash('sha256').update(text).digest('hex');

async function client(url, user, database) {
  const target = new URL(url); target.username = user; target.password = 'pw'; target.pathname = '/' + database;
  const c = new pg.Client({connectionString: target.href}); await c.connect(); return c;
}
const tx = (c, sql) => c.query('begin;\n' + sql + '\ncommit;');
const denied = async (c, sql) => {try {await c.query(sql); return 'ALLOWED';} catch (error) {await c.query('rollback').catch(() => {}); return error.message;}};

test('the reviewed S6 migration installs through the restricted migrator and the window closes cleanly', {skip: !connection || !approvedAvailable, timeout: 240000}, async () => {
  const admin = new pg.Client({connectionString: connection}); await admin.connect();
  const name = 'aires6_' + randomUUID().replaceAll('-', '');
  for (const role of ['anon', 'authenticated', 'service_role']) await admin.query(`do $$begin if not exists(select 1 from pg_roles where rolname='${role}') then create role ${role} nologin;end if;end$$`);
  await admin.query('drop role if exists aire_migrator'); await admin.query('drop role if exists aire_s6_owner');
  await admin.query("create role aire_s6_owner login createrole nosuperuser nocreatedb password 'pw'");
  await admin.query(`create database ${name} owner aire_s6_owner`);
  const owner = await client(connection, 'aire_s6_owner', name);
  let migrator, service;
  try {
    // The owner builds the world exactly as Production's postgres would; it is not a superuser.
    await owner.query(foundation(ID.owner, ID.account, ID.contact, ID.opportunity).replace(/create role authenticated; create role anon; create role service_role;/, ''));
    await owner.query(fixture('supabase/migrations/20260819000003_ai_outreach_follow_up.sql'));
    await owner.query(`create schema supabase_migrations;
      create table supabase_migrations.schema_migrations(version text primary key,statements text[],name text,created_by text,idempotency_key text,rollback text[]);
      insert into supabase_migrations.schema_migrations(version,name) values('20261215213417','manual_inbound_composer');
      grant usage on schema public to anon,authenticated,service_role;
      alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
      alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
      create role aire_migrator login nosuperuser nocreaterole nocreatedb nobypassrls noinherit password 'pw';
      grant usage on schema public to aire_migrator;`);
    await owner.query(`insert into outreach_sequences(id,account_id,contact_id,created_by,outreach_goal,overall_strategy)
      select ('10000000-0000-4000-8000-0000000000'||lpad(n::text,2,'0'))::uuid,'${ID.account}','${ID.contact}','${ID.owner}','g','s' from generate_series(1,14) n;
      insert into outreach_messages(sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,status,provider,provider_message_id)
      select ('10000000-0000-4000-8000-0000000000'||lpad(n::text,2,'0'))::uuid,'${ID.account}','${ID.contact}',0,'first@example.invalid','s','b','r','SENT','sendgrid','pid'||n from generate_series(1,14) n`);
    var aclOf = async table => (await owner.query('select relacl::text a from pg_class where oid=$1::regclass', [table])).rows[0].a;
    const membership = (await owner.query("select admin_option,inherit_option,set_option from pg_auth_members where roleid=(select oid from pg_roles where rolname='aire_migrator')")).rows;
    assert.deepEqual(membership.map(r => [r.admin_option, r.set_option]), [[true, false]], 'the owner can administer aire_migrator but cannot SET ROLE to it, as in Production');

    migrator = await client(connection, 'aire_migrator', name);
    assert.match(await denied(migrator, 'alter table public.outreach_messages add column x int'), /must be owner/);
    assert.match(await denied(migrator, 'select 1 from public.outreach_messages'), /permission denied/);

    const manifestFile = (() => {
      const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
      manifest.target.projectRef = 'migrator'; manifest.target.database = name;
      manifest.target.ledgerHistory = {throughVersion: HISTORY[0].version, ...ledgerFingerprint(HISTORY, HISTORY[0].version)};
      const file = path.join(os.tmpdir(), 'aire_s6_manifest_' + randomUUID() + '.json'); fs.writeFileSync(file, JSON.stringify(manifest)); return file;
    })();
    const env = {RELEASE_DATABASE_URL: (() => {const u = new URL(connection); u.username = 'aire_migrator'; u.password = 'pw'; u.pathname = '/' + name; return u.href;})()};
    const lines = [], out = line => lines.push(line);

    // Standing read-only plan access: the identity sees only whether a dispatch is in flight, then plans without changing anything.
    await tx(owner, PLAN_ACCESS);
    const planAclAfter = await aclOf('public.outreach_messages');
    assert.equal(await denied(migrator, 'select status from public.outreach_messages'), 'ALLOWED');
    for (const sql of ['select recipient_email from public.outreach_messages', 'select * from public.outreach_messages', 'select count(*) from public.contacts', 'update public.outreach_messages set status = status']) {
      assert.notEqual(await denied(migrator, sql), 'ALLOWED', sql);
    }
    const planOnly = await run({manifestPath: manifestFile, repoDir: REPO, env, out});
    assert.equal(planOnly.state, 'PLANNED');
    assert.equal((await owner.query("select count(*)::int n from pg_class where relname='outreach_responses'")).rows[0].n, 0, 'the plan changed nothing');

    await tx(owner, OPEN);
    // While the window is open the identity is still bounded: no user data, no unrelated objects, no role or admin authority.
    for (const sql of ['select count(*) from public.contacts', 'select count(*) from public.revenue_members', 'select count(*) from auth.users',
      'insert into public.activities(activity_type) values (\'x\')', 'alter table public.contacts add column z int', 'drop table public.accounts',
      'create role aire_escape', 'alter role aire_migrator superuser', 'set role aire_s6_owner', 'set role service_role', 'grant select on public.contacts to anon',
      'update supabase_migrations.schema_migrations set name=\'x\'', 'delete from supabase_migrations.schema_migrations', 'drop schema private cascade']) {
      assert.notEqual(await denied(migrator, sql), 'ALLOWED', sql);
    }
    assert.equal(await denied(migrator, 'select version, name, idempotency_key from supabase_migrations.schema_migrations') === 'ALLOWED', true);

    const planned = await run({manifestPath: manifestFile, repoDir: REPO, env, out});
    assert.equal(planned.state, 'PLANNED');
    const applied = await run({manifestPath: manifestFile, repoDir: REPO, mode: 'apply', confirm: planned.digest, env, out});
    assert.match(String(applied.state), /APPLIED|COMPLETE/i, lines.slice(-6).join('\n'));

    await tx(owner, CLOSE);
    await tx(owner, CLOSE); // closing is idempotent
    assert.equal((await owner.query("select count(*)::int n from pg_class where relowner=(select oid from pg_roles where rolname='aire_migrator')")).rows[0].n, 0);
    assert.equal((await owner.query("select count(*)::int n from pg_proc where proowner=(select oid from pg_roles where rolname='aire_migrator')")).rows[0].n, 0);
    assert.deepEqual((await owner.query("select relname from pg_class where relname in ('outreach_sequences','outreach_suppressions','outreach_messages','outreach_responses') and relowner<>(select oid from pg_roles where rolname='aire_s6_owner')")).rows, []);
    assert.equal(await aclOf('public.outreach_messages'), planAclAfter, 'table privileges are exactly the plan-access state');
    assert.equal(await denied(migrator, 'select status from public.outreach_messages'), 'ALLOWED', 'plan access survives the window');
    assert.notEqual(await denied(migrator, 'select recipient_email from public.outreach_messages'), 'ALLOWED');
    assert.deepEqual((await owner.query("select name from supabase_migrations.schema_migrations where name='outreach_response_receipts'")).rows.length, 1);
    assert.equal((await owner.query("select count(*)::int n from pg_auth_members where member=(select oid from pg_roles where rolname='aire_migrator') or (roleid=(select oid from pg_roles where rolname='aire_migrator') and set_option)")).rows[0].n, 0);

    // After the window the identity cannot install or change anything.
    for (const sql of ['create table public.zz(x int)', 'create function private.zz() returns int language sql as $$select 1$$', 'alter table public.outreach_responses add column z int',
      'alter table public.outreach_messages add column z int', 'select 1 from public.outreach_responses', 'insert into supabase_migrations.schema_migrations(version,name) values (\'1\',\'x\')']) {
      assert.notEqual(await denied(migrator, sql), 'ALLOWED', sql);
    }
    // The installed SECURITY DEFINER functions run with the application owner's rights: the receiver and the work queue both work.
    service = await client(connection, 'postgres', name); // a superuser only to SET ROLE; the functions run as their owner
    await service.query("update outreach_sequences set purpose='SALES',status='ACTIVE' where id='10000000-0000-4000-8000-000000000001'");
    await service.query(`insert into outreach_messages(id,sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,status)
      values('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','${ID.account}','${ID.contact}',1,'first@example.invalid','s','b','r','APPROVED')`);
    for (const sql of ["update outreach_messages set status='SENDING' where id='20000000-0000-4000-8000-000000000001'", "update outreach_messages set dispatch_started_at=now() where id='20000000-0000-4000-8000-000000000001'",
      "update outreach_messages set status='SENT',provider='sendgrid',provider_message_id='fix1' where id='20000000-0000-4000-8000-000000000001'"]) await service.query(sql);
    const receipt = {issuer: 'sendgrid', eventId: 'u1', evidence: 'u1', digest: sha256('u1'), kind: 'unsubscribe', messageId: '20000000-0000-4000-8000-000000000001', providerId: 'fix1.f',
      recipientHash: sha256('first@example.invalid'), observedAt: '2026-12-18T12:00:00Z', provenance: {signed: true, marker: true}};
    await service.query('begin; set local role service_role');
    const recorded = await service.query('select public.record_outreach_response($1::jsonb) id', [JSON.stringify(receipt)]);
    await service.query('commit');
    assert.ok(recorded.rows[0].id);
    await service.query("begin; set local role authenticated");
    const queue = await service.query('select kind,priority from public.outreach_response_work(10,0,false,false)');
    await service.query('commit');
    assert.deepEqual(queue.rows.map(r => r.kind), ['unsubscribe']);
  } finally {
    await migrator?.end().catch(() => {}); await service?.end().catch(() => {}); await owner.end().catch(() => {});
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.query('drop role if exists aire_migrator'); await admin.query('drop role if exists aire_s6_owner');
    await admin.end();
  }
});
