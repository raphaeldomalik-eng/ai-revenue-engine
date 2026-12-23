// Isolated acceptance harness: real AIRE migrations, local PostgreSQL/WASM only.
import { PGlite } from '@electric-sql/pglite';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export const operatorId = '12300000-0000-4000-8000-000000000001';
export const viewerId = '12300000-0000-4000-8000-000000000002';
export const adminId = '12300000-0000-4000-8000-000000000004';
export const previewMigrations = [
  '20260818000000_foundation.sql', '20260819000001_secure_persistence_foundation.sql',
  // The existing prospect qualification queue that industry referrals feed (Slice 5).
  '20260819000004_autonomous_prospect_discovery_v1.sql',
  '20260828142049_incoming_leads_v1.sql', '20260828142543_incoming_leads_v1_activity_idempotency.sql',
  '20260831150000_incoming_leads_operator_workspace_v1.sql',
  '20260831180000_event_suite_incoming_leads_receiver_v1.sql',
  '20261117192332_incoming_lead_workflow.sql',
  '20261119064444_incoming_lead_accountability_contact_evidence.sql',
  '20261204180000_aire_pipeline_work_orchestration.sql',
  '20261205090000_aire_shared_event_discovery.sql',
  '20261206090000_aire_music_industry_catalogue.sql',
  '20261207090000_aire_industry_nexus_catalogue_read.sql',
  '20261209090000_aire_intake_aggregate_read.sql',
  '20261210090000_aire_intake_aggregate_controlled_labels.sql',
  '20261211090000_aire_intake_registration_type.sql',
  '20261215021000_qualify_accepted_work_plan.sql',
  '20261215030000_aire_pipeline_run_scoped_claim.sql',
  '20261216230000_aire_discovery_lineup_refresh.sql',
  '20261215040000_aire_industry_nexus_catalogue_events.sql',
  '20261217030000_aire_event_contract_v2.sql',
  '20261222120000_aire_pipeline_purpose_scoped_claim.sql',
  '20261223090000_aire_event_venue_country_code.sql',
  '20261223150000_artist_os_sales_enquiries.sql',
];

export const previewRoles=`create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}'::jsonb);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('app.preview_user',true),'')::uuid$$;
    create function auth.role() returns text language sql stable as $$select current_setting('app.preview_role',true)$$;
    grant usage on schema public,auth to authenticated,anon,service_role;
    grant execute on function auth.uid(),auth.role() to authenticated,anon,service_role;`;
export const previewMembers=`insert into auth.users(id,email,raw_user_meta_data) values ('${operatorId}','alex@aire-123.invalid','{"full_name":"Alex · synthetic owner"}'),('${viewerId}','reviewer@aire-123.invalid','{}'),('${adminId}','admin@aire-123.invalid','{"name":"Morgan · synthetic admin"}');
    insert into revenue_members(user_id,member_role) values ('${operatorId}','operator'),('${viewerId}','viewer'),('${adminId}','admin');
    insert into products(code,name,status) values ('event-suite','Event Suite','active');
    insert into sales_motions(code,name) values ('direct','Direct');`;

export async function createPreviewDatabase(dataDir?: string) {
  if(dataDir) await mkdir(path.dirname(dataDir),{recursive:true});
  const db = new PGlite(dataDir);
  await db.waitReady;
  const exists = await db.query<{ table: string | null }>("select to_regclass('public.incoming_leads')::text as table");
  if (exists.rows[0].table) return db;
  await db.exec(previewRoles);
  for (const migration of previewMigrations) {
    const sql = (await readFile(path.resolve('supabase/migrations', migration), 'utf8')).replace('create extension if not exists pgcrypto;', '');
    await db.exec(sql);
  }
  // Fictional Auth identities: one with name metadata, one with only an email, as in Production.
  await db.exec(previewMembers);
  return db;
}

export async function asMember<T>(db: PGlite, userId: string, work: (tx: Parameters<Parameters<PGlite['transaction']>[0]>[0]) => Promise<T>) {
  return db.transaction(async tx => {
    await tx.query("select set_config('app.preview_user',$1,true),set_config('app.preview_role','authenticated',true)", [userId]);
    await tx.exec('set local role authenticated');
    return work(tx);
  });
}

export async function asService<T>(db: PGlite, work: (tx: Parameters<Parameters<PGlite['transaction']>[0]>[0]) => Promise<T>) {
  return db.transaction(async tx => {
    await tx.query("select set_config('app.preview_role','service_role',true),set_config('app.preview_user','',true)");
    return work(tx);
  });
}

export function scenarioPayload(scenario = 'demo') {
  if (!['demo','trial','held'].includes(scenario)) throw Error('Unknown synthetic scenario');
  const payload = {
    sourceSystem: 'event_suite', sourceRecordId: `aire-123-synthetic-${scenario}`, schemaVersion: 'event-suite.incoming-lead.v1',
    productCode: 'event-suite', sourceCategory: scenario === 'trial' ? 'TRIAL_STARTED' : scenario === 'held' ? 'RESOURCE_DOWNLOAD' : 'DEMO_REQUEST',
    submittedEmail: `${scenario}@aire-123.invalid`, contactName: scenario === 'demo' ? 'Alex · synthetic demo' : scenario === 'trial' ? 'Sam · synthetic trial' : 'Jordan · synthetic review',
    organisationName: `AIRE synthetic ${scenario}`, countryCode: 'GB', environment: 'PRODUCTION',
    sourceDetail: 'Isolated synthetic acceptance fixture; no customer record', occurredAt: new Date().toISOString(),
    initialClassification: scenario === 'trial' ? 'EXISTING_CUSTOMER' : 'NEEDS_REVIEW',
    initialClassificationReason: scenario === 'trial' ? 'Synthetic trial service fixture; product status represented for acceptance only.' : undefined,
    originalPayload: { fixture: true, synthetic: true, organisationConfidence: scenario === 'held' ? 'AMBIGUOUS' : 'HIGH' },
  };
  return payload;
}

export async function receiveScenario(db: PGlite, scenario = 'demo') {
  const payload=scenarioPayload(scenario);
  return db.transaction(async tx => {
    await tx.query("select set_config('app.preview_role','service_role',true)");
    const result = await tx.query<{ submission_id: string; lead_id: string; duplicate: boolean }>('select * from ingest_event_suite_incoming_submission($1::jsonb)', [JSON.stringify(payload)]);
    return result.rows[0];
  });
}
