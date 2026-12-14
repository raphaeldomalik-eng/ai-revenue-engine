import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { receiveResponse } from "../src/outreach/responses.ts";

const pair = generateKeyPairSync("ec",{namedCurve:"prime256v1"});
const settings = { enabled: "true", mailbox: "m".repeat(32), sendgrid: pair.publicKey.export({type:"spki",format:"der"}).toString("base64") };
const migration = (name: string) => readFileSync("supabase/migrations/" + name, "utf8");
const accountId = randomUUID(), contactId = randomUUID(), owner = randomUUID(), opportunity = randomUUID();
const db = new PGlite();
async function one(sql: string) {
  return (await db.query<Record<string, unknown>>(sql)).rows[0];
}

async function thread(purpose = "SALES", contact: string | null = contactId) {
  const sequenceId = randomUUID(), messageId = randomUUID(), providerId = randomUUID(), pending = randomUUID();
  const who = contact ? "'"+contact+"'" : "null";
  await db.exec(`
    insert into outreach_sequences(id,account_id,contact_id,created_by,purpose,outreach_goal,overall_strategy)
      values ('${sequenceId}','${accountId}',${who},'${owner}','${purpose}','fixture','fixture');
    insert into outreach_messages(id,sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,
      status,provider,provider_message_id)
    values ('${messageId}','${sequenceId}','${accountId}',${who},0,'first@example.invalid','s','b','r','SENT','sendgrid','${providerId}'),
      ('${pending}','${sequenceId}','${accountId}',${who},1,'first@example.invalid','s','b','r','SCHEDULED',null,null);
  `);
  return { recipient:"first@example.invalid", sequenceId, messageId, providerId, pending, purpose, contactId: contact, accountId, evidence: randomUUID(),
    eventId: randomUUID(), observedAt: new Date().toISOString() };
}

async function submit(event: Record<string, unknown>, source: "sendgrid" | "mailbox" = "mailbox",
  options: { age?: number; key?: string; off?: boolean } = {}) {
  const body = JSON.stringify(source==="mailbox" ? event : [{
    event:event.type==="unknown"?"deferred":event.type, email:event.recipient, sg_event_id:event.eventId,
    sg_message_id:String(event.providerId)+".filter", aire_message_id:event.messageId,
    timestamp:Math.floor(Date.parse(String(event.observedAt))/1000)
  }]);
  const time = String(Math.floor(Date.now()/1000) - (options.age ?? 0));
  const mac = createHmac("sha256", options.key ?? settings[source]).update(`aire.response.v1.${source}.${time}.${body}`).digest("hex");
  return receiveResponse(new Request("https://fixture.invalid", { method: "POST", body, headers: source==="sendgrid" ? {
    "x-twilio-email-event-webhook-timestamp": time,
    "x-twilio-email-event-webhook-signature":sign("sha256",Buffer.from(time+body+(options.key??"")),pair.privateKey).toString("base64")
  } : {
    "x-aire-source": source, "x-aire-timestamp": time, "x-aire-signature": "sha256="+mac,
  }}), options.off ? {} : settings, async p => {
    const result = await db.query<{id:string}>("select public.record_outreach_response($1::jsonb) id", [JSON.stringify(p)]);
    return result.rows[0].id;
  });
}
const status = async (id: string) => (await one(`select status from outreach_messages where id='${id}'`)).status;
const count = async (table: string) => (await one("select count(*)::int n from "+table)).n;
const receipt = async (r: Response) => {
  assert.equal(r.status,200);
  const {id} = await r.json();
  return one(`select * from outreach_responses where id='${id}'`);
};

test("S6 signed receipts and actual PostgreSQL state transitions", async t => {
  t.after(async () => { await db.close(); });
  await db.exec(`
    create role authenticated; create role anon; create role service_role;
    create schema auth; create schema private;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select '${owner}'::uuid $$;
    create table public.revenue_members(user_id uuid primary key, active boolean, member_role text);
    create function private.current_revenue_member_role() returns text language sql as $$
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
  `);
  await db.exec(migration("20260819000003_ai_outreach_follow_up.sql"));
  await db.exec(migration("20261214184000_outreach_response_receipts.sql"));

  await t.test("no writes without explicit activation, a fresh valid signature and the correct source", async () => {
    const e = { ...await thread(), type: "reply", text: "stop" };
    assert.equal((await submit(e, "mailbox", {off:true})).status,404);
    assert.equal((await submit(e, "mailbox", {age:400})).status,401);
    assert.equal((await submit(e, "mailbox", {key:settings.sendgrid})).status,401);
    assert.equal((await submit(e, "sendgrid",{key:"tamper"})).status,401);
    assert.equal(await count("outreach_responses"),0);
    await db.exec("set role authenticated");
    await assert.rejects(db.exec("select record_outreach_response('{}')"),/permission denied/);
    await db.exec("reset role");
  });

  await t.test("dispatch fails without a provider ID, freezes pending work and opens a dated review",async () => {
    const row = await thread();
    const id = row.pending;
    await db.exec(`update outreach_messages set recipient_email='uncertain@example.invalid' where id='${id}';
      insert into outreach_messages(sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,status)
      values ('${row.sequenceId}','${accountId}','${contactId}',2,'uncertain@example.invalid','s','b','r','APPROVED');
      update outreach_messages set status='SENDING',send_attempts=1 where id='${id}';
      update outreach_messages set status='FAILED' where id='${id}'`);
    const r = await one(`select * from outreach_responses where message_id='${id}'`);
    assert.equal(r.next_action,'RECONCILE_WITH_PROVIDER');
    assert.equal(r.kind,"unknown");
    assert.equal((await one(`select status from outreach_messages where sequence_id='${row.sequenceId}' and sequence_number=2`)).status,"CANCELLED");
    await db.exec(`select assign_outreach_response('${r.id}','${owner}',now()+interval '1 hour')`);
    assert.equal(await count("activities where activity_type='OUTREACH_RESPONSE_ASSIGNMENT'"),1);
    await assert.rejects(db.exec(`update outreach_messages set status='SENDING' where id='${id}'`),/OUTREACH_INVALID_CLAIM/);
  });

  await t.test("delivery, conflicting replay and ambiguous replies cannot grant authority", async () => {
    const e = { ...await thread(), type: "delivered" };
    const delivered = await receipt(await submit(e,"sendgrid"));
    assert.equal(delivered.next_action,"NO_ACTION");
    assert.equal(await status(e.pending),"SCHEDULED");
    const conflict = await receipt(await submit({...e,type:"unknown"},"sendgrid"));
    assert.equal(conflict.kind,"conflict");
    assert.equal(await status(e.pending),"CANCELLED");
    const r = { ...await thread(), type: "reply", text: "Can we discuss next week?" };
    const review = await receipt(await submit(r));
    assert.equal(review.next_action,"HUMAN_REVIEW");
    assert.equal(review.owner_id,owner);
    assert.ok(review.due_at);
    assert.equal(await status(r.pending),"CANCELLED");
    assert.equal((await receipt(await submit(r))).id,review.id);
    assert.equal(await count("outreach_suppressions"),0);
  });

  await t.test("unknown outcomes stay held after late delivery and are never resent",async () => {
    const e = { ...await thread(), type: "unknown" };
    assert.equal((await receipt(await submit(e,"sendgrid"))).next_action,"RECONCILE_WITH_PROVIDER");
    await receipt(await submit({...e,eventId:randomUUID(),type:"delivered"},"sendgrid"));
    assert.equal(await status(e.pending),"CANCELLED");
    assert.equal(await status(e.messageId),"SENT");
  });

  await t.test("evidence, permission and commercial referral stay separate",async () => {
    const e = { ...await thread(), type:"reply",text:"Please send pricing" };
    const unbound = await receipt(await submit({...e,accountId:randomUUID(),eventId:randomUUID()}));
    assert.equal(unbound.next_action,"VERIFY_BINDING");
    assert.equal(unbound.message_id,null);
    assert.equal(await status(e.pending),"SCHEDULED");
    const service = await receipt(await submit({...e,...await thread("SERVICE")}));
    assert.equal(service.next_action,"REVIEW_NONCOMMERCIAL");
    const result = await receipt(await submit(e));
    assert.equal(result.next_action,"REFER_TO_DON");
    assert.equal(result.intent,"POTENTIAL_OPPORTUNITY");
    assert.equal(result.evidence_ref,e.evidence);
    assert.equal(JSON.stringify(result).includes(e.text),false);
    const review = (id:string) => db.exec(`select review_outreach_response('${result.id}','REFERRED','Operator verified','${id}')`);
    await assert.rejects(review(opportunity),/INVALID_REVIEW/);
    await db.exec(`select accept_outreach_response('${result.id}')`);
    await assert.rejects(review(randomUUID()),/INVALID_REFERRAL/);
    await db.exec("update revenue_members set member_role='viewer'");
    await assert.rejects(review(opportunity),/OPERATOR_REQUIRED/);
    await db.exec("update revenue_members set member_role='operator'");
    await review(opportunity);
    await assert.rejects(review(opportunity),/INVALID_REVIEW/);
    assert.equal(await count("product_opportunities"),1);
    assert.equal(await count("activities where activity_type='OUTREACH_RESPONSE_REVIEW'"),1);
    assert.equal((await one(`select decision from outreach_responses where id='${result.id}'`)).decision,"REFERRED");
  });

  await t.test("refusal with no contact prevents re-entry via the same address, without account-wide suppression",async () => {
    const unlinked = await thread("SALES", null);
    await db.exec(`update outreach_messages set recipient_email='unlinked@example.invalid' where sequence_id='${unlinked.sequenceId}'`);
    const r = await receipt(await submit({...unlinked,recipient:"unlinked@example.invalid",type:"reply",text:"no thanks"}));
    assert.equal(r.kind,"refusal");
    assert.equal(await count("outreach_suppressions"),0);
    const retry = await thread("SALES",null);
    await db.exec(`update outreach_messages set recipient_email='Unlinked@example.invalid' where sequence_id='${retry.sequenceId}'`);
    await assert.rejects(db.exec(`update outreach_messages set status='SENDING' where id='${retry.pending}'`),/OUTREACH_CLAIM_HELD/);
  });

  await t.test("referral and absence are reviewed, with no inherited permission or additional contacts",async () => {
    for (const [text, expected] of [["Speak to the manager","VERIFY_NEW_CONTACT"],["Out of office","REVIEW_RETURN_DATE"]]) {
      const row = await thread();
      const r = await receipt(await submit({...row,type:"reply",text}));
      assert.equal(r.next_action,expected);
      assert.equal(await status(row.pending),"CANCELLED");
    }
    assert.equal(await count("contacts"),1);
    assert.equal(await count("outreach_suppressions"),0);
  });

  await t.test("a failed suppression write rolls back the entire event, and retry succeeds once",async () => {
    const bounced = randomUUID();
    await db.exec(`insert into contacts values ('${bounced}','${accountId}','bounce@example.invalid')`);
    const row = await thread("SALES",bounced);
    await db.exec(`update outreach_messages set recipient_email='bounce@example.invalid' where sequence_id='${row.sequenceId}'`);
    const e = {...row,recipient:"bounce@example.invalid",type:"bounce"};
    await db.exec("alter table outreach_suppressions add constraint fixture_failure check(false)");
    const before = await count("outreach_responses");
    assert.equal((await submit(e,"sendgrid")).status,503);
    assert.equal(await count("outreach_responses"),before);
    assert.equal(await status(row.pending),"SCHEDULED");
    await db.exec("alter table outreach_suppressions drop constraint fixture_failure");
    const r = await receipt(await submit(e,"sendgrid"));
    assert.equal(r.kind,"bounce");
    assert.equal(r.id,(await receipt(await submit(e,"sendgrid"))).id);
    assert.equal(await status(row.pending),"CANCELLED");
    assert.equal(await count("outreach_suppressions"),1);
  });

  await t.test("recipient binding, active claim stop and intent",async () => {
    const row = await thread("SALES",null);
    await db.exec(`update outreach_messages set recipient_email='race@example.invalid' where sequence_id='${row.sequenceId}';
      update outreach_messages set status='SENDING' where id='${row.pending}'`);
    const wrong = await receipt(await submit({...row,type:"bounce"},"sendgrid"));
    assert.equal(wrong.kind,"unmatched");
    const stop = await receipt(await submit({...row,eventId:randomUUID(),recipient:"race@example.invalid",type:"reply",text:"no thanks"}));
    assert.equal(stop.kind,"refusal");
    await assert.rejects(db.exec(`update outreach_messages set dispatch_started_at=now() where id='${row.pending}'`),/OUTREACH_CLAIM_HELD/);
    await db.exec(`update outreach_messages set status='FAILED' where id='${row.pending}'`);
    for (const [text,kind] of [["Too expensive","objection"],["Please send more information","information"]]) {
      const r = await receipt(await submit({...await thread(),type:"reply",text}));
      assert.equal(r.kind,kind);
    }
    const done = await one("select * from outreach_response_work(100,0,true,true)");
    assert.equal(done.opportunity_id,opportunity);
    assert.equal(done.feedback,"Operator verified");
  });

  await t.test("duplicate opt-out cancels pending sales once and leaves service intact",async () => {
    const e = { ...await thread(), type:"reply", text:"Please unsubscribe me" };
    const other = await thread();
    const service = await thread("SERVICE");
    const first = await receipt(await submit(e));
    const replay = await receipt(await submit(e));
    assert.equal(first.id,replay.id);
    assert.equal(first.kind,"unsubscribe");
    assert.equal(await count(`activities where metadata->>'responseId'='${first.id}'`),1);
    await receipt(await submit({...e,eventId:randomUUID(),text:"No thanks"}));
    await receipt(await submit({...e,eventId:randomUUID(),type:"bounce",text:undefined},"sendgrid"));
    assert.equal(await count(`outreach_suppressions where contact_id='${contactId}' and reason='UNSUBSCRIBED'`),1);
    assert.equal(await status(other.pending),"CANCELLED");
    assert.equal(await status(e.pending),"CANCELLED");
    assert.equal(await status(service.pending),"SCHEDULED");
    const later = await thread();
    await assert.rejects(db.exec(`update outreach_messages set status='SENDING' where id='${later.pending}'`),/OUTREACH_CLAIM_HELD/);
    assert.equal(await status(later.pending),"SCHEDULED");
  });
  await t.test("operator work prioritises stops, requires ownership acceptance and excludes reviewed cases", async () => {
    const recipient = randomUUID();
    await db.exec(`insert into revenue_members values ('${recipient}',true,'operator'); set role authenticated`);
    const queue = async () => (await db.query<{response_id:string;priority:string;handoff:string}>("select * from outreach_response_work(100,0)")).rows;
    const open = await queue();
    assert.equal(open[0].priority,"STOP");
    assert.ok(open.some(r => r.priority==="EXCEPTION" && r.handoff==="UNASSIGNED"));
    assert.equal(open.length,new Set(open.map(r=>r.response_id)).size);
    const id = open[0].response_id;
    assert.equal(open[0].handoff,"AWAITING_ACCEPTANCE");
    const accept = () => db.exec(`select accept_outreach_response('${id}')`);
    await accept(); await accept();
    assert.equal((await queue())[0].handoff,"ACCEPTED");
    await db.exec(`select assign_outreach_response('${id}','${recipient}',now())`);
    assert.equal((await queue()).find(r=>r.response_id===id)?.handoff,"AWAITING_ACCEPTANCE");
    await assert.rejects(accept(),/NOT_ASSIGNED/);
    await db.exec(`select assign_outreach_response('${id}','${owner}',now());select accept_outreach_response('${id}');
      select review_outreach_response('${id}','VERIFIED','Suppression confirmed')`);
    assert.ok(!(await queue()).some(r => r.response_id===id));
    await db.exec("reset role; update revenue_members set member_role='viewer'; set role authenticated");
    assert.equal((await queue()).length,0);
    await db.exec("reset role");
    assert.equal(await count("activities where activity_type='OUTREACH_RESPONSE_ACCEPTED'"),3);
    assert.equal(await count("outreach_suppressions"),2);
  });
});
