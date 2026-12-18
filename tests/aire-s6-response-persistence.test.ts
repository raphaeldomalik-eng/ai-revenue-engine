import { foundation } from "./fixtures/s6-foundation.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHmac, createHash, randomUUID } from "node:crypto";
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

async function thread(purpose = "SALES", contact: string | null = contactId, historical = false, email = "first@example.invalid") {
  const sequenceId = randomUUID(), messageId = randomUUID(), providerId = randomUUID(), pending = randomUUID();
  const who = contact ? "'"+contact+"'" : "null";
  // Seed completed messages for response-only fixtures. Handoff and denial tests use the enabled guard.
  await db.transaction(async tx => {
    await tx.exec("alter table outreach_messages disable trigger outreach_claim_guard");
    await tx.exec(`
      insert into outreach_sequences(id,account_id,contact_id,created_by,purpose,outreach_goal,overall_strategy)
      values ('${sequenceId}','${accountId}',${who},'${owner}','${purpose}','fixture','fixture');
    insert into outreach_messages(id,sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,
      status,provider,provider_message_id,dispatch_started_at)
    values ('${messageId}','${sequenceId}','${accountId}',${who},0,'${email}','s','b','r','SENT','sendgrid','${providerId}',
        ${historical ? "null" : "now()"}),
      ('${pending}','${sequenceId}','${accountId}',${who},1,'${email}','s','b','r','SCHEDULED',null,null,null);
    `);
    await tx.exec("alter table outreach_messages enable trigger outreach_claim_guard");
  });
  return { recipient:email, sequenceId, messageId, providerId, pending, purpose, contactId: contact, accountId, evidence: randomUUID(),
    eventId: randomUUID(), observedAt: new Date().toISOString() };
}

async function submit(event: Record<string, unknown>, source: "sendgrid" | "mailbox" = "mailbox",
  options: { age?: number; key?: string; off?: boolean; unmarked?: boolean; unauthenticated?: boolean } = {}) {
  const body = JSON.stringify(source==="mailbox" ? (options.unauthenticated ? event : {senderAuth:"pass",threadBound:true,...event}) : [{
    event:event.type==="unknown"?"deferred":event.type, email:event.recipient, sg_event_id:event.eventId,
    sg_message_id:String(event.providerId)+".filter", ...(options.unmarked ? {} : {aire_message_id:event.messageId}),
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
  await db.exec(foundation(owner,accountId,contactId,opportunity));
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

  await t.test("historical unattributed sends are never associated, qualified or acted on, and stay unchanged",async () => {
    const row = await thread("SALES", contactId, true);
    const before = await one(`select md5(m::text) h from outreach_messages m where id='${row.messageId}'`);
    const stops = await count("outreach_suppressions");
    for (const [type, source] of [["reply","mailbox"],["delivered","sendgrid"],["bounce","sendgrid"]] as const) {
      const r = await receipt(await submit({...row,eventId:randomUUID(),type,text:"Please send pricing"},source));
      assert.equal(r.kind,"unmatched");
      assert.equal(r.next_action,"VERIFY_BINDING");
      assert.equal(r.message_id,null);
      assert.equal(r.intent,"UNKNOWN");
    }
    assert.equal(await status(row.pending),"SCHEDULED");
    assert.equal(await count("outreach_suppressions"),stops);
    assert.deepEqual(await one(`select md5(m::text) h from outreach_messages m where id='${row.messageId}'`),before);
    assert.equal(await status(row.messageId),"SENT");
    const modern = await thread();
    assert.equal((await receipt(await submit({...modern,type:"reply",text:"Please send pricing"}))).next_action,"REFER_TO_DON");
  });

  await t.test("the dispatch marker cannot be added, changed or removed on an existing record",async () => {
    const immutable = (sql: string) => assert.rejects(db.exec(sql),/OUTREACH_DISPATCH_MARKER_IMMUTABLE/);
    for (const terminal of ["SENT","FAILED","CANCELLED"]) {
      const old = await thread("SALES", contactId, true, "old-"+terminal.toLowerCase()+"@example.invalid");
      await db.exec(`update outreach_messages set status='${terminal}' where id='${old.messageId}'`);
      const before = await one(`select md5(m::text) h from outreach_messages m where id='${old.messageId}'`);
      await immutable(`update outreach_messages set dispatch_started_at=now() where id='${old.messageId}'`);
      await immutable(`update outreach_messages set dispatch_started_at=now(),status='SENT' where id='${old.messageId}'`);
      assert.deepEqual(await one(`select md5(m::text) h from outreach_messages m where id='${old.messageId}'`),before);
      // A retrospectively marked record still cannot be attributed.
      const stop = await receipt(await submit({...old,type:"reply",text:"Please send pricing"}));
      assert.deepEqual([stop.kind,stop.message_id],["unmatched",null]);
    }
    const modern = await thread("SALES", contactId, false, "marker@example.invalid");
    await immutable(`update outreach_messages set dispatch_started_at=null where id='${modern.messageId}'`);
    await immutable(`update outreach_messages set dispatch_started_at=now()+interval '1 day' where id='${modern.messageId}'`);
    // Pending work cannot be given a marker ahead of its claim, and the legitimate claim still sets it exactly once.
    const claimed = await thread("SALES", contactId, false, "claim-marker@example.invalid");
    await immutable(`update outreach_messages set dispatch_started_at=now() where id='${claimed.pending}'`);
    await db.exec(`update outreach_messages set status='SENDING' where id='${claimed.pending}'`);
    await db.exec(`update outreach_messages set dispatch_started_at=now() where id='${claimed.pending}'`);
    assert.ok((await one(`select dispatch_started_at d from outreach_messages where id='${claimed.pending}'`)).d);
    await immutable(`update outreach_messages set dispatch_started_at=now() where id='${claimed.pending}'`);
    // Unrelated edits to a historical record remain possible and do not qualify it.
    const plain = await thread("SALES", contactId, true, "plain@example.invalid");
    await db.exec(`update outreach_messages set updated_at=now() where id='${plain.messageId}'`);
    assert.equal((await one(`select dispatch_started_at d from outreach_messages where id='${plain.messageId}'`)).d,null);
  });

  await t.test("operator and privileged callers cannot insert a marker or reopen a terminal send", async () => {
    const old = await thread("SALES", contactId, true, "terminal-proof@example.invalid");
    const rowFingerprint = () => one(`select md5(m::text) h from outreach_messages m where id='${old.messageId}'`);
    const before = await rowFingerprint();
    const messageCount = await count("outreach_messages");
    // Match the production service role's access in this disposable database.
    await db.exec("alter role service_role bypassrls; grant select, insert, update on outreach_messages to service_role");
    for (const role of ["authenticated", "service_role", "database owner"]) {
      if (role !== "database owner") await db.exec("set role " + role);
      try {
        for (const terminal of ["SENT","FAILED","CANCELLED"]) {
          await assert.rejects(db.query(`insert into outreach_messages
            (sequence_id,account_id,contact_id,sequence_number,recipient_email,subject,body,rationale,status,dispatch_started_at)
            values ($1,$2,$3,2,$4,'fixture','fixture','fixture',$5,now())`,
            [old.sequenceId, accountId, contactId, old.recipient, terminal]), /OUTREACH_DISPATCH_MARKER_IMMUTABLE/, role);
        }
        await assert.rejects(db.query("update outreach_messages set status='APPROVED' where id=$1", [old.messageId]),
          /OUTREACH_INVALID_CLAIM/, role);
      } finally {
        await db.exec("reset role");
      }
    }
    assert.equal(await count("outreach_messages"), messageCount);
    assert.deepEqual(await rowFingerprint(), before);
  });

  await t.test("an authenticated stop that cannot be attributed holds that address with no commercial effect",async () => {
    const claim = (id: string) => db.exec(`update outreach_messages set status='SENDING' where id='${id}'`);
    const resolve = async (id: string, decision: string) => {
      await db.exec(`select assign_outreach_response('${id}','${owner}',now()+interval '1 hour')`);
      await db.exec(`select accept_outreach_response('${id}')`);
      await db.exec(`select review_outreach_response('${id}','${decision}','Checked against the original mailbox',null)`);
    };
    const suppressions = await count("outreach_suppressions");
    const row = await thread("SALES", contactId, true, "held@example.invalid");
    const before = await one(`select md5(m::text) h from outreach_messages m where id='${row.messageId}'`);
    // The historical send has no AIRE marker, so the signed provider stop arrives without one.
    const stop = await receipt(await submit({...row,type:"unsubscribe"},"sendgrid",{unmarked:true}));
    assert.deepEqual([stop.kind,stop.signal,stop.next_action,stop.message_id,stop.intent],
      ["unmatched","unsubscribe","VERIFY_STOP_BINDING",null,"UNKNOWN"]);
    assert.equal(stop.recipient_hash,createHash("sha256").update("held@example.invalid").digest("hex"));
    assert.equal(await status(row.pending),"SCHEDULED");
    assert.equal(await count("outreach_suppressions"),suppressions);
    assert.deepEqual(await one(`select md5(m::text) h from outreach_messages m where id='${row.messageId}'`),before);
    // Any later send to that address, in any case or spacing and by any sequence, is refused; others are not.
    const later = await thread("SALES", contactId, false, "Held@Example.invalid ");
    await assert.rejects(claim(later.pending),/OUTREACH_CLAIM_HELD/);
    await assert.rejects(claim(row.pending),/OUTREACH_CLAIM_HELD/);
    await claim((await thread("SALES", contactId, false, "free@example.invalid")).pending);
    // Only an operator who dismisses it as not genuine lifts the hold.
    await resolve(stop.id as string,"DISMISSED");
    await claim(later.pending);

    // A verified stop keeps the address held, including a mailbox refusal for another historical send.
    const kept = await thread("SALES", contactId, true, "kept@example.invalid");
    const refusal = await receipt(await submit({...kept,type:"reply",text:"Please unsubscribe me"}));
    assert.deepEqual([refusal.kind,refusal.signal,refusal.next_action],["unmatched","unsubscribe","VERIFY_STOP_BINDING"]);
    await resolve(refusal.id as string,"VERIFIED");
    await assert.rejects(claim((await thread("SALES", contactId, false, "kept@example.invalid")).pending),/OUTREACH_CLAIM_HELD/);
    // A repeated delivery is idempotent.
    assert.equal((await receipt(await submit({...row,type:"unsubscribe"},"sendgrid",{unmarked:true}))).id,stop.id);
  });

  await t.test("unauthenticated or unmarked non-stop signals create nothing, and a stop still needs a valid signature",async () => {
    const row = await thread("SALES", contactId, true, "quiet@example.invalid");
    const n = await count("outreach_responses");
    assert.equal((await submit({...row,type:"unsubscribe"},"sendgrid",{unmarked:true,key:"tamper"})).status,401);
    assert.equal((await submit({...row,type:"unsubscribe"},"sendgrid",{unmarked:true,age:400})).status,401);
    const ignored = await submit({...row,type:"delivered"},"sendgrid",{unmarked:true});
    assert.equal(ignored.status,200);
    assert.equal((await ignored.json()).count,0);
    assert.equal((await submit({...row,type:"reply",text:"unsubscribe me"},"mailbox",{unauthenticated:true})).status,400);
    assert.equal((await submit({...row,type:"reply",text:"unsubscribe me",senderAuth:"fail"})).status,400);
    assert.equal((await submit({...row,type:"reply",text:"unsubscribe me",threadBound:false})).status,400);
    assert.equal(await count("outreach_responses"),n);
    await db.exec(`update outreach_messages set status='SENDING' where id='${row.pending}'`);
  });

  await t.test("one malformed event never hides a signed stop, and a stop naming another address stops its own sequence",async () => {
    const row = await thread("SALES", contactId, true, "batch@example.invalid");
    const bodyOf = (events: unknown[]) => JSON.stringify(events);
    const send = async (events: unknown[]) => {
      const body = bodyOf(events), time = String(Math.floor(Date.now()/1000));
      return receiveResponse(new Request("https://fixture.invalid",{method:"POST",body,headers:{
        "x-twilio-email-event-webhook-timestamp":time,
        "x-twilio-email-event-webhook-signature":sign("sha256",Buffer.from(time+body),pair.privateKey).toString("base64")}}),
        settings, async p => (await db.query<{id:string}>("select public.record_outreach_response($1::jsonb) id",[JSON.stringify(p)])).rows[0].id);
    };
    const ts = Math.floor(Date.now()/1000);
    const before = await count("outreach_responses");
    const res = await send([
      {event:"bounce",aire_message_id:"not-a-uuid",email:"a@example.invalid",sg_event_id:"b1",sg_message_id:"x",timestamp:ts},
      {event:"unsubscribe",aire_message_id:"abc",email:"batch@example.invalid",sg_event_id:"b2",timestamp:ts},
      {event:"processed",email:"z@example.invalid"},
    ]);
    assert.equal(res.status,200);
    assert.equal(await count("outreach_responses"),Number(before)+1);
    const stop = await one("select * from outreach_responses order by received_at desc, id limit 1");
    assert.deepEqual([stop.kind,stop.signal,stop.message_id],["unmatched","unsubscribe",null]);
    // Marker hit, but the signed stop names a different address: the held send's own sequence is stopped.
    const modern = await thread("SALES", contactId, false, "own@example.invalid");
    const other = await receipt(await submit({...modern,recipient:"alias@example.invalid",type:"unsubscribe"},"sendgrid"));
    assert.deepEqual([other.kind,other.next_action,other.message_id],["unmatched","VERIFY_STOP_BINDING",null]);
    assert.equal(await status(modern.pending),"CANCELLED");
    assert.equal((await one(`select status from outreach_sequences where id='${modern.sequenceId}'`)).status,"STOPPED");
    // A stop with no usable address is rejected visibly after the others are recorded.
    assert.equal((await send([{event:"unsubscribe",email:"nope",sg_event_id:"b3",timestamp:ts}])).status,400);
  });

  await t.test("attribution needs the authenticated provenance, not merely a dispatch timestamp",async () => {
    const row = await thread("SALES", contactId, false, "prov@example.invalid");
    const payload = (extra: Record<string, unknown>) => JSON.stringify({ issuer:"sendgrid", messageId:row.messageId,
      eventId:randomUUID(), evidence:"e1", digest:createHash("sha256").update(randomUUID()).digest("hex"), kind:"delivered",
      providerId:row.providerId+".f", recipientHash:createHash("sha256").update("prov@example.invalid").digest("hex"),
      observedAt:new Date().toISOString(), ...extra });
    const direct = async (extra: Record<string, unknown>) => {
      const { id } = await one(`select public.record_outreach_response('${payload(extra)}'::jsonb) id`);
      return one(`select * from outreach_responses where id='${id}'`);
    };
    for (const provenance of [undefined, {}, {signed:true}, {marker:true}, {signed:true,marker:false}, {signed:false,marker:true}]) {
      const r = await direct({provenance});
      assert.equal(r.kind,"unmatched");
      assert.equal(r.message_id,null);
    }
    assert.equal((await direct({provenance:{signed:true,marker:true}})).message_id,row.messageId);
    const mail = (provenance: Record<string, unknown>) => ({ issuer:"mailbox", kind:"interested", accountId, sequenceId:row.sequenceId,
      contactId, purpose:"SALES", providerId:row.providerId, provenance });
    for (const provenance of [{signed:true}, {signed:true,senderAuthenticated:true}, {signed:true,threadBound:true},
      {signed:true,senderAuthenticated:false,threadBound:true}, {marker:true,signed:true}]) {
      const r = await direct(mail(provenance));
      assert.equal(r.kind,"unmatched");
      assert.equal(r.message_id,null);
    }
    assert.equal((await direct(mail({signed:true,senderAuthenticated:true,threadBound:true}))).kind,"interested");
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
    const done = await one("select * from outreach_response_work(100,0,true,true) where feedback = 'Operator verified'");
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
    assert.equal(await count("outreach_responses"),0);
    await db.exec("reset role");
    assert.equal(await count("activities where activity_type='OUTREACH_RESPONSE_ACCEPTED'"),3);
    assert.equal(await count("outreach_suppressions"),2);
  });
});
